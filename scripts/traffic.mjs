#!/usr/bin/env node
// First-party traffic report over the `kwip_traffic` Analytics Engine dataset.
//
//   node scripts/traffic.mjs [days] [--json]
//
// Headline numbers are public sessions only (the `?internal=1` cookie is stripped) and human only;
// bots and internal sessions are printed separately. Needs CLOUDFLARE_API_TOKEN, or the OAuth token
// wrangler already stored locally.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { categoryPage, categorySlugCharacters, exactPages, excludedExtensions, nestedPages, singleSegmentPages, trafficTargetLimit } from '../shared/utils/traffic-paths.mjs'

const ACCOUNT = '4d5fc2cd7d7993bab1bb9e63cd1b1ce8'
const DATASET = 'kwip_traffic'
const flags = new Set(process.argv.slice(2).filter(arg => arg.startsWith('--')))
const days = Math.max(1, Math.min(90, Number(process.argv.find(arg => /^\d+$/.test(arg)) ?? 7)))
const json = flags.has('--json')

function token() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN
  const path = join(homedir(), 'Library/Preferences/.wrangler/config/default.toml')
  const match = /oauth_token = "(.*)"/.exec(readFileSync(path, 'utf8'))
  if (!match) throw new Error('no CLOUDFLARE_API_TOKEN and no wrangler OAuth token at ' + path)
  return match[1]
}

// Project the character set once to keep the position checks under the SQL request limit.
// Analytics Engine returns position 1 for an empty needle, so offsets past the end pass.
// The path shape and the double-slash exclusion allow a slash only at the end.
const categoryPrefixLength = categoryPage.length + 1
const allowedCategoryCharacters = `${categorySlugCharacters}/`
const trafficRows = `(SELECT *, lower(blob2) AS target_path, '${allowedCategoryCharacters}' AS chars FROM ${DATASET})`
const validCategoryLength = `length(blob2) <= ${categoryPrefixLength + trafficTargetLimit} + if(endsWith(blob2, '/'), 1, 0)`
const validCategoryCharacters = Array.from({ length: trafficTargetLimit + 1 }, (_, index) => {
  const offset = categoryPrefixLength + index + 1
  return `position(substring(target_path,${offset},1) IN chars)>0`
}).join(' AND ')
const paths = exactPages.flatMap(path => path === '/' ? [path] : [path, path + '/'])
const pageShape = [
  `lower(blob2) IN (${paths.map(path => `'${path}'`).join(', ')})`,
  ...singleSegmentPages.map(path => {
    const validSlug = path === categoryPage ? ` AND ${validCategoryLength} AND ${validCategoryCharacters}` : ''
    return `(blob2 ILIKE '${path}/_%' AND blob2 NOT ILIKE '${path}/_%/_%'${validSlug})`
  }),
  ...nestedPages.map(path => `blob2 ILIKE '${path}/_%'`),
].join(' OR ')
const fileExclusion = excludedExtensions.flatMap(ext => [`blob2 NOT ILIKE '%.${ext}'`, `blob2 NOT ILIKE '%.${ext}/'`]).join(' AND ')
const allowedTraffic = `(blob1 = 'click' OR (blob1 = 'page' AND (${pageShape}) AND blob2 NOT LIKE '%//%' AND ${fileExclusion}))`

// blob4 is the visibility (`public`/`internal`), blob7 the class (`human`/`bot`).
const where = `${allowedTraffic} AND blob4 = 'public' AND blob7 = 'human' AND timestamp > NOW() - INTERVAL '${days}' DAY`

async function query(sql) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/analytics_engine/sql`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token()}` },
    body: `${sql.replaceAll('{dataset}', trafficRows)} FORMAT JSON`,
  })
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`)
  return (await response.json()).data
}

const [byDay, byTarget, byReferer, byCountry, hidden, pages] = await Promise.all([
  query(`SELECT toDate(timestamp) AS day,
           if(blob1 = 'page', 'pages', if(blob3 = 'ok', 'clicks', if(blob3 = 'house', 'house', 'stale'))) AS kind,
           SUM(_sample_interval) AS n
         FROM {dataset} WHERE ${where} GROUP BY day, kind ORDER BY day`),
  query(`SELECT blob2 AS target, SUM(_sample_interval) AS n FROM {dataset}
         WHERE ${where} AND blob1 = 'click' AND blob3 = 'ok' GROUP BY target ORDER BY n DESC LIMIT 15`),
  query(`SELECT blob6 AS referer, SUM(_sample_interval) AS n FROM {dataset}
         WHERE ${where} AND blob6 != '' GROUP BY referer ORDER BY n DESC LIMIT 15`),
  query(`SELECT blob5 AS country, SUM(_sample_interval) AS n FROM {dataset}
         WHERE ${where} GROUP BY country ORDER BY n DESC LIMIT 10`),
  query(`SELECT if(blob4 = 'internal', 'internal', 'bot') AS hidden, SUM(_sample_interval) AS n FROM {dataset}
         WHERE ${allowedTraffic} AND (blob4 != 'public' OR blob7 = 'bot') AND timestamp > NOW() - INTERVAL '${days}' DAY
         GROUP BY hidden`),
  query(`SELECT blob2 AS path, SUM(_sample_interval) AS n FROM {dataset}
         WHERE ${where} AND blob1 = 'page' GROUP BY path ORDER BY n DESC LIMIT 15`),
])

if (json) {
  console.log(JSON.stringify({ days, byDay, byTarget, byReferer, byCountry, hidden, pages }, null, 2))
  process.exit(0)
}

const total = rows => rows.reduce((sum, row) => sum + Number(row.n), 0)
console.log(`kwip traffic, last ${days} days (public humans, sample-weighted)`)
console.log(`pages ${total(byDay.filter(row => row.kind === 'pages'))} · ad clicks ${total(byDay.filter(row => row.kind === 'clicks'))} · house clicks ${total(byDay.filter(row => row.kind === 'house'))} · stale clicks ${total(byDay.filter(row => row.kind === 'stale'))}`)
console.log(`hidden: ${hidden.map(row => `${row.hidden} ${row.n}`).join(' · ') || 'none'}`)
if (byDay.length) {
  console.log('\nby day (pages / clicks / house / stale)')
  const perDay = new Map()
  for (const row of byDay) {
    const entry = perDay.get(row.day) ?? { day: row.day, pages: 0, clicks: 0, house: 0, stale: 0 }
    entry[row.kind] = Number(row.n)
    perDay.set(row.day, entry)
  }
  for (const entry of perDay.values()) console.log(`  ${entry.day}  ${entry.pages} / ${entry.clicks} / ${entry.house} / ${entry.stale}`)
}
const table = (title, rows, key) => {
  if (!rows.length) return
  console.log(`\n${title}`)
  for (const row of rows) console.log(`  ${String(row[key] || '(direct)').padEnd(40)} ${row.n}`)
}
table('pages', pages, 'path')
table('ad clicks', byTarget, 'target')
table('referrers', byReferer, 'referer')
table('countries', byCountry, 'country')
