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
