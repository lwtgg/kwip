import domains from '../../public/domains.json'
import { adClickResult, adRedirect } from '../utils/ad-redirect'
import { recordTraffic } from '../utils/traffic'

export default defineEventHandler((event) => {
  const config = useRuntimeConfig(event)
  const placement = getRouterParam(event, 'placement')
  const response = adRedirect(
    placement,
    config.public.ads === true,
    config.adDestination,
    config.public.canonicalHost,
    config.public.bannerCreatives,
    getQuery(event).creative,
  )
  recordTraffic(event, 'click', placement ?? 'unknown', adClickResult(response, config.public.canonicalHost, domains.mirrors))
  return response
})
