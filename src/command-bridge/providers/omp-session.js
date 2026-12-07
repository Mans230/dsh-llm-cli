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
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { createSessionMap, defaultSessionMapFile } from '../session-map.js'

export const OMP_PROVIDER = 'omp'

/** Windows device names and any ADS/illegal character make a bad path segment. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const WINDOWS_ILLEGAL = /[<>:"|?*\u0000-\u001f]/

/** Root holding `omp/<dsh-session-id>/` session directories. */
export function defaultOmpSessionRoot() {
  return join(homedir(), '.dsh', 'llm-cli-sessions')
}

/** One safe path segment or a typed rejection; profiles are user-facing too. */
function safeSegment(value, label) {
  const segment = String(value ?? '')
  if (
    segment.length === 0
    || segment === '.'
    || segment === '..'
    || segment.endsWith('.')
    || segment.endsWith(' ')
    || basename(segment) !== segment
    || /[\\/]/.test(segment)
    || WINDOWS_ILLEGAL.test(segment)
    || WINDOWS_RESERVED.test(segment)
  ) {
    throw new TypeError(`llm-cli: the OMP ${label} is not a safe path segment`)
  }
  return segment
}

/** A binding profile, or undefined for the legacy root. */
function profileSegment(profile) {
  if (profile === undefined || profile === null) return undefined
  const value = String(profile).trim()
  return value === '' ? undefined : safeSegment(value, 'profile')
}

/**
 * The directory passed to `omp --session-dir` for one DSH session. A session
 * id is host-generated, but keep it a single path segment anyway so a bad id
 * cannot escape the session root or name a Windows device/ADS stream.
 *
 * A managed profile gets its own subtree (`omp/<profile>/<id>`) so two
 * profiles can never share a transcript or a resume id. The legacy path is
 * unchanged when no profile is supplied.
 */
export function ompSessionDirectory(sessionRoot, dshSessionId, profile) {
  const id = safeSegment(dshSessionId, 'session id')
  const segment = profileSegment(profile)
  return segment === undefined
    ? join(sessionRoot, 'omp', id)
    : join(sessionRoot, 'omp', segment, id)
}

/**
 * OMP writes one transcript per session as `<iso>_<session-id>.jsonl` directly
 * in `--session-dir` (probe §2.1). If the mapped id's file is gone the CLI
 * cannot resume it; the caller must clear the ref and start a new session.
 */
function hasOmpTranscript(sessionDir, cliSessionId) {
  if (typeof cliSessionId !== 'string' || cliSessionId.length === 0) return false
  try {
    if (!existsSync(sessionDir)) return false
    const entries = readdirSync(sessionDir, { recursive: true })
    return entries.some((entry) => {
      const name = String(entry)
      return name.endsWith('.jsonl') && name.includes(cliSessionId)
    })
  } catch {
    return false
  }
}

/**
 * A mapped id is only resumable when its transcript still exists. A deleted
 * transcript is an expired session, not a reason to fail the DSH conversation.
 */
function resumableRef(ref, sessionDir) {
  return Boolean(
    ref
    && typeof ref.cliSessionId === 'string'
    && ref.cliSessionId.length > 0
    && hasOmpTranscript(sessionDir, ref.cliSessionId),
  )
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
 * A content fingerprint for the part of the DSH transcript the CLI already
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

/**
 * OMP session store bound to one process. `plan` decides which messages a turn
 * must send; `recordSession` captures the id from OMP's first `session` event;
 * `commit` advances the watermark only after a successful turn.
 *
 * Callers must hold `withSessionLock(dshSessionId, ...)`: the turn adapter
 * holds it for the whole stream and the OMP3 command writer takes the same
 * lock, so plan/record/commit can never interleave with another writer.
 */
export function createOmpSessions({
  file = defaultSessionMapFile(),
  sessionRoot = defaultOmpSessionRoot(),
  profile: defaultProfile,
  now,
} = {}) {
  const map = createSessionMap({ file, ...(now ? { now } : {}) })

  /**
   * Resolve the profile for one call. An explicit option (the launch resolver's
   * `effectiveProfile`) wins; otherwise the instance default is used. A missing
   * request profile keeps the legacy host working while still persisting the
   * profile it observes.
   */
  function profileFor(options) {
    const requested = options && Object.hasOwn(options, 'profile')
      ? options.profile
      : defaultProfile
    return profileSegment(requested)
  }

  /**
   * A mapped session belongs to the profile that created it. Resuming it under
   * another profile would attach the DSH conversation to a different store, so
   * fail closed instead of resetting silently.
   *
   * A request without a profile predates the accounts seam (or a legacy
   * launch); it may resume a ref, but a managed request may never consume a
   * ref that has no profile. Both comparisons are exact.
   */
  function assertProfile(ref, profile, dshSessionId) {
    if (!ref) return
    const stored = profileSegment(ref.profile)
    if (profile !== undefined && stored !== profile) {
      throw new Error(
        `OMP session ${ref.cliSessionId || dshSessionId} belongs to profile `
        + `"${stored ?? 'default'}", not "${profile}"; start a new conversation`,
      )
    }
  }

  function refFields(profile) {
    return profile === undefined ? {} : { profile }
  }

  return {
    /**
     * The C3 store itself. The command bridge injects it into `createOmpBridge`
     * so a turn's newly captured CLI id is visible to the next command without
     * waiting for a file re-read. Exposed read/write; callers still go through
     * this module for plan/commit semantics.
     */
    map,

    get(dshSessionId) {
      return map.get(dshSessionId, OMP_PROVIDER)
    },

    /**
     * Resolve the turn's CLI target and prompt slice.
     *
     * - no ref, no transcript, a reset watermark, or changed earlier history:
     *   full replay into a new CLI session;
     * - current watermark: send nothing, so the caller can skip the spawn;
     * - otherwise: resume and send only the unseen messages.
     */
    plan(dshSessionId, messages, options = {}) {
      const list = Array.isArray(messages) ? messages : []
      const profile = profileFor(options)
      // The command bridge can advance or reset the same mapping in another
      // component; re-read it so a stale in-memory copy cannot replay twice.
      map.load()
      let ref = map.get(dshSessionId, OMP_PROVIDER)
      assertProfile(ref, profile, dshSessionId)
      // A pre-accounts host may omit the profile; the ref still owns the
      // profile-scoped directory it was created in.
      const directoryProfile = profile ?? profileSegment(ref?.profile)
      const sessionDir = ompSessionDirectory(sessionRoot, dshSessionId, directoryProfile)
      if (ref && !resumableRef(ref, sessionDir)) {
        // The transcript was deleted or is unreadable. Clear the dead mapping
        // so this turn (and the command driver) start a fresh CLI session.
        map.remove(dshSessionId, OMP_PROVIDER)
        ref = undefined
      }
      const base = {
        sessionId: dshSessionId,
        sessionDir,
        messageCount: list.length,
        ...refFields(directoryProfile),
      }

      if (!ref) {
        return {
          ...base,
          replayThroughSeq: -1,
          resumeId: undefined,
          fullReplay: true,
          newSession: true,
          messages: [...list],
          skip: false,
        }
      }

      const watermark = Number.isFinite(ref.replayThroughSeq) ? ref.replayThroughSeq : -1
      const digest = watermark >= 0 ? transcriptDigest(list, watermark) : ''
      const identityChanged = Boolean(ref.replayDigest && digest && ref.replayDigest !== digest)
      if (watermark < 0 || list.length < watermark || identityChanged) {
        // Compaction/branch (reset watermark, shrunk or rewritten history) must
        // not append the full DSH transcript to the old CLI history. Start a
        // new CLI session.
        return {
          ...base,
          replayThroughSeq: -1,
          resumeId: undefined,
          fullReplay: true,
          newSession: true,
          reset: true,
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
          newSession: false,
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
        newSession: false,
        messages: delta,
        skip: delta.length === 0,
      }
    },

    /** Persist the id from OMP's opening `session` event. */
    recordSession(dshSessionId, cliSessionId, replayThroughSeq, messages, options = {}) {
      if (typeof cliSessionId !== 'string' || cliSessionId.length === 0) return
      map.load()
      const existing = map.get(dshSessionId, OMP_PROVIDER)
      const profile = Object.hasOwn(options, 'profile')
        ? profileSegment(options.profile)
        : profileSegment(existing?.profile) ?? defaultProfile
      assertProfile(existing, profile, dshSessionId)
      const watermark = Number.isFinite(replayThroughSeq)
        ? replayThroughSeq
        : existing?.replayThroughSeq ?? -1
      map.set({
        dshSessionId,
        provider: OMP_PROVIDER,
        cliSessionId,
        replayThroughSeq: watermark,
        replayDigest: watermark >= 0 ? transcriptDigest(messages, watermark) : '',
        ...refFields(profile),
      })
    },

    /**
     * A successful turn means the CLI now owns every message that was sent.
     * The next turn starts after the transcript it was given.
     */
    commit(dshSessionId, cliSessionId, replayThroughSeq, messages, options = {}) {
      if (typeof cliSessionId !== 'string' || cliSessionId.length === 0) return
      map.load()
      const existing = map.get(dshSessionId, OMP_PROVIDER)
      const profile = Object.hasOwn(options, 'profile')
        ? profileSegment(options.profile)
        : profileSegment(existing?.profile) ?? defaultProfile
      assertProfile(existing, profile, dshSessionId)
      const watermark = Number.isFinite(replayThroughSeq) ? replayThroughSeq : -1
      map.set({
        dshSessionId,
        provider: OMP_PROVIDER,
        cliSessionId,
        replayThroughSeq: watermark,
        replayDigest: watermark >= 0 ? transcriptDigest(messages, watermark) : '',
        ...refFields(profile),
      })
    },

    /** A compaction or branch keeps no history: the next turn starts a new CLI session. */
    reset(dshSessionId) {
      map.load()
      map.resetWatermark(dshSessionId, OMP_PROVIDER)
    },

    /**
     * Drop a session that failed or was aborted after OMP may have appended the
     * user message. The next turn replays the DSH transcript into a new CLI
     * session instead of resuming partial history and duplicating the turn.
     */
    taint(dshSessionId) {
      map.load()
      map.remove(dshSessionId, OMP_PROVIDER)
    },
  }
}
