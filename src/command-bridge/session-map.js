/**
 * DSH session -> CLI session mapping, shared by turn adapters and the command
 * bridge so both resume the same per-provider CLI session.
 *
 * Each `(dshSessionId, provider)` pair has one `CliSessionRef`. The mapping is
 * persisted as JSON, written through a temp file and renamed over the target so
 * a crash cannot leave a half-written map. A corrupt or absent file degrades to
 * an empty map rather than failing the host.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Entries beyond this limit are dropped oldest-`updatedAt` first. */
export const MAX_SESSION_ENTRIES = 500

/**
 * Files up to this size get a content digest in their change signature.
 * A capped session map is far smaller than this, so the digest is always
 * available in practice; the cap only bounds the work for a pathological file.
 */
const SIGNATURE_DIGEST_LIMIT_BYTES = 1024n * 1024n

/** FNV-1a over the raw text: cheap, stable, and only used for change detection. */
function digestOf(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16)
}

/** The default store used when no file is supplied. */
export function defaultSessionMapFile() {
  return join(homedir(), '.dsh', 'llm-cli-sessions.json')
}

const keyOf = (dshSessionId, provider) => JSON.stringify([String(dshSessionId), String(provider)])

function normalizeRef(value) {
  if (!value || typeof value !== 'object') return undefined
  if (typeof value.dshSessionId !== 'string' || value.dshSessionId === '') return undefined
  if (typeof value.provider !== 'string' || value.provider === '') return undefined
  return {
    ...value,
    replayThroughSeq: Number.isFinite(value.replayThroughSeq) ? value.replayThroughSeq : -1,
    updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
  }
}

/**
 * Create a session map backed by `file` (default `~/.dsh/llm-cli-sessions.json`).
 * The current contents are loaded eagerly; `load` re-reads the file later, and
 * `get` re-reads it whenever the file's signature changed, so sibling instances
 * over the same file observe each other's writes.
 */
export function createSessionMap({ file = defaultSessionMapFile(), now = Date.now } = {}) {
  const target = file
  const clock = now
  const refs = new Map()

  const trim = () => {
    if (refs.size <= MAX_SESSION_ENTRIES) return
    const oldestFirst = [...refs.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
    const excess = refs.size - MAX_SESSION_ENTRIES
    for (let index = 0; index < excess; index += 1) refs.delete(oldestFirst[index][0])
  }

  /**
   * Stat fields that identify one version of the file. `mtimeNs` alone is not
   * enough on every platform (Windows reports the same nanosecond timestamp for
   * two same-size writes in quick succession), so `ctimeNs`, the inode, and the
   * size are part of the identity too.
   */
  const statBase = () => {
    try {
      const stat = statSync(target, { bigint: true, throwIfNoEntry: false })
      if (!stat) return { key: 'missing', size: 0n }
      return {
        key: `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`,
        size: stat.size,
      }
    } catch {
      return { key: 'missing', size: 0n }
    }
  }

  const signatureOf = (base, text) => {
    if (base.key === 'missing') return 'missing'
    const digest = base.size <= SIGNATURE_DIGEST_LIMIT_BYTES ? digestOf(text) : ''
    return `${base.key}#${digest}`
  }

  /**
   * The signature of what is on disk right now. A read failure keeps the stat
   * key, so an unreadable file does not force a reload on every `get`.
   */
  const currentSignature = () => {
    const base = statBase()
    if (base.key === 'missing') return 'missing'
    try {
      return signatureOf(base, readFileSync(target, 'utf8'))
    } catch {
      return base.key
    }
  }

  /** Signature of the version this instance last read or wrote. */
  let signature

  const load = () => {
    refs.clear()
    const base = statBase()
    let text
    try {
      text = readFileSync(target, 'utf8')
    } catch {
      signature = base.key // absent or unreadable: a stable empty map is valid.
      return
    }
    // Record the signature before parsing so a corrupt file is signed with its
    // real content and is not re-read on every `get()`.
    signature = signatureOf(base, text)
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return // corrupt JSON: an empty map is valid.
    }
    const sessions = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.sessions) ? parsed.sessions : []
    for (const raw of sessions) {
      const ref = normalizeRef(raw)
      if (ref) refs.set(keyOf(ref.dshSessionId, ref.provider), ref)
    }
    trim()
  }

  const save = () => {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const payload = { version: 1, sessions: [...refs.values()] }
    const text = `${JSON.stringify(payload, null, 2)}\n`
    const temp = `${target}.tmp`
    // The map names CLI sessions that carry conversation content; keep it
    // private to the host user. The rename preserves the temp file's mode.
    writeFileSync(temp, text, { mode: 0o600 })
    renameSync(temp, target)
    // Sign the payload we actually wrote, paired with the file identity after
    // the rename. If a sibling wrote in between, the on-disk signature will not
    // match this one and the next `get()` reloads instead of serving our refs.
    const base = statBase()
    signature = base.key === 'missing' ? 'unknown' : signatureOf(base, text)
  }

  /**
   * Disk is the shared source of truth. Provider adapters each own an instance
   * over the same file, so a read must notice a sibling's write instead of
   * serving this instance's stale snapshot.
   */
  const reloadIfChanged = () => {
    if (currentSignature() === signature) return false
    load()
    return true
  }

  load()

  return {
    get(dshSessionId, provider) {
      reloadIfChanged()
      const ref = refs.get(keyOf(dshSessionId, provider))
      return ref ? { ...ref } : undefined
    },

    set(ref) {
      if (!ref || typeof ref.dshSessionId !== 'string' || typeof ref.provider !== 'string') {
        throw new TypeError('session ref needs dshSessionId and provider')
      }
      // Provider adapters each own a `createSessionMap` instance over the same
      // file. Re-read it before mutating so this instance's stale snapshot
      // cannot erase refs another provider wrote since it last loaded. Saving
      // immediately after keeps the on-disk map the shared source of truth.
      load()
      refs.set(keyOf(ref.dshSessionId, ref.provider), { ...ref, updatedAt: clock() })
      trim()
      save()
    },

    removeForSession(dshSessionId) {
      load() // pick up refs other provider instances wrote before removing
      let changed = false
      for (const [key, ref] of refs) {
        if (ref.dshSessionId === dshSessionId) {
          refs.delete(key)
          changed = true
        }
      }
      if (changed) save()
    },

    /** Remove one provider mapping without touching the session's other routes. */
    remove(dshSessionId, provider) {
      load() // do not rewrite the shared file from a stale snapshot
      if (refs.delete(keyOf(dshSessionId, provider))) save()
    },

    resetWatermark(dshSessionId, provider) {
      load() // the watermark lives in the shared file; read its current value
      const ref = refs.get(keyOf(dshSessionId, provider))
      if (!ref) return
      ref.replayThroughSeq = -1
      ref.updatedAt = clock() // a reset session was just used; keep it off the eviction edge
      save()
    },

    needsReplay(ref, lastSeq) {
      if (!ref) return true
      const watermark = ref.replayThroughSeq
      if (watermark === -1) return true
      if (!Number.isFinite(watermark)) return true
      return watermark < lastSeq
    },

    load,

    save,
  }
}
