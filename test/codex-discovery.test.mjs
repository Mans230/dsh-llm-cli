/**
 * Codex discovery: the ChatGPT account lives in the Codex app's own install
 * (%LOCALAPPDATA%\Programs\OpenAI\Codex\bin), not necessarily in the npm
 * package's vendor directory. A fresh plugin install must find the signed-in
 * executable without a hand-written providers.codex.bin override.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexBinCandidates } from '../index.js'
import { assertEqual } from './_assert.mjs'

const root = mkdtempSync(join(tmpdir(), 'dsh-llm-cli-codex-discovery-'))
const previous = process.env.LOCALAPPDATA
try {
  process.env.LOCALAPPDATA = root
  const candidates = codexBinCandidates()
  const official = join(root, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')
  assertEqual(candidates[0], official, 'the official Codex installer location is discovered first')
} finally {
  if (previous === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = previous
  rmSync(root, { recursive: true, force: true })
}

console.log('ok  codex-discovery.test')
