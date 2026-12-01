import { expect, test } from "bun:test";
import { createClient } from "@fulcrum/zeta";
import { FEATURES } from "../zeta/connection";
import { historyImageLoader } from "./mediaStore";

// synthetic bytes; zeta's media type is webp although the stored name says png, so the blob type must come from zeta
const IMAGE = Uint8Array.from({ length: 10 }, (_, index) => index + 1);
const CHUNK = 4;
type Read = { handle: string; offset: number };
type Content = { size?: number; missing?: boolean; notOwned?: boolean };

/** A fake zeta: it grants the asked features it offers, and serves content_read in CHUNK-byte chunks. */
async function fakeZeta(content: Content = {}) {
  let receive!: (text: string) => void;
  const reads: Read[] = [];
  const reply = (message: unknown) => queueMicrotask(() => receive(JSON.stringify(message)));
  const client = createClient({
    onMessage(callback) { receive = callback; },
    close() {},
    send(text) {
      const { id, method, params } = JSON.parse(text);
      if (method === "hello") {
        const offered = ["session_history_fidelity", "content_read"];
        reply({ jsonrpc: "2.0", id, result: { protocol_version: "1.2", capabilities: { features: params.features.filter((name: string) => offered.includes(name)) } } });
        return;
      }
      if (method !== "content_read") throw new Error(`unexpected ${method}`);
      reads.push(params);
      // zeta f5efa62d: content_read reads the connection's own session (connections.py:1083-1100), so a tab that does not
      // hold the chat gets "session is not active"
      if (content.notOwned) { reply({ jsonrpc: "2.0", id, error: { code: -32003, message: "session is not active" } }); return; }
      if (content.missing) { reply({ jsonrpc: "2.0", id, error: { code: -32012, message: "content not found", data: { code: "content_not_found" } } }); return; }
      const size = content.size ?? IMAGE.length;
      const data = IMAGE.subarray(params.offset, params.offset + CHUNK);
      const next = params.offset + data.length;
      reply({ jsonrpc: "2.0", id, result: { handle: params.handle, media_type: "image/webp", title: "shot.png", size, offset: params.offset, data: btoa(String.fromCharCode(...data)), next_offset: next, eof: next >= size } });
    },
  });
  await client.hello(FEATURES);
  return { client, reads };
}

test("history images read all chunks and keep Zeta's media type", async () => {
  const { client, reads } = await fakeZeta();
  const blob = await historyImageLoader(client)!("mc:u-1:1", new AbortController().signal);
  expect(reads).toEqual([{ handle: "mc:u-1:1", offset: 0 }, { handle: "mc:u-1:1", offset: 4 }, { handle: "mc:u-1:1", offset: 8 }]);
  expect(blob.type).toBe("image/webp");
  expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([...IMAGE]);
});

test("an image over the cap reads only its first chunk", async () => {
  const { client, reads } = await fakeZeta({ size: 8 * 1024 * 1024 + 1 });
  await expect(historyImageLoader(client)!("mc:u-1:1", new AbortController().signal)).rejects.toBeInstanceOf(Error);
  expect(reads).toEqual([{ handle: "mc:u-1:1", offset: 0 }]);
});

test("a missing history image is classified as unavailable", async () => {
  const { client } = await fakeZeta({ missing: true });
  await expect(historyImageLoader(client)!("mc:u-1:1", new AbortController().signal)).rejects.toMatchObject({ code: "not_available" });
});

test("a tab that does not hold the chat receives a retryable read refusal", async () => {
  const { client, reads } = await fakeZeta({ notOwned: true });
  await expect(historyImageLoader(client)!("mc:u-1:1", new AbortController().signal)).rejects.toMatchObject({ code: -32003, message: "session is not active" });
  expect(reads).toEqual([{ handle: "mc:u-1:1", offset: 0 }]);
});
