import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { engineRoutes } from '../workflow/config/defaults.mjs'
import { createDeliveryState, escalateImplementationRoute, routeFor, transitionDeliveryState, writeDeliveryState } from '../workflow/orchestrator/delivery-state.mjs'
import { runCard } from '../workflow/orchestrator/run-card.mjs'
import { runBacklogLoop, selectNextCard } from '../workflow/orchestrator/backlog-loop.mjs'
import { runPhase } from '../workflow/orchestrator/run-phase.mjs'
import { reviewFixture } from './fixtures/review-fixture.mjs'

test('Claude resolves each risk tier, escalation and two distinct critical slots', () => {
  const { fixed } = engineRoutes('claude')
  assert.match(fixed.backlogSelector.model, /haiku/)
  assert.match(fixed.orchestrator.model, /sonnet/)
  const route = (tier, score) => routeFor(tier, { engine: 'claude', score })
  assert.match(route('simple').implementation.model, /haiku/)
  assert.match(route('standard').implementation.model, /sonnet/)
  assert.equal(route('complex', 15).implementation.reasoning, 'high')
  assert.deepEqual(route('critical').reviewers.map(({ model }) => model), ['claude-sonnet-5', 'claude-opus-5'])
  const escalated = escalateImplementationRoute(route('simple'), 'claude')
  assert.deepEqual(escalated.implementation, route('critical').implementation)
  assert.equal(escalateImplementationRoute(escalated, 'claude'), null)
  assert.throws(() => routeFor('simple', { engine: 'unknown' }), /Unknown engine/)
})

test('card launcher keeps the saved engine and rejects an unconfirmed Claude completion', async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'workflow-engine-'))
  const card = 'TEST-123'
  assert.match((await runCard({ repoRoot, card, dryRun: true })).command.command, /codex/)
  const state = createDeliveryState({ card, engine: 'claude', complexity: 'simple' })
  await writeDeliveryState(repoRoot, state)
  const dryRun = await runCard({ repoRoot, card, dryRun: true })
  assert.match(dryRun.command.prompt, /claude engine/)
  assert.ok(dryRun.command.args.includes('--no-session-persistence'))
  await assert.rejects(runCard({ repoRoot, card, dryRun: true, engine: 'codex' }), /already uses claude/)
  const result = { card, status: 'done', state: 'DONE', head: 'head', pr: 'url', summary: 'test' }
  const runClaude = async () => ({ result: { structured_output: result } })
  await assert.rejects(runCard({ repoRoot, card, runClaude }), /durable DONE/)
  await writeDeliveryState(repoRoot, { ...state, state: 'DONE', currentHead: result.head, pr: { url: result.pr } })
  assert.deepEqual((await runCard({ repoRoot, card, runClaude })).result, result)
  delete state.engine
  await writeDeliveryState(repoRoot, state)
  await assert.rejects(runCard({ repoRoot, card, dryRun: true, engine: 'claude' }), /already uses codex/)
})

test('Claude selection uses Haiku and the backlog delivers each card on the chosen engine', async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'workflow-backlog-'))
  await writeFile(join(repoRoot, 'agent-workflow.config.json'), '{"tracker":{"team":"TEST"}}')
  const launch = () => assert.fail('dry run must not launch')
  const dryRun = await runBacklogLoop({ repoRoot, engine: 'claude', dryRun: true, choose: launch, deliver: launch })
  assert.match(dryRun.selector.prompt, /team TEST/)
  const choices = [], deliveries = []
  const result = await runBacklogLoop({ repoRoot, engine: 'claude', maxCards: 4,
    choose: (input) => selectNextCard({ ...input, runClaude: async (command, { route }) => {
      assert.equal(input.engine, 'claude')
      assert.match(route.model, /haiku/)
      assert.ok(command.args.includes('plan'))
      choices.push(input.iteration)
      return { result: { structured_output: { status: 'selected', card: `TEST-${input.iteration}`, reason: 'ready' } } }
    } }),
    deliver: async ({ card, engine }) => {
      assert.equal(engine, 'claude')
      deliveries.push(card)
      return { result: { status: card === 'TEST-1' ? 'done' : 'needs_human', summary: 'stop' } }
    },
  })
  assert.deepEqual(choices, [1, 2])
  assert.deepEqual(deliveries, ['TEST-1', 'TEST-2'])
  assert.equal(result.status, 'needs_human')
})

test('Claude phase uses the saved route and card worktree with a bounded handoff', async () => {
  const f = await reviewFixture({ engine: 'claude' })
  const rework = { ...f.state, state: 'REWORKING', findings: [{ id: 'required-change' }] }
  await writeDeliveryState(f.repo, rework)
  const { handoff } = await runPhase({ repoRoot: f.repo, card: f.card, phase: 'rework' },
    async (command, { cwd, route, prompt }) => {
      assert.equal(cwd, await realpath(f.worktree))
      assert.deepEqual(route, f.state.route.implementation)
      assert.match(prompt, /required-change/)
      assert.doesNotMatch(prompt, /reviewReceipts/)
      assert.ok(command.args.includes('--no-session-persistence'))
      return { result: { result: 'rework handoff' } }
    })
  assert.equal(handoff, 'rework handoff')
  await assert.rejects(runPhase({ repoRoot: f.repo, card: f.card, phase: 'ship' }), /unavailable/)
})

test('Claude review requires the expected model and a real Read tool result for the frozen diff', async () => {
  const f = await reviewFixture({ engine: 'claude' })
  const contextFile = join(f.root, 'accepted-card.md')
  await writeFile(contextFile, 'Accepted requirement for PROJ-801')
  async function fake({ model, inspect }) {
    await writeFile(f.cli, `#!/usr/bin/env node
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {prompt += chunk});
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  if (!args.includes('--restricted') || !args.includes('--strict-mcp-config') || !args.includes('Read,Glob,Grep')) process.exit(1)
  const diff = prompt.match(/frozen Git diff at (.+?) with the Read tool/)[1];
  const content = ${inspect} ? [{type:'tool_use',name:'Read',id:'read-1',input:{file_path:diff}}] : [];
  console.log(JSON.stringify({type:'assistant',message:{model:${JSON.stringify(model)},content}}));
  console.log(JSON.stringify({type:'user',message:{content:[{type:'tool_result',tool_use_id:'read-1',content:'diff'}]}}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:${JSON.stringify(f.candidate)}}));
});
`, { mode: 0o700 })
  }
  await fake({ model: 'claude-sonnet-5', inspect: true })
  await assert.rejects(f.run({ claudeBin: f.cli, contextFile }), /substituted model/)
  await fake({ model: 'claude-opus-5', inspect: false })
  await assert.rejects(f.run({ claudeBin: f.cli, contextFile }), /no successful inspection/)
  await fake({ model: 'claude-opus-5', inspect: true })
  const { receipt, runDir } = await f.run({ claudeBin: f.cli, contextFile })
  const proof = JSON.parse(await readFile(receipt, 'utf8'))
  assert.deepEqual(proof.runtime, { engine: 'claude', model: 'claude-opus-5', reasoning: 'high' })
  assert.match(await readFile(join(runDir, 'card.diff'), 'utf8'), /value = 2/)
  const slotA = { ...proof, reviewer_slot: 'A' }
  assert.throws(() => transitionDeliveryState(f.state, 'reviews_approved', { receipts: [slotA, proof] }), /exact engine, model/)
  slotA.runtime = { ...slotA.runtime, model: 'claude-sonnet-5' }
  assert.equal(transitionDeliveryState(f.state, 'reviews_approved', { receipts: [slotA, proof] }).state, 'VALIDATING')
  assert.equal(await readFile(f.stateFile, 'utf8'), f.originalState)
})
