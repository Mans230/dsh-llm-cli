/**
 * OMP shared session and turn adapter.
 *
 * A DSH conversation maps to one OMP CLI session: the first turn creates a
 * session in a per-DSH-session directory, and later turns resume the captured
 * id. Because OMP keeps the prior turns, the flattened DSH transcript is only
 * replayed when the CLI session is new, expired, or its watermark was reset;
 * otherwise only the messages after `replayThroughSeq` travel in the prompt.
 *
 * The mapping itself is C3's `CliSessionRef` store. This module adds the OMP
 * directory layout, the replay decision, and the watermark update.
 */
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { createSessionMap, defaultSessionMapFile } from '../session-map.js'

export const OMP_PROVIDER = 'omp'

/** Root holding `omp/<dsh-session-id>/` session directories. */
export function defaultOmpSessionRoot() {
  return join(homedir(), '.dsh', 'llm-cli-sessions')
}

/**
 * The directory passed to `omp --session-dir` for one DSH session. A session
 * id is host-generated, but keep it a single path segment anyway so a bad id
 * cannot escape the session root.
 */
export function ompSessionDirectory(sessionRoot, dshSessionId) {
  const id = String(dshSessionId ?? '')
  if (id.length === 0 || id === '.' || id === '..' || basename(id) !== id || /[\\/]/.test(id)) {
    throw new TypeError('llm-cli: the OMP session id must be one path segment')
  }
  return join(sessionRoot, 'omp', id)
}

/**
 * OMP writes one transcript per session as `<iso>_<session-id>.jsonl` directly
 * in `--session-dir` (probe §2.1), so a mapped id is the resume key. The
 * adapter trusts the mapping: a session the CLI no longer has fails that turn
 * rather than silently starting a different one, and a missing mapping (or an
 * empty id) is treated as a new session.
 */
export function resumableRef(ref) {
  return Boolean(ref && typeof ref.cliSessionId === 'string' && ref.cliSessionId.length > 0)
}

/**
 * The first assistant message after the watermark is the reply OMP itself
 * wrote at the end of the previous turn. It is in the CLI session already, so
 * sending it back would duplicate the answer. Tool results and later user
 * turns stay in the delta.
 */
export function withoutRecordedAssistant(messages) {
  let start = 0
  while (start < messages.length && messages[start]?.role === 'assistant') start += 1
  return messages.slice(start)
}

/**
 * OMP session store bound to one process. `plan` decides which messages a turn
 * must send; `recordSession` captures the id from OMP's first `session` event;
 * `commit` advances the watermark only after a successful turn.
 */
export function createOmpSessions({ file = defaultSessionMapFile(), sessionRoot = defaultOmpSessionRoot(), now } = {}) {
  const map = createSessionMap({ file, ...(now ? { now } : {}) })

  return {
    get(dshSessionId) {
      return map.get(dshSessionId, OMP_PROVIDER)
    },

    /**
     * Resolve the turn's CLI target and prompt slice.
     *
     * - no ref, no transcript, or a reset/rewound watermark: full replay into a
     *   new session (or the mapped one when the transcript still exists);
     * - current watermark: send nothing, so the caller can skip the spawn;
     * - otherwise: resume and send only the unseen messages.
     */
    plan(dshSessionId, messages) {
      const list = Array.isArray(messages) ? messages : []
      // The command bridge can advance or reset the same mapping in another
      // component; re-read it so a stale in-memory copy cannot replay twice.
      map.load()
      const sessionDir = ompSessionDirectory(sessionRoot, dshSessionId)
      const ref = map.get(dshSessionId, OMP_PROVIDER)
      const resumable = resumableRef(ref)
      const watermark = resumable && Number.isFinite(ref.replayThroughSeq) ? ref.replayThroughSeq : -1
      const base = {
        sessionId: dshSessionId,
        sessionDir,
        messageCount: list.length,
      }

      if (!resumable) {
        return {
          ...base,
          replayThroughSeq: -1,
          resumeId: undefined,
          fullReplay: true,
          messages: [...list],
          skip: false,
        }
      }

      if (watermark < 0 || list.length < watermark) {
        return {
          ...base,
          replayThroughSeq: watermark,
          resumeId: ref.cliSessionId,
          fullReplay: true,
          messages: [...list],
          skip: false,
        }
      }

      if (list.length === watermark) {
        return {
          ...base,
          replayThroughSeq: watermark,
          resumeId: ref.cliSessionId,
          fullReplay: false,
          messages: [],
          skip: true,
        }
      }

      const delta = withoutRecordedAssistant(list.slice(watermark))
      return {
        ...base,
        replayThroughSeq: watermark,
        resumeId: ref.cliSessionId,
        fullReplay: false,
        messages: delta,
        skip: delta.length === 0,
      }
    },

    /** Persist the id from OMP's opening `session` event. */
    recordSession(dshSessionId, cliSessionId, replayThroughSeq) {
      if (typeof cliSessionId !== 'string' || cliSessionId.length === 0) return
      map.load()
      const existing = map.get(dshSessionId, OMP_PROVIDER)
      const watermark = Number.isFinite(replayThroughSeq)
        ? replayThroughSeq
        : existing?.replayThroughSeq ?? -1
      map.set({
        dshSessionId,
        provider: OMP_PROVIDER,
        cliSessionId,
        replayThroughSeq: watermark,
      })
    },

    /**
     * A successful turn means the CLI now owns every message that was sent.
     * The next turn starts after the transcript it was given.
     */
    commit(dshSessionId, cliSessionId, replayThroughSeq) {
      if (typeof cliSessionId !== 'string' || cliSessionId.length === 0) return
      map.load()
      map.set({
        dshSessionId,
        provider: OMP_PROVIDER,
        cliSessionId,
        replayThroughSeq: Number.isFinite(replayThroughSeq) ? replayThroughSeq : -1,
      })
    },

    /** A compaction or branch keeps the CLI session but forces a full replay. */
    reset(dshSessionId) {
      map.load()
      map.resetWatermark(dshSessionId, OMP_PROVIDER)
    },
  }
}
