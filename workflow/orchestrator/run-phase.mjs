#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { buildClaudeCommand, executeClaude, privateClaudeLogs } from './claude.mjs'
import { assertCard, loadConfig } from './config.mjs'
import { readDeliveryState } from './delivery-state.mjs'

const PHASES = Object.freeze({
  implement: { skill: 'implement', states: ['IMPLEMENTING'] },
  rework: { skill: 'rework', states: ['REWORKING'] },
  ship: { skill: 'ship-production-change', states: ['APPROVED', 'SHIPPING'] },
})

export async function runPhase({ repoRoot, card, phase, signal }, runClaude = executeClaude) {
  if (!Object.hasOwn(PHASES, phase)) throw new Error('Expected Claude phase: implement, rework or ship')
  repoRoot = realpathSync(repoRoot)
  const config = await loadConfig(repoRoot)
  assertCard(card, config.tracker.cardPattern)
  const state = await readDeliveryState(repoRoot, card)
  const { skill, states } = PHASES[phase]
  if (state.card !== card || state.engine !== 'claude' || !states.includes(state.state)) {
    throw new Error(`Claude ${phase} is unavailable for ${card} in ${state.state}`)
  }
  const worktree = realpathSync(state.worktree)
  const git = (...args) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8' }).trim()
  const gitCommon = git('rev-parse', '--path-format=absolute', '--git-common-dir')
  const owner = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: repoRoot, encoding: 'utf8' }).trim()
  if (realpathSync(gitCommon) !== realpathSync(owner)
    || realpathSync(git('rev-parse', '--show-toplevel')) !== worktree
    || git('symbolic-ref', '--short', 'HEAD') !== state.branch) {
    throw new Error('Phase worktree does not match the recorded card branch')
  }
  const head = state.currentHead ?? state.baseSha
  if (git('rev-parse', 'HEAD') !== head) throw new Error('Phase worktree HEAD differs from recorded state; reconcile before rerunning')

  const route = phase === 'ship' ? state.shipperRoute : state.route.implementation
  if (!route?.model || !route.reasoning) throw new Error('Missing saved phase route')
  const approved = phase === 'ship' ? { validation: state.validation, reviewReceipts: state.reviewReceipts } : {}
  const corrections = phase === 'rework' ? {
    cycle: state.reworkCycles + 1, findings: state.findings,
    requireFullGate: Boolean(state.gateFailures?.length || state.shippingFindings?.length),
  } : {}
  const handoff = { card, worktree, branch: state.branch, base: state.baseSha, head, route, ...approved, ...corrections }
  const prompt = [
    `Own only the ${phase} phase in this fresh Claude session. Do not delegate or continue to another phase.`,
    'Read the project instructions including AGENTS.md as well as .agent-workflow/contracts/delivery.md.',
    `Read and execute .agents/skills/${skill}/SKILL.md completely. Use this canonical file directly.`,
    `Entry repository for installed commands and durable state: ${repoRoot}. Use --repo explicitly where supported.`,
    `Exact phase input: ${JSON.stringify(handoff)}`,
    'Return the compact handoff required by the skill and stop.',
  ].join('\n')
  const parent = resolve(repoRoot, '.delivery', 'phases', card)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const runDir = await mkdtemp(resolve(parent, `${phase}-`))
  const command = buildClaudeCommand({ route, tools: ['--disallowedTools', 'Agent,Task'] })
  const { result } = await runClaude(command, { cwd: worktree, route, prompt, signal, ...privateClaudeLogs(runDir) })
  if (typeof result.result !== 'string' || !result.result.trim()) throw new Error('Claude returned no phase handoff')
  return { card, phase, runDir, handoff: result.result }
}

async function main() {
  const { values } = parseArgs({ options: {
    repo: { type: 'string', default: process.cwd() }, card: { type: 'string' }, phase: { type: 'string' },
  } })
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel)
  try {
    const result = await runPhase({ repoRoot: values.repo, card: values.card, phase: values.phase, signal: controller.signal })
    process.stdout.write(JSON.stringify(result) + '\n')
  } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel) }
}

const isDirectRun = process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
if (isDirectRun) main().catch((error) => { process.stderr.write(error.message + '\n'); process.exitCode = 1 })
