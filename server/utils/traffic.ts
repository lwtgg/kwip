import type { H3Event } from 'h3'
import { getCookie, getRequestHeader, getRequestURL, getResponseHeader, getResponseStatus } from 'h3'
import { categoryPage, categorySlugCharacters, exactPages, excludedExtensions, nestedPages, singleSegmentPages, trafficTargetLimit } from '../../shared/utils/traffic-paths.mjs'

// Only the two fields this file touches; the real binding has more.
type TrafficTracker = {
  writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void
}

type TrafficEnv = { TRACKING?: TrafficTracker }

// Search engine and preview crawlers still count, but are separated in every report: they are not readers.
const botPattern = /bot|crawl|spider|slurp|headless|monitor|preview|facebookexternalhit|curl|wget|python-requests/i
const pagePath = Symbol('trafficPage')
type PageVisit = { path: string; internal: boolean }
type TrafficContext = H3Event['context'] & { [pagePath]?: PageVisit }
const skipSuffix = new RegExp(`[.](?:${excludedExtensions.join('|')})$`, 'i')
const categorySlug = new RegExp(`^[${categorySlugCharacters}]+$`, 'i')

export function isInternalVisit(event: H3Event) {
  const url = getRequestURL(event)
  const flag = url.searchParams.get('internal')
  if (flag === '1' || flag === '0') return flag === '1'
  return getCookie(event, 'kwip_internal') === '1'
}

export function shouldCount(path: string, accept: string) {
  if (!accept.includes('text/html') || path.includes('//')) return false
  const normalized = path.toLowerCase().replace(/\/$/, '') || '/'
  if (skipSuffix.test(normalized)) return false
  const parts = normalized.split('/')
  const prefix = '/' + parts[1]
  if (prefix === categoryPage) {
    return parts.length === 3 && categorySlug.test(path.split('/')[2] ?? '')
  }
  return exactPages.includes(normalized) ||
    (parts.length === 3 && singleSegmentPages.includes(prefix)) ||
    (parts.length >= 3 && nestedPages.includes(prefix))
}

export function isBot(userAgent: string) {
  return botPattern.test(userAgent)
}

export function capturePageVisit(event: H3Event, path: string) {
  if (event.method !== 'GET' && event.method !== 'HEAD') return
  if (!shouldCount(path, getRequestHeader(event, 'accept') ?? '')) return
  // The renderer can rewrite the request URL for the cache key.
  const context: TrafficContext = event.context
  context[pagePath] = { path, internal: isInternalVisit(event) }
}

export function recordPageResponse(event: H3Event, body: unknown) {
  const context: TrafficContext = event.context
  const visit = context[pagePath]
  if (!visit) return
  const status = body instanceof Response ? body.status : getResponseStatus(event)
  const contentType = body instanceof Response ? body.headers.get('content-type') : getResponseHeader(event, 'content-type')
  if (status === 200 && typeof contentType === 'string' && contentType.startsWith('text/html')) {
    recordTraffic(event, 'page', visit.path, 'ok', visit.internal)
  }
}

// One point per page load or ad click. A dropped counter must never fail the page it counts.
export function recordTraffic(event: H3Event, kind: 'page' | 'click', target: string, result = 'ok', internal?: boolean) {
  // No binding outside Workers (the node-server escape hatch) means no counters, not a broken page.
  const tracker = (event.context.cloudflare?.env as TrafficEnv | undefined)?.TRACKING
  if (!tracker) return
  try {
    const reference = getRequestHeader(event, 'referer')
    let referer = ''
    if (reference) {
      try {
        referer = new URL(reference).hostname.slice(0, 80)
      } catch {
        // A malformed referer is not worth a second attempt.
      }
    }
    tracker.writeDataPoint({
      // Analytics Engine samples independently by index.
      indexes: [`${kind}:${target}`.slice(0, 96)],
      blobs: [
        kind,
        target.slice(0, trafficTargetLimit),
        result,
        (internal ?? isInternalVisit(event)) ? 'internal' : 'public',
        getRequestHeader(event, 'cf-ipcountry') ?? '',
        referer,
        botPattern.test(getRequestHeader(event, 'user-agent') ?? '') ? 'bot' : 'human',
      ],
      doubles: [1],
    })
  } catch {
    // Counting is best-effort.
  }
}
