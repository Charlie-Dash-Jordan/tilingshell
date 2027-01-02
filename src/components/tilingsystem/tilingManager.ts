import { Clutter, Mtk, Meta, GLib } from '../../gi/ext';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { logger } from '../../utils/logger';
import {
    buildMargin,
    buildRectangle,
    buildTileGaps,
    getMonitorScalingFactor,
    getScalingFactorOf,
    getWindows,
    isPointInsideRect,
    isTileOnContainerBorder,
    squaredEuclideanDistance,
} from '../../utils/ui';
import TilingLayout from '../../components/tilingsystem/tilingLayout';
import SnapAssist from '../snapassist/snapAssist';
import SelectionTilePreview from '../tilepreview/selectionTilePreview';
import { ActivationKey, EdgeTilingMode } from '../../settings/settings';
import Settings from '../../settings/settings';
import SignalHandling from '../../utils/signalHandling';
import Layout from '../layout/Layout';
import Tile from '../layout/Tile';
import TileUtils from '../layout/TileUtils';
import GlobalState from '../../utils/globalState';
import { Monitor } from 'resource:///org/gnome/shell/ui/layout.js';
import ExtendedWindow from './extendedWindow';
import EdgeTilingManager from './edgeTilingManager';
import TouchPointer from './touchPointer';
import { KeyBindingsDirection } from '../../keybindings';
import TilingShellWindowManager from '../../components/windowManager/tilingShellWindowManager';
import TilingLayoutWithSuggestions from '../windowsSuggestions/tilingLayoutWithSuggestions';
import {
    getDefaultSeat,
    maximizeWindow,
    unmaximizeWindow,
} from '../../utils/gnomesupport';

const MINIMUM_DISTANCE_TO_RESTORE_ORIGINAL_SIZE = 90;

class SnapAssistingInfo {
    private _snapAssistantLayoutId: string | undefined;

    constructor() {
        this._snapAssistantLayoutId = undefined;
    }

    public get layoutId(): string {
        return this._snapAssistantLayoutId ?? '';
    }

    public get isSnapAssisting(): boolean {
        return this._snapAssistantLayoutId !== undefined;
    }

    public update(layoutId: string | undefined) {
        this._snapAssistantLayoutId =
            !layoutId || layoutId.length === 0 ? undefined : layoutId;
    }
}

export class TilingManager {
    private readonly _monitor: Monitor;

    private _selectedTilesPreview: SelectionTilePreview;
    private _snapAssist: SnapAssist;
    private _workspaceTilingLayout: Map<Meta.Workspace, TilingLayout>;
    private _edgeTilingManager: EdgeTilingManager;
    private _tilingSuggestionsLayout: TilingLayoutWithSuggestions;

    private _workArea: Mtk.Rectangle;
    private _enableScaling: boolean;

    private _isGrabbingWindow: boolean;
    private _rmbFilterId: number = 0;
    private _rmbFilterInstalled: boolean = false;
    private _movingWindowTimerDuration: number = 15;
    private _lastCursorPos: { x: number; y: number } | null = null;
    private _grabStartPosition: { x: number; y: number } | null = null;
    private _wasSpanMultipleTilesActivated: boolean;
    private _wasTilingSystemActivated: boolean;
    private _snapAssistingInfo: SnapAssistingInfo;

    private _movingWindowTimerId: number | null = null;

    private readonly _signals: SignalHandling;
    private readonly _debug: (..._content: unknown[]) => void;

    /**
     * Constructs a new TilingManager instance.
     * @param monitor The monitor to manage tiling for.
     */
    constructor(monitor: Monitor, enableScaling: boolean) {
        this._isGrabbingWindow = false;
        this._wasSpanMultipleTilesActivated = false;
        this._wasTilingSystemActivated = false;
        this._snapAssistingInfo = new SnapAssistingInfo();
        this._enableScaling = enableScaling;
        this._monitor = monitor;
        this._signals = new SignalHandling();

        this._debug = logger(`TilingManager ${monitor.index}`);

        // get the monitor's workarea
        this._workArea = Main.layoutManager.getWorkAreaForMonitor(
            this._monitor.index
        );
        this._debug(
            `Work area for monitor ${this._monitor.index}: ${this._workArea.x} ${this._workArea.y} ${this._workArea.width}x${this._workArea.height}`
        );
        this._edgeTilingManager = new EdgeTilingManager(this._workArea);
        this._edgeTilingManager.monitorIndex = this._monitor.index;

        // handle scale factor of the monitor
        const monitorScalingFactor = this._enableScaling
            ? getMonitorScalingFactor(monitor.index)
            : undefined;

        // build a tiling layout for each workspace
        this._workspaceTilingLayout = new Map();
        for (let i = 0; i < global.workspaceManager.get_n_workspaces(); i++) {
            const ws = global.workspaceManager.get_workspace_by_index(i);
            if (!ws) continue;

            const innerGaps = buildMargin(Settings.get_inner_gaps());
            const outerGaps = buildMargin(Settings.get_outer_gaps());
            const layout = GlobalState.get().getSelectedLayoutOfMonitor(
                monitor.index,
                ws.index()
            );
            this._workspaceTilingLayout.set(
                ws,
                new TilingLayout(
                    layout,
                    innerGaps,
                    outerGaps,
                    this._workArea,
                    monitorScalingFactor
                )
            );
        }

        this._tilingSuggestionsLayout = new TilingLayoutWithSuggestions(
            buildMargin(Settings.get_inner_gaps()),
            buildMargin(Settings.get_outer_gaps()),
            this._workArea,
            monitorScalingFactor
        );

        // build the selection tile
        this._selectedTilesPreview = new SelectionTilePreview({
            parent: global.windowGroup,
        });

        // build the snap assistant
        this._snapAssist = new SnapAssist(
            Main.uiGroup,
            this._workArea,
            monitorScalingFactor
        );
    }

    /**
     * Enables tiling manager by setting up event listeners:
     *  - handle any window's grab begin.
     *  - handle any window's grab end.
     *  - handle grabbed window's movement.
     */
    public enable() {
        const relayoutWorkspaceFunc = () => {
            // clearing or changing a live layout must refresh all workspace
            // layouts, not just the active one. alternative is leaving stale
            // live layouts and resetting them when visited.
            this._workspaceTilingLayout.forEach((tilingLayout, ws) => {
                const layout = GlobalState.get().getSelectedLayoutOfMonitor(
                    this._monitor.index,
                    ws.index()
                );
                tilingLayout.relayout({ layout });
            });
        };
        this._signals.connect(
            Settings,
            Settings.KEY_SETTING_SELECTED_LAYOUTS,
            relayoutWorkspaceFunc
        );
        this._signals.connect(
            GlobalState.get(),
            GlobalState.SIGNAL_LAYOUTS_CHANGED,
            relayoutWorkspaceFunc
        );

        this._signals.connect(Settings, Settings.KEY_INNER_GAPS, () => {
            const innerGaps = buildMargin(Settings.get_inner_gaps());
            this._workspaceTilingLayout.forEach(tilingLayout =>
                tilingLayout.relayout({ innerGaps })
            );
        });
        this._signals.connect(Settings, Settings.KEY_OUTER_GAPS, () => {
            const outerGaps = buildMargin(Settings.get_outer_gaps());
            this._workspaceTilingLayout.forEach(tilingLayout =>
                tilingLayout.relayout({ outerGaps })
            );
        });

        this._signals.connect(
            global.display,
            'grab-op-begin',
            (
                _display: Meta.Display,
                window: Meta.Window,
                grabOp: Meta.GrabOp
            ) => {
                const moving = (grabOp & ~1024) === 1;
                if (!moving) return;

                this._onWindowGrabBegin(window, grabOp);
            }
        );

        this._signals.connect(
            global.display,
            'grab-op-end',
            (_display: Meta.Display, window: Meta.Window) => {
                if (!this._isGrabbingWindow) return;

                this._onWindowGrabEnd(window);
            }
        );

        this._signals.connect(
            this._snapAssist,
            'snap-assist',
            this._onSnapAssist.bind(this)
        );

        this._signals.connect(
            global.workspaceManager,
            'active-workspace-changed',
            () => {
                const ws = global.workspaceManager.get_active_workspace();
                if (this._workspaceTilingLayout.has(ws)) return;

                const monitorScalingFactor = this._enableScaling
                    ? getMonitorScalingFactor(this._monitor.index)
                    : undefined;
                const layout: Layout =
                    GlobalState.get().getSelectedLayoutOfMonitor(
                        this._monitor.index,
                        ws.index()
                    );
                const innerGaps = buildMargin(Settings.get_inner_gaps());
                const outerGaps = buildMargin(Settings.get_outer_gaps());

                this._debug('created new tiling layout for active workspace');
                this._workspaceTilingLayout.set(
                    ws,
                    new TilingLayout(
                        layout,
                        innerGaps,
                        outerGaps,
                        this._workArea,
                        monitorScalingFactor
                    )
                );
            }
        );

        this._signals.connect(
            global.workspaceManager,
            'workspace-removed',
            _ => {
                const newMap: Map<Meta.Workspace, TilingLayout> = new Map();
                const n_workspaces = global.workspaceManager.get_n_workspaces();
                for (let i = 0; i < n_workspaces; i++) {
                    const ws =
                        global.workspaceManager.get_workspace_by_index(i);
                    if (!ws) continue;
                    const tl = this._workspaceTilingLayout.get(ws);
                    if (!tl) continue;

                    this._workspaceTilingLayout.delete(ws);
                    newMap.set(ws, tl);
                }

                [...this._workspaceTilingLayout.values()].forEach(tl =>
                    tl.destroy()
                );
                this._workspaceTilingLayout.clear();
                this._workspaceTilingLayout = newMap;
                this._debug('deleted workspace');
            }
        );

        this._signals.connect(
            global.display,
            'window-created',
            (_display: Meta.Display, window: Meta.Window) => {
                if (Settings.ENABLE_AUTO_TILING) this._autoTile(window, true);
            }
        );
        this._signals.connect(
            TilingShellWindowManager.get(),
            'unmaximized',
            (_, window: Meta.Window) => {
                if (Settings.ENABLE_AUTO_TILING) this._autoTile(window, false);
            }
        );

        // forget assigned tile when window is maximized
        this._signals.connect(
            TilingShellWindowManager.get(),
            'maximized',
            (_, window: Meta.Window) => {
                delete (window as ExtendedWindow).assignedTile;
            }
        );
    }

    public onUntileWindow(window: Meta.Window, force: boolean): void {
        const destination = (window as ExtendedWindow).originalSize;
        if (!destination) return;

        this._easeWindowRect(window, destination, false, force);

        (window as ExtendedWindow).assignedTile = undefined;
    }

    public onWindowResizeEnd(
        window: Meta.Window,
        otherWindows: Meta.Window[]
    ): void {
        if (
            !Settings.UPDATE_LAYOUT_ON_RESIZE ||
            !Settings.RESIZE_COMPLEMENTING_WINDOWS
        ) {
            return;
        }
        if (!window || window.get_monitor() !== this._monitor.index) return;

        const workspace = window.get_workspace();
        if (!workspace) return;
        const tilingLayout = this._workspaceTilingLayout.get(workspace);
        if (!tilingLayout) return;

        // filter to affected windows
        const affectedWindows = [window, ...otherWindows].filter(win => {
            if (!win) return false;
            if (
                win.get_monitor() !== this._monitor.index ||
                win.get_workspace()?.index() !== workspace.index()
            ) {
                return false;
            }
            if (!(win as ExtendedWindow).assignedTile) return false;
            if (
                win.minimized ||
                win.maximizedHorizontally ||
                win.maximizedVertically ||
                win.is_fullscreen()
            ) {
                return false;
            }
            return true;
        });
        if (affectedWindows.length === 0) {
            return;
        }

        // read the effective layout and copy its tiles
        const baseLayout = GlobalState.get().getSelectedLayoutOfMonitor(
            this._monitor.index,
            workspace.index()
        );

        // build a new layout by copying the base layout's tiles.
        // never modify the base layout
        const updatedTiles = baseLayout.tiles.map(
            tile => new Tile({ ...tile, groups: [...tile.groups] })
        );

        // get static layout gaps and tolerances once.
        const innerGaps = tilingLayout.innerGaps;
        const outerGaps = tilingLayout.outerGaps;
        const xTolerance = Math.max(2, outerGaps.left + outerGaps.right);
        const yTolerance = Math.max(2, outerGaps.top + outerGaps.bottom);

        const unionOfRects = (rects: Mtk.Rectangle[]): Mtk.Rectangle => {
            return rects.reduce(
                (unionRect, rect) => unionRect.union(rect),
                rects[0].copy()
            );
        };

        // find tile index via geometry, also for spanned tiles
        const findCoveredTileIndices = (
            tile: Tile
        ): { indices: number[]; unionRect: Mtk.Rectangle } | undefined => {
            const tileRect = TileUtils.apply_props(tile, this._workArea);
            const baseRects = baseLayout.tiles.map(baseTile =>
                TileUtils.apply_props(baseTile, this._workArea)
            );

            // check for exact matches first (not spanned tiles)
            for (const [tileIndex, baseRect] of baseRects.entries()) {
                if (
                    Math.abs(baseRect.x - tileRect.x) <= xTolerance &&
                    Math.abs(baseRect.y - tileRect.y) <= yTolerance &&
                    Math.abs(baseRect.width - tileRect.width) <= xTolerance &&
                    Math.abs(baseRect.height - tileRect.height) <= yTolerance
                ) {
                    return {
                        indices: [tileIndex],
                        unionRect: baseRects[tileIndex],
                    };
                }
            }

            // next check for spans: collect indices fully inside tileRect
            const spannedIndices: number[] = baseRects
                .map((baseRect, tileIndex) => {
                    if (
                        baseRect.x >= tileRect.x - xTolerance &&
                        baseRect.y >= tileRect.y - yTolerance &&
                        baseRect.x + baseRect.width <=
                            tileRect.x + tileRect.width + xTolerance &&
                        baseRect.y + baseRect.height <=
                            tileRect.y + tileRect.height + yTolerance
                    ) {
                        return tileIndex;
                    } else {
                        return -1;
                    }
                })
                .filter(x => x >= 0);
            if (spannedIndices.length < 2) return undefined;

            // compute union bounds (the outside edge of the span)
            const spannedRect = unionOfRects(
                spannedIndices.map(index => baseRects[index])
            );

            // verify that the spanned rectangle is close enough to the tile rect
            // given
            if (
                Math.abs(tileRect.x - spannedRect.x) <= xTolerance &&
                Math.abs(tileRect.y - spannedRect.y) <= yTolerance &&
                Math.abs(
                    tileRect.x +
                        tileRect.width -
                        (spannedRect.x + spannedRect.width)
                ) <= xTolerance &&
                Math.abs(
                    tileRect.y +
                        tileRect.height -
                        (spannedRect.y + spannedRect.height)
                ) <= yTolerance
            ) {
                return { indices: spannedIndices, unionRect: spannedRect };
            } else {
                return undefined;
            }
        };

        const scalingFactor = this._enableScaling
            ? getScalingFactorOf(tilingLayout)[1]
            : 1;
        const matchedTileRects = new Map<
            number,
            { oldRect: Mtk.Rectangle; newRect: Mtk.Rectangle }
        >();
        const changedTileIndices = new Set<number>();

        for (const win of affectedWindows) {
            // get the window's tile
            const assignedTile = (win as ExtendedWindow).assignedTile;
            if (!assignedTile) return; // we already have asserted that this win has a tile

            // find the base tile indices that match the assigned rectangle
            const covered = findCoveredTileIndices(assignedTile);
            if (!covered) return;
            const { indices: tileIndices, unionRect } = covered;
            if (tileIndices.some(index => matchedTileRects.has(index))) {
                // windows can claim the same tile(s), and should be resized together.
                // we don't want to re-build the new tile if it already exists
                continue;
            }
            const oldRects = tileIndices.map(index =>
                TileUtils.apply_props(baseLayout.tiles[index], this._workArea)
            );

            // check where the window is attached to the outside rectangle of the screen
            const frameRect = win.get_frame_rect();
            const outerFrameRect = buildRectangle({
                x: frameRect.x - outerGaps.left * scalingFactor,
                y: frameRect.y - outerGaps.top * scalingFactor,
                width:
                    frameRect.width +
                    (outerGaps.left + outerGaps.right) * scalingFactor,
                height:
                    frameRect.height +
                    (outerGaps.top + outerGaps.bottom) * scalingFactor,
            });

            const borderTolerance = 1;
            const isLeft =
                outerFrameRect.x <= this._workArea.x + borderTolerance;
            const isTop =
                outerFrameRect.y <= this._workArea.y + borderTolerance;
            const isRight =
                outerFrameRect.x + outerFrameRect.width >=
                this._workArea.x + this._workArea.width - borderTolerance;
            const isBottom =
                outerFrameRect.y + outerFrameRect.height >=
                this._workArea.y + this._workArea.height - borderTolerance;

            const topGap =
                (isTop ? outerGaps.top : innerGaps.top / 2) * scalingFactor;
            const rightGap =
                (isRight ? outerGaps.right : innerGaps.right / 2) *
                scalingFactor;
            const bottomGap =
                (isBottom ? outerGaps.bottom : innerGaps.bottom / 2) *
                scalingFactor;
            const leftGap =
                (isLeft ? outerGaps.left : innerGaps.left / 2) * scalingFactor;

            // clamp expandedRect to work area, so that when windows with minimum
            // widths are tiled in narrow tiles and resized the live layout
            // tile is still bounded by the work area + outer gap
            const expandedLeft = frameRect.x - leftGap;
            const expandedTop = frameRect.y - topGap;
            const expandedRight = frameRect.x + frameRect.width + rightGap;
            const expandedBottom = frameRect.y + frameRect.height + bottomGap;
            const clampedLeft = Math.max(expandedLeft, this._workArea.x);
            const clampedTop = Math.max(expandedTop, this._workArea.y);
            const clampedRight = Math.min(
                expandedRight,
                this._workArea.x + this._workArea.width
            );
            const clampedBottom = Math.min(
                expandedBottom,
                this._workArea.y + this._workArea.height
            );
            const expandedRect = buildRectangle({
                x: clampedLeft,
                y: clampedTop,
                width: clampedRight - clampedLeft,
                height: clampedBottom - clampedTop,
            });

            // build the new tile(s), get groups from base layout tile, and queue update
            for (let k = 0; k < tileIndices.length; k++) {
                const tileIndex = tileIndices[k];
                const oldRect = oldRects[k];

                // get new edges. used to make sure that single tiles still match
                // all edges to expandedRect and a resized spanning window only
                // moves the outer edges of its union.
                // TODO: should a resized span move its interior edges proportionally?
                const newLeft =
                    Math.abs(oldRect.x - unionRect.x) <= 1
                        ? expandedRect.x
                        : oldRect.x;
                const newTop =
                    Math.abs(oldRect.y - unionRect.y) <= 1
                        ? expandedRect.y
                        : oldRect.y;
                const oldRight = oldRect.x + oldRect.width;
                const newRight =
                    Math.abs(oldRight - (unionRect.x + unionRect.width)) <= 1
                        ? expandedRect.x + expandedRect.width
                        : oldRight;
                const oldBottom = oldRect.y + oldRect.height;
                const newBottom =
                    Math.abs(oldBottom - (unionRect.y + unionRect.height)) <= 1
                        ? expandedRect.y + expandedRect.height
                        : oldBottom;
                // don't allow 1px or smaller width new tile(s)
                if (newRight - newLeft <= 1 || newBottom - newTop <= 1) return;

                // build new tile from outside edges of spanned tiles
                const newTile = TileUtils.build_tile(
                    buildRectangle({
                        x: newLeft,
                        y: newTop,
                        width: newRight - newLeft,
                        height: newBottom - newTop,
                    }),
                    this._workArea
                );
                // reapply base tile groups
                newTile.groups = [...baseLayout.tiles[tileIndex].groups];
                const newRect = TileUtils.apply_props(newTile, this._workArea);
                // mark new tile/index as pending
                matchedTileRects.set(tileIndex, { oldRect, newRect });
                changedTileIndices.add(tileIndex);
                updatedTiles[tileIndex] = newTile;
            }
        }

        // gather all windows on this workspace+monitor that are tiled, and
        // save their tile indices for later. empty tiles should be reflowed,
        // but non-adjacent + non-orthogonal windows should not
        const protectedTileIndices = new Set<number>();
        for (const win of getWindows(workspace)) {
            if (win.get_monitor() !== this._monitor.index) continue;
            const extWin = win as ExtendedWindow;
            if (!extWin.assignedTile) continue;
            const covered = findCoveredTileIndices(extWin.assignedTile);
            if (!covered || !covered.indices) continue;
            const indices = covered.indices;
            // skip stacked windows if we already have them (they'll resize with
            // the resized window)
            if (indices.some(i => matchedTileRects.has(i))) continue;

            indices.forEach(i => protectedTileIndices.add(i));
        }

        // clamp overlaps between matched tiles caused by a neighbour hitting
        // its minimum size while the resized window kept growing
        const overlapTolerance = 1;
        const clampedIndices = new Set<number>();
        const matchedTileItems = [...matchedTileRects.entries()];

        const clampVertical = (
            leftIndex: number,
            leftRect: Mtk.Rectangle,
            rightIndex: number,
            rightRect: Mtk.Rectangle,
            oldBoundary: number
        ) => {
            const leftEdge = leftRect.x + leftRect.width;
            const rightEdge = rightRect.x;
            if (leftEdge <= rightEdge + overlapTolerance) return;

            if (
                Math.abs(leftEdge - oldBoundary) <=
                Math.abs(rightEdge - oldBoundary)
            ) {
                // left tile held its boundary: clamp right tile's left edge
                const right = rightRect.x + rightRect.width;
                rightRect.x = leftEdge;
                rightRect.width = right - leftEdge;
                clampedIndices.add(rightIndex);
            } else {
                // right tile held its boundary: clamp left tile's right edge
                leftRect.width = rightEdge - leftRect.x;
                clampedIndices.add(leftIndex);
            }
        };

        const clampHorizontal = (
            topIndex: number,
            topRect: Mtk.Rectangle,
            bottomIndex: number,
            bottomRect: Mtk.Rectangle,
            oldBoundary: number
        ) => {
            const topEdge = topRect.y + topRect.height;
            const bottomEdge = bottomRect.y;
            if (topEdge <= bottomEdge + overlapTolerance) return;

            if (
                Math.abs(topEdge - oldBoundary) <=
                Math.abs(bottomEdge - oldBoundary)
            ) {
                const bottom = bottomRect.y + bottomRect.height;
                bottomRect.y = topEdge;
                bottomRect.height = bottom - topEdge;
                clampedIndices.add(bottomIndex);
            } else {
                topRect.height = bottomEdge - topRect.y;
                clampedIndices.add(topIndex);
            }
        };

        for (let i = 0; i < matchedTileItems.length; i++) {
            for (let j = i + 1; j < matchedTileItems.length; j++) {
                const [indexA, rectsA] = matchedTileItems[i];
                const [indexB, rectsB] = matchedTileItems[j];
                const oldRectA = rectsA.oldRect;
                const oldRectB = rectsB.oldRect;
                const newRectA = rectsA.newRect;
                const newRectB = rectsB.newRect;

                const aRight = oldRectA.x + oldRectA.width;
                const bLeft = oldRectB.x;
                const bRight = oldRectB.x + oldRectB.width;
                const aBottom = oldRectA.y + oldRectA.height;
                const bTop = oldRectB.y;
                const bBottom = oldRectB.y + oldRectB.height;

                if (Math.abs(aRight - bLeft) <= overlapTolerance) {
                    clampVertical(indexA, newRectA, indexB, newRectB, aRight);
                } else if (Math.abs(bRight - oldRectA.x) <= overlapTolerance) {
                    clampVertical(indexB, newRectB, indexA, newRectA, bRight);
                } else if (Math.abs(aBottom - bTop) <= overlapTolerance) {
                    clampHorizontal(
                        indexA,
                        newRectA,
                        indexB,
                        newRectB,
                        aBottom
                    );
                } else if (Math.abs(bBottom - oldRectA.y) <= overlapTolerance) {
                    clampHorizontal(
                        indexB,
                        newRectB,
                        indexA,
                        newRectA,
                        bBottom
                    );
                }
            }
        }

        for (const index of clampedIndices) {
            const matched = matchedTileRects.get(index);
            if (!matched) continue;
            const rect = matched.newRect;
            if (
                rect.width <= overlapTolerance ||
                rect.height <= overlapTolerance
            ) {
                // clamping produced an invalid tile, don't update anything
                return;
            }

            const clampedTile = TileUtils.build_tile(
                buildRectangle({
                    x: rect.x,
                    y: rect.y,
                    width: rect.width,
                    height: rect.height,
                }),
                this._workArea
            );
            clampedTile.groups = [...baseLayout.tiles[index].groups];
            updatedTiles[index] = clampedTile;
            changedTileIndices.add(index);
            matched.newRect = TileUtils.apply_props(
                clampedTile,
                this._workArea
            );
        }

        if (
            !this._reflowUnmatchedTiles(
                baseLayout,
                updatedTiles,
                matchedTileRects,
                changedTileIndices,
                protectedTileIndices
            )
        ) {
            // reflow failed, don't update anything
            return;
        }

        // sync all windows on this workspace + monitor
        for (const win of getWindows(workspace)) {
            if (win.get_monitor() !== this._monitor.index) continue;
            const extWin = win as ExtendedWindow;
            if (!extWin.assignedTile) continue;

            const covered = findCoveredTileIndices(extWin.assignedTile);
            if (!covered) continue;
            const { indices: tileIndices } = covered;
            if (!tileIndices.some(index => changedTileIndices.has(index)))
                continue;
            // unmatched occupied tiles should not be assigned a new tile,
            // ie match the occupying window
            if (tileIndices.some(index => protectedTileIndices.has(index)))
                continue;

            if (tileIndices.length === 1) {
                extWin.assignedTile = new Tile({
                    ...updatedTiles[tileIndices[0]],
                    groups: [...updatedTiles[tileIndices[0]].groups],
                });
            } else {
                // in the span case, we need to build a new union tile before
                // assigning it
                const unionTile = TileUtils.build_tile(
                    unionOfRects(
                        tileIndices.map(index =>
                            TileUtils.apply_props(
                                updatedTiles[index],
                                this._workArea
                            )
                        )
                    ),
                    this._workArea
                );
                unionTile.groups = [...extWin.assignedTile.groups];
                extWin.assignedTile = new Tile({
                    ...unionTile,
                    groups: [...unionTile.groups],
                });
            }
        }

        // make the new live layout and save it
        const newLayout = new Layout(updatedTiles, baseLayout.id);
        GlobalState.get().setLiveLayout(
            this._monitor.index,
            workspace,
            newLayout
        );
    }

    private _reflowUnmatchedTiles(
        baseLayout: Layout,
        updatedTiles: Tile[],
        matchedTileRects: Map<
            number,
            { oldRect: Mtk.Rectangle; newRect: Mtk.Rectangle }
        >,
        changedTileIndices: Set<number>,
        protectedTileIndices: Set<number>
    ): boolean {
        // false means the reflow would create an invalid tile
        const tolerance = 1;
        // edge tuple order: left, top, right, bottom
        const LEFT = 0;
        const TOP = 1;
        const RIGHT = 2;
        const BOTTOM = 3;
        const edgesOf = (
            rect: Mtk.Rectangle
        ): [number, number, number, number] => [
            rect.x,
            rect.y,
            rect.x + rect.width,
            rect.y + rect.height,
        ];
        const edgesEqual = (a: number, b: number) =>
            Math.abs(a - b) <= tolerance;

        // capture every base tile's pixel-space edges once so comparisons
        // throughout the reflow use the same rounded geometry
        const baseEdges = baseLayout.tiles.map(tile =>
            edgesOf(TileUtils.apply_props(tile, this._workArea))
        );
        // reflowed edges is a copied, mutable baseEdges
        const reflowedEdges = baseEdges.map(
            edges => [...edges] as [number, number, number, number]
        );

        type TileMove = {
            oldCoord: number;
            newCoord: number;
            start: number;
            end: number;
        };
        const verticalMoves: TileMove[] = [];
        const horizontalMoves: TileMove[] = [];
        const addMove = (
            moves: TileMove[],
            oldCoord: number,
            newCoord: number,
            start: number,
            end: number
        ) => {
            const existingMove = moves.find(
                move =>
                    edgesEqual(move.oldCoord, oldCoord) &&
                    edgesEqual(move.newCoord, newCoord) &&
                    start <= move.end + tolerance &&
                    move.start <= end + tolerance
            );
            if (existingMove) {
                existingMove.start = Math.min(existingMove.start, start);
                existingMove.end = Math.max(existingMove.end, end);
            } else {
                moves.push({ oldCoord, newCoord, start, end });
            }
        };

        // derive boundary moves from the tiles whose windows were resized
        matchedTileRects.forEach(({ oldRect, newRect }) => {
            const [oldLeft, oldTop, oldRight, oldBottom] = edgesOf(oldRect);
            const [newLeft, newTop, newRight, newBottom] = edgesOf(newRect);

            if (!edgesEqual(oldLeft, newLeft)) {
                // left edge moved
                addMove(verticalMoves, oldLeft, newLeft, oldTop, oldBottom);
            }
            if (!edgesEqual(oldRight, newRight)) {
                // right edge moved
                addMove(verticalMoves, oldRight, newRight, oldTop, oldBottom);
            }
            if (!edgesEqual(oldTop, newTop)) {
                // top edge moved
                addMove(horizontalMoves, oldTop, newTop, oldLeft, oldRight);
            }
            if (!edgesEqual(oldBottom, newBottom)) {
                // bottom edge moved
                addMove(
                    horizontalMoves,
                    oldBottom,
                    newBottom,
                    oldLeft,
                    oldRight
                );
            }
        });

        // loop through vertical and horizontal moves until reflow complete
        let changed = true;
        while (changed) {
            changed = false;
            for (const move of verticalMoves) {
                for (let i = 0; i < baseLayout.tiles.length; i++) {
                    if (matchedTileRects.has(i)) continue;
                    if (protectedTileIndices.has(i)) continue;

                    const side = [LEFT, RIGHT].find(
                        s =>
                            edgesEqual(reflowedEdges[i][s], move.oldCoord) &&
                            edgesEqual(baseEdges[i][s], move.oldCoord)
                    );
                    if (side === undefined) continue;
                    const candidateStart = baseEdges[i][TOP];
                    const candidateEnd = baseEdges[i][BOTTOM];
                    if (
                        candidateStart > move.end + tolerance ||
                        move.start > candidateEnd + tolerance
                    )
                        // skip non-overlapping perpendicular spans
                        continue;
                    // skip a vertical move if a protected tile has left or right
                    // edge in common with the candidate
                    let protectedTileExists = false;
                    for (const j of protectedTileIndices) {
                        const jLeft = baseEdges[j][LEFT];
                        const jRight = baseEdges[j][RIGHT];
                        const maxStart = Math.max(
                            candidateStart,
                            baseEdges[j][TOP]
                        );
                        const minEnd = Math.min(
                            candidateEnd,
                            baseEdges[j][BOTTOM]
                        );
                        if (
                            (edgesEqual(jLeft, move.oldCoord) ||
                                edgesEqual(jRight, move.oldCoord)) &&
                            minEnd - maxStart > tolerance
                        ) {
                            protectedTileExists = true;
                            break;
                        }
                    }
                    if (protectedTileExists) continue;

                    // if the candidate passes all the above tests, apply the
                    // moved edge as a reflow,
                    reflowedEdges[i][side] = move.newCoord;
                    move.start = Math.min(candidateStart, move.start);
                    move.end = Math.max(candidateEnd, move.end);
                    changed = true;
                }
            }

            for (const move of horizontalMoves) {
                for (let i = 0; i < baseLayout.tiles.length; i++) {
                    if (matchedTileRects.has(i)) continue;
                    if (protectedTileIndices.has(i)) continue;

                    const side = [TOP, BOTTOM].find(
                        s =>
                            edgesEqual(reflowedEdges[i][s], move.oldCoord) &&
                            edgesEqual(baseEdges[i][s], move.oldCoord)
                    );
                    if (side === undefined) continue;
                    const candidateStart = baseEdges[i][LEFT];
                    const candidateEnd = baseEdges[i][RIGHT];
                    if (
                        candidateStart > move.end + tolerance ||
                        move.start > candidateEnd + tolerance
                    )
                        // skip non-overlapping perpendicular spans
                        continue;
                    // skip a horizontal move if a protected tile has top or bottom
                    // edge in common with the candidate
                    let protectedTileExists = false;
                    for (const j of protectedTileIndices) {
                        const jTop = baseEdges[j][TOP];
                        const jBottom = baseEdges[j][BOTTOM];
                        const maxStart = Math.max(
                            candidateStart,
                            baseEdges[j][LEFT]
                        );
                        const minEnd = Math.min(
                            candidateEnd,
                            baseEdges[j][RIGHT]
                        );
                        if (
                            (edgesEqual(jTop, move.oldCoord) ||
                                edgesEqual(jBottom, move.oldCoord)) &&
                            minEnd - maxStart > tolerance
                        ) {
                            protectedTileExists = true;
                            break;
                        }
                    }
                    if (protectedTileExists) continue;

                    // if the candidate passes all the above tests, apply the
                    // moved edge as a reflow,
                    reflowedEdges[i][side] = move.newCoord;
                    move.start = Math.min(candidateStart, move.start);
                    move.end = Math.max(candidateEnd, move.end);
                    changed = true;
                }
            }
        }

        // apply boundary moves to tiles without a matched or protected window
        // so the whole layout stays a valid partition without gaps or overlap
        for (let i = 0; i < baseLayout.tiles.length; i++) {
            if (matchedTileRects.has(i)) continue;
            if (protectedTileIndices.has(i)) continue;

            // no new tile if no edges changed
            if (
                [LEFT, TOP, RIGHT, BOTTOM].every(s =>
                    edgesEqual(reflowedEdges[i][s], baseEdges[i][s])
                )
            )
                continue;
            const [left, top, right, bottom] = reflowedEdges[i];
            if (right - left <= tolerance || bottom - top <= tolerance)
                return false;

            const reflowedTile = TileUtils.build_tile(
                buildRectangle({
                    x: left,
                    y: top,
                    width: right - left,
                    height: bottom - top,
                }),
                this._workArea
            );
            reflowedTile.groups = [...baseLayout.tiles[i].groups];
            changedTileIndices.add(i);
            updatedTiles[i] = reflowedTile;
        }

        // validation section
        const finalEdges = updatedTiles.map(tile =>
            edgesOf(TileUtils.apply_props(tile, this._workArea))
        );
        // 1 - verify that protected tiles didn't change
        for (const i of protectedTileIndices) {
            if (
                !finalEdges[i].every((edge, s) =>
                    edgesEqual(edge, baseEdges[i][s])
                )
            ) {
                // at least one edge of a protected tile changed, abort
                return false;
            }
        }
        // 2 - make sure every updated tile is within the work area
        const workAreaRight = this._workArea.x + this._workArea.width;
        const workAreaBottom = this._workArea.y + this._workArea.height;
        for (const finalEdge of finalEdges) {
            if (!(
                finalEdge[LEFT] >= this._workArea.x - tolerance &&
                finalEdge[TOP] >= this._workArea.y - tolerance &&
                finalEdge[RIGHT] <= workAreaRight + tolerance &&
                finalEdge[BOTTOM] <= workAreaBottom + tolerance
            )) {
                return false;
            }
            // don't allow negative width tiles
            if (
                finalEdge[RIGHT] - finalEdge[LEFT] <= tolerance ||
                finalEdge[BOTTOM] - finalEdge[TOP] <= tolerance
            ) {
                return false;
            }
        }
        // 3 - verify no tiles overlap
        for (let i = 0; i < finalEdges.length; i++) {
            for (let j = i + 1; j < finalEdges.length; j++) {
                const a = finalEdges[i];
                const b = finalEdges[j];
                const overlapWidth =
                    Math.min(a[RIGHT], b[RIGHT]) - Math.max(a[LEFT], b[LEFT]);
                const overlapHeight =
                    Math.min(a[BOTTOM], b[BOTTOM]) - Math.max(a[TOP], b[TOP]);
                if (overlapWidth > tolerance && overlapHeight > tolerance)
                    return false;
            }
        }

        return true;
    }

    public onKeyboardMoveWindow(
        window: Meta.Window,
        direction: KeyBindingsDirection,
        force: boolean,
        spanFlag: boolean,
        clamp: boolean
    ): boolean {
        let destination: { rect: Mtk.Rectangle; tile: Tile } | undefined;
        const isMaximized =
            window.maximizedHorizontally || window.maximizedVertically;
        if (spanFlag && isMaximized) return false;

        const currentWs = window.get_workspace();
        const tilingLayout = this._workspaceTilingLayout.get(currentWs);
        if (!tilingLayout) return false;
        const windowRectCopy = window.get_frame_rect().copy();
        const extWin = window as ExtendedWindow;

        if (isMaximized) {
            switch (direction) {
                case KeyBindingsDirection.NODIRECTION:
                case KeyBindingsDirection.LEFT:
                case KeyBindingsDirection.RIGHT:
                    break;
                case KeyBindingsDirection.DOWN:
                    unmaximizeWindow(window);
                    return true;
                case KeyBindingsDirection.UP:
                    return false;
            }
        }

        // maximize the window using keybindings
        if (
            direction === KeyBindingsDirection.UP &&
            extWin.assignedTile &&
            extWin.assignedTile?.y === 0
        ) {
            maximizeWindow(window);
            return true;
        }

        // find the nearest tile
        // direction is NODIRECTION -> move to the center of the screen
        if (direction === KeyBindingsDirection.NODIRECTION) {
            const rect = buildRectangle({
                x:
                    this._workArea.x +
                    this._workArea.width / 2 -
                    windowRectCopy.width / 2,
                y:
                    this._workArea.y +
                    this._workArea.height / 2 -
                    windowRectCopy.height / 2,
                width: windowRectCopy.width,
                height: windowRectCopy.height,
            });
            destination = {
                rect,
                tile: TileUtils.build_tile(rect, this._workArea),
            };
        } else if (window.get_monitor() === this._monitor.index) {
            const enlargeFactor = Math.max(
                64, // if the gaps are all 0 we choose 64 instead
                tilingLayout.innerGaps.right,
                tilingLayout.innerGaps.left,
                tilingLayout.innerGaps.top,
                tilingLayout.innerGaps.bottom
            );
            destination = tilingLayout.findNearestTileDirection(
                windowRectCopy,
                direction,
                clamp,
                enlargeFactor
            );
        } else {
            destination = tilingLayout.findNearestTile(windowRectCopy);
        }

        // if the window is already on the desired tile
        if (
            window.get_monitor() === this._monitor.index &&
            destination &&
            !window.maximizedHorizontally &&
            !window.maximizedVertically &&
            (window as ExtendedWindow).assignedTile &&
            (window as ExtendedWindow).assignedTile?.x === destination.tile.x &&
            (window as ExtendedWindow).assignedTile?.y === destination.tile.y &&
            (window as ExtendedWindow).assignedTile?.width ===
                destination.tile.width &&
            (window as ExtendedWindow).assignedTile?.height ===
                destination.tile.height
        )
            return true;

        // there isn't a tile near the window
        if (!destination) {
            if (spanFlag) return false;

            // handle maximize of window
            if (
                direction === KeyBindingsDirection.UP &&
                window.can_maximize()
            ) {
                maximizeWindow(window);
                return true;
            }
            return false;
        }

        if (!(window as ExtendedWindow).assignedTile && !isMaximized)
            (window as ExtendedWindow).originalSize = windowRectCopy;

        if (spanFlag) {
            destination.rect = destination.rect.union(windowRectCopy);
            destination.tile = TileUtils.build_tile(
                destination.rect,
                this._workArea
            );
        }

        if (isMaximized) unmaximizeWindow(window);

        this._easeWindowRect(window, destination.rect, false, force);

        if (direction !== KeyBindingsDirection.NODIRECTION) {
            // ensure the assigned tile is a COPY
            (window as ExtendedWindow).assignedTile = new Tile({
                ...destination.tile,
            });
        }
        return true;
    }

    /**
     * Destroys the tiling manager and cleans up resources.
     */
    public destroy() {
        if (this._movingWindowTimerId) {
            GLib.Source.remove(this._movingWindowTimerId);
            this._movingWindowTimerId = null;
        }
        this._signals.disconnect();
        this._isGrabbingWindow = false;
        this._removeRmbFilterIfInstalled();
        this._snapAssistingInfo.update(undefined);
        this._edgeTilingManager.abortEdgeTiling();
        this._workspaceTilingLayout.forEach(tl => tl.destroy());
        this._workspaceTilingLayout.clear();
        this._snapAssist.destroy();
        this._selectedTilesPreview.destroy();
        this._tilingSuggestionsLayout.destroy();
    }

    public set workArea(newWorkArea: Mtk.Rectangle) {
        if (newWorkArea.equal(this._workArea)) return;

        this._workArea = newWorkArea;
        this._debug(
            `new work area for monitor ${this._monitor.index}: ${newWorkArea.x} ${newWorkArea.y} ${newWorkArea.width}x${newWorkArea.height}`
        );

        // notify the tiling layout that the workarea changed and trigger a new relayout
        // so we will have the layout already computed to be shown quickly when needed
        this._workspaceTilingLayout.forEach(tl =>
            tl.relayout({ containerRect: this._workArea })
        );
        this._snapAssist.workArea = this._workArea;
        this._edgeTilingManager.workarea = this._workArea;
    }

    private _onWindowGrabBegin(window: Meta.Window, grabOp: number) {
        if (this._isGrabbingWindow) return;

        TouchPointer.get().updateWindowPosition(window.get_frame_rect());
        this._signals.connect(
            global.stage,
            'touch-event',
            (_source, event: Clutter.Event) => {
                const [x, y] = event.get_coords();
                TouchPointer.get().onTouchEvent(x, y);
            }
        );
        // Add Wacom tablet support, listen to tablet events
        this._signals.connect(
            global.stage,
            'captured-event',
            (_source, event: Clutter.Event) => {
                const device = event.get_source_device();
                if (!device) return;

                const deviceType = device.get_device_type();

                // Check for tablet device types
                if (
                    deviceType === Clutter.InputDeviceType.TABLET_DEVICE ||
                    deviceType === Clutter.InputDeviceType.PEN_DEVICE
                ) {
                    const eventType = event.type();
                    // Capture motion events from tablet
                    if (eventType === Clutter.EventType.MOTION) {
                        const [x, y] = event.get_coords();
                        TouchPointer.get().onTouchEvent(x, y);
                        // Move the actual mouse cursor to match tablet position
                        getDefaultSeat().warp_pointer(x, y);
                    }
                }
            }
        );

        // workaround for gnome-shell bug https://gitlab.gnome.org/GNOME/gnome-shell/-/issues/2857
        if (
            Settings.ENABLE_BLUR_SNAP_ASSISTANT ||
            Settings.ENABLE_BLUR_SELECTED_TILEPREVIEW
        ) {
            this._signals.connect(window, 'position-changed', () => {
                if (Settings.ENABLE_BLUR_SELECTED_TILEPREVIEW) {
                    this._selectedTilesPreview
                        .get_effect('blur')
                        ?.queue_repaint();
                }
                if (Settings.ENABLE_BLUR_SNAP_ASSISTANT) {
                    this._snapAssist
                        .get_first_child()
                        ?.get_effect('blur')
                        ?.queue_repaint();
                }
            });
        }

        this._isGrabbingWindow = true;
        this._installRmbFilterIfNeeded();
        this._movingWindowTimerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT_IDLE,
            this._movingWindowTimerDuration,
            this._onMovingWindow.bind(this, window, grabOp)
        );

        this._onMovingWindow(window, grabOp);
    }

    private _anyActivationKeyIsRmb(): boolean {
        return (
            Settings.TILING_SYSTEM_ACTIVATION_KEY ===
                ActivationKey.RIGHT_BUTTON ||
            Settings.TILING_SYSTEM_DEACTIVATION_KEY ===
                ActivationKey.RIGHT_BUTTON ||
            Settings.SPAN_MULTIPLE_TILES_ACTIVATION_KEY ===
                ActivationKey.RIGHT_BUTTON
        );
    }

    private _rmbEventFilter(
        event: Clutter.Event,
        _actor: Clutter.Actor
    ): boolean {
        // Fast path: only act on button press/release.
        const t = event.type();
        if (
            t !== Clutter.EventType.BUTTON_PRESS &&
            t !== Clutter.EventType.BUTTON_RELEASE
        ) {
            return Clutter.EVENT_PROPAGATE;
        }
        // Swallow RMB press/release so Mutter's MOVING grab doesn't see them.
        // CLUTTER_BUTTON_SECONDARY === 3.
        if (event.get_button() === Clutter.BUTTON_SECONDARY) {
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    private _installRmbFilterIfNeeded(): void {
        if (this._rmbFilterInstalled) return;
        if (!this._anyActivationKeyIsRmb()) return;
        // `Clutter.event_add_filter` / `event_remove_filter` are not always
        // present in @girs/clutter type stubs. Cast to `any` to access them
        // and runtime-check for availability below.
        const addFilter = (Clutter as any).event_add_filter;
        if (typeof addFilter !== 'function') {
            console.error(
                'tilingshell: Clutter.event_add_filter unavailable; ' +
                    'RIGHT_BUTTON activation key will not work on this version.'
            );
            return;
        }
        try {
            this._rmbFilterId = addFilter(
                global.stage,
                this._rmbEventFilter.bind(this)
            );
            this._rmbFilterInstalled = this._rmbFilterId !== 0;
            if (!this._rmbFilterInstalled) {
                console.error(
                    'tilingshell: Clutter.event_add_filter returned 0; ' +
                        'RIGHT_BUTTON activation key will not work this drag.'
                );
            }
        } catch (e) {
            console.error('tilingshell: failed to install RMB filter: ' + e);
            this._rmbFilterInstalled = false;
            this._rmbFilterId = 0;
        }
    }

    private _removeRmbFilterIfInstalled(): void {
        if (!this._rmbFilterInstalled || this._rmbFilterId === 0) return;
        const removeFilter = (Clutter as any).event_remove_filter;
        if (typeof removeFilter !== 'function') {
            // Defensive: should not happen if install succeeded.
            this._rmbFilterInstalled = false;
            this._rmbFilterId = 0;
            return;
        }
        try {
            removeFilter(this._rmbFilterId);
        } catch (e) {
            console.error('tilingshell: failed to remove RMB filter: ' + e);
        }
        this._rmbFilterInstalled = false;
        this._rmbFilterId = 0;
    }

    private _activationKeyStatus(
        modifier: number,
        key: ActivationKey
    ): boolean {
        if (key === ActivationKey.NONE) return true;

        let mask = Clutter.ModifierType.CONTROL_MASK;
        switch (key) {
            case ActivationKey.CTRL:
                mask = Clutter.ModifierType.CONTROL_MASK;
                break;
            case ActivationKey.ALT:
                mask = Clutter.ModifierType.MOD1_MASK;
                break;
            case ActivationKey.SUPER:
                // global.get_pointer() returns MOD4_MASK for the Super key,
                // not SUPER_MASK (which has a different bit position).
                mask = Clutter.ModifierType.MOD4_MASK;
                break;
            case ActivationKey.RIGHT_BUTTON:
                // Clutter's native backend maps clutter_button=3 (RMB) to
                // BUTTON2_MASK (see mutter src/backends/native/meta-seat-impl.c
                // maskmap). BUTTON3_MASK is the middle button — do not use it.
                mask = Clutter.ModifierType.BUTTON2_MASK;
                break;
        }
        return (modifier & mask) !== 0;
    }

    private _onMovingWindow(window: Meta.Window, grabOp: number) {
        // if the window is no longer grabbed, disable handler
        if (!this._isGrabbingWindow) {
            this._movingWindowTimerId = null;
            return GLib.SOURCE_REMOVE;
        }

        const currentWs = window.get_workspace();
        const tilingLayout = this._workspaceTilingLayout.get(currentWs);
        if (!tilingLayout) return GLib.SOURCE_REMOVE;

        this._edgeTilingManager.workspaceIndex = currentWs.index();

        // if the window was moved into another monitor and it is still grabbed
        if (
            !window.allows_resize() ||
            !window.allows_move() ||
            !this._isPointerInsideThisMonitor(window)
        ) {
            tilingLayout.close();
            this._selectedTilesPreview.close(true);
            this._snapAssist.close(true);
            this._snapAssistingInfo.update(undefined);
            this._edgeTilingManager.abortEdgeTiling();

            return GLib.SOURCE_CONTINUE;
        }

        const [x, y, modifier] = TouchPointer.get().isTouchDeviceActive()
            ? TouchPointer.get().get_pointer(window)
            : global.get_pointer();
        const extWin = window as ExtendedWindow;
        extWin.assignedTile = undefined;
        const currPointerPos = { x, y };
        if (this._grabStartPosition === null)
            this._grabStartPosition = { x, y };

        // if there is "originalSize" attached, it means the window were tiled and
        // it is the first time the window is moved. If that's the case, change
        // window's size to the size it had before it were tiled (the originalSize)
        if (
            extWin.originalSize &&
            squaredEuclideanDistance(currPointerPos, this._grabStartPosition) >
                MINIMUM_DISTANCE_TO_RESTORE_ORIGINAL_SIZE
        ) {
            if (Settings.RESTORE_WINDOW_ORIGINAL_SIZE) {
                const windowRect = window.get_frame_rect();
                const offsetX = (x - windowRect.x) / windowRect.width;
                const offsetY = (y - windowRect.y) / windowRect.height;

                const newSize = buildRectangle({
                    x: x - extWin.originalSize.width * offsetX,
                    y: y - extWin.originalSize.height * offsetY,
                    width: extWin.originalSize.width,
                    height: extWin.originalSize.height,
                });

                // restart grab for GNOME 42
                const restartGrab =
                    // @ts-expect-error "grab is available on GNOME 42"
                    global.display.end_grab_op && global.display.begin_grab_op;
                if (restartGrab) {
                    // @ts-expect-error "grab is available on GNOME 42"
                    global.display.end_grab_op(global.get_current_time());
                }
                // if we restarted the grab, we need to force window movement and to
                // perform user operation
                this._easeWindowRect(window, newSize, restartGrab, restartGrab);
                TouchPointer.get().updateWindowPosition(newSize);

                if (restartGrab) {
                    // must be done now, before begin_grab_op, because begin_grab_op will trigger
                    // _onMovingWindow again, so we will go into infinite loop on restoring the window size
                    extWin.originalSize = undefined;
                    // @ts-expect-error "grab is available on GNOME 42"
                    global.display.begin_grab_op(
                        window,
                        grabOp,
                        true, // pointer already grabbed
                        true, // frame action
                        -1, // Button
                        modifier,
                        global.get_current_time(),
                        x,
                        y
                    );
                }
            }
            extWin.originalSize = undefined;
            this._grabStartPosition = null;
        }

        const isSpanMultiTilesActivated = this._activationKeyStatus(
            modifier,
            Settings.SPAN_MULTIPLE_TILES_ACTIVATION_KEY
        );
        const isTilingSystemActivated = this._activationKeyStatus(
            modifier,
            Settings.TILING_SYSTEM_ACTIVATION_KEY
        );
        const deactivationKey = Settings.TILING_SYSTEM_DEACTIVATION_KEY;
        const isTilingSystemDeactivated =
            deactivationKey === ActivationKey.NONE
                ? false
                : this._activationKeyStatus(modifier, deactivationKey);
        const allowSpanMultipleTiles =
            Settings.SPAN_MULTIPLE_TILES && isSpanMultiTilesActivated;
        const showTilingSystem =
            Settings.TILING_SYSTEM &&
            isTilingSystemActivated &&
            !isTilingSystemDeactivated;
        // ensure we handle window movement only when needed
        // if the snap assistant activation key status is not changed and the mouse is on the same position as before
        // and the tiling system activation key status is not changed, we have nothing to do
        const changedSpanMultipleTiles =
            Settings.SPAN_MULTIPLE_TILES &&
            isSpanMultiTilesActivated !== this._wasSpanMultipleTilesActivated;
        const changedShowTilingSystem =
            Settings.TILING_SYSTEM &&
            isTilingSystemActivated !== this._wasTilingSystemActivated;
        if (
            !changedSpanMultipleTiles &&
            !changedShowTilingSystem &&
            currPointerPos.x === this._lastCursorPos?.x &&
            currPointerPos.y === this._lastCursorPos?.y
        )
            return GLib.SOURCE_CONTINUE;

        this._lastCursorPos = currPointerPos;
        this._wasTilingSystemActivated = isTilingSystemActivated;
        this._wasSpanMultipleTilesActivated = isSpanMultiTilesActivated;

        // layout must not be shown if it was disabled or if it is enabled but tiling system activation key is not pressed
        // then close it and open snap assist (if enabled)
        if (!showTilingSystem) {
            if (tilingLayout.showing) {
                tilingLayout.close();
                this._selectedTilesPreview.close(true);
            }

            if (
                Settings.ACTIVE_SCREEN_EDGES &&
                !this._snapAssistingInfo.isSnapAssisting &&
                this._edgeTilingManager.canActivateEdgeTiling(currPointerPos)
            ) {
                const { changed, rect } =
                    this._edgeTilingManager.startEdgeTiling(currPointerPos);
                if (changed)
                    this._showEdgeTiling(window, rect, x, y, tilingLayout);
                this._snapAssist.close(true);
            } else {
                if (this._edgeTilingManager.isPerformingEdgeTiling()) {
                    this._selectedTilesPreview.close(true);
                    this._edgeTilingManager.abortEdgeTiling();
                }

                if (Settings.SNAP_ASSIST) {
                    this._snapAssist.onMovingWindow(
                        window,
                        currPointerPos,
                        true
                    );
                }
            }

            return GLib.SOURCE_CONTINUE;
        }

        // we know that the layout must be shown, snap assistant must be closed
        if (!tilingLayout.showing) {
            // this._debug("open layout below grabbed window");
            tilingLayout.openAbove(window);
            this._snapAssist.close(true);
            // close selection tile if we were performing edge-tiling
            if (this._edgeTilingManager.isPerformingEdgeTiling()) {
                this._selectedTilesPreview.close(true);
                this._edgeTilingManager.abortEdgeTiling();
            }
        }
        // if it was snap assisting then close the selection tile preview. We may reopen it if that's the case
        if (this._snapAssistingInfo.isSnapAssisting) {
            this._selectedTilesPreview.close(true);
            this._snapAssistingInfo.update(undefined);
        }

        // if the pointer is inside the current selection and ALT key status is not changed, then there is nothing to do
        if (
            !changedSpanMultipleTiles &&
            isPointInsideRect(currPointerPos, this._selectedTilesPreview.rect)
        )
            return GLib.SOURCE_CONTINUE;

        let selectionRect = tilingLayout.getTileBelow(
            currPointerPos,
            changedSpanMultipleTiles && !allowSpanMultipleTiles
        );
        if (!selectionRect) return GLib.SOURCE_CONTINUE;

        selectionRect = selectionRect.copy();
        if (allowSpanMultipleTiles && this._selectedTilesPreview.showing) {
            selectionRect = selectionRect.union(
                this._selectedTilesPreview.rect
            );
        }
        tilingLayout.hoverTilesInRect(selectionRect, !allowSpanMultipleTiles);

        this.openSelectionTilePreview(selectionRect, true, true, window);

        return GLib.SOURCE_CONTINUE;
    }

    private _onWindowGrabEnd(window: Meta.Window) {
        this._isGrabbingWindow = false;
        this._removeRmbFilterIfInstalled();
        this._grabStartPosition = null;

        this._signals.disconnect(window);
        TouchPointer.get().reset();

        const currentWs = window.get_workspace();
        const tilingLayout = this._workspaceTilingLayout.get(currentWs);
        if (tilingLayout) tilingLayout.close();
        const desiredWindowRect = buildRectangle({
            x: this._selectedTilesPreview.innerX,
            y: this._selectedTilesPreview.innerY,
            width: this._selectedTilesPreview.innerWidth,
            height: this._selectedTilesPreview.innerHeight,
        });
        const selectedTilesRect = this._selectedTilesPreview.rect.copy();
        this._selectedTilesPreview.close(true);
        this._snapAssist.close(true);
        this._lastCursorPos = null;

        const isTilingSystemActivated = this._activationKeyStatus(
            global.get_pointer()[2],
            Settings.TILING_SYSTEM_ACTIVATION_KEY
        );
        if (
            !isTilingSystemActivated &&
            !this._snapAssistingInfo.isSnapAssisting &&
            !this._edgeTilingManager.isPerformingEdgeTiling()
        )
            return;

        const wasSnapAssistingLayout = this._snapAssistingInfo.isSnapAssisting
            ? GlobalState.get().layouts.find(
                  lay => lay.id === this._snapAssistingInfo.layoutId
              )
            : undefined;

        // disable snap assistance
        this._snapAssistingInfo.update(undefined);

        if (
            this._edgeTilingManager.isPerformingEdgeTiling() &&
            this._edgeTilingManager.needMaximize() &&
            window.can_maximize()
        )
            maximizeWindow(window);

        // disable edge-tiling
        const wasEdgeTiling = this._edgeTilingManager.isPerformingEdgeTiling();
        this._edgeTilingManager.abortEdgeTiling();

        const canShowTilingSuggestions =
            (wasSnapAssistingLayout &&
                Settings.ENABLE_SNAP_ASSISTANT_WINDOWS_SUGGESTIONS) ||
            (wasEdgeTiling &&
                Settings.ENABLE_SCREEN_EDGES_WINDOWS_SUGGESTIONS) ||
            (isTilingSystemActivated &&
                Settings.ENABLE_TILING_SYSTEM_WINDOWS_SUGGESTIONS);

        // abort if the pointer is moving on another monitor: the user moved
        // the window to another monitor not handled by this tiling manager
        if (!this._isPointerInsideThisMonitor(window)) return;

        // abort if there is an invalid selection
        if (desiredWindowRect.width <= 0 || desiredWindowRect.height <= 0)
            return;

        if (window.maximizedHorizontally || window.maximizedVertically) return;

        (window as ExtendedWindow).originalSize = window
            .get_frame_rect()
            .copy();
        (window as ExtendedWindow).assignedTile = new Tile({
            ...TileUtils.build_tile(selectedTilesRect, this._workArea),
        });
        this._easeWindowRect(window, desiredWindowRect);

        // Sync the desktop layout to match the snap-assisted layout if enabled
        if (wasSnapAssistingLayout && Settings.SNAP_ASSIST_SYNC_LAYOUT) {
            GlobalState.get().setSelectedLayoutOfMonitor(
                wasSnapAssistingLayout.id,
                this._monitor.index
            );
        }

        if (!tilingLayout || !canShowTilingSuggestions) return;

        // retrieve the current layout for the monitor and workspace
        // were the window was tiled
        const layout = wasEdgeTiling
            ? Settings.EDGE_TILING_MODE === EdgeTilingMode.DEFAULT
                ? new Layout(
                      [
                          new Tile({
                              x: 0,
                              y: 0,
                              height: 0.5,
                              width: 0.5,
                              groups: [],
                          }),
                          new Tile({
                              x: 0.5,
                              y: 0,
                              height: 0.5,
                              width: 0.5,
                              groups: [],
                          }),
                          new Tile({
                              x: 0,
                              y: 0.5,
                              height: 0.5,
                              width: 0.5,
                              groups: [],
                          }),
                          new Tile({
                              x: 0.5,
                              y: 0.5,
                              height: 0.5,
                              width: 0.5,
                              groups: [],
                          }),
                      ],
                      'quarters'
                  )
                : GlobalState.get().getSelectedLayoutOfMonitor(
                      this._monitor.index,
                      window.get_workspace().index()
                  )
            : wasSnapAssistingLayout
              ? wasSnapAssistingLayout
              : GlobalState.get().getSelectedLayoutOfMonitor(
                    this._monitor.index,
                    window.get_workspace().index()
                );
        this._openWindowsSuggestions(
            window,
            desiredWindowRect,
            window.get_monitor(),
            layout,
            tilingLayout.innerGaps,
            tilingLayout.outerGaps,
            tilingLayout.scalingFactor
        );
    }

    private _openWindowsSuggestions(
        window: Meta.Window,
        windowDesiredRect: Mtk.Rectangle,
        monitorIndex: number,
        layout: Layout,
        innerGaps: Clutter.Margin,
        outerGaps: Clutter.Margin,
        scalingFactor: number
    ): void {
        const tiledWindows: ExtendedWindow[] = [];
        const nontiledWindows: Meta.Window[] = [];
        getWindows().forEach(extWin => {
            if (
                extWin &&
                !extWin.minimized &&
                (extWin as ExtendedWindow).assignedTile
            )
                tiledWindows.push(extWin as ExtendedWindow);
            else nontiledWindows.push(extWin);
        });

        if (nontiledWindows.length === 0) return;

        this._tilingSuggestionsLayout.destroy();
        this._tilingSuggestionsLayout = new TilingLayoutWithSuggestions(
            innerGaps,
            outerGaps,
            this._workArea,
            scalingFactor
        );
        this._tilingSuggestionsLayout.relayout({ layout });
        /* this._tilingSuggestionsLayout.relayout({
            containerRect: this._workArea,
            innerGaps,
            outerGaps,
            layout,
        });*/
        this._tilingSuggestionsLayout.open(
            tiledWindows,
            nontiledWindows,
            window,
            windowDesiredRect,
            monitorIndex
        );
    }

    private _easeWindowRect(
        window: Meta.Window,
        destRect: Mtk.Rectangle,
        user_op: boolean = false,
        force: boolean = false
    ) {
        const windowActor = window.get_compositor_private() as Clutter.Actor;

        const beforeRect = window.get_frame_rect();
        // do not animate the window if it will not move or scale
        if (
            destRect.x === beforeRect.x &&
            destRect.y === beforeRect.y &&
            destRect.width === beforeRect.width &&
            destRect.height === beforeRect.height
        )
            return;

        // apply animations when tiling the window
        windowActor.remove_all_transitions();
        // @ts-expect-error "Main.wm has the "private" function _prepareAnimationInfo"
        Main.wm._prepareAnimationInfo(
            global.windowManager,
            windowActor,
            beforeRect.copy(),
            Meta.SizeChange.UNMAXIMIZE
        );

        // move and resize the window to the current selection
        window.move_to_monitor(this._monitor.index);
        if (force) window.move_frame(user_op, destRect.x, destRect.y);
        window.move_resize_frame(
            user_op,
            destRect.x,
            destRect.y,
            destRect.width,
            destRect.height
        );
    }

    private _onSnapAssist(_: SnapAssist, tile: Tile, layoutId: string) {
        // if there isn't a tile hovered, then close selection
        if (tile.width === 0 || tile.height === 0) {
            this._selectedTilesPreview.close(true);
            this._snapAssistingInfo.update(undefined);
            return;
        }

        // We apply the proportions to get tile size and position relative to the work area
        const scaledRect = TileUtils.apply_props(tile, this._workArea);
        // ensure the rect doesn't go horizontally beyond the workarea
        if (
            scaledRect.x + scaledRect.width >
            this._workArea.x + this._workArea.width
        ) {
            scaledRect.width -=
                scaledRect.x +
                scaledRect.width -
                this._workArea.x -
                this._workArea.width;
        }
        // ensure the rect doesn't go vertically beyond the workarea
        if (
            scaledRect.y + scaledRect.height >
            this._workArea.y + this._workArea.height
        ) {
            scaledRect.height -=
                scaledRect.y +
                scaledRect.height -
                this._workArea.y -
                this._workArea.height;
        }

        const currentWs = global.workspaceManager.get_active_workspace();
        const tilingLayout = this._workspaceTilingLayout.get(currentWs);
        if (!tilingLayout) return;

        this._selectedTilesPreview
            .get_parent()
            ?.set_child_above_sibling(this._selectedTilesPreview, null);

        this.openSelectionTilePreview(scaledRect, false, true, undefined);
        this._snapAssistingInfo.update(layoutId);
    }

    private openSelectionTilePreview(
        position: Mtk.Rectangle,
        isAboveLayout: boolean,
        ease: boolean,
        window?: Meta.Window
    ) {
        const currentWs = global.workspaceManager.get_active_workspace();
        const tilingLayout = this._workspaceTilingLayout.get(currentWs);
        if (!tilingLayout) return;

        this._selectedTilesPreview.gaps = buildTileGaps(
            position,
            tilingLayout.innerGaps,
            tilingLayout.outerGaps,
            this._workArea,
            this._enableScaling
                ? getScalingFactorOf(tilingLayout)[1]
                : undefined
        ).gaps;
        this._selectedTilesPreview
            .get_parent()
            ?.set_child_above_sibling(this._selectedTilesPreview, null);

        const gaps = this._selectedTilesPreview.gaps;
        if (isAboveLayout) {
            this._selectedTilesPreview.updateBorderRadius(
                gaps.top > 0,
                gaps.right > 0,
                gaps.bottom > 0,
                gaps.left > 0
            );
        } else {
            const { isTop, isRight, isBottom, isLeft } =
                isTileOnContainerBorder(
                    buildRectangle({
                        x: position.x + gaps.left,
                        y: position.y + gaps.top,
                        width: position.width - gaps.left - gaps.right,
                        height: position.height - gaps.top - gaps.bottom,
                    }),
                    this._workArea
                );
            this._selectedTilesPreview.updateBorderRadius(
                !isTop,
                !isRight,
                !isBottom,
                !isLeft
            );
        }
        if (window)
            this._selectedTilesPreview.openAbove(window, position, ease);
        else this._selectedTilesPreview.open(position, ease);
    }

    /**
     * Checks if pointer is inside the current monitor
     * @returns true if the pointer is inside the current monitor, false otherwise
     */
    private _isPointerInsideThisMonitor(window: Meta.Window): boolean {
        const [x, y] = TouchPointer.get().isTouchDeviceActive()
            ? TouchPointer.get().get_pointer(window)
            : global.get_pointer();

        const pointerMonitorIndex = global.display.get_monitor_index_for_rect(
            buildRectangle({
                x,
                y,
                width: 1,
                height: 1,
            })
        );
        return this._monitor.index === pointerMonitorIndex;
    }

    private _showEdgeTiling(
        window: Meta.Window,
        edgeTile: Mtk.Rectangle,
        pointerX: number,
        pointerY: number,
        tilingLayout: TilingLayout
    ) {
        this._selectedTilesPreview.gaps = buildTileGaps(
            edgeTile,
            tilingLayout.innerGaps,
            tilingLayout.outerGaps,
            this._workArea,
            this._enableScaling
                ? getScalingFactorOf(tilingLayout)[1]
                : undefined
        ).gaps;

        if (!this._selectedTilesPreview.showing) {
            const { left, right, top, bottom } =
                this._selectedTilesPreview.gaps;
            const initialRect = buildRectangle({
                x: pointerX,
                y: pointerY,
                width: left + right + 8, // width without gaps will be 8
                height: top + bottom + 8, // height without gaps will be 8
            });
            initialRect.x -= initialRect.width / 2;
            initialRect.y -= initialRect.height / 2;
            this._selectedTilesPreview.open(initialRect, false);
        }

        this.openSelectionTilePreview(edgeTile, false, true, window);
    }

    private _easeWindowRectFromTile(
        tile: Tile,
        window: Meta.Window,
        skipAnimation: boolean = false
    ) {
        const currentWs = window.get_workspace();
        const tilingLayout = this._workspaceTilingLayout.get(currentWs);
        if (!tilingLayout) return;

        // We apply the proportions to get tile size and position relative to the work area
        const scaledRect = TileUtils.apply_props(tile, this._workArea);
        // ensure the rect doesn't go horizontally beyond the workarea
        if (
            scaledRect.x + scaledRect.width >
            this._workArea.x + this._workArea.width
        ) {
            scaledRect.width -=
                scaledRect.x +
                scaledRect.width -
                this._workArea.x -
                this._workArea.width;
        }
        // ensure the rect doesn't go vertically beyond the workarea
        if (
            scaledRect.y + scaledRect.height >
            this._workArea.y + this._workArea.height
        ) {
            scaledRect.height -=
                scaledRect.y +
                scaledRect.height -
                this._workArea.y -
                this._workArea.height;
        }

        const gaps = buildTileGaps(
            scaledRect,
            tilingLayout.innerGaps,
            tilingLayout.outerGaps,
            this._workArea,
            this._enableScaling
                ? getScalingFactorOf(tilingLayout)[1]
                : undefined
        ).gaps;

        const destinationRect = buildRectangle({
            x: scaledRect.x + gaps.left,
            y: scaledRect.y + gaps.top,
            width: scaledRect.width - gaps.left - gaps.right,
            height: scaledRect.height - gaps.top - gaps.bottom,
        });

        // abort if there is an invalid selection
        if (destinationRect.width <= 0 || destinationRect.height <= 0) return;

        const isMaximized =
            window.maximizedHorizontally || window.maximizedVertically;
        const rememberOriginalSize = !isMaximized;
        if (isMaximized) unmaximizeWindow(window);

        if (rememberOriginalSize && !(window as ExtendedWindow).assignedTile) {
            (window as ExtendedWindow).originalSize = window
                .get_frame_rect()
                .copy();
        }
        (window as ExtendedWindow).assignedTile = TileUtils.build_tile(
            buildRectangle({
                x: scaledRect.x,
                y: scaledRect.y,
                width: scaledRect.width,
                height: scaledRect.height,
            }),
            this._workArea
        );
        if (skipAnimation) {
            window.move_resize_frame(
                false,
                destinationRect.x,
                destinationRect.y,
                destinationRect.width,
                destinationRect.height
            );
        } else {
            this._easeWindowRect(window, destinationRect);
        }
    }

    public onTileFromWindowMenu(tile: Tile, window: Meta.Window) {
        this._easeWindowRectFromTile(tile, window);
    }

    public onSpanAllTiles(window: Meta.Window) {
        this._easeWindowRectFromTile(
            new Tile({
                x: 0,
                y: 0,
                width: 1,
                height: 1,
                groups: [],
            }),
            window
        );
    }

    private _autoTile(window: Meta.Window, windowCreated: boolean) {
        // do not handle windows in monitors not managed by this manager
        if (window.get_monitor() !== this._monitor.index) return;

        if (
            window === null ||
            window.windowType !== Meta.WindowType.NORMAL ||
            window.get_transient_for() !== null ||
            window.is_attached_dialog() ||
            window.minimized ||
            window.maximizedHorizontally ||
            window.maximizedVertically
        )
            return;

        (window as ExtendedWindow).assignedTile = undefined;
        const vacantTile = this._findEmptyTile(window);
        if (!vacantTile) return;

        if (windowCreated) {
            const windowActor =
                window.get_compositor_private() as Meta.WindowActor;
            const id = windowActor.connect('first-frame', () => {
                // while we restore the opacity, making the window visible
                // again, we perform easing of movement too
                // if the window is no longer a good candidate for
                // autotiling, immediately restore its opacity
                if (
                    !window.minimized &&
                    !window.maximizedHorizontally &&
                    !window.maximizedVertically &&
                    window.get_transient_for() === null &&
                    !window.is_attached_dialog()
                )
                    this._easeWindowRectFromTile(vacantTile, window, true);

                windowActor.disconnect(id);
            });
        } else {
            this._easeWindowRectFromTile(vacantTile, window, true);
        }
    }

    private _findEmptyTile(window: Meta.Window): Tile | undefined {
        const tiledWindows: ExtendedWindow[] = getWindows()
            .filter(otherWindow => {
                return (
                    otherWindow &&
                    (otherWindow as ExtendedWindow).assignedTile &&
                    !otherWindow.minimized &&
                    !otherWindow.maximizedVertically &&
                    !otherWindow.maximizedHorizontally
                );
            })
            .map(w => w as ExtendedWindow);
        const tiles = GlobalState.get().getSelectedLayoutOfMonitor(
            window.get_monitor(),
            global.workspaceManager.get_active_workspace_index()
        ).tiles;
        const workArea = Main.layoutManager.getWorkAreaForMonitor(
            window.get_monitor()
        );
        const vacantTiles = tiles.filter(t => {
            const tileRect = TileUtils.apply_props(t, workArea);
            return !tiledWindows.find(win =>
                tileRect.overlap(win.get_frame_rect())
            );
        });

        if (vacantTiles.length === 0) return undefined;

        // finally find the nearest tile to the center of the screen
        vacantTiles.sort((a, b) => a.x - b.x);

        let bestTileIndex = 0;
        let bestDistance = Math.abs(
            0.5 -
                (vacantTiles[bestTileIndex].x +
                    vacantTiles[bestTileIndex].width / 2)
        );
        for (let index = 1; index < vacantTiles.length; index++) {
            const distance = Math.abs(
                0.5 - (vacantTiles[index].x + vacantTiles[index].width / 2)
            );
            if (bestDistance > distance) {
                bestTileIndex = index;
                bestDistance = distance;
            }
        }

        if (bestTileIndex < 0 || bestTileIndex >= vacantTiles.length)
            return undefined;
        return vacantTiles[bestTileIndex];
    }
}
