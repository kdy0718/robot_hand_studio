// Resolves asset paths against Vite's BASE_URL so local dev ('/') and
// GitHub Pages ('/robot_hand_studio/') both resolve without 404.

export function normalizeBaseUrl(baseUrl: string | undefined): string {
  let base = typeof baseUrl === 'string' && baseUrl.length > 0 ? baseUrl : '/';
  if (!base.endsWith('/')) base += '/';
  return base;
}

/** Strips leading './' and '/' so the path is always relative to `assets/`. */
export function normalizeRelativePath(relativePath: string): string {
  let p = relativePath.trim().replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  while (p.startsWith('/')) p = p.slice(1);
  return p;
}

/** `${BASE_URL}assets/${relativePath}` with slash normalization. */
export function resolveAssetUrl(relativePath: string, baseUrl: string = import.meta.env.BASE_URL): string {
  return `${normalizeBaseUrl(baseUrl)}assets/${normalizeRelativePath(relativePath)}`;
}
