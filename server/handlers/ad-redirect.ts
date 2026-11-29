import { adRedirect } from '../utils/ad-redirect'
import { recordTraffic } from '../utils/traffic'

export default defineEventHandler((event) => {
  const config = useRuntimeConfig(event)
  const placement = getRouterParam(event, 'placement')
  const response = adRedirect(
    placement,
    config.public.ads === true,
    config.adDestination,
    config.public.bannerCreatives,
    getQuery(event).creative,
  )
  // A 302 to the homepage is the no-ad fallback, not a delivered click; only a real destination counts.
  const delivered = response.status === 302 && response.headers.get('location') !== 'https://kwip.fyi/'
  recordTraffic(event, 'click', placement ?? 'unknown', delivered ? 'ok' : 'stale')
  return response
})
