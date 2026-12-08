import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as SplitView from './splitView.js';
import { Settings, Utils, Tiling } from './imports.js';

/**
 * Create a draggable divider for a Split View pair.
 *
 * The caller owns the pair lifecycle and must call the returned cleanup
 * function when the pair is dissolved.
 */
export function createDivider(state) {
    const signals = new Utils.Signals();
    let grab = null;
    let offset = 0;
    let overviewVisible = Main.overview.visible;
    const actor = new St.Widget({
        reactive: true,
        can_focus: false,
        track_hover: true,
        style_class: 'paperwm-split-divider',
    });
    Main.layoutManager.addChrome(actor);

    const release = () => {
        grab?.dismiss();
        grab = null;
    };

    const update = () => {
        const leftFrame = SplitView.paneFrame(state.left) ?? state.left.get_frame_rect();
        const rightFrame = SplitView.paneFrame(state.right) ?? state.right.get_frame_rect();
        const x = (leftFrame.x + leftFrame.width + rightFrame.x) / 2;
        const y = Math.max(leftFrame.y, rightFrame.y);
        const bottom = Math.min(
            leftFrame.y + leftFrame.height,
            rightFrame.y + rightFrame.height
        );
        const { monitor } = state.space;
        const visible = !overviewVisible && Tiling.inPreview === Tiling.PreviewMode.NONE &&
            [state.left, state.right].includes(global.display.focus_window) &&
            state.space.clip.visible && x > monitor.x && x < monitor.x + monitor.width &&
            rightFrame.x > leftFrame.x && bottom > y;

        const width = Math.max(6, Math.min(Settings.prefs.window_gap, 12));
        actor.set_position(Math.round(x - width / 2), y);
        actor.set_size(width, Math.max(1, bottom - y));
        actor.visible = visible;
        if (!visible)
            release();
    };

    signals.connect(state.left, 'position-changed', update);
    signals.connect(state.left, 'size-changed', update);
    signals.connect(state.right, 'position-changed', update);
    signals.connect(state.right, 'size-changed', update);
    signals.connect(state.space.clip, 'notify::visible', update);
    signals.connect(state.space, 'move-done', update);
    signals.connect(global.display, 'notify::focus-window', update);
    signals.connect(global.workspace_manager, 'active-workspace-changed', update);
    signals.connect(Main.overview, 'showing', () => {
        overviewVisible = true;
        update();
    });
    signals.connect(Main.overview, 'hidden', () => {
        overviewVisible = false;
        update();
    });
    signals.connect(actor, 'button-press-event', (_actor, event) => {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        const leftFrame = SplitView.paneFrame(state.left) ?? state.left.get_frame_rect();
        offset = event.get_coords()[0] - leftFrame.x - SplitView.widthFor(state.left);
        grab = global.stage.grab(actor);
        return Clutter.EVENT_STOP;
    });
    signals.connect(actor, 'motion-event', (_actor, event) => {
        if (!grab)
            return Clutter.EVENT_PROPAGATE;

        const [x] = event.get_coords();
        const leftFrame = SplitView.paneFrame(state.left) ?? state.left.get_frame_rect();
        SplitView.adjust(state.left, Math.round(x - leftFrame.x - offset));
        return Clutter.EVENT_STOP;
    });
    signals.connect(actor, 'button-release-event', (_actor, event) => {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        release();
        return Clutter.EVENT_STOP;
    });

    update();

    return () => {
        signals.destroy();
        release();
        Main.layoutManager.removeChrome(actor);
        actor.destroy();
    };
}
