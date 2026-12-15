function count(report: string, key: string): number {
  return Number(new RegExp(`"?${key}"?:\\s*(\\d+)`).exec(report)?.[1] ?? 0)
}

let trashed = 0
let missing = 0
let failed = 0
for (;;) {
  const report = Bun.spawnSync(['bunx', 'convex', 'run', 'relayBench:clean'], { stderr: 'ignore' })
    .stdout.toString()
    .trim()
  const step = count(report, 'trashed') + count(report, 'missing')
  trashed += count(report, 'trashed')
  missing += count(report, 'missing')
  failed = count(report, 'failed')
  process.stdout.write(
    `\r  trashed ${trashed}, already gone ${missing}, could not trash ${failed} `,
  )
  if (step === 0) break
}
console.info('')
if (failed > 0) process.exitCode = 1
