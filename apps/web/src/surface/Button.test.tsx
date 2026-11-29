import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
const { render } = await import("@testing-library/react");

const root = fileURLToPath(new URL("..", import.meta.url));
const files = (dir: string, ext: RegExp): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? files(join(dir, entry.name), ext) : ext.test(entry.name) && !/\.test\./.test(entry.name) ? [join(dir, entry.name)] : []);
const css = (path: string) => readFileSync(join(root, path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

// one button system: the module classes that drew their own buttons are gone from every sheet and component
test("no module draws its own button or tab classes", async () => {
  // built from parts so the acceptance grep over apps/web/src finds nothing, this test included
  const retired = new RegExp([["tm", "button"], ["tm", "primary"], ["tm", "danger"], ["library", "primary"], ["library", "danger"], ["confirmation", "primary"], ["mcp", "remove"]].map((part) => part.join("-")).join("|"));
  const found = files(root, /\.(tsx|css)$/).flatMap((path) => readFileSync(path, "utf8").split("\n")
    .map((line, index) => retired.test(line) ? `${relative(root, path)}:${index + 1}` : null).filter(Boolean));
  expect(found).toEqual([]);
  const { Button, ButtonLink } = await import("./Button");
  const ui = render(<><Button>keep</Button><Button variant="primary">save</Button><Button variant="danger">remove</Button><ButtonLink variant="primary" href="/">new chat</ButtonLink></>);
  expect([...ui.container.children].map((node) => [node.tagName, node.className, node.getAttribute("type")])).toEqual([
    ["BUTTON", "ui-button", "button"], ["BUTTON", "ui-button ui-button-primary", "button"], ["BUTTON", "ui-button ui-button-danger", "button"], ["A", "ui-button ui-button-primary", null]]);
});

// colours from tokens.css: a light-dark() pair of hex or rgb(r g b / a), a color-mix of two tokens, or an alias.
// a colour is [r, g, b, alpha]; a translucent edge is laid over the surface before it is measured
const tokens = css("tokens.css");
const value = (name: string) => tokens.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1]?.trim() ?? "";
const color = (text: string): number[] => text.startsWith("#") ? [1, 3, 5].map((i) => Number.parseInt(text.slice(i, i + 2), 16)).concat(1)
  : text.match(/^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/)!.slice(1).map(Number);
function resolve(name: string, side: 0 | 1): number[] {
  const v = value(name);
  const pair = v.match(/^light-dark\(\s*(#[0-9A-Fa-f]{6}|rgb\([^)]*\)),\s*(#[0-9A-Fa-f]{6}|rgb\([^)]*\))\s*\)$/);
  if (pair) return color(pair[side + 1]!);
  const mix = v.match(/^color-mix\(in srgb, var\((--[\w-]+)\) (\d+)%, var\((--[\w-]+)\)\)$/);
  if (mix) { const [a, b, share] = [resolve(mix[1]!, side), resolve(mix[3]!, side), Number(mix[2]) / 100]; return a.map((c, i) => share * c + (1 - share) * b[i]!); }
  const alias = v.match(/^var\((--[\w-]+)\)$/);
  if (alias) return resolve(alias[1]!, side);
  throw new Error(`cannot resolve ${name}: ${v}`);
}
const over = ([r, g, b, a]: number[], surface: number[]) => [r!, g!, b!].map((c, i) => a! * c + (1 - a!) * surface[i]!);
const luminance = (rgb: number[]) => {
  const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: number[], b: number[]) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
// the edge a rule gives a secondary control, read from the sheet; every surface it sits on, both themes
const edgeRatios = (sheet: string, selector: RegExp) => {
  const rule = css(sheet).split("}").find((chunk) => selector.test(chunk.split("{")[0] ?? ""));
  const token = rule?.match(/border-color:\s*var\((--[\w-]+)\)/)?.[1];
  if (!token) throw new Error(`no border-color token in ${sheet} for ${selector}`);
  return ([0, 1] as const).flatMap((side) => ["--g1-bg", "--g1-bg-subtle", "--g1-sidebar"].map((name) => {
    const surface = resolve(name, side);
    return Math.round(contrast(over(resolve(token, side), surface), surface) * 100) / 100;
  }));
};

// a secondary button's 1px edge is its only shape at rest: 3:1 against every surface (WCAG non-text contrast)
test("the secondary button edge and the empty-chat starter edge read at 3:1 on every surface, light and dark", () => {
  const secondary = edgeRatios("style.css", /:where\(\.ui-button:not\(\.ui-button-primary/);
  const starter = edgeRatios("chat/transcript.css", /^\s*\.chat-starters button\s*$/);
  expect([secondary.filter((ratio) => ratio < 3), starter.filter((ratio) => ratio < 3)]).toEqual([[], []]);
  expect(secondary).toEqual([4.11, 3.77, 3.77, 5.21, 4.41, 4.13]);
  expect(starter).toEqual(secondary);
});
