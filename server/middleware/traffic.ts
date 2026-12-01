import { isPageLoad, recordTraffic } from '../utils/traffic'

// Internal sessions are marked once with `?internal=1` and cleared with `?internal=0`; the cookie keeps
// our own browsing out of every count. The flag is read here, before the cache lookup, so a page served
// from the edge still sets it.
export default defineEventHandler((event) => {
  const url = getRequestURL(event)
  const flag = url.searchParams.get('internal')
  if (flag === '1') {
    setCookie(event, 'kwip_internal', '1', { maxAge: 60 * 60 * 24 * 365, sameSite: 'lax', secure: true, path: '/' })
  } else if (flag === '0') {
    deleteCookie(event, 'kwip_internal', { secure: true, path: '/' })
  }
  if (!isPageLoad(event)) return
  recordTraffic(event, 'page', url.pathname)
})
