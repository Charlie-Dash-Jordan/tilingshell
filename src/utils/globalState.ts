import { registerGObjectClass } from '../utils/gjs';
import Layout from '../components/layout/Layout';
import Settings from '../settings/settings';
import SignalHandling from './signalHandling';
import { GObject, Meta, Gio } from '../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { logger } from './logger';
import { getWindows } from './ui';
import ExtendedWindow from '../components/tilingsystem/extendedWindow';

const debug = logger('GlobalState');

export default class GlobalState extends GObject.Object {
    static { registerGObjectClass(this, {
        GTypeName: 'GlobalState',
        Signals: {
            'layouts-changed': {
                param_types: [],
            },
        },
        Properties: {
            tilePreviewAnimationTime: GObject.ParamSpec.uint(
                'tilePreviewAnimationTime',
                'tilePreviewAnimationTime',
                'Animation time of tile previews in milliseconds',
                GObject.ParamFlags.READWRITE,
                0,
                2000,
                100,
            ),
        },
    })};

    public static SIGNAL_LAYOUTS_CHANGED = 'layouts-changed';

    private static _instance: GlobalState | null;

    private _signals: SignalHandling;
    private _layouts: Layout[];
    // _liveLayouts is where we keep track of dynamically resized layouts
    private _liveLayouts: Map<Meta.Workspace, Map<number, Layout>>;
    private _tilePreviewAnimationTime: number;
    // if workspaces are reordered, we use this map to know which layouts where selected
    // to each workspace and we save the new ordering in the settings
    private _selected_layouts: Map<Meta.Workspace, string[]>; // used to handle reordering of workspaces

    static get(): GlobalState {
        if (!this._instance) this._instance = new GlobalState();

        return this._instance;
    }

    static destroy() {
        if (this._instance) {
            this._instance._signals.disconnect();
            this._instance._layouts = [];
            this._instance._liveLayouts.clear();
            this._instance = null;
        }
    }

    constructor() {
        super();

        this._signals = new SignalHandling();
        this._layouts = Settings.get_layouts_json();
        this._liveLayouts = new Map();
        this._tilePreviewAnimationTime = 100;
        this._selected_layouts = new Map();
        this.validate_selected_layouts();

        Settings.bind(
            Settings.KEY_TILE_PREVIEW_ANIMATION_TIME,
            this,
            'tilePreviewAnimationTime',
            Gio.SettingsBindFlags.GET,
        );
        this._signals.connect(
            Settings,
            Settings.KEY_SETTING_LAYOUTS_JSON,
            () => {
                this._layouts = Settings.get_layouts_json();
                this._clearAllLiveLayouts();
                this.emit(GlobalState.SIGNAL_LAYOUTS_CHANGED);
            },
        );

        this._signals.connect(
            Settings,
            Settings.KEY_SETTING_SELECTED_LAYOUTS,
            () => {
                const selected_layouts = Settings.get_selected_layouts();
                if (selected_layouts.length === 0) {
                    this.validate_selected_layouts();
                    if (this._clearAllLiveLayouts()) {
                        this.emit(GlobalState.SIGNAL_LAYOUTS_CHANGED);
                    }
                    return;
                }

                const defaultLayout: Layout = this._layouts[0];
                const n_monitors = Main.layoutManager.monitors.length;
                const n_workspaces = global.workspaceManager.get_n_workspaces();
                for (let i = 0; i < n_workspaces; i++) {
                    const ws =
                        global.workspaceManager.get_workspace_by_index(i);
                    if (!ws) continue;

                    const monitors_layouts =
                        i < selected_layouts.length
                            ? selected_layouts[i]
                            : [defaultLayout.id];
                    while (monitors_layouts.length < n_monitors)
                        monitors_layouts.push(defaultLayout.id);
                    while (monitors_layouts.length > n_monitors)
                        monitors_layouts.pop();

                    this._selected_layouts.set(ws, monitors_layouts);
                }

                // for each workspace key and monitor entry in _liveLayouts,
                // compare liveLayout.id against the saved selection
                let removed = false;
                this._liveLayouts.forEach((map, workspace) => {
                    for (const [monitorIndex, liveLayout] of map) {
                        const savedLayout = this._getSavedLayoutOfMonitor(
                            monitorIndex,
                            workspace.index(),
                        );
                        if (savedLayout.id !== liveLayout.id) {
                            map.delete(monitorIndex);
                            removed = true;
                        }
                    }
                    if (map.size === 0) {
                        this._liveLayouts.delete(workspace);
                    }
                });
                if (removed) {
                    this.emit(GlobalState.SIGNAL_LAYOUTS_CHANGED);
                }
            },
        );

        // shared arrow function for 2 setting toggles
        const clearLiveLayoutsOnSettingsChangeFunc = () => {
            if (
                !Settings.UPDATE_LAYOUT_ON_RESIZE ||
                !Settings.RESIZE_COMPLEMENTING_WINDOWS
            ) {
                if (this._clearAllLiveLayouts()) {
                    this.emit(GlobalState.SIGNAL_LAYOUTS_CHANGED);
                }
            }
        };

        this._signals.connect(
            Settings,
            Settings.KEY_UPDATE_LAYOUT_ON_RESIZE,
            clearLiveLayoutsOnSettingsChangeFunc
        );

        this._signals.connect(
            Settings,
            Settings.KEY_RESIZE_COMPLEMENTING_WINDOWS,
            clearLiveLayoutsOnSettingsChangeFunc
        );

        this._signals.connect(
            global.workspaceManager,
            'workspace-added',
            (_, index: number) => {
                const n_workspaces = global.workspaceManager.get_n_workspaces();
                const newWs =
                    global.workspaceManager.get_workspace_by_index(index);
                if (!newWs) return;

                debug(`added workspace ${index}`);

                const secondLastWs =
                    global.workspaceManager.get_workspace_by_index(
                        n_workspaces - 2,
                    );

                // the new workspace must start with the same layout of the last workspace
                // use the layout at index 0 if for some reason we cannot find the layout
                // of the last workspace
                const secondLastWsLayoutsId = secondLastWs
                    ? (this._selected_layouts.get(secondLastWs) ?? [])
                    : [];
                if (secondLastWsLayoutsId.length === 0) {
                    secondLastWsLayoutsId.push(
                        ...Main.layoutManager.monitors.map(
                            () => this._layouts[0].id,
                        ),
                    );
                }

                this._selected_layouts.set(
                    newWs,
                    secondLastWsLayoutsId, // Main.layoutManager.monitors.map(() => layout.id),
                );

                const to_be_saved: string[][] = [];
                for (let i = 0; i < n_workspaces; i++) {
                    const ws =
                        global.workspaceManager.get_workspace_by_index(i);
                    if (!ws) continue;
                    const monitors_layouts = this._selected_layouts.get(ws);
                    if (!monitors_layouts) continue;
                    to_be_saved.push(monitors_layouts);
                }

                Settings.save_selected_layouts(to_be_saved);
            },
        );

        this._signals.connect(
            global.workspaceManager,
            'workspace-removed',
            () => {
                const newMap: Map<Meta.Workspace, string[]> = new Map();
                const newLiveMap: Map<
                    Meta.Workspace,
                    Map<number, Layout>
                > = new Map();
                const oldLiveCount = this._liveLayouts.size;
                const n_workspaces = global.workspaceManager.get_n_workspaces();
                const to_be_saved: string[][] = [];
                for (let i = 0; i < n_workspaces; i++) {
                    const ws =
                        global.workspaceManager.get_workspace_by_index(i);
                    if (!ws) continue;
                    const map = this._liveLayouts.get(ws);
                    if (map) {
                        newLiveMap.set(ws, map);
                    }
                    const monitors_layouts = this._selected_layouts.get(ws);
                    if (!monitors_layouts) continue;

                    this._selected_layouts.delete(ws);
                    newMap.set(ws, monitors_layouts);
                    to_be_saved.push(monitors_layouts);
                }
                Settings.save_selected_layouts(to_be_saved);

                this._selected_layouts.clear();
                this._selected_layouts = newMap;
                this._liveLayouts = newLiveMap;
                if (oldLiveCount !== newLiveMap.size) {
                    this.emit(GlobalState.SIGNAL_LAYOUTS_CHANGED);
                }
                debug('deleted workspace');
            },
        );

        this._signals.connect(
            global.workspaceManager,
            'workspaces-reordered',
            () => {
                this._save_selected_layouts();
                debug('reordered workspaces');
            },
        );

        this._signals.connect(Main.layoutManager, 'monitors-changed', () => {
            if (this._clearAllLiveLayouts()) {
                this.emit(GlobalState.SIGNAL_LAYOUTS_CHANGED);
            }
        });
    }

    public validate_selected_layouts() {
        const n_monitors = Main.layoutManager.monitors.length;
        const old_selected_layouts = Settings.get_selected_layouts();
        for (let i = 0; i < global.workspaceManager.get_n_workspaces(); i++) {
            const ws = global.workspaceManager.get_workspace_by_index(i);
            if (!ws) continue;

            const monitors_layouts =
                i < old_selected_layouts.length ? old_selected_layouts[i] : [];
            while (monitors_layouts.length < n_monitors)
                monitors_layouts.push(this._layouts[0].id);
            while (monitors_layouts.length > n_monitors) monitors_layouts.pop();

            monitors_layouts.forEach((_, ind) => {
                if (
                    this._layouts.findIndex(
                        (lay) => lay.id === monitors_layouts[ind],
                    ) === -1
                )
                    monitors_layouts[ind] = monitors_layouts[0];
            });

            this._selected_layouts.set(ws, monitors_layouts);
        }

        this._save_selected_layouts();
    }

    private _save_selected_layouts() {
        const to_be_saved: string[][] = [];
        const n_workspaces = global.workspaceManager.get_n_workspaces();
        for (let i = 0; i < n_workspaces; i++) {
            const ws = global.workspaceManager.get_workspace_by_index(i);
            if (!ws) continue;
            const monitors_layouts = this._selected_layouts.get(ws);
            if (!monitors_layouts) continue;
            to_be_saved.push(monitors_layouts);
        }

        Settings.save_selected_layouts(to_be_saved);
    }

    get layouts(): Layout[] {
        return this._layouts;
    }

    public addLayout(newLay: Layout) {
        this._layouts.push(newLay);
        // easy way to trigger save and signal emission
        this.layouts = this._layouts;
    }

    public deleteLayout(layoutToDelete: Layout) {
        const layFoundIndex = this._layouts.findIndex(
            (lay) => lay.id === layoutToDelete.id,
        );
        if (layFoundIndex === -1) return;

        this._layouts.splice(layFoundIndex, 1);

        // easy way to trigger a save and emit layouts-changed signal
        this.layouts = this._layouts;

        this._selected_layouts.forEach((monitors_selected) => {
            if (
                layoutToDelete.id ===
                monitors_selected[Main.layoutManager.primaryIndex]
            ) {
                monitors_selected[Main.layoutManager.primaryIndex] =
                    this._layouts[0].id;
                this._save_selected_layouts();
            }
        });
    }

    public editLayout(newLay: Layout) {
        const layFoundIndex = this._layouts.findIndex(
            (lay) => lay.id === newLay.id,
        );
        if (layFoundIndex === -1) return;

        this._layouts[layFoundIndex] = newLay;
        // easy way to trigger save and signal emission
        this.layouts = this._layouts;
    }

    public swapLayouts(first: number, second: number) {
        const tmp = this._layouts[first];
        this._layouts[first] = this._layouts[second];
        this._layouts[second] = tmp;
        // easy way to trigger save and signal emission
        this.layouts = this._layouts;
    }

    set layouts(layouts: Layout[]) {
        this._layouts = layouts;
        Settings.save_layouts_json(layouts);
        this._clearAllLiveLayouts();
        this.emit(GlobalState.SIGNAL_LAYOUTS_CHANGED);
    }

    public getSelectedLayoutOfMonitor(
        monitorIndex: number,
        workspaceIndex: number
    ): Layout {
        const liveLayout = this._getLiveLayoutOfMonitor(
            monitorIndex,
            workspaceIndex
        );
        return (
            liveLayout ??
            this._getSavedLayoutOfMonitor(monitorIndex, workspaceIndex)
        );
    }

    private _getLiveLayoutOfMonitor(
        monitorIndex: number,
        workspaceIndex: number
    ): Layout | undefined {
        const workspace =
            global.workspaceManager.get_workspace_by_index(workspaceIndex);
        if (!workspace) return undefined;

        return this._liveLayouts.get(workspace)?.get(monitorIndex);
    }

    private _getSavedLayoutOfMonitor(
        monitorIndex: number,
        workspaceIndex: number
    ): Layout {
        const selectedLayouts = Settings.get_selected_layouts();
        if (workspaceIndex < 0 || workspaceIndex >= selectedLayouts.length)
            workspaceIndex = 0;

        const monitors_selected =
            workspaceIndex < selectedLayouts.length
                ? selectedLayouts[workspaceIndex]
                : GlobalState.get().layouts[0].id;
        if (monitorIndex < 0 || monitorIndex >= monitors_selected.length)
            monitorIndex = 0;

        return (
            this._layouts.find(
                (lay) => lay.id === monitors_selected[monitorIndex],
            ) || this._layouts[0]
        );
    }

    public get tilePreviewAnimationTime(): number {
        return this._tilePreviewAnimationTime;
    }

    public set tilePreviewAnimationTime(value: number) {
        this._tilePreviewAnimationTime = value;
    }

    public setSelectedLayoutOfMonitor(
        layoutToSelectId: string,
        monitorIndex: number,
    ) {
        const selected = Settings.get_selected_layouts();
        let savedLastWs: Meta.Workspace | null = null;

        if (Settings.SYNC_LAYOUT_ACROSS_WORKSPACES) {
            for (let i = 0; i < selected.length; i++) {
                selected[i][monitorIndex] = layoutToSelectId;
            }
        } else {
            selected[global.workspaceManager.get_active_workspace_index()][
                monitorIndex
            ] = layoutToSelectId;

            const n_workspaces = global.workspaceManager.get_n_workspaces();
            if (
                global.workspaceManager.get_active_workspace_index() ===
                n_workspaces - 2
            ) {
                const lastWs = global.workspaceManager.get_workspace_by_index(
                    n_workspaces - 1,
                );
                if (!lastWs) return;

                const tiledWindows = getWindows(lastWs).find(
                    (win) =>
                        (win as ExtendedWindow).assignedTile &&
                        win.get_monitor() === monitorIndex,
                );
                if (!tiledWindows) {
                    selected[lastWs.index()][monitorIndex] = layoutToSelectId;
                    savedLastWs = lastWs;
                }
            }
        }

        Settings.save_selected_layouts(selected);

        let cleared = false;
        if (Settings.SYNC_LAYOUT_ACROSS_WORKSPACES) {
            cleared = this._clearLiveLayoutsForMonitor(monitorIndex);
        } else {
            cleared = this._clearLiveLayoutOfMonitor(
                monitorIndex,
                global.workspaceManager.get_active_workspace()
            );
            if (savedLastWs) {
                cleared =
                    this._clearLiveLayoutOfMonitor(monitorIndex, savedLastWs) ||
                    cleared;
            }
        }
        if (cleared) {
            this.emit(GlobalState.SIGNAL_LAYOUTS_CHANGED);
        }
    }

    private _clearAllLiveLayouts(): boolean {
        if (this._liveLayouts.size === 0) return false;
        this._liveLayouts.clear();
        return true;
    }

    private _clearLiveLayoutsForMonitor(monitorIndex: number): boolean {
        let removed = false;
        this._liveLayouts.forEach((map, workspace) => {
            if (map.delete(monitorIndex)) removed = true;
            if (map.size === 0) {
                this._liveLayouts.delete(workspace);
            }
        });
        return removed;
    }

    private _clearLiveLayoutOfMonitor(monitorIndex: number, workspace: Meta.Workspace): boolean {
        const map = this._liveLayouts.get(workspace);
        if (!map) return false;
        const removed = map.delete(monitorIndex);
        if (map.size === 0) {
            this._liveLayouts.delete(workspace);
        }
        return removed;
    }

    public setLiveLayout(
        monitorIndex: number,
        workspace: Meta.Workspace,
        layout: Layout
    ) {
        if (
            !Settings.UPDATE_LAYOUT_ON_RESIZE ||
            !Settings.RESIZE_COMPLEMENTING_WINDOWS
        ) {
            return;
        }

        if (
            !workspace ||
            monitorIndex < 0 ||
            monitorIndex >= Main.layoutManager.monitors.length
        ) {
            return;
        }

        let monitorToLayoutMap = this._liveLayouts.get(workspace);
        if (!monitorToLayoutMap) {
            monitorToLayoutMap = new Map();
            this._liveLayouts.set(workspace, monitorToLayoutMap);
        }
        monitorToLayoutMap.set(monitorIndex, layout);

        this.emit(GlobalState.SIGNAL_LAYOUTS_CHANGED);
    }
}
