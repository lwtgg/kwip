// Treat encoded slashes as separators, collapse repeated separators, and drop
// trailing ones except at the root. Live, VOD and sitemap URLs all follow this rule.
export function canonicalPath(path: string): string {
  return path
    .replace(/%2f/gi, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '')
    .replace(/^\/(live|vods|c|about|mirrors|sitemap\.xml)(?=\/|$)/i, prefix => prefix.toLowerCase())
    .replace(/^\/c\/[^/]+$/, category => category.toLowerCase()) || '/'
}
