import { shellHeaders } from "../shell";

/** The first paragraph of a project folder's README from achilles, or null: no README, no prose, or any failure. */
export async function readReadme(path: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch(`/api/project-readme?path=${encodeURIComponent(path)}`, { headers: shellHeaders(), cache: "no-store", signal });
    if (!response.ok) return null;
    const readme = ((await response.json()) as { readme?: unknown } | null)?.readme;
    return typeof readme === "string" && readme.trim() ? readme : null;
  } catch {
    return null;
  }
}
