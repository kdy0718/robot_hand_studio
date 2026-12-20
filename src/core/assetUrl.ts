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

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const FORBIDDEN_CHARS = /[:?#]/;

function hasDotDotSegment(p: string): boolean {
  return p.split(/[\\/]/).includes('..');
}

/**
 * Confines an asset path to `assets/`: rejects empty paths, control characters, `:`, `?`, `#`,
 * protocol-relative `//` or `\\`, and `..` segments, including percent-encoded forms (`%2e%2e`, `..%2f`),
 * checked over up to two decoding passes. Returns the normalized relative path.
 */
export function validateRelativeAssetPath(relativePath: string): string {
  if (typeof relativePath !== 'string') throw new Error('Asset path must be a string');
  const raw = relativePath.trim();
  if (raw.length === 0) throw new Error('Asset path must not be empty');
  if (CONTROL_CHARS.test(raw) || FORBIDDEN_CHARS.test(raw)) {
    throw new Error(`Asset path contains forbidden characters: ${relativePath}`);
  }
  if (raw.startsWith('//') || raw.startsWith('\\\\')) throw new Error(`Asset path must not be protocol-relative: ${relativePath}`);
  if (hasDotDotSegment(raw)) throw new Error(`Asset path must not contain '..': ${relativePath}`);

  let decoded = raw;
  for (let pass = 0; pass < 2; pass++) {
    decoded = decodeURIComponent(decoded); // throws URIError (an Error) on malformed percent sequences
    if (CONTROL_CHARS.test(decoded) || FORBIDDEN_CHARS.test(decoded)) {
      throw new Error(`Asset path contains forbidden characters: ${relativePath}`);
    }
    if (hasDotDotSegment(decoded)) throw new Error(`Asset path must not contain '..': ${relativePath}`);
  }

  const normalized = normalizeRelativePath(raw);
  if (normalized.length === 0 || normalized.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`Invalid asset path: ${relativePath}`);
  }
  return normalized;
}

/** `${BASE_URL}assets/${relativePath}` with slash normalization; the path is validated to stay under `assets/`. */
export function resolveAssetUrl(relativePath: string, baseUrl: string = import.meta.env.BASE_URL): string {
  return `${normalizeBaseUrl(baseUrl)}assets/${validateRelativeAssetPath(relativePath)}`;
}
