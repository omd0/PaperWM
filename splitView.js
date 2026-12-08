import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Tiling from './tiling.js';
import * as Settings from './settings.js';
import { createDivider } from './splitDivider.js';

const byWindow = new Map();
const fullscreenPanes = new Set();

function trackFullscreenPane(window, fullscreen) {
    // A pane must be composited together with the desktop, even while the
    // client keeps its fullscreen state. Hold one Mutter inhibitor for all panes.
    const wasInhibited = fullscreenPanes.size > 0;
    if (fullscreen)
        fullscreenPanes.add(window);
    else
        fullscreenPanes.delete(window);
    const inhibit = fullscreenPanes.size > 0;
    if (inhibit !== wasInhibited) {
        if (inhibit)
            global.compositor.disable_unredirect();
        else
            global.compositor.enable_unredirect();
    }
}

async function loadPaneBridge() {
    if (Meta.__version__ !== '18' || !Meta.ExternalConstraint)
        return null;
    const dir = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('native');
    if (!dir.get_child('PaperWMPane-1.0.typelib').query_exists(null) ||
        !dir.get_child('libpaperwm-pane.so').query_exists(null))
        return null;
    try {
        const { default: GIRepository } = await import('gi://GIRepository?version=3.0');
        const repo = GIRepository.Repository.dup_default();
        repo.prepend_search_path(dir.get_path());
        repo.prepend_library_path(dir.get_path());
        return (await import('gi://PaperWMPane?version=1.0')).default.set_rect;
    } catch (error) {
        logError(error, 'PaperWM: could not load pane fullscreen support');
        return null;
    }
}

const setPaneRect = await loadPaneBridge();
const constraint = setPaneRect ? new (GObject.registerClass({
    Implements: [Meta.ExternalConstraint],
}, class PaperWMPaneConstraint extends GObject.Object {
    vfunc_constrain(window, info) {
        const pane = paneFrame(window);
        if (pane)
            setPaneRect(info, pane.x, pane.y, pane.width, pane.height);
        return true;
    }
}))() : null;

export function active(window) {
    return byWindow.get(window);
}

export function supportsPaneFullscreen() {
    return constraint !== null;
}

export function monitorFullscreen(window) {
    return Boolean(window?.fullscreen && !active(window));
}

export function paneFrame(window) {
    const state = active(window);
    if (!state || !window.fullscreen || window._paperwmUnmanaging)
        return null;
    const { space } = state;
    const width = widthFor(window);
    const height = window._targetHeight ?? space.workArea().height;
    if (width <= 0 || height <= 0)
        return null;
    return {
        x: space.monitor.x + space.visibleX(window),
        y: space.visibleY(window),
        width,
        height,
    };
}

export function syncFullscreenFrame(window) {
    const state = active(window);
    if (!state)
        return;
    if (constraint)
        trackFullscreenPane(window, window.fullscreen && !window._paperwmUnmanaging);
    const pane = paneFrame(window);
    if (!pane) {
        state.requestedFrames.delete(window);
        return;
    }
    const prev = state.requestedFrames.get(window);
    if (prev && prev.x === pane.x && prev.y === pane.y &&
        prev.width === pane.width && prev.height === pane.height)
        return;
    state.requestedFrames.set(window, pane);
    const frame = window.get_frame_rect();
    if (frame.x !== pane.x || frame.y !== pane.y ||
        frame.width !== pane.width || frame.height !== pane.height)
        window.move_resize_frame(false, pane.x, pane.y, pane.width, pane.height);
}

export function eligible(window) {
    return Boolean(window && !active(window) && !window._paperwmUnmanaging &&
        !window.minimized && window.get_compositor_private() &&
        (Tiling.spaces?.spaceOfWindow(window)?.indexOf(window) ?? -1) >= 0 &&
        (window.fullscreen || window.allows_resize()));
}

function availableWidth(space) {
    return space.workArea().width - 2 * Settings.prefs.horizontal_margin - Settings.prefs.window_gap;
}

function minimumWidth(window) {
    const [known, width] = window.get_min_size?.() ?? [];
    return known ? Math.max(1, width) : 1;
}

export function canPair(first, second) {
    return first !== second && eligible(first) && eligible(second) &&
        minimumWidth(first) + minimumWidth(second) <= availableWidth(Tiling.spaces.spaceOfWindow(first));
}

export function candidates(first) {
    if (!eligible(first))
        return [];
    return global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null).filter(w => canPair(first, w));
}

export function assignSide(window, side) {
    const state = active(window);
    if (state) {
        if (state[side] !== window)
            swap(window);
        return;
    }

    const space = Tiling.spaces?.spaceOfWindow(window);
    const partner = candidates(window).find(candidate => Tiling.spaces.spaceOfWindow(candidate) === space);
    if (partner)
        pair(window, partner, side);
}

export function partnerOf(window) {
    const state = active(window);
    return state && (window === state.left ? state.right : state.left);
}

// Keep both clones in their space, with their existing selection and signal handlers.
function detachFromColumn(space, window) {
    const [i, row] = space.positionOf(window);
    space[i].splice(row, 1);
    if (!space[i].length)
        space.splice(i, 1);
}

export function pair(first, second, side) {
    if (!canPair(first, second) || !['left', 'right'].includes(side))
        return false;

    const space = Tiling.spaces.spaceOfWindow(first);
    const widths = new Map([first, second].map(w =>
        [w, w._fullscreen_frame?.tiledWidth ?? w.get_frame_rect().width]));
    if (second.get_workspace() !== space.workspace) {
        second.change_workspace(space.workspace);
        if (space.indexOf(second) === -1)
            return false;
    }
    for (const w of [first, second]) {
        if (w.fullscreen)
            w.unmake_fullscreen();
        if (w.maximized_horizontally || w.maximized_vertically)
            Tiling.unmaximize(w, Meta.MaximizeFlags.BOTH);
    }
    const [left, right] = side === 'left' ? [first, second] : [second, first];
    detachFromColumn(space, second);
    const i = space.indexOf(first);
    detachFromColumn(space, first);
    space.splice(i, 0, [left], [right]);

    const state = { left, right, space, ratio: 0.5, widths, requestedFrames: new Map() };
    byWindow.set(left, state);
    byWindow.set(right, state);
    if (constraint) {
        left.add_external_constraint(constraint);
        right.add_external_constraint(constraint);
    }
    space.selectedWindow = first;
    space.emit('full-layout');
    space.layout();
    state.destroyDivider = createDivider(state);
    return true;
}

export function widthFor(window) {
    const state = active(window);
    if (!state)
        return undefined;
    const total = availableWidth(state.space);
    const left = Math.max(minimumWidth(state.left),
        Math.min(total - minimumWidth(state.right), Math.round(total * state.ratio)));
    return window === state.left ? left : total - left;
}

export function adjust(window, leftWidth) {
    const state = active(window);
    if (!state)
        return;
    const total = availableWidth(state.space);
    state.ratio = Math.max(minimumWidth(state.left),
        Math.min(total - minimumWidth(state.right), leftWidth)) / total;
    state.space.layout(false);
    Tiling.ensureViewport(state.space.selectedWindow, state.space, { animate: false });
}

export function swap(window) {
    const state = active(window);
    if (!state)
        return;
    [state.left, state.right] = [state.right, state.left];
    state.space.swap(Meta.MotionDirection.RIGHT, state.right);
}

export function leave(window, relayout = true) {
    const state = active(window);
    if (!state)
        return;
    byWindow.delete(state.left);
    byWindow.delete(state.right);
    state.destroyDivider?.();
    for (const [w, width] of state.widths) {
        if (constraint) {
            trackFullscreenPane(w, false);
            w.remove_external_constraint(constraint);
        }
        if (w.fullscreen && constraint && !w._paperwmUnmanaging && w.get_compositor_private()) {
            const { x, y, width: monitorWidth, height } = state.space.monitor;
            w.move_resize_frame(false, x, y, monitorWidth, height);
        }
        if (state.space.indexOf(w) < 0 || w._paperwmUnmanaging || !w.get_compositor_private() ||
            w.fullscreen || w.minimized || Tiling.isMaximized(w))
            continue;
        const frame = w.get_frame_rect();
        if (w._fullscreen_frame)
            w._fullscreen_frame.tiledWidth = width;
        w._targetWidth = width;
        w.move_resize_frame(true, frame.x, frame.y, width, frame.height);
    }
    if (constraint && (state.left.fullscreen || state.right.fullscreen))
        Main.layoutManager._updateFullscreen?.();
    if (relayout)
        state.space.queueLayout();
}

// Normal PaperWM commands can move, stack or remove either member. End the
// pairing rather than overriding the user's new layout on the next pass.
export function validate(space) {
    for (const state of new Set(byWindow.values())) {
        if (state.space !== space)
            continue;
        const { left, right } = state;
        const i = space.indexOf(left);
        if (i < 0 || space[i].length !== 1 || space[i + 1]?.length !== 1 ||
            space[i + 1][0] !== right || left.minimized || right.minimized ||
            (!left.fullscreen && Tiling.isMaximized(left)) || (!right.fullscreen && Tiling.isMaximized(right)) ||
            minimumWidth(left) + minimumWidth(right) > availableWidth(space))
            leave(left, false);
    }
}

export function disable() {
    for (const window of byWindow.keys())
        leave(window, false);
}
