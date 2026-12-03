#!/usr/bin/env node

import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, resolve, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { engineRoutes, WORKFLOW_DEFAULTS } from '../config/defaults.mjs'
import { assertCard, detectBaseBranch, loadConfig } from './config.mjs'
import { evidenceSnapshot, verifyEvidence, verifyFailedGateEvidence, verifyPremergeEvidence } from './delivery-evidence.mjs'

export const DELIVERY_STATE_VERSION = 2
export const TERMINAL_STATES = new Set(['DONE', 'NEEDS_HUMAN', 'FAILED'])

function copy(value) {
  return structuredClone(value)
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

export function isHighEffortComplex({ score = 0, highEffort = false, dimensions = {} } = {}) {
  return highEffort
    || score >= 15
    || ['ambiguity', 'testDifficulty', 'regressionRisk'].some((key) => Number(dimensions[key] ?? 0) >= 2)
}

export function routeFor(complexity, evidence = {}) {
  const { adaptive } = engineRoutes(evidence.engine)
  assert(Object.hasOwn(adaptive, complexity), `Unknown complexity: ${complexity}`)
  const route = copy(adaptive[complexity])
  if (complexity === 'complex' && isHighEffortComplex(evidence)) {
    route.implementation.reasoning = 'high'
  }
  return route
}

export function escalateImplementationRoute(route, engine) {
  const { escalation } = engineRoutes(engine)
  if (isDeepStrictEqual(route.implementation, escalation)) return null
  const escalated = copy(route)
  escalated.implementation = copy(escalation)
  return escalated
}

export function createDeliveryState({
  card,
  cardPattern = WORKFLOW_DEFAULTS.tracker.cardPattern,
  complexity,
  engine = 'codex',
  score = 0,
  highEffort = false,
  dimensions = {},
  baseSha = null,
  branch = null,
  worktree = null,
  maxReworkCycles = WORKFLOW_DEFAULTS.delivery.maxReworkCycles,
  maxEscalations = WORKFLOW_DEFAULTS.delivery.maxEscalations,
  completionCheck = null,
  validationMode = WORKFLOW_DEFAULTS.delivery.validationMode,
}) {
  assertCard(card, cardPattern)
  const now = new Date().toISOString()
  return {
    version: DELIVERY_STATE_VERSION,
    card,
    state: 'READY',
    complexity,
    engine,
    score,
    dimensions,
    highEffort: isHighEffortComplex({ score, highEffort, dimensions }),
    route: routeFor(complexity, { score, highEffort, dimensions, engine }),
    shipperRoute: copy(engineRoutes(engine).fixed.shipper),
    policy: {
      maxReworkCycles: Math.min(maxReworkCycles, WORKFLOW_DEFAULTS.delivery.maxReworkCycles),
      maxEscalations, completionCheck, validationMode,
    },
    baseSha,
    currentHead: null,
    branch,
    worktree,
    pr: null,
    reworkCycles: 0,
    escalationCount: 0,
    failureFingerprints: {},
    reviewReceipts: [],
    lastAction: 'dispatch_implementation',
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, from: null, event: 'init', to: 'READY' }],
  }
}

function requireState(state, expected, event) {
  assert(state.state === expected, `${event} requires ${expected}, got ${state.state}`)
}

function requiredReviewSlots(state) {
  return state.route.reviewers.length === 2 ? ['A', 'B'] : ['single']
}

function validateBlockingFindings(findings) {
  assert(Array.isArray(findings) && findings.length > 0, 'blocking findings required')
  for (const finding of findings) {
    assert(['P0', 'P1', 'P2'].includes(finding.priority), 'blocking finding priority must be P0-P2; P3 belongs in suggestions')
    assert(['id', 'file', 'requirement', 'evidence', 'required_change'].every((key) =>
      typeof finding[key] === 'string' && finding[key].trim()), 'blocking finding requires a requirement, evidence and bounded correction')
    assert(Number.isInteger(finding.line) && finding.line > 0, 'blocking finding requires a positive line')
  }
}

export function validateReviewReceipt(state, receipt, legacy = false) {
  assert(receipt && typeof receipt === 'object', 'review receipt required')
  assert(receipt.reviewed_head === state.currentHead, 'review receipt head does not match current head')
  assert(['approved', 'findings'].includes(receipt.status), 'invalid review receipt status')
  assert(legacy || receipt.scope === 'code_and_focused_checks', 'review scope must be code_and_focused_checks')
  if (!legacy) {
    if (receipt.status === 'findings') validateBlockingFindings(receipt.findings)
    else assert(receipt.findings === undefined || (Array.isArray(receipt.findings) && receipt.findings.length === 0),
      'approved review cannot contain blocking findings')
    assert(receipt.suggestions === undefined || (Array.isArray(receipt.suggestions) && receipt.suggestions.every((suggestion) =>
      ['P2', 'P3'].includes(suggestion.priority) && typeof suggestion.suggestion === 'string' && suggestion.suggestion.trim())),
    'suggestions must be nonblocking P2-P3 advice')
  }
}

function validateReviewReceipts(state, receipts, legacy = false) {
  assert(Array.isArray(receipts), 'review receipts must be an array')
  assert(receipts.length === state.route.reviewers.length,
    `expected ${state.route.reviewers.length} review receipt(s), got ${receipts.length}`)
  for (const receipt of receipts) validateReviewReceipt(state, receipt, legacy)
  if (state.engine === 'claude') {
    const slots = requiredReviewSlots(state)
    assert(state.route.reviewers.length === (state.complexity === 'critical' ? 2 : 1)
      && new Set(state.route.reviewers.map(({ model }) => model)).size === slots.length,
    'Claude review slots require distinct routed models')
    for (const receipt of receipts) {
      const expected = state.route.reviewers[slots.indexOf(receipt.reviewer_slot)]
      assert(expected && receipt.card === state.card && receipt.reviewed_base === state.baseSha
        && receipt.runtime?.engine === 'claude' && receipt.runtime.model === expected.model
        && receipt.runtime.reasoning === expected.reasoning, 'Claude review requires exact engine, model, base and slot')
    }
  }
  const actual = receipts.map((receipt) => receipt.reviewer_slot).sort()
  const expected = requiredReviewSlots(state).sort()
  assert(JSON.stringify(actual) === JSON.stringify(expected),
    `expected review slot(s) ${expected.join(', ')}, got ${actual.join(', ')}`)
}

function validateFocused(validation, head) {
  assert(validation?.head === head, 'focused validation head does not match commit')
  assert(validation.focused === 'passed', 'review requires passing focused validation')
  validateChecks(validation.checks)
}

export function assertReviewReady(state, { recovery, config = WORKFLOW_DEFAULTS } = {}) {
  assert([1, DELIVERY_STATE_VERSION].includes(state.version), 'unsupported delivery state version; needs human reconciliation')
  if (recovery) {
    // Preflight reuses the event's verified proof and original receipts without changing state.
    const input = { ...recovery, receipts: state.reviewReceipts }
    if (recovery.kind === 'gate') return checkGateFindings(state, input).validation
    if (recovery.kind === 'premerge') {
      const verified = checkShippingFindings(state, input, config)
      return { pr: verified.pr, premergeProof: verified.premergeProof }
    }
    throw new Error('Review recovery kind must be gate or premerge')
  }
  requireState(state, 'REVIEWING', 'review-ready')
  validateFocused(state.validation, state.currentHead)
  checkDeliveryWorktree(state)
  checkRecordedEvidence(state, state.validation, 'focused')
}

function validateChecks(checks) {
  assert(Array.isArray(checks) && checks.length > 0 && checks.every((check) =>
    typeof check.command === 'string' && check.command.trim() && check.exitCode === 0),
  'successful recorded focused or gate checks required')
}

function reviewedFocusedGate(state) {
  assert(!state.gateFailures?.length, 'failed gate recovery requires a new full gate')
  assert(!state.shippingFindings?.length, 'premerge recovery requires a new full gate')
  assert(!state.reworkAuthorizations?.length, 'human-authorized rework requires a new full gate')
  assert(state.policy?.reuseFocusedChecks === true && state.policy.evidenceRequired === true
    && ['simple', 'standard'].includes(state.complexity), 'reviewed focused gate not permitted for this delivery')
  const focused = state.focusedValidation
  validateFocused(focused, state.currentHead)
  assert(focused.checks.every((check) => check.receipt && check.receiptSha256), 'verified focused receipts required')
  return {
    kind: 'required_gate', result: 'passed', base: state.baseSha, head: state.currentHead,
    profile: 'reviewed-focused', reason: 'Project policy permits reusing the independently reviewed focused checks',
    checks: focused.checks, receipt: focused.checks[0].receipt,
  }
}

function validateGate(state, validation) {
  assert(validation?.kind === 'required_gate' && validation.result === 'passed'
    && validation.head === state.currentHead && validation.base === state.baseSha,
  'passing required gate for exact base/head required')
  assert(typeof validation.profile === 'string' && validation.profile.trim()
    && typeof validation.reason === 'string' && validation.reason.trim(), 'gate profile and reason required')
  assert(!state.gateFailures?.length || validation.profile === 'full', 'failed gate recovery requires a new full gate')
  assert(!state.shippingFindings?.length || validation.profile === 'full', 'premerge recovery requires a new full gate')
  assert(!state.reworkAuthorizations?.length || validation.profile === 'full', 'human-authorized rework requires a new full gate')
  if (validation.profile === 'reviewed-focused') {
    assert(isDeepStrictEqual(validation, reviewedFocusedGate(state)), 'gate must match the reviewed focused evidence')
  } else {
    const projectProfile = state.policy?.validationMode === 'project'
      && !(state.policy.reuseFocusedChecks && state.complexity === 'critical')
    assert(projectProfile || validation.profile === 'full', 'full gate required')
  }
  validateChecks(validation.checks)
  assert(typeof validation.receipt === 'string' && validation.receipt.trim(), 'auditable gate receipt required')
}

function nextActionForState(state) {
  return {
    READY: 'dispatch_implementation',
    IMPLEMENTING: 'wait_for_implementation',
    REVIEWING: 'dispatch_independent_review',
    REWORKING: 'dispatch_rework',
    VALIDATING: 'run_required_gate',
    APPROVED: 'dispatch_shipping',
    SHIPPING: 'wait_for_shipping',
  }[state] ?? 'stop'
}

function reworkLimit(state) {
  // Historical states without a recorded limit used two reworks.
  return (state.policy?.maxReworkCycles ?? 2) + (state.reworkAuthorizations?.length ?? 0)
}

function authorizeAdditionalRework(state, authorization, event) {
  if (authorization === undefined) return
  assert(authorization && typeof authorization === 'object' && !Array.isArray(authorization)
    && authorization.additionalCycles === 1
    && ['reference', 'reason'].every(key => typeof authorization[key] === 'string' && authorization[key].trim()),
  'reworkAuthorization requires explicit human reference, reason and additionalCycles: 1')
  assert(state.policy?.evidenceRequired === true,
    'additional rework authorization requires a recorded raw evidence policy; human reconciliation required')
  const previousLimit = reworkLimit(state)
  assert(['REVIEWING', 'VALIDATING', 'SHIPPING'].includes(state.state) && state.reworkCycles === previousLimit,
    'additional rework authorization requires the current rework limit to be reached in REVIEWING, VALIDATING or SHIPPING')
  state.reworkAuthorizations = [...(state.reworkAuthorizations ?? []), {
    reference: authorization.reference, reason: authorization.reason, additionalCycles: 1,
    previousLimit, newLimit: previousLimit + 1, reworkCycles: state.reworkCycles,
    base: state.baseSha, head: state.currentHead, event, at: new Date().toISOString(),
  }]
}

export function transitionDeliveryState(current, event, payload = {}, config = WORKFLOW_DEFAULTS) {
  assert([1, DELIVERY_STATE_VERSION].includes(current.version), 'unsupported delivery state version; needs human reconciliation')
  assert(!TERMINAL_STATES.has(current.state) || (current.state === 'NEEDS_HUMAN' && event === 'gate_findings'),
    `terminal state ${current.state} cannot transition`)
  const state = copy(current)
  const from = state.state
  const maxReworkCycles = reworkLimit(state)
  const maxEscalations = state.policy?.maxEscalations ?? WORKFLOW_DEFAULTS.delivery.maxEscalations

  switch (event) {
    case 'start_implementation':
      requireState(state, 'READY', event)
      state.state = 'IMPLEMENTING'
      break
    case 'implementation_complete':
      requireState(state, 'IMPLEMENTING', event)
      assert(payload.commit, 'implementation_complete requires commit')
      validateFocused(payload.validation, payload.commit)
      state.version = DELIVERY_STATE_VERSION
      state.currentHead = payload.commit
      state.validation = payload.validation ?? null
      delete state.focusedValidation
      state.state = 'REVIEWING'
      break
    case 'reviews_approved':
      requireState(state, 'REVIEWING', event)
      validateReviewReceipts(state, payload.receipts)
      validateFocused(state.validation, state.currentHead)
      assert(payload.receipts.every((receipt) => receipt.status === 'approved'), 'all reviews must approve')
      state.reviewReceipts = payload.receipts
      state.focusedValidation = state.validation
      state.version = DELIVERY_STATE_VERSION
      state.state = 'VALIDATING'
      break
    case 'review_approved': {
      requireState(state, 'VALIDATING', event)
      validateReviewReceipts(state, state.reviewReceipts)
      assert(state.reviewReceipts.every((receipt) => receipt.status === 'approved'), 'all reviews must approve')
      const reuse = payload.useReviewedFocused === true
      assert(!reuse || payload.validation === undefined, 'choose either reviewed focused checks or a separate gate')
      assert(payload.validation?.profile !== 'reviewed-focused', 'request focused reuse explicitly')
      const validation = reuse ? reviewedFocusedGate(state) : payload.validation
      validateGate(state, validation)
      state.validation = validation
      state.state = 'APPROVED'
      break
    }
    case 'shipping_findings':
    case 'gate_findings':
    case 'review_findings': {
      if (event === 'gate_findings') {
        const recovery = checkGateFindings(state, payload)
        assert(state.state !== 'NEEDS_HUMAN' || state.reworkCycles < maxReworkCycles, 'rework limit prevents human gate recovery')
        state.gateFailures = [...(state.gateFailures ?? []), recovery]
        state.validation = recovery.validation
        delete state.reason
      } else if (event === 'shipping_findings') {
        const recovery = checkShippingFindings(state, payload, config)
        state.shippingFindings = [...(state.shippingFindings ?? []), recovery]
        state.validation = copy(state.focusedValidation)
        state.pr = state.pr ?? recovery.pr
      } else requireState(state, 'REVIEWING', event)
      validateReviewReceipts(state, payload.receipts)
      assert(payload.receipts.every(receipt => (receipt.reviewed_base === undefined || receipt.reviewed_base === state.baseSha)
        && (receipt.card === undefined || receipt.card === state.card)), 'review findings pair/card mismatch')
      validateFocused(event !== 'review_findings' ? state.focusedValidation : state.validation, state.currentHead)
      assert(payload.receipts.some((receipt) => receipt.status === 'findings'), 'findings receipt required')
      validateBlockingFindings(payload.findings)
      const findingKey = (finding) => JSON.stringify([finding.file, finding.line, finding.requirement])
      const expectedFindings = new Set(payload.receipts.flatMap((receipt) => receipt.findings ?? []).map(findingKey))
      const actualFindings = new Set(payload.findings.map(findingKey))
      assert(actualFindings.size === payload.findings.length && actualFindings.size === expectedFindings.size
        && [...actualFindings].every((key) => expectedFindings.has(key)), 'confirmed findings must cover all reviewed blockers exactly once')
      authorizeAdditionalRework(state, payload.reworkAuthorization, event)
      state.reviewReceipts = payload.receipts
      state.findings = payload.findings
      if (state.reworkCycles >= reworkLimit(state)) {
        state.state = 'NEEDS_HUMAN'
        state.reason = 'rework_limit_reached'
      } else {
        state.state = 'REWORKING'
      }
      break
    }
    case 'rework_complete':
      requireState(state, 'REWORKING', event)
      assert(payload.commit, 'rework_complete requires commit')
      assert(payload.commit !== state.currentHead, 'rework must produce a new commit')
      validateFocused(payload.validation, payload.commit)
      state.version = DELIVERY_STATE_VERSION
      state.previousReview = { base: state.baseSha, head: state.currentHead, receipts: state.reviewReceipts, findings: state.findings }
      state.previousHead = state.currentHead
      state.currentHead = payload.commit
      state.validation = payload.validation ?? null
      delete state.focusedValidation
      state.reworkCycles += 1
      state.reviewReceipts = []
      state.findings = []
      state.state = 'REVIEWING'
      break
    case 'validation_refreshed':
      assert(['APPROVED', 'SHIPPING'].includes(state.state), 'validation_refreshed requires APPROVED or SHIPPING')
      validateReviewReceipts(state, state.reviewReceipts, state.version === 1)
      assert(state.reviewReceipts.every((receipt) => receipt.status === 'approved'), 'all reviews must approve')
      assert(payload.validation?.profile !== 'reviewed-focused', 'refresh requires a newly executed gate')
      validateGate(state, payload.validation)
      state.validation = payload.validation
      break
    case 'start_shipping':
      requireState(state, 'APPROVED', event)
      validateReviewReceipts(state, state.reviewReceipts, state.version === 1)
      assert(state.reviewReceipts.every((receipt) => receipt.status === 'approved'), 'all reviews must approve')
      if (state.validation?.profile === 'reviewed-focused' || payload.validation?.profile === 'reviewed-focused') {
        assert(payload.validation === undefined || isDeepStrictEqual(payload.validation, state.validation),
          'shipping must use the already approved gate')
      }
      validateGate(state, payload.validation ?? state.validation)
      state.validation = payload.validation ?? state.validation
      state.state = 'SHIPPING'
      break
    case 'shipped':
      requireState(state, 'SHIPPING', event)
      validateReviewReceipts(state, state.reviewReceipts, state.version === 1)
      assert(state.reviewReceipts.every((receipt) => receipt.status === 'approved'), 'all reviews must approve')
      validateGate(state, state.validation)
      assert(payload.mergeCommit, 'shipped requires mergeCommit')
      assert(payload.pr, 'shipped requires pr')
      if (state.policy?.completionCheck) {
        const proof = payload.completion
        assert(proof?.result === 'passed' && proof.head === state.currentHead
          && proof.base === state.baseSha && proof.mergeCommit === payload.mergeCommit,
        'shipped requires matching project completion proof')
        for (const key of ['runtime', 'ci', 'tracker', 'cleanup', 'smoke', 'deployment']) {
          if (proof[key] !== undefined) state[key] = copy(proof[key])
        }
        state.completion = copy(proof)
      }
      state.mergeCommit = payload.mergeCommit
      state.pr = payload.pr
      state.deployment = payload.completion?.deployment ?? payload.deployment ?? null
      state.state = 'DONE'
      break
    case 'phase_failure': { // bounded, evidence-driven retry
      assert(payload.fingerprint, 'phase_failure requires a normalized fingerprint')
      const count = (state.failureFingerprints[payload.fingerprint] ?? 0) + 1
      state.failureFingerprints[payload.fingerprint] = count
      if (count >= 3 || (count >= 2 && state.escalationCount >= maxEscalations)) {
        state.state = 'NEEDS_HUMAN'
        state.reason = `repeated_failure:${payload.fingerprint}`
      } else if (count === 2) {
        const escalated = escalateImplementationRoute(state.route, state.engine)
        if (!escalated) {
          state.state = 'NEEDS_HUMAN'
          state.reason = `no_further_escalation:${payload.fingerprint}`
        } else {
          state.route = escalated
          state.escalationCount += 1
        }
      }
      break
    }
    case 'needs_human':
      state.state = 'NEEDS_HUMAN'
      state.reason = payload.reason ?? 'human_decision_required'
      break
    case 'failed':
      state.state = 'FAILED'
      state.reason = payload.reason ?? 'unrecoverable_failure'
      break
    default:
      throw new Error(`Unknown delivery event: ${event}`)
  }

  const now = new Date().toISOString()
  state.updatedAt = now
  state.lastAction = nextActionForState(state.state)
  state.history.push({ at: now, from, event, to: state.state })
  return state
}

export function statePath(repoRoot, card) {
  return resolve(repoRoot, '.delivery', 'state', `${card.toUpperCase()}.json`)
}

export async function readDeliveryState(repoRoot, card) {
  return JSON.parse(await readFile(statePath(repoRoot, card), 'utf8'))
}

export async function writeDeliveryState(repoRoot, state, { exclusive = false } = {}) {
  const target = statePath(repoRoot, state.card)
  await mkdir(dirname(target), { recursive: true })
  const temporary = `${target}.${randomUUID()}.tmp`
  const content = `${JSON.stringify(state, null, 2)}\n`
  await writeFile(temporary, content, { mode: 0o600, flag: 'wx' })
  try {
    if (exclusive) await link(temporary, target)
    else await rename(temporary, target)
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  const checkpoint = resolve(repoRoot, '.delivery', 'checkpoints', `${state.card}.md`)
  await mkdir(dirname(checkpoint), { recursive: true })
  await writeFile(`${checkpoint}.tmp`, deliveryCheckpoint(state), { mode: 0o600 })
  await rename(`${checkpoint}.tmp`, checkpoint)
  return target
}

export function deliverySummary(state) {
  const summary = {}
  for (const key of ['card', 'state', 'engine', 'reason', 'branch', 'worktree', 'baseSha', 'currentHead', 'reworkCycles', 'lastAction', 'pr', 'mergeCommit', 'updatedAt', 'evidenceArchive']) {
    if (state[key] !== undefined) summary[key] = state[key]
  }
  const fields = {
    ci: ['runId', 'head', 'status', 'conclusion', 'url'],
    runtime: ['restoreRequired', 'vmState', 'actualMemoryGiB', 'restorationProof', 'foregroundSession'],
    cleanup: ['worktreeRemoved', 'metadataPruned', 'archive', 'manifestSha256'],
    tracker: ['status', 'checkpointId', 'completedAt'],
    validation: ['kind', 'receipt', 'binding', 'base', 'head', 'result', 'profile'],
  }
  for (const [key, names] of Object.entries(fields)) {
    if (state[key]) summary[key] = Object.fromEntries(names.filter(name => state[key][name] !== undefined).map(name => [name, state[key][name]]))
  }
  if (state.deployment) summary.deployment = {
    id: state.deployment.id, readyState: state.deployment.readyState,
    commitSha: state.deployment.meta?.githubCommitSha ?? state.deployment.commitSha,
  }
  if (state.pr && typeof state.pr === 'object') summary.pr = { number: state.pr.number, url: state.pr.url }
  if (state.gateFailures?.length) {
    const failure = state.gateFailures.at(-1)
    summary.lastGateFailure = { from: failure.from, reason: failure.reason, authorization: failure.authorization,
      validation: failure.validation }
  }
  if (state.shippingFindings?.length) {
    const recovery = state.shippingFindings.at(-1)
    summary.lastShippingFinding = { from: recovery.from, pr: recovery.pr, premergeProof: recovery.premergeProof,
      base: recovery.validation.base, head: recovery.validation.head }
  }
  if (state.reworkAuthorizations?.length) {
    summary.reworkLimit = reworkLimit(state)
    summary.lastReworkAuthorization = state.reworkAuthorizations.at(-1)
  }
  return summary
}

export function deliveryCheckpoint(state) {
  const checkpoint = { version: state.version, ...deliverySummary(state), reviewReceipts: ['APPROVED', 'SHIPPING', 'DONE'].includes(state.state) ? state.reviewReceipts : [],
    validation: state.validation, focusedValidation: state.focusedValidation, escalationCount: state.escalationCount, route: state.route,
    shipperRoute: state.shipperRoute }
  return '<!-- delivery-checkpoint:v1 -->\n\n```json\n' + JSON.stringify(checkpoint, null, 2) + '\n```\n'
}

function checkDeliveryWorktree(state) {
  assert(typeof state.worktree === 'string', 'missing delivery worktree')
  const cwd = realpathSync(state.worktree)
  const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim()
  assert(git(['rev-parse', '--verify', 'HEAD']) === state.currentHead, 'unexpected worktree head')
  assert(git(['status', '--porcelain=v1', '--untracked-files=normal']) === '', 'dirty validation worktree')
  assert(git(['ls-files', '-v', '-z']).split('\0').filter(Boolean).every((entry) => entry.startsWith('H ')), 'hidden index flags refused')
  git(['merge-base', '--is-ancestor', state.baseSha, state.currentHead])
  return { cwd, git }
}

function checkGateFindings(state, payload) {
  assert(state.version === DELIVERY_STATE_VERSION && ['VALIDATING', 'NEEDS_HUMAN'].includes(state.state),
    'gate_findings requires VALIDATING or a human-authorized validation stop')
  assert(state.policy.evidenceRequired === true, 'gate_findings requires a recorded raw evidence policy; human reconciliation required')
  const stopped = state.state === 'NEEDS_HUMAN', terminal = state.history.at(-1)
  if (stopped) {
    assert(terminal?.from === 'VALIDATING' && terminal.event === 'needs_human' && terminal.to === 'NEEDS_HUMAN'
      && typeof state.reason === 'string'
      && /^(required_gate_failure|workflow_missing_transition_VALIDATING_to_REWORKING_after_required_gate_failure)(?:$|[;:])/.test(state.reason),
    'not a recoverable validation stop')
    assert(['reference', 'reason'].every(key => typeof payload.authorization?.[key] === 'string' && payload.authorization[key].trim()),
      'explicit human authorization reference and reason required')
  }
  validateReviewReceipts(state, state.reviewReceipts)
  assert(state.reviewReceipts.every(receipt => receipt.status === 'approved'), 'prior exact-head approvals required')
  validateReviewReceipts(state, payload.receipts)
  for (const receipt of [...state.reviewReceipts, ...payload.receipts]) {
    assert((receipt.reviewed_base === undefined || receipt.reviewed_base === state.baseSha)
      && (receipt.card === undefined || receipt.card === state.card), 'gate recovery review pair/card mismatch')
  }
  for (const receipt of payload.receipts.filter(receipt => receipt.status === 'approved')) {
    assert(isDeepStrictEqual(receipt, state.reviewReceipts.find(previous => previous.reviewer_slot === receipt.reviewer_slot)),
      'unchanged reviewer approvals must preserve their original receipt')
  }
  const focused = state.focusedValidation
  validateFocused(focused, state.currentHead)
  assert(focused.checks.every(check => typeof check.receiptSha256 === 'string' && check.receiptSha256.trim()),
    'recorded focused receipt hashes required')
  checkRecordedEvidence(state, focused, 'focused')
  const { cwd, git } = checkDeliveryWorktree(state)
  assert(realpathSync(git(['rev-parse', '--show-toplevel'])) === cwd
    && git(['symbolic-ref', '--short', 'HEAD']) === state.branch, 'unexpected delivery worktree branch/root')
  const failed = payload.failedGate
  assert(typeof failed?.receipt === 'string' && failed.receipt.trim() && typeof failed.receiptSha256 === 'string'
    && /^[a-f0-9]{64}$/.test(failed.receiptSha256), 'failed gate receipt and SHA-256 required')
  const receipt = realpathSync(resolve(cwd, failed.receipt)), part = relative(resolve(cwd, '.delivery/evidence', state.card), receipt)
  assert(part && !part.startsWith('..') && !isAbsolute(part), 'failed gate receipt must belong to delivery evidence')
  assert(createHash('sha256').update(readFileSync(receipt)).digest('hex') === failed.receiptSha256, 'failed gate receipt changed')
  const proof = verifyFailedGateEvidence({ receipt, card: state.card, base: state.baseSha, head: state.currentHead, kind: 'gate' })
  assert(isDeepStrictEqual(proof.snapshot, evidenceSnapshot(cwd)), 'failed gate worktree snapshot changed')
  const approved = state.history.findLast(entry => entry.event === 'reviews_approved' && entry.to === 'VALIDATING')
  const start = Date.parse(proof.startedAt), finish = Date.parse(proof.finishedAt)
  assert(Number.isFinite(start) && Number.isFinite(finish) && start >= Date.parse(approved?.at) && finish >= start
    && finish <= (stopped ? Date.parse(terminal.at) : Date.now()), 'failed gate must follow reviews and precede validation stop')
  return { from: state.state, reason: state.reason ?? null, terminal: stopped ? copy(terminal) : null,
    authorization: stopped ? copy(payload.authorization) : null, reviewReceipts: copy(state.reviewReceipts),
    snapshot: copy(proof.snapshot),
    validation: { kind: 'required_gate', result: 'failed', base: state.baseSha, head: state.currentHead,
      receipt: failed.receipt, receiptSha256: failed.receiptSha256,
      checks: [{ command: proof.command, exitCode: proof.exitCode, receipt: failed.receipt, receiptSha256: failed.receiptSha256 }] } }
}

function checkShippingFindings(state, payload, config) {
  requireState(state, 'SHIPPING', 'shipping_findings')
  assert(state.version === DELIVERY_STATE_VERSION && state.policy?.evidenceRequired === true,
    'shipping_findings requires a recorded raw evidence policy; human reconciliation required')
  assert(!state.mergeCommit && state.pr?.merged !== true && !state.pr?.mergedAt, 'merged delivery cannot rework')
  validateReviewReceipts(state, state.reviewReceipts)
  assert(state.reviewReceipts.every(receipt => receipt.status === 'approved'), 'prior exact-head approvals required')
  validateReviewReceipts(state, payload.receipts)
  for (const receipt of [...state.reviewReceipts, ...payload.receipts]) {
    assert((receipt.reviewed_base === undefined || receipt.reviewed_base === state.baseSha)
      && (receipt.card === undefined || receipt.card === state.card), 'shipping recovery review pair/card mismatch')
  }
  for (const receipt of payload.receipts.filter(receipt => receipt.status === 'approved')) {
    assert(isDeepStrictEqual(receipt, state.reviewReceipts.find(previous => previous.reviewer_slot === receipt.reviewer_slot)),
      'unchanged reviewer approvals must preserve their original receipt')
  }
  validateFocused(state.focusedValidation, state.currentHead)
  validateGate(state, state.validation)
  for (const [validation, kind] of [[state.focusedValidation, 'focused'], [state.validation,
    state.validation.profile === 'reviewed-focused' ? 'focused' : 'gate']]) {
    assert(validation.checks.every(check => /^[a-f0-9]{64}$/.test(check.receiptSha256 ?? '')),
      'recorded passing receipt hashes required')
    checkRecordedEvidence(state, validation, kind)
  }
  const { cwd, git } = checkDeliveryWorktree(state)
  assert(realpathSync(git(['rev-parse', '--show-toplevel'])) === cwd
    && git(['symbolic-ref', '--short', 'HEAD']) === state.branch, 'unexpected delivery worktree branch/root')
  const captured = payload.premergeProof
  assert(typeof captured?.receipt === 'string' && captured.receipt.trim()
    && /^[a-f0-9]{64}$/.test(captured.receiptSha256 ?? ''), 'premerge receipt and SHA-256 required')
  const receipt = realpathSync(resolve(cwd, captured.receipt)), part = relative(resolve(cwd, '.delivery/evidence', state.card), receipt)
  assert(part && !part.startsWith('..') && !isAbsolute(part), 'premerge receipt must belong to delivery evidence')
  assert(createHash('sha256').update(readFileSync(receipt)).digest('hex') === captured.receiptSha256, 'premerge receipt changed')
  const proof = verifyPremergeEvidence({ receipt, card: state.card, base: state.baseSha, head: state.currentHead, kind: 'premerge' })
  assert(isDeepStrictEqual(proof.snapshot, evidenceSnapshot(cwd)), 'premerge worktree snapshot changed')
  const shipping = state.history.findLast(entry => entry.event === 'start_shipping' && entry.to === 'SHIPPING')
  const start = Date.parse(proof.startedAt), finish = Date.parse(proof.finishedAt)
  assert(Number.isFinite(start) && Number.isFinite(finish) && start >= Date.parse(shipping?.at)
    && finish >= start && finish <= Date.now(), 'premerge proof must follow start_shipping')
  const pr = JSON.parse(readFileSync(resolve(dirname(receipt), 'stdout.log'), 'utf8'))
  assert(Number.isInteger(pr.number) && pr.number > 0 && pr.headRefOid === state.currentHead
    && pr.headRefName === state.branch && pr.state === 'OPEN' && pr.mergedAt === null,
    'premerge proof requires the current open unmerged PR head/branch')
  const remote = git(['remote', 'get-url', config.git.remote])
  const repository = new URL(remote.includes('://') ? remote : remote.replace(/^([^@]+@)?([^:]+):/, 'ssh://$2/'))
  const url = new URL(pr.url)
  const repositoryPath = repository.pathname.replace(/\.git$/, '').replace(/\/$/, '')
  const suffix = url.pathname.slice(repositoryPath.length)
  assert(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
    && url.hostname === repository.hostname && url.pathname.startsWith(`${repositoryPath}/`)
    && ['/pull/', '/pulls/', '/-/merge_requests/'].some(prefix => suffix === `${prefix}${pr.number}`),
    'PR URL does not match configured remote repository/number')
  const baseBranch = config.git.baseBranch === 'auto' ? detectBaseBranch(cwd, config.git.remote) : config.git.baseBranch
  assert(pr.baseRefName === baseBranch, 'PR base does not match configured base branch')
  const identity = { number: pr.number, url: pr.url }
  assert(isDeepStrictEqual(payload.pr, identity), 'PR payload does not match premerge proof')
  assert(!state.pr || (typeof state.pr === 'string' ? state.pr === pr.url
    : state.pr.number === pr.number && state.pr.url === pr.url), 'PR does not match recorded delivery PR')
  return { from: 'SHIPPING', pr: identity,
    premergeProof: { receipt: captured.receipt, receiptSha256: captured.receiptSha256 }, snapshot: copy(proof.snapshot),
    validation: copy(state.validation), focusedValidation: copy(state.focusedValidation), reviewReceipts: copy(state.reviewReceipts),
    confirmedReviewReceipts: copy(payload.receipts), findings: copy(payload.findings) }
}

function checkArchivedShippingFindings(state, archive) {
  for (const recovery of state.shippingFindings ?? []) {
    const historical = { ...state, currentHead: recovery.validation.head, baseSha: recovery.validation.base }
    checkRecordedEvidence(historical, recovery.focusedValidation, 'focused', archive)
    checkRecordedEvidence(historical, recovery.validation,
      recovery.validation.profile === 'reviewed-focused' ? 'focused' : 'gate', archive)
    const original = resolve(state.worktree, recovery.premergeProof.receipt)
    const receipt = resolve(archive, basename(dirname(original)), 'receipt.json')
    const proof = verifyPremergeEvidence({ receipt, card: state.card, base: historical.baseSha, head: historical.currentHead, kind: 'premerge' })
    assert(createHash('sha256').update(readFileSync(receipt)).digest('hex') === recovery.premergeProof.receiptSha256,
      'archived premerge receipt changed')
    assert(isDeepStrictEqual(proof.snapshot, recovery.snapshot), 'archived premerge snapshot changed')
  }
}

function checkArchivedGateFailures(state, archive) {
  for (const failure of state.gateFailures ?? []) {
    const validation = failure.validation
    const original = resolve(state.worktree, validation.receipt)
    const receipt = resolve(archive, basename(dirname(original)), 'receipt.json')
    const proof = verifyFailedGateEvidence({ receipt, card: state.card, base: validation.base, head: validation.head, kind: 'gate' })
    assert(createHash('sha256').update(readFileSync(receipt)).digest('hex') === validation.receiptSha256,
      'archived failed gate receipt changed')
    assert(isDeepStrictEqual(proof.snapshot, failure.snapshot), 'archived failed gate snapshot changed')
    assert(validation.checks.length === 1 && proof.command === validation.checks[0].command
      && proof.exitCode === validation.checks[0].exitCode, 'archived failed gate command/result mismatch')
  }
}

function checkPreparedWorktree(repoRoot, state) {
  assert(state.baseSha && state.branch && state.worktree, 'base, branch and prepared worktree required')
  const { cwd, git } = checkDeliveryWorktree({ ...state, currentHead: state.baseSha })
  assert(realpathSync(git(['rev-parse', '--show-toplevel'])) === cwd, 'worktree must be a repository root')
  assert(git(['symbolic-ref', '--short', 'HEAD']) === state.branch, 'unexpected worktree branch')
  const common = realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir']))
  const owner = realpathSync(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim())
  assert(common === owner, 'worktree belongs to a different repository')
  assert(realpathSync(git(['rev-parse', '--absolute-git-dir'])) !== common, 'linked delivery worktree required')
}

function checkRecordedEvidence(state, validation, kind, archive) {
  if (!state.policy.evidenceRequired) return
  validateChecks(validation?.checks)
  for (const check of validation.checks) {
    assert(typeof check.receipt === 'string' && check.receipt, 'raw evidence receipt required for every check')
    const original = resolve(state.worktree, check.receipt)
    const receipt = archive ? resolve(archive, basename(dirname(original)), 'receipt.json') : original
    const proof = verifyEvidence({ receipt, card: state.card, base: state.baseSha, head: state.currentHead, kind })
    assert(proof.command === check.command && proof.exitCode === check.exitCode, 'evidence command/result mismatch')
    if (kind === 'gate' && state.shippingFindings?.length && !archive) {
      const approved = state.history.findLast(entry => entry.event === 'reviews_approved' && entry.to === 'VALIDATING')
      assert(Date.parse(proof.startedAt) >= Date.parse(approved?.at), 'premerge recovery requires a gate after fresh reviews')
    }
    const hash = createHash('sha256').update(readFileSync(receipt)).digest('hex')
    assert(!check.receiptSha256 || check.receiptSha256 === hash, 'evidence receipt changed')
    if (archive) assert(check.receiptSha256, 'original evidence hash required before archival')
    else check.receiptSha256 = hash
  }
  for (const artifact of validation.artifacts ?? []) {
    assert(typeof artifact.receipt === 'string', 'artifact receipt required')
    const original = resolve(state.worktree, artifact.receipt)
    const receipt = archive ? resolve(archive, basename(dirname(original)), 'receipt.json') : original
    const proof = JSON.parse(readFileSync(receipt, 'utf8'))
    assert(!['focused', 'gate'].includes(proof.kind), 'supplementary artifacts cannot replace command checks')
    verifyEvidence({ receipt, card: state.card, base: state.baseSha, head: proof.head, kind: proof.kind })
    const hash = createHash('sha256').update(readFileSync(receipt)).digest('hex')
    assert(!artifact.receiptSha256 || artifact.receiptSha256 === hash, 'artifact receipt changed')
    if (archive) assert(artifact.receiptSha256, 'original artifact hash required before archival')
    else artifact.receiptSha256 = hash
  }
}

export function checkProjectValidation(state, config, requestedBinding = state.validation?.binding) {
  try {
    assert(typeof config.commands.validationProof === 'string', 'missing validation verifier')
    const { cwd, git } = checkDeliveryWorktree(state)
    const script = realpathSync(resolve(cwd, config.commands.validationProof)), scriptPath = relative(cwd, script)
    assert(scriptPath && !scriptPath.startsWith('..') && !isAbsolute(scriptPath), 'invalid validation verifier path')
    git(['ls-files', '--error-unmatch', '--', scriptPath])
    const args = [script, 'verify', '--card', state.card, '--base', state.baseSha, '--head', state.currentHead]
    if (requestedBinding) args.push('--binding', requestedBinding)
    const output = execFileSync(process.execPath, args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
    })
    const verdict = JSON.parse(output)
    assert(verdict.result === 'passed' && verdict.card === state.card && verdict.head === state.currentHead, 'invalid validation verdict')
    const localPath = (path) => {
      assert(typeof path === 'string' && path.length > 0, 'missing evidence path')
      const file = realpathSync(resolve(cwd, path)), part = relative(cwd, file)
      assert(part && !part.startsWith('..') && !isAbsolute(part), 'invalid evidence path')
      return file
    }
    const raw = readFileSync(localPath(verdict.binding)), binding = JSON.parse(raw)
    const digest = (value) => createHash('sha256').update(value).digest('hex')
    assert(binding.result === 'passed' && binding.card === state.card && binding.base === state.baseSha && binding.head === state.currentHead, 'invalid binding')
    const receipt = readFileSync(localPath(binding.receipt))
    assert(digest(receipt) === binding.receiptSha256, 'invalid receipt hash')
    return { result: 'passed', head: state.currentHead, base: state.baseSha, binding: verdict.binding,
      bindingSha256: digest(raw), receipt: binding.receipt, receiptSha256: binding.receiptSha256 }
  } catch {
    throw new Error('PROJECT_VALIDATION_CHECK_FAILED')
  }
}

export function checkProjectCompletion(repoRoot, state, payload, config) {
  const script = config.commands.completionCheck
  assert(typeof script === 'string' && script.length > 0, 'completion check not configured')
  try {
    const output = execFileSync(process.execPath, [resolve(repoRoot, script)], {
      cwd: repoRoot, input: JSON.stringify({ state, payload, config }), encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
    })
    const proof = JSON.parse(output)
    assert(proof?.result === 'passed', 'invalid completion proof')
    return proof
  } catch {
    throw new Error('PROJECT_COMPLETION_CHECK_FAILED')
  }
}

function parseFlags(args) {
  const flags = {}
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    assert(key?.startsWith('--'), `Expected flag, got ${key ?? 'nothing'}`)
    flags[key.slice(2)] = args[index + 1]
  }
  return flags
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  const flags = parseFlags(args)
  const repoRoot = resolve(flags.repo ?? process.cwd())
  const config = await loadConfig(repoRoot)
  if (command === 'init') {
    assertCard(flags.card, config.tracker.cardPattern)
    assert(!existsSync(statePath(repoRoot, flags.card))
      && !existsSync(resolve(repoRoot, '.delivery/checkpoints', `${flags.card.toUpperCase()}.md`)), 'existing state/checkpoint must be reconciled, never reinitialized')
    const state = createDeliveryState({
      card: flags.card,
      cardPattern: config.tracker.cardPattern,
      complexity: flags.complexity,
      engine: flags.engine,
      score: Number(flags.score ?? 0),
      highEffort: flags['high-effort'] === 'true',
      dimensions: flags.dimensions ? JSON.parse(flags.dimensions) : {},
      baseSha: flags.base ?? null,
      branch: flags.branch ?? null,
      worktree: flags.worktree ?? null,
      maxReworkCycles: config.delivery.maxReworkCycles,
      maxEscalations: config.delivery.maxEscalations,
      completionCheck: config.commands.completionCheck,
      validationMode: config.delivery.validationMode,
    })
    checkPreparedWorktree(repoRoot, state)
    state.worktree = realpathSync(state.worktree)
    state.policy.evidenceRequired = true
    state.policy.reuseFocusedChecks = true
    await writeDeliveryState(repoRoot, state, { exclusive: true })
    process.stdout.write(`${JSON.stringify(state)}\n`)
    return
  }
  if (command === 'show' || command === 'summary') {
    const state = await readDeliveryState(repoRoot, flags.card)
    process.stdout.write(`${JSON.stringify(command === 'summary' ? deliverySummary(state) : state, null, 2)}\n`)
    return
  }
  if (command === 'review-ready') {
    const state = await readDeliveryState(repoRoot, flags.card)
    assertReviewReady(state)
    process.stdout.write(`${JSON.stringify({ card: state.card, head: state.currentHead, scope: 'code_and_focused_checks' })}\n`)
    return
  }
  if (command === 'event') {
    const current = await readDeliveryState(repoRoot, flags.card)
    if (flags.event === 'start_implementation') checkPreparedWorktree(repoRoot, current)
    let payload
    try {
      assert(!(flags.payload && flags['payload-file']), 'ambiguous payload')
      payload = flags['payload-file']
        ? JSON.parse(await readFile(resolve(repoRoot, flags['payload-file']), 'utf8'))
        : flags.payload ? JSON.parse(flags.payload) : {}
    } catch { throw new Error('INVALID_DELIVERY_PAYLOAD') }
    if (['implementation_complete', 'rework_complete'].includes(flags.event)) {
      current.worktree = realpathSync(current.worktree)
      const pending = { ...current, currentHead: payload.commit }
      checkDeliveryWorktree(pending)
      checkRecordedEvidence(pending, payload.validation, 'focused')
    }
    if (['review_findings', 'reviews_approved', 'review_approved', 'start_shipping', 'validation_refreshed'].includes(flags.event)) {
      checkDeliveryWorktree(current)
      current.worktree = realpathSync(current.worktree)
    }
    if (['review_findings', 'reviews_approved'].includes(flags.event)) checkRecordedEvidence(current, current.validation, 'focused')
    if (['review_approved', 'start_shipping', 'validation_refreshed', 'shipping_findings'].includes(flags.event)) {
      if (flags.event === 'review_approved') requireState(current, 'VALIDATING', flags.event)
      if (flags.event !== 'shipping_findings') current.policy.validationMode = config.delivery.validationMode
      const validation = flags.event === 'shipping_findings' ? current.validation : payload.validation ?? current.validation
      const reusesFocusedChecks = (flags.event === 'review_approved' && payload.useReviewedFocused === true)
        || validation?.profile === 'reviewed-focused'
      if (flags.event !== 'shipping_findings') {
        if (reusesFocusedChecks) checkRecordedEvidence(current, current.focusedValidation, 'focused')
        else checkRecordedEvidence(current, validation, 'gate')
      }
      if (config.commands.validationProof && !reusesFocusedChecks) {
        const verified = checkProjectValidation(current, config, flags.event === 'shipping_findings' ? current.validation?.binding : payload.validation?.binding ?? current.validation?.binding)
        if (['start_shipping', 'shipping_findings'].includes(flags.event)) {
          assert(current.validation?.bindingSha256 === verified.bindingSha256
            && current.validation?.receiptSha256 === verified.receiptSha256, 'validation evidence changed; refresh required')
        }
        if (flags.event !== 'shipping_findings') payload.validation = { ...(payload.validation ?? current.validation), ...verified }
      }
    }
    if (flags.event === 'shipped' && config.commands.completionCheck) {
      current.policy.completionCheck = config.commands.completionCheck
      payload.completion = checkProjectCompletion(repoRoot, current, payload, config)
    }
    if (flags.event === 'shipped' && current.policy.evidenceRequired) {
      assert(typeof payload.evidenceArchive === 'string' && payload.evidenceArchive, 'durable evidence archive required before DONE')
      payload.evidenceArchive = realpathSync(resolve(repoRoot, payload.evidenceArchive))
      const archiveLocation = relative(resolve(current.worktree), payload.evidenceArchive)
      assert(archiveLocation === '..' || archiveLocation.startsWith(`..${sep}`) || isAbsolute(archiveLocation), 'evidence archive must survive worktree removal')
      checkRecordedEvidence(current, current.focusedValidation, 'focused', payload.evidenceArchive)
      if (current.validation.profile !== 'reviewed-focused') {
        checkRecordedEvidence(current, current.validation, 'gate', payload.evidenceArchive)
      }
      checkArchivedGateFailures(current, payload.evidenceArchive)
      checkArchivedShippingFindings(current, payload.evidenceArchive)
    }
    const next = transitionDeliveryState(current, flags.event, payload, config)
    if (payload.evidenceArchive) next.evidenceArchive = payload.evidenceArchive
    await writeDeliveryState(repoRoot, next)
    process.stdout.write(`${JSON.stringify(next)}\n`)
    return
  }
  throw new Error('Usage: delivery-state.mjs <init|show|summary|review-ready|event> --card PROJ-123 ...')
}

const isDirectRun = process.argv[1]
  && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
if (isDirectRun) main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
