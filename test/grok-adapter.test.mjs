/**
 * Grok route adapter regressions, one named case per verified defect:
 * 1. ACP session/update content is a block array;
 * 2. the Anthropic wire format (streaming-messages-json) is parsed;
 * 3. a bare `{type:"text",text:...}` block is read;
 * 4. camelCase usage keys alias and all-zero counters record nothing;
 * 5. unknown stop reasons ride through the finish chunk raw;
 * 6. reasoning efforts come from the Grok models cache;
 * 7. the Grok sign-in probe reads stdout only;
 * 8. text-mode Grok runs with sandbox flags confirmed by `grok --help`;
 * 9. ACP image turns skip temp files when the bytes are inlined;
 * 10. the models-cache windows maximum is exposed as the model limit.
 */
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseGrokLine, readGrokModelLimits, SignInManager } from '../index.js'
import { drain, mount, turn, textOf } from './_harness.mjs'
import { assert, assertEqual } from './_assert.mjs'
import { redPng } from './_image.mjs'

const results = []
async function fix(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`ok  - ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.error(`NOT OK - ${name}\n    ${error.message}`)
  }
}

const rootBase = mount({ providers: { grok: false, opencode: false, codex: false } })

// 1. ACP session/update content is a block ARRAY; both chunk kinds must
//    normalize every text block instead of reading `content.text` only.
await fix('ACP block-array content streams message and thought chunks', async () => {
  const cli = join(rootBase.root, 'acp-array.mjs')
  writeFileSync(cli, [
    `console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{update:{sessionUpdate:'agent_thought_chunk',content:[{type:'text',text:'prem'}]}}}))`,
    `console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:[{type:'text',text:'Ace'},{type:'image',data:'x'},{type:'text',text:'ed'}]}}}))`,
    `console.log(JSON.stringify({type:'end',stopReason:'end_turn'}))`,
  ].join('\n'))
  const { adapter } = mount({ providers: { grok: { bin: process.execPath, buildArgs: () => [cli] } } })
  const result = await drain(adapter, turn('grok', 'grok-4.7'))
  assertEqual(result.error, null, 'an array-content turn completes')
  assertEqual(textOf(result), 'Aceed', 'every text block in the message chunk arrays streams')
  const thought = result.chunks.find((chunk) => chunk.type === 'reasoning-delta')
  assertEqual(thought?.text, 'prem', 'the thought chunk arrays stream as reasoning')
})

// 2. Anthropic wire events (`streaming-messages-json`): content_block_delta
//    deltas, message_delta stop reason + usage, assistant message snapshots.
await fix('Anthropic wire events map deltas, usage and stop reasons', async () => {
  const cli = join(rootBase.root, 'anthropic-wire.mjs')
  writeFileSync(cli, [
    `console.log(JSON.stringify({type:'content_block_delta',delta:{type:'thinking_delta',thinking:'plan'}}))`,
    `console.log(JSON.stringify({type:'content_block_delta',delta:{type:'text_delta',text:'Wire '}}))`,
    `console.log(JSON.stringify({type:'content_block_delta',delta:{type:'text_delta',text:'ok'}}))`,
    `console.log(JSON.stringify({type:'message_delta',delta:{stop_reason:'max_tokens'},usage:{input_tokens:7,output_tokens:3}}))`,
  ].join('\n'))
  const { adapter } = mount({ providers: { grok: { bin: process.execPath, buildArgs: () => [cli] } } })
  const result = await drain(adapter, turn('grok', 'grok-4.7'))
  assertEqual(result.error, null, 'an Anthropic-wire turn completes')
  assertEqual(textOf(result), 'Wire ok', 'text_delta blocks stream as text')
  assertEqual(result.chunks.find((chunk) => chunk.type === 'reasoning-delta')?.text, 'plan', 'thinking_delta blocks stream as reasoning')
  assertEqual(result.chunks.at(-1)?.reason.kind, 'max-tokens', 'the message_delta stop reason reaches the finish chunk')
  const usage = result.chunks.find((chunk) => chunk.type === 'usage')?.usage
  assertEqual(usage?.inputTokens, 7, 'message_delta usage counters are read')
  assertEqual(usage?.outputTokens, 3, 'message_delta output counters are read')
  const snapshot = parseGrokLine(JSON.stringify(
    { type: 'assistant', message: { content: [{ type: 'text', text: 'snap' }], stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 1 } } },
  ))
  assertEqual(snapshot.finalText, 'snap', 'an assistant message snapshot carries the final text')
  assertEqual(snapshot.stopReason, 'end_turn', 'the assistant message carries its stop reason')
  assertEqual(snapshot.usage.outputTokens, 1, 'the assistant message carries its usage')
})

// 3. A bare text block (`{"type":"text","text":...}`) is ignored because only
//    `event.data` is read.
await fix('bare text blocks are read', () => {
  assertEqual(parseGrokLine('{"type":"text","text":"plain"}'), { text: 'plain' },
    'the `text` field answers when `data` is absent')
})

// 4. camelCase usage keys alias onto the native counters, and a counter set
//    that maps to all zeros records nothing.
await fix('camelCase usage aliases; all-zero usage records nothing', () => {
  const camel = parseGrokLine('{"type":"usage","usage":{"inputTokens":5,"outputTokens":2}}')
  assertEqual(camel?.usage?.inputTokens, 5, 'camelCase input aliases onto inputTokens')
  assertEqual(camel?.usage?.outputTokens, 2, 'camelCase output aliases onto outputTokens')
  assert(parseGrokLine('{"type":"usage","usage":{"output_tokens":0}}') === null,
    'a counter set that is all zeros is not recorded as real usage')
  assert(parseGrokLine('{"type":"usage","usage":{}}') === null,
    'an empty counter set is not recorded as real usage')
  const kept = parseGrokLine('{"type":"end","stopReason":"end_turn","usage":{"inputTokens":4,"outputTokens":2}}')
  assertEqual(kept?.usage?.inputTokens, 4, 'an end frame with camelCase counters still reports usage')
  assertEqual(kept?.usage?.outputTokens, 2, 'an end frame with camelCase counters reports output')
})

// 5. Unknown stop reasons collapse to a clean stop; the raw reason must ride
//    through the finish chunk (max_tokens keeps its own kind).
await fix('unknown stop reasons pass through the finish chunk raw', async () => {
  assertEqual(parseGrokLine('{"type":"end","stopReason":"content_filter"}')?.stopReason, 'content_filter',
    'an unknown stop reason is not rewritten')
  assertEqual(parseGrokLine('{"type":"end","stopReason":"refusal"}')?.stopReason, 'refusal',
    'a refusal stop reason is not rewritten')
  assertEqual(parseGrokLine('{"type":"end","stopReason":"max_tokens"}')?.stopReason, 'max_tokens',
    'the max_tokens mapping is kept')
  const cli = join(rootBase.root, 'filtered.mjs')
  writeFileSync(cli, [
    `console.log(JSON.stringify({type:'text',data:'partial'}))`,
    `console.log(JSON.stringify({type:'end',stopReason:'content_filter'}))`,
  ].join('\n'))
  const { adapter } = mount({ providers: { grok: { bin: process.execPath, buildArgs: () => [cli] } } })
  const result = await drain(adapter, turn('grok', 'grok-4.7'))
  assertEqual(result.error, null, 'a filtered turn still completes')
  assertEqual(result.chunks.at(-1)?.reason, { kind: 'stop', raw: 'content_filter' },
    'the finish chunk keeps the raw stop reason beside its kind')
})

// 6. Reasoning efforts are per-model in the Grok models cache; a model that
//    does not support the flag offers none, and the four known levels stand in
//    for an effort-capable model whose cache entry lists none.
await fix('reasoning efforts come from the Grok models cache', async () => {
  const file = join(rootBase.root, 'efforts-cache.json')
  writeFileSync(file, JSON.stringify({
    models: {
      'grok-cache': { info: { supports_reasoning_effort: true, reasoning_efforts: [{ id: 'xhigh' }, { id: 'low' }, { id: 'bogus' }] } },
      'grok-off': { info: { supports_reasoning_effort: false, reasoning_efforts: [{ id: 'high' }] } },
      'grok-plain': { info: { supports_reasoning_effort: true } },
    },
  }))
  const { adapter } = mount({ providers: { grok: { bin: process.execPath, modelsCacheFile: file } } })
  const options = (model) => (async () => (await adapter.reasoningOptions('grok', model)).map((option) => option.id))()
  assertEqual(await options('grok-cache'), ['low', 'xhigh'], 'cached efforts are offered in canonical order, unknown ids filtered')
  assertEqual(await options('grok-off'), [], 'a model without reasoning-effort support offers none')
  assertEqual(await options('grok-plain'), ['low', 'medium', 'high', 'xhigh'], 'an effort-capable model falls back to the four known levels')
  assertEqual(await options('grok-unlisted'), [], 'a model the cache does not list offers no unverifiable effort')
})

// 7. The Grok sign-in probe reads stderr today; a stderr warning must not veto
//    the stdout model list, while the signed-out banner anchor stays.
await fix('the Grok sign-in probe reads its stdout only', async () => {
  const noisy = new SignInManager({ cwd: rootBase.root, providers: {
    grok: { bin: process.execPath, statusArgs: ['-e',
      `console.log('Available models:\\n  * grok-4.7 (default)');console.error('update check failed: not authenticated (offline)')`] } },
  })
  assertEqual((await noisy.status('grok')).signedIn, true, 'stderr noise cannot veto a stdout model list')
  const banner = new SignInManager({ cwd: rootBase.root, providers: {
    grok: { bin: process.execPath, statusArgs: ['-e',
      `console.log('Not logged in.\\nDefault model: grok-4.7\\nAvailable models:\\n  * grok-4.7')`] } },
  })
  assertEqual((await banner.status('grok')).signedIn, false, 'the signed-out banner on stdout still vetoes a printed list')
})

// 8. Text-mode Grok runs headless without its sandbox flags; ACP image mode
//    stays exactly as published. Every flag is confirmed by `grok --help`.
await fix('text-mode Grok carries sandbox flags; ACP mode is unchanged', () => {
  const defaults = mount({ providers: { grok: { bin: process.execPath } } }).adapter.config.providers.grok
  const text = defaults.buildArgs('grok-4.7', 'hello', undefined, {})
  for (const flag of ['--sandbox', 'read-only', '--permission-mode', 'dontAsk', '--disable-web-search', '--no-subagents']) {
    assert(text.includes(flag), `text mode carries ${flag}`)
  }
  assertEqual(
    defaults.buildArgs('grok-4.7', 'hello', undefined, { effort: 'high', images: ['fixture.png'] }),
    ['agent', '--reasoning-effort', 'high', '-m', 'grok-4.7', 'stdio'],
    'the ACP image branch keeps its published argument list',
  )
})

// 9. ACP image turns inline the bytes on stdin; the temp file copies are never
//    read, so the inline transport must not write them at all. The stub watches
//    the paths on disk mid-turn, because the turn's own cleanup deletes them.
await fix('ACP image turns skip the temp file writes', async () => {
  const data = redPng()
  const ref = { attachmentId: 'fixture-inline', mediaType: 'image/png', bytes: data.length }
  const attachments = {
    reads: 0,
    async readImage(value) { this.reads += 1; assertEqual(value, ref, 'the attachment is resolved once'); return { ref, data } },
  }
  const cli = join(rootBase.root, 'acp-inline.mjs')
  const captured = join(rootBase.root, 'acp-inline-prompt.json')
  const watch = join(rootBase.root, 'acp-inline-images.json')
  writeFileSync(cli, `import {createInterface} from 'node:readline';import{writeFileSync,readFileSync,existsSync}from'node:fs';
const send=x=>console.log(JSON.stringify({jsonrpc:'2.0',...x}));
for await(const line of createInterface({input:process.stdin})) {const q=JSON.parse(line);
 if(q.method==='initialize')send({id:q.id,result:{protocolVersion:1}});
 if(q.method==='session/new')send({id:q.id,result:{sessionId:'inline-session'}});
 if(q.method==='session/prompt'){const paths=JSON.parse(readFileSync(${JSON.stringify(watch)},'utf8'));writeFileSync(${JSON.stringify(captured)},JSON.stringify({prompt:q.params.prompt,present:paths.map(p=>existsSync(p))}));send({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'INLINE_OK'}}}});send({id:q.id,result:{stopReason:'end_turn'}})}
}`)
  const { adapter } = mount(
    { providers: { grok: { bin: process.execPath, buildArgs: (_m, _p, _f, execution) => {
      writeFileSync(watch, JSON.stringify(execution.images ?? []))
      return [cli]
    } } } },
    { attachments },
  )
  const result = await drain(adapter, {
    ...turn('grok', 'grok-4.7'),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image', attachment: ref }] }],
  })
  assertEqual(result.error, null, 'the inline image turn completes')
  assertEqual(textOf(result), 'INLINE_OK', 'the image answer streams')
  const report = JSON.parse(readFileSync(captured, 'utf8'))
  assert(report.present.length > 0, 'the turn attached an image path to watch')
  assertEqual(report.present, report.present.map(() => false), 'no image path exists on disk mid-turn; the bytes ride inline instead')
  assertEqual(report.prompt.find((block) => block.type === 'image')?.data, data.toString('base64'),
    'the bytes ride inline on stdin')
})

// 10. The models-cache windows maximum is the model limit when the cache
//     carries `context_windows` without a published default window.
await fix('the models-cache windows maximum is exposed as the limit', () => {
  const file = join(rootBase.root, 'windows-cache.json')
  writeFileSync(file, JSON.stringify({
    models: {
      primary: { info: { context_window: 8192, context_windows: [16384, 32768] } },
      fallback: { info: { context_windows: [32768] } },
      range: { info: { context_windows: [100000, 400000] } },
    },
  }))
  const limits = readGrokModelLimits(file)
  assertEqual(limits.primary.contextWindow, 8192, 'a published default stays the limit')
  assertEqual(limits.primary.providerContextWindow, 8192, 'the published default is still reported natively')
  assertEqual(limits.fallback.contextWindow, 32768, 'a windows-only entry exposes its maximum')
  assertEqual(limits.range.contextWindow, 400000, 'the maximum of several windows is used')
  assertEqual(limits.fallback.providerContextWindow, undefined, 'a windows-only entry keeps no native default window')
  const surfaced = mount({ providers: { grok: { bin: process.execPath, modelsCacheFile: file } } }).adapter
  assertEqual(surfaced.limitsFor('grok', 'fallback').contextWindow, 32768, 'the route exposes the windows maximum as its limit')
  assertEqual(surfaced.limitsFor('grok', 'primary').contextWindow, 8192, 'the route keeps a published default')
})

const failed = results.filter((entry) => !entry.ok)
console.log(`${results.length - failed.length}/${results.length} grok-adapter cases passed`)
if (failed.length > 0) process.exit(1)
console.log('ok  grok-adapter.test')
