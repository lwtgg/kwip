import { lookupEdgePage } from '../utils/edge-cache-handler'
import { getPageRequest } from '../utils/page-request'

// Nitro runs this after request-traffic.ts, so a hit still handles internal cookies.
export default defineEventHandler(event => {
  const request = getPageRequest(event)
  if (request?.path === '/sitemap.xml') return lookupEdgePage(event, request.candidate)
})
