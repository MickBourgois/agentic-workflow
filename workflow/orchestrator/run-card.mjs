#!/usr/bin/env node

import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { engineRoutes } from '../config/defaults.mjs'
import { assertCard, loadConfig } from './config.mjs'
import { readDeliveryState } from './delivery-state.mjs'
import { buildClaudeCommand, executeClaude, privateClaudeLogs } from './claude.mjs'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO = resolve(SCRIPT_DIR, '..', '..')

function timestamp() {
  return new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
}

export async function buildCardCommand({ card, repoRoot = DEFAULT_REPO, outputFile, engine = 'codex', codexBin = process.env.CODEX_BIN ?? 'codex' }) {
  const config = await loadConfig(repoRoot)
  assertCard(card, config.tracker.cardPattern)
  const schema = resolve(SCRIPT_DIR, '..', 'schemas', 'card-result.schema.json')
  const route = engineRoutes(engine).fixed.orchestrator
  const prompt = [
    engine === 'claude'
      ? `Read and execute .agents/skills/start-card/SKILL.md for ${card} using the claude engine. Read project instructions including AGENTS.md. Do not invoke the /start-card wrapper or delegate card orchestration.`
      : `Invoke the repo-local /start-card skill for ${card}.`,
    'This top-level process owns exactly this card and must reach DONE, NEEDS_HUMAN, or FAILED.',
    'Use the engine-specific fresh phase dispatch in the skill for implementation, review, rework, and shipping.',
    'Do not select, queue, or start another card.',
    'Return only the JSON object required by the provided output schema.',
  ].join('\n')
  if (engine === 'claude') return { ...buildClaudeCommand({ route, schema }), prompt }
  return {
    command: codexBin,
    args: [
      'exec', '--model', route.model,
      '-c', `model_reasoning_effort="${route.reasoning}"`,
      '--sandbox', 'workspace-write', '--approve-for-me',
      '--output-schema', schema, '--output-last-message', outputFile,
      '--cd', repoRoot, prompt,
    ],
  }
}

function spawnAndPipe(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolvePromise()
      else reject(new Error(`${command} exited with ${code ?? signal}`))
    })
  })
}

export async function runCard({ card, engine, repoRoot = DEFAULT_REPO, dryRun = false,
  spawnProcess = spawnAndPipe, runClaude = executeClaude }) {
  const config = await loadConfig(repoRoot)
  assertCard(card, config.tracker.cardPattern)
  const saved = await readDeliveryState(repoRoot, card).catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  const savedEngine = saved && (saved.engine ?? 'codex')
  if (engine && savedEngine && engine !== savedEngine) {
    throw new Error(`Card ${card} already uses ${savedEngine}; resume with the original engine`)
  }
  engine ??= savedEngine || 'codex'
  engineRoutes(engine)
  const parent = resolve(repoRoot, '.delivery', 'runs')
  const prefix = resolve(parent, `${timestamp()}-${card.toLowerCase()}`)
  if (!dryRun) await mkdir(parent, { recursive: true, mode: 0o700 })
  const runDir = dryRun ? prefix : await mkdtemp(`${prefix}-`)
  const outputFile = resolve(runDir, 'result.json')
  const command = await buildCardCommand({ card, repoRoot, outputFile, engine })
  if (dryRun) return { card, runDir, outputFile, command, result: null }
  if (engine === 'claude') {
    const { result } = await runClaude(command, { cwd: repoRoot, prompt: command.prompt,
      route: engineRoutes(engine).fixed.orchestrator, ...privateClaudeLogs(runDir) })
    if (!result.structured_output) throw new Error('Claude returned no structured card result')
    await writeFile(outputFile, JSON.stringify(result.structured_output), { flag: 'wx', mode: 0o600 })
  } else {
    await spawnProcess(command.command, command.args, { cwd: repoRoot })
  }
  const result = JSON.parse(await readFile(outputFile, 'utf8'))
  if (result.card !== card) throw new Error(`Card runner returned ${result.card}, expected ${card}`)
  if (!['done', 'needs_human', 'failed'].includes(result.status)
    || result.state !== result.status.toUpperCase()) throw new Error('Invalid terminal card status')
  if (engine === 'claude' && result.status === 'done') {
    const state = await readDeliveryState(repoRoot, card)
    if (state.engine !== engine || state.state !== 'DONE' || state.currentHead !== result.head
      || (state.pr?.url ?? state.pr) !== result.pr) throw new Error('Claude result lacks matching durable DONE state')
  }
  return { card, runDir, outputFile, command, result }
}

function parseArgs(args) {
  const options = {}
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--engine' && args[index + 1] && !args[index + 1].startsWith('--')) options.engine = args[++index]
    else if (!arg.startsWith('-') && !options.card) options.card = arg
    else throw new Error(`Unexpected card runner argument: ${arg}`)
  }
  return options
}

async function main() {
  const outcome = await runCard(parseArgs(process.argv.slice(2)))
  process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`)
  if (outcome.result && outcome.result.status !== 'done') process.exitCode = 2
}

const isDirectRun = process.argv[1]
  && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
if (isDirectRun) main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
