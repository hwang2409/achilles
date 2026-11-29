import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, Page } from "../apps/web/node_modules/playwright";
import { createElement } from "../apps/web/node_modules/react";
import { renderToStaticMarkup } from "../apps/web/node_modules/react-dom/server";
import { Button, type ButtonVariant } from "../apps/web/src/surface/Button";

// every Button variant, the icon button, a tab and an option in real Chromium with the built stylesheet (the bundle order the
// app ships): each keeps its own text colour, fill and edge at rest, under a fine pointer, with keyboard focus and when
// disabled, and all of them draw one focus ring outside the edge. a page-wide element rule (`button { color: inherit }`) once
// beat the zero-specificity danger rule and turned "Remove" black; this is the check that catches that class of bug
const variants: ButtonVariant[] = ["primary", "secondary", "ghost", "danger"];
const markup = () => [
  ...variants.flatMap((variant) => [false, true].map((disabled) =>
    renderToStaticMarkup(createElement(Button, { variant, disabled, id: `${variant}${disabled ? "-off" : ""}` }, variant)))),
  '<button type="button" class="ui-icon-button" id="icon" aria-label="icon">+</button>',
  '<button type="button" class="ui-icon-button" id="icon-off" aria-label="icon" disabled>+</button>',
  '<nav class="ui-tabs" aria-label="tabs"><a id="tab" href="#a" aria-current="page">One</a><a id="tab-other" href="#b">Two</a></nav>',
  '<div class="ui-segmented" role="radiogroup" aria-label="options"><button id="option" type="button" role="radio" aria-checked="true" tabindex="0">One</button>'
    + '<button type="button" role="radio" aria-checked="false" tabindex="-1">Two</button></div>',
  // module wrappers whose own focus rules once drew an inset ring over the edge
  '<div class="library"><button type="button" class="ui-button" id="library-button">Refresh</button><nav class="ui-tabs" aria-label="library"><a id="library-tab" href="#c">Skills</a></nav></div>',
  '<div class="mcp-place"><button type="button" class="ui-button ui-button-danger" id="mcp-remove">Remove</button></div>',
  '<div class="ui-segmented settings-segments" role="radiogroup" aria-label="settings"><button id="settings-option" type="button" role="radio" aria-checked="true" tabindex="0">On</button></div>',
  // a review dialog and an inline review row, as Dialog and Confirmation render them, with commits that wait for their proof
  '<dialog class="dialog confirmation-dialog" id="dialog" open><header class="dialog-bar"><h2 class="dialog-title">Review</h2>'
    + '<button type="button" class="dialog-close" id="dialog-close">Close</button></header><div class="dialog-body"><form><footer class="confirmation-actions">'
    + '<button type="button" class="ui-button" id="dialog-keep">Keep</button><button type="submit" class="ui-button ui-button-primary" id="dialog-commit" disabled>Turn on</button>'
    + '<button type="submit" class="ui-button ui-button-danger" id="dialog-danger" disabled>Remove</button></footer></form></div></dialog>',
  '<div class="confirmation-inline"><div class="confirmation-bar"><button type="button" class="ui-button ui-button-primary" id="inline-commit" disabled>Turn off</button></div></div>',
].join("");

// WCAG contrast of two computed rgb() colours; an alpha below 1 counts as a failure, since the result then depends on what is behind
const contrast = (page: Page, a: string, b: string) => page.evaluate(([x, y]) => {
  const parse = (value: string) => {
    // rgb() channels are 0-255; color(srgb ...) channels are 0-1
    const n = value.match(/[\d.]+/g)!.map(Number);
    const scale = value.startsWith("color(srgb") ? 255 : 1;
    return n.length > 3 && n[3] < 1 ? null : n.slice(0, 3).map((c) => c * scale);
  };
  const lum = (rgb: number[]) => { const [r, g, bl] = rgb.map((c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; };
  const p = parse(x), q = parse(y);
  if (!p || !q) return 0;
  const [hi, lo] = [lum(p), lum(q)].sort((m, n) => n - m);
  return (hi + 0.05) / (lo + 0.05);
}, [a, b] as const);

type Look = { color: string; fill: string; edge: string };
const ids = ["primary", "secondary", "ghost", "danger", "icon"] as const;

const read = (page: Page, id: string) => page.evaluate((target) => {
  const style = getComputedStyle(document.getElementById(target)!);
  return { color: style.color, fill: style.backgroundColor, edge: style.borderTopColor,
    style: style.outlineStyle, width: style.outlineWidth, offset: style.outlineOffset, ringColor: style.outlineColor };
}, id);

// the token values the variants are drawn from, resolved by the browser in the same theme
async function tokens(page: Page) {
  return page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement("i"));
    const color = (value: string) => { probe.style.color = value; return getComputedStyle(probe).color; };
    const out = { fg: color("var(--g1-fg)"), danger: color("var(--g1-danger)"), primary: color("var(--g1-primary)"), primaryText: color("var(--g1-primary-text)"),
      control: color("var(--g1-control-border)"), hover: color("var(--g1-hover)"), accent: color("var(--g1-accent)"), none: "rgba(0, 0, 0, 0)" };
    probe.remove();
    return out;
  });
}

export async function gateButtonStyles(browser: Browser, dist: string) {
  const html = await readFile(join(dist, "index.html"), "utf8");
  const sheet = /<link rel="stylesheet"[^>]*href="\/([^"]+\.css)"/.exec(html)?.[1];
  if (!sheet) throw new Error("button gate: the built index.html links no stylesheet");
  const css = await readFile(join(dist, sheet), "utf8");
  const problems: string[] = [];
  for (const theme of ["g1-light", "g1-dark"]) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await page.setContent(`<!doctype html><html data-achilles-theme="${theme}"><head><style>${css}</style></head><body><main>${markup()}</main></body></html>`);
      const t = await tokens(page);
      const rest: Record<(typeof ids)[number], Look> = {
        primary: { color: t.primaryText, fill: t.primary, edge: t.primary },
        secondary: { color: t.fg, fill: t.none, edge: t.control },
        ghost: { color: t.fg, fill: t.none, edge: t.none },
        danger: { color: t.danger, fill: t.none, edge: t.danger },
        icon: { color: t.fg, fill: t.none, edge: t.none },
      };
      const ring = { style: "solid", width: "2px", offset: "2px", ringColor: t.accent };
      const check = (label: string, seen: object, want: object) => {
        const diff = Object.entries(want).filter(([key, value]) => (seen as Record<string, string>)[key] !== value);
        if (diff.length) problems.push(`${theme} ${label}: ${diff.map(([key, value]) => `${key} ${(seen as Record<string, string>)[key]} != ${value}`).join(", ")}`);
      };
      const pick = ({ color, fill, edge }: Look) => ({ color, fill, edge });
      for (const id of ids) {
        check(`${id} at rest`, pick(await read(page, id)), rest[id]);
        check(`${id} disabled`, pick(await read(page, `${id}-off`)), rest[id]);
        await page.hover(`#${id}`);
        // hover changes only the fill: the primary darkens, the others take the hover tint
        check(`${id} hovered`, pick(await read(page, id)), { ...rest[id], fill: id === "primary" ? (await read(page, id)).fill : t.hover });
        if (id === "primary" && (await read(page, id)).fill === t.primary) problems.push(`${theme} primary hovered: the fill does not change`);
        await page.mouse.move(1439, 899);
      }
      // the current tab and the chosen option carry the same firm mark: the selected fill and a full-ink bottom edge
      const marks = await page.evaluate(() => {
        const probe = document.body.appendChild(document.createElement("i"));
        probe.style.boxShadow = "var(--g1-selected-mark)";
        const want = getComputedStyle(probe).boxShadow;
        probe.remove();
        const of = (id: string) => getComputedStyle(document.getElementById(id)!).boxShadow;
        return { want, tab: of("tab"), option: of("option"), other: of("tab-other") };
      });
      check("selected mark", marks, { tab: marks.want, option: marks.want, other: "none" });
      if (marks.want === "none") problems.push(`${theme} --g1-selected-mark is not defined`);
      // keyboard focus: Tab walks the enabled controls in order. the ring sits outside the edge, so a danger edge stays red
      await page.focus("body");
      const walk = ["primary", "secondary", "ghost", "danger", "icon", "tab", "tab-other", "option", "library-button", "library-tab", "mcp-remove", "settings-option"];
      for (const id of walk) {
        await page.keyboard.press("Tab");
        const focused = await page.evaluate(() => document.activeElement?.id);
        if (focused !== id) { problems.push(`${theme} Tab reached ${focused}, not ${id}`); break; }
        const seen = await read(page, id);
        check(`${id} focused ring`, seen, ring);
        const look = id === "mcp-remove" ? rest.danger : rest[id as (typeof ids)[number]];
        if (look) check(`${id} focused`, pick(seen), look);
      }
      // reviews: a firm frame (the visible group edge, the container radius, no shadow), secondary actions with an edge of at least 3:1
      // against the dialog, and a disabled commit whose label still reads at 3:1 or more, with no fill and no fade
      const frame = await page.evaluate(() => {
        const probe = document.body.appendChild(document.createElement("i"));
        probe.style.color = "var(--g1-border-group)"; probe.style.borderRadius = "var(--g1-radius-container)";
        const want = { edge: getComputedStyle(probe).color, radius: getComputedStyle(probe).borderTopLeftRadius };
        probe.remove();
        const style = getComputedStyle(document.getElementById("dialog")!);
        return { want, edge: style.borderTopColor, width: style.borderTopWidth, radius: style.borderTopLeftRadius, shadow: style.boxShadow, bg: style.backgroundColor };
      });
      check("dialog frame", frame, { edge: frame.want.edge, width: "1px", radius: frame.want.radius, shadow: "none" });
      if (Number.parseFloat(frame.radius) > 8) problems.push(`${theme} dialog radius ${frame.radius} is over 8px`);
      for (const id of ["dialog-close", "dialog-keep"]) {
        const edge = await page.evaluate((target) => { const style = getComputedStyle(document.getElementById(target)!); return `${style.borderTopStyle} ${style.borderTopWidth} ${style.borderTopColor}`; }, id);
        const ratio = await contrast(page, edge.split(" ").slice(2).join(" "), frame.bg);
        if (process.env.GATE_DEBUG) console.log(theme, id, edge, ratio.toFixed(2));
        if (!edge.startsWith("solid 1px") || ratio < 3) problems.push(`${theme} ${id} edge ${edge} is ${ratio.toFixed(2)}:1 on the dialog, under 3:1`);
      }
      for (const id of ["dialog-commit", "dialog-danger", "inline-commit"]) {
        const look = await page.evaluate((target) => { const style = getComputedStyle(document.getElementById(target)!); return { color: style.color, fill: style.backgroundColor, opacity: style.opacity, border: style.borderTopStyle }; }, id);
        const ratio = await contrast(page, look.color, frame.bg);
        if (process.env.GATE_DEBUG) console.log(theme, id, JSON.stringify(look), ratio.toFixed(2));
        if (look.opacity !== "1" || look.fill !== t.none || look.border !== "dashed" || ratio < 3)
          problems.push(`${theme} ${id} disabled: ${JSON.stringify(look)}, label ${ratio.toFixed(2)}:1 on the dialog (want no fill, no fade, a dashed edge, 3:1 or more)`);
      }
    } finally { await context.close(); }
  }
  if (problems.length) throw new Error(`button gate:\n${problems.join("\n")}`);
}

if (import.meta.main) {
  const root = new URL("..", import.meta.url).pathname;
  const { chromium } = await import(pathToFileURL(join(root, "apps/web/node_modules/playwright/index.mjs")).href);
  const browser: Browser = await chromium.launch({ headless: true });
  try { await gateButtonStyles(browser, process.argv[2] ?? join(root, "apps/web/dist")); console.log("button gate: ok"); }
  finally { await browser.close(); }
}
