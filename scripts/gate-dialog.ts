import type { Page } from "../apps/web/node_modules/playwright";

// the Dialog primitive in real chromium: the scrim darkens the page behind an open dialog (20% light, 50% dark), a mouse-style
// dialog enters with opacity and scale but only fades under reduced motion, and the keyboard palette opens with no motion.
// stacked modals dim the page once: only the top one draws the scrim
export async function gateDialog(page: Page, origin: string, chatId: string) {
  const viewport = page.viewportSize();
  const field = page.getByRole("textbox", { name: "message", exact: true });
  // the sample mouse-style dialog: the chat's page Versions
  const history = page.getByRole("dialog", { name: "Versions" });
  const palette = page.getByRole("dialog", { name: "command palette" });
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  // every open dialog's ::backdrop colour, bottom first, once no scrim fade still runs
  const backdrops = () => page.evaluate(async () => {
    const open = [...document.querySelectorAll("dialog")].filter((node) => node.open);
    await Promise.all(open.flatMap((node) => node.getAnimations({ subtree: true }).map((animation) => animation.finished)));
    return open.map((node) => getComputedStyle(node, "::backdrop").backgroundColor);
  });
  // one pixel near the bottom-right corner: outside every dialog's box at 1440x900, so only the scrim covers it
  const corner = async () => {
    const png = await page.screenshot({ clip: { x: 1430, y: 890, width: 1, height: 1 } });
    return page.evaluate(async (data) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
      const canvas = new OffscreenCanvas(1, 1);
      const context = canvas.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }, png.toString("base64"));
  };
  // which properties the dialog animates right after it opens
  const opening = (key: string | null) => page.evaluate(async (key) => {
    document.body.focus();
    const mod = navigator.platform.includes("Mac") ? { metaKey: true } : { ctrlKey: true };
    if (key) window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mod }));
    else [...document.querySelectorAll<HTMLButtonElement>(".chat-actions button")].find((button) => button.textContent === "Versions")!.click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const dialog = [...document.querySelectorAll("dialog")].find((node) => node.open);
    if (!dialog) return null;
    const style = getComputedStyle(dialog);
    return { animated: dialog.getAnimations().map((animation) => (animation as CSSTransition).transitionProperty).sort(), duration: style.transitionDuration };
  }, key);
  const close = async (dialog: typeof history) => {
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  };

  // every check runs and the gate names all that failed
  const failed: string[] = [];
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    // the scrim is flat black: 20% over the light page, 50% over the dark one
    for (const [theme, alpha] of [["g1-light", .2], ["g1-dark", .5]] as const) {
      await page.goto(`${origin}/?chat=${chatId}&theme=${theme}`);
      await field.waitFor({ timeout: 20_000 });
      const without = await corner();
      await page.getByRole("button", { name: "Versions", exact: true }).click();
      await history.waitFor({ timeout: 10_000 });
      // read the scrim once it is fully drawn: its fade ends at opacity 1, and no transition in the dialog still runs
      await history.evaluate((d) => Promise.all(d.getAnimations({ subtree: true }).map((animation) => animation.finished)));
      await page.waitForFunction(() => getComputedStyle(document.querySelector("dialog[open]")!, "::backdrop").opacity === "1", undefined, { timeout: 10_000 });
      const behind = await corner();
      const expected = without * (1 - alpha);
      if (Math.abs(behind - expected) > 2) failed.push(`${theme}: the scrim is not ${alpha * 100}% black (luminance ${without.toFixed(1)} without a dialog, ${behind.toFixed(1)} behind one, expected ${expected.toFixed(1)})`);
      console.log(`dialog scrim ${theme}: luminance ${without.toFixed(1)} -> ${behind.toFixed(1)}`);
      // the shortcuts sheet over Versions: Versions hands its scrim to the sheet, so the page stays at the one-modal value
      await history.getByRole("button", { name: /^Close/ }).focus();
      await page.keyboard.press("?");
      await shortcuts.waitFor({ timeout: 10_000 });
      const stackedBackdrops = await backdrops();
      const stacked = await corner();
      if (stackedBackdrops.length !== 2 || stackedBackdrops[0] !== "rgba(0, 0, 0, 0)" || stackedBackdrops[1] === "rgba(0, 0, 0, 0)")
        failed.push(`${theme}: only the top modal may draw a scrim, got ::backdrop ${JSON.stringify(stackedBackdrops)} bottom first`);
      if (Math.abs(stacked - expected) > 2) failed.push(`${theme}: two stacked modals dim the page to luminance ${stacked.toFixed(1)}, expected the one-modal ${expected.toFixed(1)}`);
      await close(shortcuts);
      // Versions takes its scrim back once the sheet closes
      const [historyBackdrop] = await backdrops();
      const back = await corner();
      if (historyBackdrop === "rgba(0, 0, 0, 0)" || Math.abs(back - expected) > 2) failed.push(`${theme}: after the top modal closed the one below has no scrim (${historyBackdrop}, luminance ${back.toFixed(1)})`);
      console.log(`dialog stacked scrim ${theme}: ${JSON.stringify(stackedBackdrops)}, luminance ${stacked.toFixed(1)}, after close ${back.toFixed(1)}`);
      await close(history);
    }

    const full = await opening(null);
    if (!full || !full.animated.includes("opacity") || !full.animated.includes("scale")) failed.push(`history did not enter with opacity and scale: ${JSON.stringify(full)}`);
    await close(history);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const reduced = await opening(null);
    if (!reduced || !reduced.animated.includes("opacity") || reduced.animated.includes("scale")) failed.push(`under reduced motion history must fade without scale: ${JSON.stringify(reduced)}`);
    await close(history);
    await page.emulateMedia({ reducedMotion: null });
    const quick = await opening("k");
    if (!quick || quick.animated.length || quick.duration.split(",").some((part) => Number.parseFloat(part) !== 0)) failed.push(`the palette must open with no transition: ${JSON.stringify(quick)}`);
    await close(palette);
    console.log(`dialog motion: history ${full?.animated.join("+")}, reduced ${reduced?.animated.join("+")}, palette ${quick?.duration}`);
  } finally {
    await page.emulateMedia({ reducedMotion: null });
    if (viewport) await page.setViewportSize(viewport);
  }
  if (failed.length) throw new Error(`dialog gate: ${failed.join("; ")}`);
  await page.goto(`${origin}/?chat=${chatId}`);
  await field.waitFor({ timeout: 20_000 });
}
