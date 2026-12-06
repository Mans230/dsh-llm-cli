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

export const CODEX_PROVIDER = 'codex'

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
 * `startThread({ model, cwd, signal })` is the injected durable-thread creator
 * used by `ensureThread` when a command arrives before any turn. It must return
 * `{ threadId, cwd?, model? }` (or a bare thread id).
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
     */
    plan(dshSessionId, messages, cwd, model) {
      const list = Array.isArray(messages) ? messages : []
      // Another component (the command bridge) can advance or reset the same
      // mapping; re-read it so a stale in-memory copy cannot replay twice.
      map.load()
      let ref = map.get(dshSessionId, CODEX_PROVIDER)
      if (ref && !usableId(ref.cliSessionId)) {
        // A placeholder or corrupt id cannot be resumed. Clear it so this turn
        // (and the command driver) start a fresh durable thread.
        map.remove(dshSessionId, CODEX_PROVIDER)
        ref = undefined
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
      const digest = watermark >= 0 ? transcriptDigest(list, watermark) : ''
      const identityChanged = Boolean(ref.replayDigest && digest && ref.replayDigest !== digest)
      // `thread/start` pins the model; resume cannot change it. A DSH model
      // switch must therefore open a new thread rather than keep the old one.
      // A legacy ref with no `model` cannot be proven to match the request, so
      // it is reset too instead of being mislabeled with the new model.
      const modelChanged = Boolean(selectedModel && ref.model !== selectedModel)
      if (watermark < 0 || list.length < watermark || identityChanged || modelChanged) {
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
    recordSession(dshSessionId, cliSessionId, replayThroughSeq, messages, cwd, model) {
      if (!usableId(cliSessionId)) return
      map.load()
      const existing = map.get(dshSessionId, CODEX_PROVIDER)
      const watermark = Number.isFinite(replayThroughSeq)
        ? replayThroughSeq
        : existing?.replayThroughSeq ?? -1
      map.set({
        dshSessionId,
        provider: CODEX_PROVIDER,
        cliSessionId,
        cwd: usableId(cwd) ? cwd : existing?.cwd,
        model: usableId(model) ? model : existing?.model,
        replayThroughSeq: watermark,
        replayDigest: watermark >= 0 ? transcriptDigest(messages, watermark) : '',
      })
    },

    /**
     * A successful turn means the thread now owns every message that was sent.
     * The next turn starts after the transcript it was given.
     */
    commit(dshSessionId, cliSessionId, replayThroughSeq, messages, cwd, model) {
      if (!usableId(cliSessionId)) return
      map.load()
      const watermark = Number.isFinite(replayThroughSeq) ? replayThroughSeq : -1
      const existing = map.get(dshSessionId, CODEX_PROVIDER)
      map.set({
        dshSessionId,
        provider: CODEX_PROVIDER,
        cliSessionId,
        cwd: usableId(cwd) ? cwd : existing?.cwd,
        model: usableId(model) ? model : existing?.model,
        replayThroughSeq: watermark,
        replayDigest: watermark >= 0 ? transcriptDigest(messages, watermark) : '',
      })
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
      if (ref && usableId(ref.cliSessionId)) {
        return {
          threadId: ref.cliSessionId,
          ...(usableId(ref.cwd) ? { cwd: ref.cwd } : {}),
          ...(usableId(ref.model) ? { model: ref.model } : {}),
        }
      }
      if (ref) map.remove(dshSessionId, CODEX_PROVIDER)

      if (!createThread) {
        throw new Error(
          'Codex thread adapter: no Codex thread creator configured; '
          + 'pass startThread to createCodexSessions or let a Codex turn create the thread first.',
        )
      }

      const cwd = usableId(request.cwd) ? request.cwd : undefined
      const model = usableId(request.model) ? request.model : undefined
      const created = await createThread({ model, cwd, signal: request.signal })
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
      map.set({
        dshSessionId,
        provider: CODEX_PROVIDER,
        cliSessionId: threadId,
        ...(nativeCwd ? { cwd: nativeCwd } : {}),
        ...(pinnedModel ? { model: pinnedModel } : {}),
        replayThroughSeq: -1,
      })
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
     */
    taint(dshSessionId) {
      map.load()
      map.remove(dshSessionId, CODEX_PROVIDER)
    },
  }
}
