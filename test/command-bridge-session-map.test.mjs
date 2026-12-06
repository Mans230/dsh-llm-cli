/**
 * Command bridge session mapping: one CLI session per (DSH session, provider),
 * persisted atomically to a JSON file with a replay watermark and a bounded
 * number of entries. These tests use a real temp directory so the on-disk
 * format and reload behaviour are exercised, not just the in-memory map.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, assertEqual } from './_assert.mjs'
import { createSessionMap } from '../src/command-bridge/session-map.js'

const dir = mkdtempSync(join(tmpdir(), 'dsh-command-bridge-session-map-'))
const ref = (overrides = {}) => ({
  dshSessionId: 'dsh-1',
  provider: 'omp',
  cliSessionId: 'cli-1',
  replayThroughSeq: 0,
  updatedAt: 0,
  ...overrides,
})

try {
  // set/get round-trip, stamped updatedAt, and persistence across instances.
  {
    const file = join(dir, 'round-trip.json')
    const map = createSessionMap({ file, now: () => 1000 })
    map.set(ref({ replayThroughSeq: 3 }))
    const got = map.get('dsh-1', 'omp')
    assert(got, 'set then get returns the ref')
    assertEqual(got.cliSessionId, 'cli-1', 'round-trip keeps the CLI session id')
    assertEqual(got.replayThroughSeq, 3, 'round-trip keeps the replay watermark')
    assertEqual(got.updatedAt, 1000, 'set stamps updatedAt from now()')
    assert(existsSync(file), 'set writes the mapping file')
    assert(!existsSync(`${file}.tmp`), 'atomic write leaves no temp file behind')

    const reopened = createSessionMap({ file, now: () => 2000 })
    assertEqual(reopened.get('dsh-1', 'omp'), got, 'a new instance loads the persisted ref')
  }

  // One entry per (DSH session, provider): providers are isolated and a second
  // set for the same pair replaces the first instead of duplicating it.
  {
    const file = join(dir, 'providers.json')
    const map = createSessionMap({ file, now: () => 10 })
    map.set(ref({ provider: 'omp', cliSessionId: 'omp-cli' }))
    map.set(ref({ provider: 'hermes', cliSessionId: 'hermes-cli' }))
    map.set(ref({ provider: 'omp', cliSessionId: 'omp-cli-2' }))
    assertEqual(map.get('dsh-1', 'omp').cliSessionId, 'omp-cli-2', 'same pair is replaced')
    assertEqual(map.get('dsh-1', 'hermes').cliSessionId, 'hermes-cli', 'other provider is untouched')
    assertEqual(map.get('dsh-2', 'omp'), undefined, 'unknown DSH session is missing')

    const stored = JSON.parse(readFileSync(file, 'utf8'))
    assertEqual(stored.sessions.length, 2, 'one persisted entry per pair')
  }

  // Replay decisions: new ref, stale watermark, current watermark, reset marker.
  {
    const map = createSessionMap({ file: join(dir, 'replay.json'), now: () => 1 })
    assertEqual(map.needsReplay(undefined, 4), true, 'a missing ref needs replay')
    assertEqual(map.needsReplay(ref({ replayThroughSeq: 2 }), 5), true, 'an old watermark needs replay')
    assertEqual(map.needsReplay(ref({ replayThroughSeq: 5 }), 5), false, 'a current watermark needs no replay')
    assertEqual(map.needsReplay(ref({ replayThroughSeq: 6 }), 5), false, 'a watermark ahead of lastSeq needs no replay')
    assertEqual(map.needsReplay(ref({ replayThroughSeq: -1 }), 0), true, 'the -1 watermark forces replay')
  }

  // resetWatermark forces a full replay but keeps the CLI session id, even
  // across a reload.
  {
    const file = join(dir, 'reset.json')
    let clock = 50
    const map = createSessionMap({ file, now: () => clock })
    map.set(ref({ cliSessionId: 'cli-keep', replayThroughSeq: 9 }))
    clock = 60
    map.resetWatermark('dsh-1', 'omp')
    const after = map.get('dsh-1', 'omp')
    assertEqual(after.cliSessionId, 'cli-keep', 'reset keeps the CLI session id')
    assertEqual(after.replayThroughSeq, -1, 'reset marks the watermark as -1')
    assertEqual(after.updatedAt, 60, 'reset refreshes updatedAt from now()')
    assertEqual(map.needsReplay(after, 9), true, 'reset forces replay')

    const reopened = createSessionMap({ file })
    assertEqual(reopened.get('dsh-1', 'omp').replayThroughSeq, -1, 'reset watermark persists')
  }

  // Corrupt or absent JSON loads as an empty map and never throws.
  {
    const corruptFile = join(dir, 'corrupt.json')
    writeFileSync(corruptFile, '{"sessions": [ this is not json')
    const corrupt = createSessionMap({ file: corruptFile })
    assertEqual(corrupt.get('dsh-1', 'omp'), undefined, 'corrupt JSON loads empty')
    assertEqual(corrupt.needsReplay(undefined, 0), true, 'corrupt load still answers replay')

    const missing = createSessionMap({ file: join(dir, 'does-not-exist.json') })
    assertEqual(missing.get('dsh-1', 'omp'), undefined, 'missing JSON loads empty')
  }

  // At most 500 entries; the oldest updatedAt is dropped first.
  {
    const file = join(dir, 'cap.json')
    let clock = 0
    const map = createSessionMap({ file, now: () => ++clock })
    for (let index = 0; index < 501; index += 1) {
      map.set(ref({ dshSessionId: `dsh-${index}`, cliSessionId: `cli-${index}` }))
    }
    assertEqual(map.get('dsh-0', 'omp'), undefined, 'oldest entry is dropped at the cap')
    assert(map.get('dsh-1', 'omp'), 'second oldest entry survives')
    assert(map.get('dsh-500', 'omp'), 'newest entry survives')
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    assertEqual(stored.sessions.length, 500, 'persisted map is capped at 500 entries')
    assertEqual(createSessionMap({ file }).get('dsh-0', 'omp'), undefined, 'cap survives a reload')
  }

  // A reset entry is not the oldest at the cap: refreshing updatedAt keeps the
  // CLI session id alive when the next entry forces an eviction.
  {
    const file = join(dir, 'cap-reset.json')
    let clock = 0
    const map = createSessionMap({ file, now: () => ++clock })
    for (let index = 0; index < 500; index += 1) {
      map.set(ref({ dshSessionId: `dsh-${index}`, cliSessionId: `cli-${index}` }))
    }
    map.resetWatermark('dsh-0', 'omp') // oldest entry, now freshly used
    assertEqual(map.get('dsh-0', 'omp').updatedAt, 501, 'reset stamps the fresh updatedAt')
    map.set(ref({ dshSessionId: 'dsh-500', cliSessionId: 'cli-500' })) // triggers one eviction
    assertEqual(map.get('dsh-0', 'omp').cliSessionId, 'cli-0', 'reset entry survives cap pressure')
    assertEqual(map.get('dsh-0', 'omp').replayThroughSeq, -1, 'reset watermark survives cap pressure')
    assertEqual(map.get('dsh-1', 'omp'), undefined, 'the genuinely oldest entry is evicted instead')
    assert(map.get('dsh-500', 'omp'), 'new entry is present')
  }

  // removeForSession removes every provider for one DSH session only.
  {
    const file = join(dir, 'remove.json')
    const map = createSessionMap({ file, now: () => 7 })
    map.set(ref({ provider: 'omp' }))
    map.set(ref({ provider: 'hermes' }))
    map.set(ref({ dshSessionId: 'dsh-2', provider: 'omp', cliSessionId: 'cli-other' }))
    map.removeForSession('dsh-1')
    assertEqual(map.get('dsh-1', 'omp'), undefined, 'remove drops the omp mapping')
    assertEqual(map.get('dsh-1', 'hermes'), undefined, 'remove drops the hermes mapping')
    assertEqual(map.get('dsh-2', 'omp').cliSessionId, 'cli-other', 'remove keeps other DSH sessions')

    const reopened = createSessionMap({ file })
    assertEqual(reopened.get('dsh-1', 'omp'), undefined, 'removal persists')
    assertEqual(reopened.get('dsh-2', 'omp').cliSessionId, 'cli-other', 'unrelated mapping persists')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('command-bridge session map PASS')
