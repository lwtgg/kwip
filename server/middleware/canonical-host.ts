import { canonicalPath } from '../../shared/utils/canonical-path'
import { canonicalOrigin, ingressURL } from '../utils/canonical'
import { edgePageCandidate, lookupEdgePage } from '../utils/edge-cache-handler'
import { isNuxtPayload, startPageRequest } from '../utils/page-request'

const pagePath = /^\/(?:about|mirrors|c(?:\/.*)?|live(?:\/.*)?|vods(?:\/.*)?|sitemap\.xml)?$/
const LOCAL_DEV_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

export default defineEventHandler((event) => {
  const origin = canonicalOrigin(event)
  const canonicalHost = origin.slice('https://'.length)

  const url = ingressURL(event)
  const target = event.context.cloudflare?.request?.url ?? event.node.req.originalUrl ?? event.node.req.url ?? '/'
  const queryStart = target.indexOf('?')
  const query = queryStart === -1 ? '' : target.slice(queryStart)
  const path = /^\/api(?:\/|$)/i.test(url.pathname) ? url.pathname : canonicalPath(url.pathname)
  const requestHost = url.host.toLowerCase()
  const requestHostname = url.hostname.toLowerCase()
  const localDev = !LOCAL_DEV_HOSTNAMES.has(canonicalHost) && LOCAL_DEV_HOSTNAMES.has(requestHostname)

  // Existing build assets are served by the static handler or the assets binding.
  if (path.startsWith('/_nuxt/')) return new Response(null, {
    status: 404, headers: { 'cache-control': 'no-store' },
  })

  const mirror = canonicalHost && requestHost !== canonicalHost && !localDev
  // Keep development redirects on the local server so their targets can be tested there.
  if (mirror || path !== url.pathname) {
    return sendRedirect(event, (localDev ? url.origin : origin) + path + query, 301)
  }

  const candidate = edgePageCandidate(event, url)
  if (isNuxtPayload(path)) return lookupEdgePage(event, candidate)
  if (pagePath.test(path)) startPageRequest(event, path, candidate)
})
