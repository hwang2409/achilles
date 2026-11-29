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
].join("");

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
