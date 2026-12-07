/**
 * DSH session -> CLI session mapping, shared by turn adapters and the command
 * bridge so both resume the same per-provider CLI session.
 *
 * Each `(dshSessionId, provider)` pair has one `CliSessionRef`. The mapping is
 * persisted as JSON, written through a unique temp file and renamed over the
 * target so a crash cannot leave a half-written map. A corrupt or absent file
 * degrades to an empty map rather than failing the host.
 *
 * Accounts 0.8.8 adds one additive field, `accountBinding`. It is projected
 * through a strict four-field allowlist (`accountId`, `bindingKey`,
 * `generation`, `proof`); home paths, environment variables, labels and secrets
 * are never persisted by this module. Refs without the field load and save
 * exactly as before.
 *
 * Legacy callers still use the synchronous `set`/`remove`/... surface. Managed
 * refs can use the leased async surface (`commit`, `taint`, and `async: true`
 * mutation methods): every write takes the shared cross-process file lease via
 * `withRegistryWrite`, reloads the current bytes inside that lease, applies one
 * ref/binding change and renames a unique per-writer temp. That closes the
 * addendum B6 lost-update race instead of a lock-free load -> save.
 */
import { randomBytes } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createStoreLocks } from '../accounts/locks.js'
import { AccountError, ERROR_CODES } from '../accounts/types.js'

/** Entries beyond this limit are dropped oldest-`updatedAt` first. */
export const MAX_SESSION_ENTRIES = 500

/** The only fields a durable ref may persist from an account binding. */
export const ACCOUNT_BINDING_FIELDS = Object.freeze([
  'accountId',
  'bindingKey',
  'generation',
  'proof',
])

const BINDING_PROOFS = new Set(['legacy', 'home', 'profile', 'global', 'provider-managed'])
const MAX_BINDING_TEXT = 512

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

/** Private lock root beside the map, shared with the registry lock domain. */
function defaultSessionMapLockRoot(file) {
  return join(dirname(file), '.llm-cli-locks')
}

const keyOf = (dshSessionId, provider) => JSON.stringify([String(dshSessionId), String(provider)])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isProvider(value) {
  return typeof value === 'string' && value !== ''
}

function cleanBindingText(value) {
  if (typeof value !== 'string' || value === '' || value.length > MAX_BINDING_TEXT) return undefined
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined
  return value
}

/**
 * Strict allowlist projection of one binding. Returns a new object with only
 * the four approved keys, or undefined when the identity is malformed.
 */
export function normalizeAccountBinding(value) {
  if (!isPlainObject(value)) return undefined
  const accountId = value.accountId === null ? null : cleanBindingText(value.accountId)
  if (accountId === undefined) return undefined
  const bindingKey = cleanBindingText(value.bindingKey)
  if (!bindingKey) return undefined
  if (!Number.isSafeInteger(value.generation) || value.generation < 0) return undefined
  if (!BINDING_PROOFS.has(value.proof)) return undefined
  return { accountId, bindingKey, generation: value.generation, proof: value.proof }
}

const cloneRef = (ref) => {
  if (!ref) return ref
  return ref.accountBinding
    ? { ...ref, accountBinding: { ...ref.accountBinding } }
    : { ...ref }
}

/**
 * Normalize one stored ref. Unknown legacy fields still survive (providers keep
 * `cwd`, `model`, `replayDigest`, ...), but an `accountBinding` is always
 * projected through the allowlist. An invalid binding on load is dropped so a
 * hand-edited file cannot create a trusted association.
 */
function normalizeRef(value, { strictBinding = false } = {}) {
  if (!value || typeof value !== 'object') return undefined
  if (typeof value.dshSessionId !== 'string' || value.dshSessionId === '') return undefined
  if (typeof value.provider !== 'string' || value.provider === '') return undefined
  const out = { ...value }
  if (Object.hasOwn(out, 'accountBinding')) {
    if (out.accountBinding === null || out.accountBinding === undefined) {
      if (strictBinding) throw new TypeError('accountBinding must be an object')
      delete out.accountBinding
    } else {
      const binding = normalizeAccountBinding(out.accountBinding)
      if (!binding) {
        if (strictBinding) throw new TypeError('accountBinding is invalid')
        delete out.accountBinding
      } else {
        out.accountBinding = binding
      }
    }
  }
  out.replayThroughSeq = Number.isFinite(out.replayThroughSeq) ? out.replayThroughSeq : -1
  out.updatedAt = Number.isFinite(out.updatedAt) ? out.updatedAt : 0
  return out
}

/** True for a durable ref that names a CLI conversation but no managed binding. */
function isOldConversation(ref) {
  return Boolean(ref) &&
    typeof ref === 'object' &&
    (ref.accountBinding === undefined || ref.accountBinding === null) &&
    typeof ref.cliSessionId === 'string' &&
    ref.cliSessionId !== ''
}

function sameBinding(left, right) {
  return left.accountId === right.accountId &&
    left.bindingKey === right.bindingKey &&
    left.generation === right.generation &&
    left.proof === right.proof
}

/** Canonical per-file queue key, case-folded on Windows. */
function queueKeyOf(file, platform) {
  const key = resolve(file)
  return platform === 'win32' ? key.toLowerCase() : key
}

/** Run `fn` after every earlier mutation of the same map settles. */
const mapTails = new Map()
function withMapLock(key, fn) {
  const previous = mapTails.get(key) ?? Promise.resolve()
  const run = previous.then(fn)
  const tail = run.then(() => undefined, () => undefined)
  mapTails.set(key, tail)
  return run.finally(() => {
    if (mapTails.get(key) === tail) mapTails.delete(key)
  })
}

/**
 * Create a session map backed by `file` (default `~/.dsh/llm-cli-sessions.json`).
 * The current contents are loaded eagerly; `load` re-reads the file later, and
 * `get` re-reads it whenever the file's signature changed, so sibling instances
 * over the same file observe each other's writes.
 *
 * @param {{
 *   file?: string,
 *   now?: () => number,
 *   locks?: {withRegistryWrite: Function},
 *   lockRoot?: string,
 *   platform?: string,
 *   async?: boolean,
 *   logger?: {warn?: (message: string) => void},
 *   __test?: {beforeRename?: (temp: string, target: string) => void, renameFile?: (temp: string, target: string) => void},
 * }} [options]
 */
export function createSessionMap({
  file = defaultSessionMapFile(),
  now = Date.now,
  locks,
  lockRoot,
  platform = process.platform,
  async: asyncWrites = false,
  logger,
  __test,
} = {}) {
  const target = file
  const clock = now
  const refs = new Map()
  const beforeRename = typeof __test?.beforeRename === 'function' ? __test.beforeRename : undefined
  const renameFile = typeof __test?.renameFile === 'function' ? __test.renameFile : renameSync
  const lockQueueKey = queueKeyOf(target, platform)

  if (locks !== undefined && (locks === null || typeof locks.withRegistryWrite !== 'function')) {
    throw new TypeError('locks must provide withRegistryWrite')
  }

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
    // Never a fixed shared name: two processes must not write the same temp.
    const temp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      // The map names CLI sessions that carry conversation content; keep it
      // private to the host user. The rename preserves the temp file's mode.
      writeFileSync(temp, text, { mode: 0o600 })
      // Test-only observation/fault point; production never supplies it.
      if (beforeRename) beforeRename(temp, target)
      renameFile(temp, target)
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {
        // The rename may already have consumed the temp file.
      }
      throw error
    }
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

  // Lazily create one lock domain over a private root beside the map. Reads and
  // legacy synchronous writes never touch it. A host wiring the accounts stack
  // should inject the same `createStoreLocks` instance used for stores and the
  // registry so every writer shares one cross-process domain.
  let writeLocks = locks
  const transactionLocks = () => {
    if (!writeLocks) {
      writeLocks = createStoreLocks({
        lockRoot: lockRoot ?? defaultSessionMapLockRoot(target),
        platform,
        now,
        logger,
      })
    }
    return writeLocks
  }

  /**
   * One leased mutation: fresh reload inside the file lease, pure change, and
   * a unique-temp atomic rename. In-process callers are serialized first so a
   * second same-process write cannot self-conflict on the lease.
   */
  const mutateAsync = (fn, options = {}) => {
    if (options !== undefined && options !== null && !isPlainObject(options)) {
      return Promise.reject(new TypeError('session map options must be an object'))
    }
    const run = () => transactionLocks().withRegistryWrite(
      target,
      () => {
        load()
        let outcome
        try {
          outcome = fn()
        } catch (error) {
          // A rejected mutation must not leave a partially changed cache.
          load()
          throw error
        }
        if (outcome.changed) {
          try {
            save()
          } catch (error) {
            // The rename did not replace the target; resync with the bytes
            // that are still on disk instead of serving an unpersisted ref.
            load()
            throw error
          }
        }
        return outcome.value
      },
      { signal: options?.signal, timeoutMs: options?.timeoutMs },
    )
    return withMapLock(lockQueueKey, run)
  }

  /**
   * Apply one `set` to the loaded refs. Preserves an existing account binding
   * when the incoming ref omits it, so a provider's watermark commit cannot
   * silently drop the identity at D.4's "same commit point".
   */
  const applySet = (ref) => {
    if (!ref || typeof ref.dshSessionId !== 'string' || typeof ref.provider !== 'string') {
      throw new TypeError('session ref needs dshSessionId and provider')
    }
    if (!isProvider(ref.provider)) throw new TypeError('session ref needs a provider')
    const key = keyOf(ref.dshSessionId, ref.provider)
    const existing = refs.get(key)
    const next = { ...ref }
    if (Object.hasOwn(next, 'accountBinding')) {
      if (next.accountBinding === null || next.accountBinding === undefined) {
        delete next.accountBinding
      } else {
        // A managed identity is never written through the legacy lock-free
        // path: `commit` is the only leased writer for a new/changed binding.
        if (!asyncWrites) {
          throw new TypeError('account bindings require the leased commit path')
        }
        const binding = normalizeAccountBinding(next.accountBinding)
        if (!binding) throw new TypeError('accountBinding is invalid')
        next.accountBinding = binding
      }
    } else if (existing?.accountBinding) {
      next.accountBinding = { ...existing.accountBinding }
    }
    next.updatedAt = clock()
    refs.set(key, next)
    trim()
    return { changed: true, value: cloneRef(next) }
  }

  load()

  return {
    get(dshSessionId, provider) {
      reloadIfChanged()
      const ref = refs.get(keyOf(dshSessionId, provider))
      return ref ? cloneRef(ref) : undefined
    },

    set(ref, options) {
      if (asyncWrites) {
        return mutateAsync(() => applySet(ref), options)
      }
      // Provider adapters each own a `createSessionMap` instance over the same
      // file. Re-read it before mutating so this instance's stale snapshot
      // cannot erase refs another provider wrote since it last loaded. Saving
      // immediately after keeps the on-disk map the shared source of truth.
      load()
      const outcome = applySet(ref)
      save()
      return outcome.value
    },

    /**
     * Persist one ref and its account binding under the cross-process file
     * lease. A binding is never attached to an old conversation that predates
     * managed selection; the caller must start a new conversation instead.
     *
     * @param {object} ref
     * @param {{accountBinding?: object, replace?: boolean, signal?: AbortSignal, timeoutMs?: number}} [options]
     */
    commit(ref, options = {}) {
      if (!isPlainObject(ref)) {
        return Promise.reject(new TypeError('session ref must be an object'))
      }
      if (options !== undefined && options !== null && !isPlainObject(options)) {
        return Promise.reject(new TypeError('session map options must be an object'))
      }
      if (typeof ref.dshSessionId !== 'string' || ref.dshSessionId === '' ||
        typeof ref.provider !== 'string' || ref.provider === '') {
        return Promise.reject(new TypeError('session ref needs dshSessionId and provider'))
      }
      const supplied = options?.accountBinding !== undefined
        ? options.accountBinding
        : ref.accountBinding
      const binding = normalizeAccountBinding(supplied)
      if (!binding) return Promise.reject(new TypeError('accountBinding is invalid'))

      return mutateAsync(() => {
        const key = keyOf(ref.dshSessionId, ref.provider)
        const existing = refs.get(key)
        if (isOldConversation(existing)) {
          throw new AccountError(
            ERROR_CODES.CONFLICT,
            'start a new conversation to use the selected account',
          )
        }
        const current = existing?.accountBinding
        if (current && !sameBinding(current, binding) && options?.replace !== true) {
          throw new AccountError(
            ERROR_CODES.CONFLICT,
            'a different account is already bound to this session',
          )
        }
        const next = {
          ...(existing ?? {}),
          ...ref,
          dshSessionId: ref.dshSessionId,
          provider: ref.provider,
          accountBinding: { ...binding },
          updatedAt: clock(),
        }
        refs.set(key, next)
        trim()
        return { changed: true, value: cloneRef(next) }
      }, options)
    },

    /**
     * Remove one new ref after its spawn/commit failed. The optional
     * `cliSessionId` is a guard: a ref that already moved to another CLI session
     * is left alone, so a failed operation can never taint a sibling's ref.
     *
     * @param {string} dshSessionId
     * @param {string} provider
     * @param {{cliSessionId?: string, signal?: AbortSignal, timeoutMs?: number}} [options]
     * @returns {Promise<boolean>}
     */
    taint(dshSessionId, provider, options = {}) {
      if (typeof dshSessionId !== 'string' || dshSessionId === '' ||
        typeof provider !== 'string' || provider === '') {
        return Promise.reject(new TypeError('taint needs a DSH session id and provider'))
      }
      if (options !== undefined && options !== null && !isPlainObject(options)) {
        return Promise.reject(new TypeError('session map options must be an object'))
      }
      return mutateAsync(() => {
        const key = keyOf(dshSessionId, provider)
        const existing = refs.get(key)
        if (!existing) return { changed: false, value: false }
        if (typeof options?.cliSessionId === 'string' && existing.cliSessionId !== options.cliSessionId) {
          return { changed: false, value: false }
        }
        refs.delete(key)
        return { changed: true, value: true }
      }, options)
    },

    removeForSession(dshSessionId, options) {
      const apply = () => {
        let changed = false
        for (const [key, ref] of refs) {
          if (ref.dshSessionId === dshSessionId) {
            refs.delete(key)
            changed = true
          }
        }
        return { changed, value: undefined }
      }
      if (asyncWrites) return mutateAsync(apply, options)
      load() // pick up refs other provider instances wrote before removing
      const outcome = apply()
      if (outcome.changed) save()
      return undefined
    },

    /** Remove one provider mapping without touching the session's other routes. */
    remove(dshSessionId, provider, options) {
      const apply = () => {
        const changed = refs.delete(keyOf(dshSessionId, provider))
        return { changed, value: undefined }
      }
      if (asyncWrites) return mutateAsync(apply, options)
      load() // do not rewrite the shared file from a stale snapshot
      if (apply().changed) save()
      return undefined
    },

    resetWatermark(dshSessionId, provider, options) {
      const apply = () => {
        const ref = refs.get(keyOf(dshSessionId, provider))
        if (!ref) return { changed: false, value: undefined }
        ref.replayThroughSeq = -1
        ref.updatedAt = clock() // a reset session was just used; keep it off the eviction edge
        return { changed: true, value: undefined }
      }
      if (asyncWrites) return mutateAsync(apply, options)
      load() // the watermark lives in the shared file; read its current value
      const outcome = apply()
      if (outcome.changed) save()
      return undefined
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

/** Private, contract-only helpers for the suite. */
export const __test = Object.freeze({
  ACCOUNT_BINDING_FIELDS,
  normalizeAccountBinding,
  isOldConversation,
})
