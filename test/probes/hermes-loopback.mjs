/**
 * Loopback OpenAI-compatible model for the Hermes probe. Logs every request's
 * model + user messages, then returns a fixed completion. Run with:
 *   node hermes-loopback.mjs [port]
 * Stop with Ctrl+C. The request log goes to stdout (one JSON line per call).
 *
 * `createLoopbackServer()` is exported so the live H3 smoke can bind an
 * ephemeral port in-process and point a scratch HERMES_HOME at it.
 */
import http from 'node:http'
import { pathToFileURL } from 'node:url'

export function createLoopbackServer({ log = console.log } = {}) {
  return http.createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    let parsed = null
    try { parsed = JSON.parse(body) } catch { /* keep null */ }
    const messages = (parsed?.messages ?? []).map((m) => ({
      role: m.role,
      text: typeof m.content === 'string'
        ? m.content.slice(0, 120)
        : Array.isArray(m.content)
          ? m.content.map((c) => String(c?.text ?? c?.type ?? '')).join(' ').slice(0, 120)
          : undefined,
    }))
    log(JSON.stringify({
      path: req.url,
      model: parsed?.model,
      stream: parsed?.stream ?? false,
      lastUser: [...messages].reverse().find((m) => m.role === 'user')?.text,
      messageCount: messages.length,
    }))
    if (parsed?.stream) {
      // Minimal SSE completion stream.
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const text of ['LOOPBACK-REPLY']) {
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-loopback', object: 'chat.completion.chunk', model: parsed.model,
          choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
        })}\n\n`)
      }
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-loopback', object: 'chat.completion', model: parsed?.model ?? 'loopback',
      choices: [{ index: 0, message: { role: 'assistant', content: 'LOOPBACK-REPLY' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }))
  })
  })
}

function isMainModule() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return import.meta.url === pathToFileURL(entry).href
  } catch {
    return false
  }
}

if (isMainModule()) {
  const port = Number(process.argv[2] || 8123)
  const server = createLoopbackServer()
  server.listen(port, '127.0.0.1', () => console.log(`loopback listening on 127.0.0.1:${port}`))
}
