import { expect, test } from "bun:test";
import { createPageDetailOwner } from "./pageDetailOwner";

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const detail = (id: string, title: string) => ({ id, route: `/${id}`, title, archived_at: null, code: { version: 2, digest: "d" } });

test("a malformed or other-page answer is an error, and a missing page is missing", async () => {
  const answers: Record<string, () => Response> = {
    bad: () => Response.json({ id: "bad", title: 7 }),
    other: () => Response.json(detail("someone-else", "Other")),
    gone: () => Response.json({}, { status: 404 }),
  };
  const owner = createPageDetailOwner({ fetcher: async (input) => answers[String(input).split("/").pop()!]!() });
  for (const [id, phase] of [["bad", "error"], ["other", "error"], ["gone", "missing"]] as const) {
    owner.select(id);
    await settled();
    expect(owner.getSnapshot()).toMatchObject({ id, phase, page: null });
  }
});

test("a late answer for an earlier tab does not replace the selected tab", async () => {
  const pending = new Map<string, (response: Response) => void>();
  const owner = createPageDetailOwner({
    fetcher: (input) => new Promise((resolve) => pending.set(String(input).split("/").pop()!, resolve)),
  });
  owner.select("first");
  owner.select("second");
  pending.get("second")!(Response.json(detail("second", "Second")));
  await settled();
  const selected = { id: "second", phase: "ready", page: { id: "second", title: "Second", code: { version: 2 } } };
  pending.get("first")!(Response.json(detail("first", "First")));
  await settled();
  expect(owner.getSnapshot()).toMatchObject(selected);
  owner.select("third");
  owner.select("second");
  pending.get("second")!(Response.json(detail("second", "Second")));
  await settled();
  pending.get("third")!(Response.json({}, { status: 404 }));
  await settled();
  expect(owner.getSnapshot()).toMatchObject(selected);
});

test("a failed read reads again once when the server answers again", async () => {
  let up = false;
  let reachable = true;
  const listeners = new Set<() => void>();
  const reach = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => reachable,
  };
  const tell = (next: boolean) => { reachable = next; listeners.forEach((listener) => listener()); };
  let reads = 0;
  const owner = createPageDetailOwner({
    reach,
    fetcher: async () => {
      reads++;
      if (!up) throw new TypeError("Failed to fetch");
      return Response.json(detail("p", "Page"));
    },
  });
  owner.select("p");
  await settled();
  expect(owner.getSnapshot()).toMatchObject({ id: "p", phase: "error" });
  tell(false);
  up = true;
  tell(true);
  await settled();
  expect([reads, owner.getSnapshot().phase]).toEqual([2, "ready"]);
  // ready: the next server return reads nothing
  tell(false);
  tell(true);
  await settled();
  expect(reads).toBe(2);
});
