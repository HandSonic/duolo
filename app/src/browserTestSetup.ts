// Runs before each browser test file (vitest.workspace.ts).
import { userEvent } from "@vitest/browser/context";

/** Vitest 2 lets a click or a fill take one second, with no setting for it: too little on a busy machine, where the
 *  first one on a page can take longer. */
const timeout = 10_000;

const { click, dblClick, fill, hover, keyboard } = userEvent;
userEvent.click = (element, options) => click.call(userEvent, element, { timeout, ...options });
userEvent.dblClick = (element, options) => dblClick.call(userEvent, element, { timeout, ...options });
userEvent.fill = (element, text, options) => fill.call(userEvent, element, text, { timeout, ...options });
userEvent.hover = (element, options) => hover.call(userEvent, element, { timeout, ...options });

/** On a busy machine the first key press on a page just opened can fail with "Frame was detached". Vitest looks at the
 *  page's focus before it presses anything, and it is that look that fails, so trying again is safe. */
userEvent.keyboard = async (text) => {
  const giveUp = Date.now() + timeout;
  for (;;) {
    try {
      return await keyboard.call(userEvent, text);
    } catch (e) {
      // It comes from vitest's server as a plain object, not an Error.
      const detached = (e as { message?: string } | null)?.message?.includes("Frame was detached");
      if (!detached || Date.now() >= giveUp) throw e;
      await new Promise((again) => setTimeout(again, 50));
    }
  }
};
