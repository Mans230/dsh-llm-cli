/**
 * Codex durable-thread session and turn adapter.
 *
 * A DSH conversation maps to one durable Codex app-server thread: the first
 * turn calls `thread/start` with `ephemeral: false`, and later turns call
 * `thread/resume` with the captured id. Because the thread already owns the
 * prior turns, the flattened DSH transcript is only replayed when the thread is
 * new, missing, or its watermark was reset; otherwise only the messages after
 * `replayThroughSeq` travel in the prompt.
 *
 * The mapping itself is C3's `CliSessionRef` store. This module adds the replay
 * decision, the native-cwd and model bookkeeping, and the watermark update. The
 * same C3 map instance is shared with the Codex command driver (X3): X3 must be
 * given `adapter.codexSessions.map`, not just the session-map file path, so a
 * thread a turn just created is visible to a command without a re-read race.
 */
import { createHash } from 'node:crypto'
import { createSessionMap, defaultSessionMapFile } from '../session-map.js'
import { AccountError, ERROR_CODES } from '../../accounts/types.js'

export const CODEX_PROVIDER = 'codex'

const BINDING_PROOFS = new Set(['legacy', 'home', 'profile', 'global', 'provider-managed'])

/**
 * Normalize one durable Codex binding identity. Only the four fields WP10
 * persists may travel here; a trusted resolved snapshot (`kind`/`source`) from
 * the session-binding manager is accepted as a convenience and projected down
 * to the same allowlist.
 *
 * @param {unknown} value
 * @returns {{accountId:string|null,bindingKey:string,generation:number,proof:string}|undefined}
 */
export function normalizeCodexBinding(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Codex thread adapter: the account binding identity must be an object')
  }
  if (Object.hasOwn(value, 'accountBinding')) {
    return normalizeCodexBinding(value.accountBinding)
  }
  if (value.kind === 'legacy') {
    return {
      accountId: null,
      bindingKey: `legacy:${CODEX_PROVIDER}`,
      generation: 0,
      proof: 'legacy',
    }
  }
  const accountId = value.accountId === null
    ? null
    : typeof value.accountId === 'string' && value.accountId !== ''
      ? value.accountId
      : undefined
  if (accountId === undefined) {
    throw new TypeError('Codex thread adapter: the account binding identity has no account id')
  }
  if (typeof value.bindingKey !== 'string' || value.bindingKey === '') {
    throw new TypeError('Codex thread adapter: the account binding identity has no binding key')
  }
  if (!Number.isSafeInteger(value.generation) || value.generation < 0) {
    throw new TypeError('Codex thread adapter: the account binding generation is invalid')
  }
  if (!BINDING_PROOFS.has(value.proof)) {
    throw new TypeError('Codex thread adapter: the account binding proof is invalid')
  }
  if (accountId === null && value.bindingKey !== `legacy:${CODEX_PROVIDER}`) {
    throw new TypeError('Codex thread adapter: a null account must use the legacy binding key')
  }
  if (accountId !== null && value.bindingKey === `legacy:${CODEX_PROVIDER}`) {
    throw new TypeError('Codex thread adapter: a managed account needs a managed binding key')
  }
  return {
    accountId,
    bindingKey: value.bindingKey,
    generation: value.generation,
    proof: value.proof,
  }
}

/** Exact four-field identity comparison. */
export function sameCodexBinding(left, right) {
  return Boolean(left) && Boolean(right) &&
    left.accountId === right.accountId &&
    left.bindingKey === right.bindingKey &&
    left.generation === right.generation &&
    left.proof === right.proof
}

function bindingConflict(message) {
  return new AccountError(ERROR_CODES.CONFLICT, message)
}

/**
 * Fail closed when a persisted thread belongs to another home, or when a
 * managed home would consume an old conversation that predates managed
 * selection. An absent identity means the caller is on the untouched legacy
 * path and keeps today's behavior.
 */
export function assertCodexBinding(ref, binding, message) {
  if (!binding) return
  const persisted = ref?.accountBinding
  if (persisted) {
    if (!sameCodexBinding(persisted, binding)) {
      throw bindingConflict(message ?? 'the Codex thread belongs to a different account')
    }
    return
  }
  if (binding.accountId !== null && usableId(ref?.cliSessionId)) {
    throw bindingConflict('start a new conversation to use the selected account')
  }
}

/**
 * Persist a thread ref without ever routing a managed binding through the
 * lock-free legacy `set`. An existing binding is preserved by the map itself;
 * a new managed binding uses the leased `commit` path so the thread id and its
 * identity land at one commit point.
 */
function persistThreadRef(map, ref, binding) {
  const existing = map.get(ref.dshSessionId, ref.provider)
  if (binding && binding.accountId !== null && !existing?.accountBinding &&
    typeof map.commit === 'function') {
    return map.commit(ref, { accountBinding: binding })
  }
  return map.set(ref)
}

/**
 * The first assistant message after the watermark is the reply Codex itself
 * wrote at the end of the previous turn. It is already in the thread, so sending
 * it back would duplicate the answer. Tool results and later user turns stay in
 * the delta.
 */
export function withoutRecordedAssistant(messages) {
  let start = 0
  while (start < messages.length && messages[start]?.role === 'assistant') start += 1
  return messages.slice(start)
}

/**
 * A content fingerprint for the part of the DSH transcript the thread already
 * owns. A length-only watermark misses a compaction that keeps the message
 * count but rewrites an earlier turn, so compare this digest as well.
 */
export function transcriptDigest(messages, count) {
  if (!Array.isArray(messages) || !Number.isFinite(count) || count < 0) return ''
  try {
    const projection = messages.slice(0, count).map((message) => ({
      role: message?.role ?? 'user',
      content: message?.content,
    }))
    return createHash('sha256').update(JSON.stringify(projection)).digest('hex')
  } catch {
    return ''
  }
}

const usableId = (value) => typeof value === 'string' && value.length > 0

function firstNonEmpty(...values) {
  for (const value of values) {
    if (usableId(value)) return value
  }
  return undefined
}

/**
 * A resume failure that means the thread no longer exists. Only this shape may
 * clear the mapping: transient network/auth failures must keep the thread so a
 * retry can resume it instead of silently starting a new conversation.
 */
const MISSING_THREAD = /(?:thread|rollout|session)[^.\n]*(?:not found|does not exist|no longer exists|missing|deleted)|unknown thread|no such thread|not found:/i

/** Whether a `thread/resume` error reports a deleted or missing thread. */
export function isMissingCodexThreadError(error) {
  const message = typeof error === 'string'
    ? error
    : typeof error?.message === 'string'
      ? error.message
      : ''
  return MISSING_THREAD.test(message)
}

/**
 * Codex thread store bound to one process. `plan` decides whether a turn
 * resumes and which messages it must send; `recordSession` captures a
 * `thread/start` id before the turn finishes; `commit` advances the watermark
 * only after a successful turn; `ensureThread` is X3's create/resume seam.
 *
 * `startThread({ model, cwd, signal, binding })` is the injected durable-thread
 * creator used by `ensureThread` when a command arrives before any turn. It
 * must return `{ threadId, cwd?, model? }` (or a bare thread id). `binding` is
 * the four-field account identity the thread must be created under (absent on
 * the untouched legacy path).
 *
 * Callers must hold the shared per-DSH-session lock: a Codex turn and a Codex
 * command never target one thread at the same time.
 */
export function createCodexSessions({ file = defaultSessionMapFile(), now, startThread } = {}) {
  const map = createSessionMap({ file, ...(now ? { now } : {}) })
  const createThread = typeof startThread === 'function' ? startThread : undefined

  return {
    /** The C3 store itself, injectable into the X3 command driver. */
    map,

    get(dshSessionId) {
      return map.get(dshSessionId, CODEX_PROVIDER)
    },

    /**
     * Resolve the turn's thread and prompt slice.
     *
     * - no ref, an unusable id, a reset watermark, changed earlier history, or
     *   a model change: full replay into a new thread;
     * - current watermark: send nothing, so the caller can skip the spawn;
     * - otherwise: resume and send only the unseen messages.
     *
     * The optional `binding` is the four-field account identity this turn will
     * run under. A persisted thread that belongs to another identity is refused
     * before any resume, slice or new-thread decision.
     */
    plan(dshSessionId, messages, cwd, model, bindingInput) {
      const list = Array.isArray(messages) ? messages : []
      const binding = normalizeCodexBinding(bindingInput)
      // Another component (the command bridge) can advance or reset the same
      // mapping; re-read it so a stale in-memory copy cannot replay twice.
      map.load()
      let ref = map.get(dshSessionId, CODEX_PROVIDER)
      // Validate before a placeholder is cleared or the transcript is sliced:
      // a mismatch must never resume (or silently replace) another home's
      // thread.
      assertCodexBinding(ref, binding)
      if (ref && !usableId(ref.cliSessionId)) {
        // A placeholder or corrupt id cannot be resumed. A binding-only ref is
        // the commit point of a managed session and must survive until the
        // thread creator fills in its id.
        if (!ref.accountBinding) {
          map.remove(dshSessionId, CODEX_PROVIDER)
          ref = undefined
        }
      }
      const resumeCwd = usableId(ref?.cwd) ? ref.cwd : cwd
      const selectedModel = usableId(model) ? model : undefined
      const base = {
        sessionId: dshSessionId,
        // A new thread starts in the turn's workspace; a resumed thread keeps
        // the directory Codex recorded for it.
        cwd,
        resumeCwd,
        model: selectedModel,
        messageCount: list.length,
        ...(binding ? { accountBinding: binding } : {}),
      }

      if (!ref) {
        return {
          ...base,
          replayThroughSeq: -1,
          resumeId: undefined,
          fullReplay: true,
          newThread: true,
          messages: [...list],
          skip: false,
        }
      }

      const watermark = Number.isFinite(ref.replayThroughSeq) ? ref.replayThroughSeq : -1
      // A command may create the durable thread before any turn. It owns no DSH
      // turns yet, so the next turn must resume it and replay the whole
      // transcript instead of treating the -1 watermark as a compaction reset.
      const commandCreated = ref.commandCreated === true && watermark < 0 && usableId(ref.cliSessionId)
      const digest = watermark >= 0 ? transcriptDigest(list, watermark) : ''
      const identityChanged = Boolean(ref.replayDigest && digest && ref.replayDigest !== digest)
      // `thread/start` pins the model; resume cannot change it. A DSH model
      // switch must therefore open a new thread rather than keep the old one.
      // A legacy ref with no `model` cannot be proven to match the request, so
      // it is reset too instead of being mislabeled with the new model.
      const modelChanged = Boolean(selectedModel && ref.model !== selectedModel)
      if (!commandCreated && (watermark < 0 || list.length < watermark || identityChanged || modelChanged)) {
        // Compaction/branch (reset watermark, shrunk or rewritten history) must
        // not append the full DSH transcript to the old thread. Start a new one.
        return {
          ...base,
          replayThroughSeq: -1,
          resumeId: undefined,
          fullReplay: true,
          newThread: true,
          reset: true,
          ...(modelChanged ? { modelChanged: true } : {}),
          messages: [...list],
          skip: false,
        }
      }

      if (commandCreated) {
        return {
          ...base,
          cwd: resumeCwd,
          replayThroughSeq: -1,
          resumeId: ref.cliSessionId,
          fullReplay: true,
          newThread: false,
          commandCreated: true,
          messages: [...list],
          skip: list.length === 0,
        }
      }

      if (list.length === watermark) {
        return {
          ...base,
          cwd: resumeCwd,
          replayThroughSeq: watermark,
          resumeId: ref.cliSessionId,
          fullReplay: false,
          newThread: false,
          messages: [],
          skip: true,
        }
      }

      const delta = withoutRecordedAssistant(list.slice(watermark))
      return {
        ...base,
        cwd: resumeCwd,
        replayThroughSeq: watermark,
        resumeId: ref.cliSessionId,
        fullReplay: false,
        newThread: false,
        messages: delta,
        skip: delta.length === 0,
      }
    },

    /** Persist the id from the `thread/start` response. */
    recordSession(dshSessionId, cliSessionId, replayThroughSeq, messages, cwd, model, bindingInput) {
      if (!usableId(cliSessionId)) return
      const binding = normalizeCodexBinding(bindingInput)
      map.load()
      const existing = map.get(dshSessionId, CODEX_PROVIDER)
      // A provider turn can race a command. Never let a stale turn replace the
      // identity that owns this thread.
      assertCodexBinding(existing, binding)
      const watermark = Number.isFinite(replayThroughSeq)
        ? replayThroughSeq
        : existing?.replayThroughSeq ?? -1
      return persistThreadRef(map, {
        dshSessionId,
        provider: CODEX_PROVIDER,
        cliSessionId,
        cwd: usableId(cwd) ? cwd : existing?.cwd,
        model: usableId(model) ? model : existing?.model,
        replayThroughSeq: watermark,
        replayDigest: watermark >= 0 ? transcriptDigest(messages, watermark) : '',
      }, binding)
    },

    /**
     * A successful turn means the thread now owns every message that was sent.
     * The next turn starts after the transcript it was given.
     */
    commit(dshSessionId, cliSessionId, replayThroughSeq, messages, cwd, model, bindingInput) {
      if (!usableId(cliSessionId)) return
      const binding = normalizeCodexBinding(bindingInput)
      map.load()
      const watermark = Number.isFinite(replayThroughSeq) ? replayThroughSeq : -1
      const existing = map.get(dshSessionId, CODEX_PROVIDER)
      assertCodexBinding(existing, binding)
      return persistThreadRef(map, {
        dshSessionId,
        provider: CODEX_PROVIDER,
        cliSessionId,
        cwd: usableId(cwd) ? cwd : existing?.cwd,
        model: usableId(model) ? model : existing?.model,
        replayThroughSeq: watermark,
        replayDigest: watermark >= 0 ? transcriptDigest(messages, watermark) : '',
      }, binding)
    },

    /**
     * X3's `ensureSession` seam. Accepts X3's exact input
     * (`{ provider, agent, dshSessionId, cwd, signal }`; a bare id is still
     * accepted), returns the mapped durable thread, or creates one through the
     * injected `startThread({ model, cwd, signal })` callback and persists it.
     *
     * A missing creator is an error, not an empty placeholder: X3 requires a
     * non-empty id and would otherwise throw after creating a useless turn.
     * X3 must hold the same `map` instance (not merely open the same file) so a
     * thread persisted by a turn is visible without a re-read race.
     */
    async ensureThread(input = {}) {
      const request = typeof input === 'string' ? { dshSessionId: input } : input ?? {}
      const dshSessionId = firstNonEmpty(request.dshSessionId, request.sessionId)
      if (!dshSessionId) {
        throw new TypeError('Codex thread adapter: ensureThread needs a DSH session id')
      }
      if (request.signal?.aborted) {
        const error = new Error('Codex thread creation aborted')
        error.name = 'AbortError'
        throw error
      }

      map.load()
      const ref = map.get(dshSessionId, CODEX_PROVIDER)
      const binding = normalizeCodexBinding(
        request.binding ?? request.accountBinding ?? request.resolved,
      )
      assertCodexBinding(ref, binding)
      if (ref && usableId(ref.cliSessionId)) {
        return {
          threadId: ref.cliSessionId,
          ...(usableId(ref.cwd) ? { cwd: ref.cwd } : {}),
          ...(usableId(ref.model) ? { model: ref.model } : {}),
        }
      }
      // Keep a binding-only ref: it is the durable commit point of a managed
      // session created before a thread existed. Only a truly unusable
      // placeholder is cleared.
      if (ref && !ref.accountBinding) map.remove(dshSessionId, CODEX_PROVIDER)

      if (!createThread) {
        throw new Error(
          'Codex thread adapter: no Codex thread creator configured; '
          + 'pass startThread to createCodexSessions or let a Codex turn create the thread first.',
        )
      }

      const cwd = usableId(request.cwd) ? request.cwd : undefined
      const model = usableId(request.model) ? request.model : undefined
      let created
      try {
        created = await createThread({
          model,
          cwd,
          signal: request.signal,
          ...(binding ? { binding } : {}),
        })
      } catch (error) {
        // A failed first spawn must not leave a managed binding-only ref that
        // would pin the next turn to a store that never produced a thread.
        if (ref && !usableId(ref.cliSessionId)) {
          try { map.remove(dshSessionId, CODEX_PROVIDER) } catch { /* best effort */ }
        }
        throw error
      }
      if (request.signal?.aborted) {
        const error = new Error('Codex thread creation aborted')
        error.name = 'AbortError'
        throw error
      }
      const threadId = typeof created === 'string'
        ? created
        : firstNonEmpty(created?.threadId, created?.cliSessionId, created?.id)
      if (!usableId(threadId)) {
        throw new Error('Codex thread adapter: startThread did not return a durable thread id')
      }
      const nativeCwd = usableId(created?.cwd) ? created.cwd : cwd
      const pinnedModel = usableId(created?.model) ? created.model : model
      // The thread id and its binding are one commit: a command-created thread
      // must be resumable by the next turn under the same home.
      await persistThreadRef(map, {
        dshSessionId,
        provider: CODEX_PROVIDER,
        cliSessionId: threadId,
        ...(nativeCwd ? { cwd: nativeCwd } : {}),
        ...(pinnedModel ? { model: pinnedModel } : {}),
        replayThroughSeq: -1,
        commandCreated: true,
      }, binding)
      return {
        threadId,
        ...(nativeCwd ? { cwd: nativeCwd } : {}),
        ...(pinnedModel ? { model: pinnedModel } : {}),
      }
    },

    /** A compaction or branch keeps no history: the next turn starts a new thread. */
    reset(dshSessionId) {
      map.load()
      map.resetWatermark(dshSessionId, CODEX_PROVIDER)
    },

    /**
     * Drop a thread that failed after Codex may have appended the user message,
     * or whose resume returned a different id. The next turn replays the DSH
     * transcript into a new thread instead of appending partial history.
     *
     * An optional guard prevents a failed turn from tainting a ref that has
     * already moved to another CLI session or another account home.
     */
    taint(dshSessionId, guard) {
      const filter = typeof guard === 'string'
        ? { cliSessionId: guard }
        : guard && typeof guard === 'object'
          ? guard
          : {}
      map.load()
      const ref = map.get(dshSessionId, CODEX_PROVIDER)
      if (!ref) return
      if (typeof filter.cliSessionId === 'string' && ref.cliSessionId !== filter.cliSessionId) return
      const binding = normalizeCodexBinding(filter.binding ?? filter.accountBinding)
      if (binding) {
        if (binding.accountId === null) {
          // An explicit legacy taint must never remove a managed ref.
          if (ref.accountBinding) return
        } else if (!ref.accountBinding || !sameCodexBinding(ref.accountBinding, binding)) {
          // A managed taint never removes a legacy or differently-owned ref.
          return
        }
      }
      map.remove(dshSessionId, CODEX_PROVIDER)
    },
  }
}
