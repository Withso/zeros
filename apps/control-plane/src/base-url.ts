/** `path` under the base's own path. A Zeros Dev preview's API base is
 * `https://<router>/p/<slot>/<lease>`, and `new URL("/x", base)` would drop that
 * prefix. As with a root-relative URL, the base's query and fragment are not kept,
 * so an origin-only base resolves exactly as before. */
export function joinBasePath(base: string | URL, path: string): URL {
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("Base path joins take one leading slash");
  const url = new URL(base), joined = new URL(url.pathname.replace(/\/+$/, "") + path, url);
  // A base path such as `//host` would otherwise resolve as another authority.
  if (joined.origin !== url.origin) throw new Error("Base path joins stay on the base origin");
  return joined;
}

/** The base without a trailing slash, so `${base}/path` and an origin-only
 * base (`https://api.example.test`) stay byte-identical to the origin. */
export function trimmedBase(url: URL): string {
  return url.origin + url.pathname.replace(/\/+$/, "");
}
