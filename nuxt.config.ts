import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { feedDetailPath, type FeedCollection } from './server/utils/feed-path'

import tailwindcss from '@tailwindcss/vite'

const seedDetailPaths = (['streams', 'vods'] as const).flatMap((collection: FeedCollection) => {
  const directory = new URL(`./public/feed-cache/${collection}/`, import.meta.url)
  try {
    return readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap((entry) => {
      if (!entry.isFile() || !entry.name.endsWith('.json')) return []
      const parent = entry.parentPath.slice(decodeURIComponent(directory.pathname).length)
      const path = feedDetailPath(collection, [parent, entry.name.slice(0, -5)].filter(Boolean).join('/'))
      return path ? [path] : []
    }).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return []
  }
})

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  // app/ srcDir, root server/ dir
  future: { compatibilityVersion: 4 },
  ssr: true,
  devtools: { enabled: false },
  css: ['~/assets/css/theme.css'],
  vite: { plugins: [tailwindcss()] },
  hooks: {
    'nitro:config'(config) {
      // Workers use public/_headers; these defaults are for Nitro's Node static handler.
      // Nitro accepts node_server as well as node-server, and only normalises it after this hook.
      if (/^node[-_]server$/.test(String(config.preset ?? '').toLowerCase())) {
        config.routeRules = {
          ...config.routeRules,
          '/_nuxt/**': { headers: { 'cache-control': 'public, max-age=31536000, immutable' } },
          '/_nuxt/builds/latest.json': { headers: { 'cache-control': 'public, max-age=1' } },
        }
      }
      // Let missing chunks fall through to our no-store 404. Nitro/Cloudflare
      // still serve existing assets from the manifest, before app middleware.
      for (const asset of config.publicAssets ?? []) {
        if (asset?.baseURL?.startsWith('/_nuxt')) asset.fallthrough = true
      }
      if (!config.renderer) return
      config.alias = { ...config.alias, '#kwip-nuxt-renderer': config.renderer }
      config.renderer = fileURLToPath(new URL('./server/handlers/page-renderer.ts', import.meta.url))
    },
  },
  nitro: {
    // Rule 7: node-server stays usable via NITRO_PRESET=node-server
    preset: process.env.NITRO_PRESET || 'cloudflare_module',
    handlers: [{
      route: '/api/scores',
      method: 'get',
      handler: fileURLToPath(new URL('./server/handlers/scores.ts', import.meta.url)),
    }, {
      route: '/api/game-stats',
      method: 'get',
      handler: fileURLToPath(new URL('./server/handlers/game-stats.ts', import.meta.url)),
    }, {
      route: '/api/game-stats/**',
      method: 'get',
      handler: fileURLToPath(new URL('./server/handlers/game-stats.ts', import.meta.url)),
    }, {
      route: '/go/:placement',
      method: 'get',
      handler: fileURLToPath(new URL('./server/handlers/ad-redirect.ts', import.meta.url)),
    }, {
      route: '/banners/:file',
      method: 'head',
      handler: fileURLToPath(new URL('./server/handlers/banner-image.ts', import.meta.url)),
    }, {
      route: '/banners/:file',
      method: 'get',
      handler: fileURLToPath(new URL('./server/handlers/banner-image.ts', import.meta.url)),
    }],
    routeRules: {
      '/sitemap.xml': { headers: { 'cache-control': 'public, max-age=30, stale-while-revalidate=300' } },
      '/robots.txt': { headers: { 'cache-control': 'public, max-age=30, stale-while-revalidate=300' } },
      '/api/**': { headers: { 'cache-control': 'no-store' } },
      '/go/**': { headers: { 'cache-control': 'no-store' } },
    },
  },
  runtimeConfig: {
    feedSnapshotBinding: 'FEED_SNAPSHOTS',
    gameStatsBinding: 'GAME_STATS',
    seedDetailPaths,
    adDestination: '',
    public: {
      ads: false,
      liveScores: false,
      liveGameStats: false,
      bannerCreatives: {
        'home-banner': { image: '', alt: '', destination: '' },
        'event-banner': { image: '', alt: '', destination: '' },
        'vods-banner': { image: '', alt: '', destination: '' },
      },
      siteName: process.env.NUXT_PUBLIC_SITE_NAME || 'kwip',
      canonicalHost: process.env.NUXT_PUBLIC_CANONICAL_HOST || 'kwip.fyi',
      feedBase: process.env.NUXT_PUBLIC_FEED_BASE || '/api/feed',
      feedMirrorBase: process.env.NUXT_PUBLIC_FEED_MIRROR_BASE || '',
    },
  },
})
