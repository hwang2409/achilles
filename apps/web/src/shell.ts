const meta = document.querySelector<HTMLMetaElement>('meta[name="achilles-shell"]');
const token = meta?.content;
meta?.remove();

export function shellHeaders(): HeadersInit {
  return token ? { "X-Achilles-Shell": token } : {};
}
