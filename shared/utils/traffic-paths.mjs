// Public page routes. Keep the Worker and the historical report on the same allowlist.
export const exactPages = ['/', '/about', '/mirrors', '/vods']
export const categoryPage = '/c'
export const categorySlugCharacters = 'abcdefghijklmnopqrstuvwxyz0123456789-'
export const trafficTargetLimit = 120
export const singleSegmentPages = [categoryPage, '/vods']
export const nestedPages = ['/live']
export const excludedExtensions = [
  'js', 'mjs', 'css', 'map', 'json', 'xml', 'txt', 'webmanifest', 'ico', 'png',
  'jpg', 'jpeg', 'webp', 'avif', 'svg', 'woff', 'woff2',
]
