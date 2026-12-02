import { getRequestURL, type H3Event } from 'h3'

// Cloudflare's ingress URL supplies the authority and scheme on custom domains.
export function ingressURL(event: H3Event): URL {
  const request: Request | undefined = event.context.cloudflare?.request
  return request ? new URL(request.url) : getRequestURL(event)
}

export function canonicalOrigin(event: H3Event): string {
  const host = (useRuntimeConfig(event).public.canonicalHost || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
  return `https://${host}`
}
