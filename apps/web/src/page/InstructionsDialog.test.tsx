import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, test } from "bun:test";
import { PageCrumbMenu } from "./PageArchive";

const { act, createElement } = await import("react");
const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");

const originalFetch = globalThis.fetch;
const originalConfirm = window.confirm;
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  globalThis.fetch = originalFetch;
  window.confirm = originalConfirm;
});

type Call = { url: string; method: string; body: unknown; cache?: string };

// a fake achilles: one AGENTS.md per page id, read and written like the server does,
// with the file text standing in for its sha256 etag
const etag = (text: string | undefined) => text === undefined ? null : `sha:${text}`;
function fakeDisk(files: Record<string, string>) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as { text: string; base: string | null } : undefined;
    calls.push({ url, method, body, cache: init?.cache });
    const id = decodeURIComponent(url.split("/")[3]);
    if (method === "PUT") {
      if (body!.base !== etag(files[id])) return new Response("AGENTS.md changed on disk", { status: 409 });
      if (body!.text.trim()) files[id] = body!.text; else delete files[id];
    }
    const text = files[id];
    return Response.json({ text: text ?? "", exists: text !== undefined, updated_at: text === undefined ? null : "2026-01-01T00:00:00+00:00", etag: etag(text) });
  }) as typeof fetch;
  return calls;
}

async function openDialog(page = { id: "reading", title: "reading list" }, canWrite = true) {
  const view = render(createElement(PageCrumbMenu, { page, onChanged: () => {}, canWrite, readOnlyReason: "this tab is read-only" }));
  const trigger = view.getByRole("button", { name: page.title });
  fireEvent.click(trigger);
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Edit instructions" })); });
  const dialog = view.getByRole("dialog", { name: "Page instructions" });
  return { view, trigger, dialog };
}
const textarea = (view: ReturnType<typeof render>) => view.getByRole("textbox", { name: "Instructions" }) as HTMLTextAreaElement;

test("the dialog opens with the text on disk, read fresh, and says when it applies", async () => {
  const files = { reading: "answer in french\n" };
  const calls = fakeDisk(files);
  const { view, trigger, dialog } = await openDialog();
  await waitFor(() => expect(textarea(view).value).toBe("answer in french\n"), { timeout: 1000 });
  expect(calls).toEqual([{ url: "/api/pages/reading/instructions", method: "GET", body: undefined, cache: "no-store" }]);
  expect(dialog.textContent).toContain("Applies to new chats and to chats when you open them again.");
  // the agent edits the file between opens: the next open shows the disk, not the old copy
  files.reading = "answer in german\n";
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(view.queryByRole("dialog")).toBeNull();
  fireEvent.click(trigger);
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Edit instructions" })); });
  await waitFor(() => expect(textarea(view).value).toBe("answer in german\n"), { timeout: 1000 });
  expect(calls.map((call) => call.method)).toEqual(["GET", "GET"]);
});

test("save sends the text with PUT, Cmd+Enter saves too, and the dialog says saved", async () => {
  const files: Record<string, string> = {};
  const calls = fakeDisk(files);
  const { view, dialog } = await openDialog();
  await waitFor(() => expect(textarea(view).value).toBe(""), { timeout: 1000 });
  fireEvent.change(textarea(view), { target: { value: "be brief" } });
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Save" })); });
  await waitFor(() => expect(view.getByRole("status").textContent).toBe("Saved"), { timeout: 1000 });
  expect(calls[1]).toEqual({ url: "/api/pages/reading/instructions", method: "PUT", body: { text: "be brief", base: null }, cache: undefined });
  expect(files.reading).toBe("be brief");
  fireEvent.change(textarea(view), { target: { value: "be very brief" } });
  await act(async () => { fireEvent.keyDown(textarea(view), { key: "Enter", metaKey: true }); });
  await waitFor(() => expect(files.reading).toBe("be very brief"), { timeout: 1000 });
  expect(dialog.textContent).toContain("Saved");
});

test("empty text says it removes the file, and saving it deletes the file and shows the empty state", async () => {
  const files: Record<string, string> = { reading: "old rules" };
  const calls = fakeDisk(files);
  const { view } = await openDialog();
  await waitFor(() => expect(textarea(view).value).toBe("old rules"), { timeout: 1000 });
  fireEvent.change(textarea(view), { target: { value: "  \n" } });
  expect(view.getByRole("note").textContent).toBe("Empty text removes the instructions.");
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Save" })); });
  await waitFor(() => expect(view.getByRole("status").textContent).toBe("Instructions removed"), { timeout: 1000 });
  expect(calls[1].body).toEqual({ text: "  \n", base: "sha:old rules" });
  expect(files).toEqual({});
  expect(textarea(view).value).toBe("");
  expect(view.queryByRole("note")).toBeNull();
});

test("another page's dialog reads and writes its own page only", async () => {
  const files: Record<string, string> = { reading: "reading rules" };
  const calls = fakeDisk(files);
  const { view } = await openDialog({ id: "other page", title: "other" });
  await waitFor(() => expect(view.queryByRole("textbox", { name: "Instructions" })).not.toBeNull(), { timeout: 1000 });
  expect(textarea(view).value).toBe("");
  fireEvent.change(textarea(view), { target: { value: "other rules" } });
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Save" })); });
  await waitFor(() => expect(files["other page"]).toBe("other rules"), { timeout: 1000 });
  expect(files.reading).toBe("reading rules");
  expect(calls.map((call) => call.url)).toEqual(["/api/pages/other%20page/instructions", "/api/pages/other%20page/instructions"]);
});

test("esc closes and focus returns to the menu button; unsaved text asks first", async () => {
  fakeDisk({ reading: "rules" });
  const { view, trigger, dialog } = await openDialog();
  await waitFor(() => expect(textarea(view).value).toBe("rules"), { timeout: 1000 });
  fireEvent.change(textarea(view), { target: { value: "rules, edited" } });
  const asked: string[] = [];
  window.confirm = (question?: string) => { asked.push(String(question)); return false; };
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(asked).toEqual(["Discard your changes to the instructions?"]);
  expect(view.queryByRole("dialog")).not.toBeNull();
  window.confirm = () => true;
  // focus sits inside the open dialog, as in a browser (Happy DOM's showModal moves none)
  textarea(view).focus();
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("a read-only tab shows the text but cannot save", async () => {
  const calls = fakeDisk({ reading: "rules" });
  const { view, dialog } = await openDialog(undefined, false);
  await waitFor(() => expect(textarea(view).value).toBe("rules"), { timeout: 1000 });
  expect(textarea(view).readOnly).toBe(true);
  expect(view.queryByRole("button", { name: "Save" })).toBeNull();
  expect(view.getByRole("note").textContent).toBe("this tab is read-only");
  await act(async () => { fireEvent.keyDown(textarea(view), { key: "Enter", ctrlKey: true }); });
  expect(calls.map((call) => call.method)).toEqual(["GET"]);
  expect(dialog.textContent).toContain("Applies to new chats");
});

test("a load error shows the server's reason instead of an editor", async () => {
  globalThis.fetch = (async () => new Response("AGENTS.md is not a plain file", { status: 409 })) as unknown as typeof fetch;
  const { view } = await openDialog();
  await waitFor(() => expect(view.getByRole("alert").textContent).toBe("AGENTS.md is not a plain file"), { timeout: 1000 });
  expect(view.queryByRole("textbox", { name: "Instructions" })).toBeNull();
});

test("a save over a file the agent changed meanwhile shows a note, and Reload reads the disk again", async () => {
  const files: Record<string, string> = { reading: "old rules" };
  const calls = fakeDisk(files);
  const { view } = await openDialog();
  await waitFor(() => expect(textarea(view).value).toBe("old rules"), { timeout: 1000 });
  files.reading = "the agent's rules";
  fireEvent.change(textarea(view), { target: { value: "my rules" } });
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Save" })); });
  await waitFor(() => expect(view.getByRole("alert").textContent).toBe("The instructions changed on disk. Reload to see them."), { timeout: 1000 });
  expect(calls[1].body).toEqual({ text: "my rules", base: "sha:old rules" });
  expect(files.reading).toBe("the agent's rules");
  expect(textarea(view).value).toBe("my rules");
  // reload throws away the unsaved text, so it asks first; "no" keeps everything as it is
  const asked: string[] = [];
  window.confirm = (message?: string) => { asked.push(String(message)); return false; };
  fireEvent.click(view.getByRole("button", { name: "Reload" }));
  expect(asked).toEqual(["Discard your changes to the instructions?"]);
  expect(calls.length).toBe(2);
  expect(textarea(view).value).toBe("my rules");
  window.confirm = () => true;
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Reload" })); });
  await waitFor(() => expect(textarea(view).value).toBe("the agent's rules"), { timeout: 1000 });
  expect(calls.map((call) => call.method)).toEqual(["GET", "PUT", "GET"]);
  expect(view.queryByRole("button", { name: "Reload" })).toBeNull();
  expect(view.queryByRole("alert")).toBeNull();
  expect(document.activeElement).toBe(textarea(view));
  // the reloaded version is the new base: the next save goes through
  fireEvent.change(textarea(view), { target: { value: "merged rules" } });
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Save" })); });
  await waitFor(() => expect(files.reading).toBe("merged rules"), { timeout: 1000 });
  expect(calls[3].body).toEqual({ text: "merged rules", base: "sha:the agent's rules" });
});
