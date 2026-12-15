import { ConvexHttpClient } from 'convex/browser'
import { makeFunctionReference } from 'convex/server'
import { BENCH_DEVICE } from '../convex/relayModel'

const OLD_RELAY_SECONDS_PER_FILE = 1.81
const PAGE = 200
const STATUS_PAGE = 100
const POLL_MS = 250
const GIVE_UP_MS = 10 * 60 * 1000
const BAR = 30
const DEFAULT_SOURCES = [
  'https://pbs.twimg.com/profile_images/1683899100922511378/5lY42eHs_400x400.jpg',
  'https://pbs.twimg.com/profile_images/1683325380441128960/yRsRRjGO_400x400.jpg',
  'https://pbs.twimg.com/profile_images/1590968738358079488/IY9Gx6Ok_400x400.jpg',
  'https://pbs.twimg.com/profile_banners/783214/1690175171/1500x500',
]

interface Item {
  deviceId: string
  mediaId: string
  sourceUrl: string
  path: string
  contentType: string
  budgetDay: string
  estimatedBytes: number
}
interface Job {
  mediaId: string
  status: 'queued' | 'uploading' | 'completed' | 'failed'
  failures: number
}
const probeBatch = makeFunctionReference<
  'action',
  { secret: string; sourceUrls: string[] },
  (number | null)[]
>('relayProbe:batch')
const submitBatch = makeFunctionReference<'mutation', { secret: string; items: Item[] }, object[]>(
  'relay:submitBatch',
)
const status = makeFunctionReference<
  'query',
  { secret: string; deviceId: string; mediaIds: string[] },
  Job[]
>('relay:status')

function pages<Value>(values: ReadonlyArray<Value>, size: number): Value[][] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, page) =>
    values.slice(page * size, (page + 1) * size),
  )
}
function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}
function duration(totalSeconds: number): string {
  if (totalSeconds < 90) return `${totalSeconds.toFixed(0)} s`
  return `${(totalSeconds / 60).toFixed(1)} min`
}
function convex(args: string[]): string {
  return Bun.spawnSync(['bunx', 'convex', ...args], { stderr: 'ignore' })
    .stdout.toString()
    .trim()
}
function count(report: string, key: string): number {
  return Number(new RegExp(`"?${key}"?:\\s*(\\d+)`).exec(report)?.[1] ?? 0)
}

const flags = process.argv.slice(2)
const keep = flags.includes('--keep')
const total = Number(flags.find((flag) => /^\d+$/.test(flag)) ?? 50)
const deployment = process.env.CONVEX_URL
if (!deployment) throw new Error('CONVEX_URL is not set; run this from backend/ with .env.local')
const secret = process.env.SYNC_SHARED_SECRET ?? convex(['env', 'get', 'SYNC_SHARED_SECRET'])
if (!secret) throw new Error('SYNC_SHARED_SECRET is unavailable')
const sources = process.env.RELAY_BENCH_URLS?.split(',').filter(Boolean) ?? DEFAULT_SOURCES
const client = new ConvexHttpClient(deployment)
const run = Date.now().toString(36)
const urls = Array.from({ length: total }, (_, index) => sources[index % sources.length] ?? '')

console.info(`Relay benchmark: ${total} files -> Google Drive via ${new URL(deployment).host}`)
const started = performance.now()
const sizes = (
  await Promise.all(
    pages(urls, PAGE).map((sourceUrls) => client.action(probeBatch, { secret, sourceUrls })),
  )
).flat()
const probedAt = performance.now()
console.info(`  sized ${total} sources in ${seconds(probedAt - started)}`)

const day = new Date().toISOString().slice(0, 10)
const items = urls.map((sourceUrl, index) => {
  const estimatedBytes = sizes[index]
  if (!estimatedBytes) throw new Error(`Source size unavailable for ${sourceUrl}`)
  return {
    deviceId: BENCH_DEVICE,
    mediaId: `bench-${run}-${index}`,
    sourceUrl,
    path: `relay-bench/relay-bench-${run}-${index}.jpg`,
    contentType: 'image/jpeg',
    budgetDay: day,
    estimatedBytes,
  }
})
await Promise.all(
  pages(items, PAGE).map((batch) => client.mutation(submitBatch, { secret, items: batch })),
)
const mediaIds = items.map((item) => item.mediaId)
let completed = 0
let failed = 0
let retries = 0
for (;;) {
  const jobs = (
    await Promise.all(
      pages(mediaIds, STATUS_PAGE).map((batch) =>
        client.query(status, { secret, deviceId: BENCH_DEVICE, mediaIds: batch }),
      ),
    )
  ).flat()
  completed = jobs.filter((job) => job.status === 'completed').length
  failed = jobs.filter((job) => job.status === 'failed').length
  retries = jobs.reduce((sum, job) => sum + job.failures, 0)
  const elapsed = (performance.now() - started) / 1000
  const filled = Math.round((BAR * (completed + failed)) / total)
  process.stdout.write(
    `\r  [${'#'.repeat(filled)}${'.'.repeat(BAR - filled)}] ${completed}/${total} files  ` +
      `${elapsed.toFixed(1)} s  ${(completed / elapsed).toFixed(1)} files/s `,
  )
  if (completed + failed === total || performance.now() - started > GIVE_UP_MS) break
  await Bun.sleep(POLL_MS)
}
const elapsedSeconds = (performance.now() - started) / 1000
const oldSeconds = total * OLD_RELAY_SECONDS_PER_FILE
const megabytes = items.reduce((sum, item) => sum + item.estimatedBytes, 0) / 1024 / 1024
console.info('\n')
console.info(`  this relay   ${duration(elapsedSeconds)}   ${completed} of ${total} files in Drive`)
console.info(
  `  old relay    ${duration(oldSeconds)}   (measured ${OLD_RELAY_SECONDS_PER_FILE} s per file)`,
)
console.info(`  speedup      ${(oldSeconds / elapsedSeconds).toFixed(0)}x`)
console.info(
  `  detail       ${megabytes.toFixed(1)} MB, ${failed} failed, ${retries} retries, ` +
    `${total - completed - failed} unfinished`,
)

if (keep) {
  console.info(
    '  kept the test files in Drive (--keep); run `bun run bench:relay:clean` to trash them',
  )
} else {
  let trashed = 0
  let leftover = 0
  for (;;) {
    const report = convex(['run', 'relayBench:clean'])
    const progress = count(report, 'trashed') + count(report, 'missing')
    trashed += count(report, 'trashed')
    leftover = count(report, 'failed')
    if (progress === 0) break
  }
  console.info(`  cleanup      moved ${trashed} test files to the Drive trash, ${leftover} left`)
}
if (completed !== total) process.exitCode = 1
