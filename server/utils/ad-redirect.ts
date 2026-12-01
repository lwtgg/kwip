import { bannerPlacements, getAdDestination, getBannerCreative, type BannerCreatives } from '../../shared/utils/banner.ts'

export function adClickResult(response: Response, canonicalHost: string, mirrors: readonly string[] = []): 'ok' | 'house' | 'stale' {
  const location = response.headers.get('location')
  if (response.status !== 302 || !location || location === canonicalHomepage(canonicalHost)) return 'stale'
  const host = siteHost(new URL(location).host)
  return host === siteHost(canonicalHost) || mirrors.some(mirror => siteHost(mirror) === host) ? 'house' : 'ok'
}

const siteHost = (host: string) => host.toLowerCase().replace(/^www[.]/, '')
const canonicalHomepage = (host: string) => `https://${host}/`

export function adRedirect(
  placement: string | undefined,
  enabled: boolean,
  destination: string,
  canonicalHost: string,
  bannerCreatives: BannerCreatives = {},
  creativeKey?: unknown,
): Response {
  const banner = bannerPlacements.find(candidate => candidate === placement)
  const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }
  let location = canonicalHomepage(canonicalHost)
  if (enabled && banner) {
    const creative = getBannerCreative(enabled, bannerCreatives, banner)
    if (!creative?.key || creative.key !== creativeKey) {
      return new Response('This advertisement is no longer available.', { status: 410, headers })
    }
    location = creative.destination
  } else if (enabled && (placement === 'source' || placement === 'play')) {
    location = getAdDestination(destination) ?? location
  }
  return new Response(null, {
    status: 302,
    headers: { ...headers, location },
  })
}
