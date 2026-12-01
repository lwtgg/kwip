import type { H3Event } from 'h3'

// Only the two fields this file touches; the real binding has more.
type TrafficTracker = {
  writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void
}

type TrafficEnv = { TRACKING?: TrafficTracker }

// Search engine and preview crawlers still count, but are separated in every report: they are not readers.
const botPattern = /bot|crawl|spider|slurp|headless|monitor|preview|facebookexternalhit|curl|wget|python-requests/i
// A page load, not a subresource or a machine endpoint. `/go/` is counted on its own.
const skipPrefix = /^\/(?:_nuxt|__nuxt|api|banners|fonts|favicon|cdn-cgi|go\/)/
const skipSuffix = /(?:\.js|\.mjs|\.css|\.map|\.json|\.xml|\.txt|\.webmanifest|\.ico|\.png|\.jpg|\.jpeg|\.webp|\.avif|\.svg|\.woff2?)$/i

// Common scanner probes can send the same Accept and User-Agent headers as browsers.
const scannerPath = /^\/(?:wp-admin|wp-login|wp-content|wp-includes|\.env|\.git|phpmyadmin|xmlrpc|\.terraform|docker-compose|config\.json)(?:[./]|$)|^\/(?:vendor|site)\//i

export function isInternalVisit(event: H3Event) {
  const url = getRequestURL(event)
  return url.searchParams.get('internal') === '1' || getCookie(event, 'kwip_internal') === '1'
}

export function shouldCount(path: string, accept: string) {
  if (skipPrefix.test(path) || skipSuffix.test(path) || scannerPath.test(path)) return false
  return accept.includes('text/html')
}

export function isBot(userAgent: string) {
  return botPattern.test(userAgent)
}

export function isPageLoad(event: H3Event) {
  if (event.method !== 'GET' && event.method !== 'HEAD') return false
  return shouldCount(getRequestURL(event).pathname, getRequestHeader(event, 'accept') ?? '')
}

// One point per page load or ad click. A dropped counter must never fail the page it counts.
export function recordTraffic(event: H3Event, kind: 'page' | 'click', target: string, result = 'ok') {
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
        target.slice(0, 120),
        result,
        isInternalVisit(event) ? 'internal' : 'public',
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
