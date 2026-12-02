// scripts (dev.test.ts, the real-zeta gate) import zeta/project.ts outside a browser, with no document
const meta = globalThis.document?.querySelector<HTMLMetaElement>('meta[name="achilles-shell"]');
const token = meta?.content;
meta?.remove();

export function shellHeaders(): HeadersInit {
  return token ? { "X-Achilles-Shell": token } : {};
}
