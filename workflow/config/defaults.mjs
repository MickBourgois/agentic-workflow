export const WORKFLOW_DEFAULTS = Object.freeze({
  tracker: {
    provider: 'linear',
    team: null,
    cardPattern: '^[A-Z][A-Z0-9]*-[0-9]+$',
    statuses: {
      backlog: 'Backlog',
      ready: 'Todo',
      implementing: 'In Progress',
      reviewing: 'In Review',
      rework: 'Rework',
      merging: 'Merging',
      done: 'Done',
      canceled: 'Canceled',
    },
    labels: {
      hardened: 'hardened',
      readyForAgent: 'ready-for-agent',
      needsInfo: 'needs-info',
      complexityPrefix: 'complexity:',
    },
  },
  git: {
    remote: 'origin',
    baseBranch: 'auto',
    branchPattern: '<type>/<card-lower>-<slug>',
  },
  commands: {
    install: 'auto',
    fullCheck: 'auto',
    completionCheck: null,
    validationProof: null,
  },
  worktree: {
    root: '.delivery/worktrees',
  },
  environment: {
    copyFiles: [],
    warnings: [],
  },
  delivery: {
    validationMode: 'full',
    maxReworkCycles: 1,
    maxEscalations: 1,
  },
})

export const ROUTES = Object.freeze({
  simple: {
    implementation: { model: 'gpt-6-luna', reasoning: 'low' },
    reviewers: [{ model: 'gpt-6-luna', reasoning: 'high' }],
  },
  standard: {
    implementation: { model: 'gpt-6-luna', reasoning: 'high' },
    reviewers: [{ model: 'gpt-6.1-sol', reasoning: 'medium' }],
  },
  complex: {
    implementation: { model: 'gpt-6.1-sol', reasoning: 'medium' },
    reviewers: [{ model: 'gpt-6.1-sol', reasoning: 'high' }],
  },
  critical: {
    implementation: { model: 'gpt-6.1-sol', reasoning: 'high' },
    reviewers: [
      { model: 'gpt-6.1-sol', reasoning: 'high' },
      { model: 'gpt-6-sol', reasoning: 'high' },
    ],
  },
})

export const FIXED_ROUTES = Object.freeze({
  orchestrator: { model: 'gpt-6.1-sol', reasoning: 'medium' },
  backlogSelector: { model: 'gpt-6-luna', reasoning: 'low' },
  shipper: { model: 'gpt-6.1-sol', reasoning: 'medium' },
})

const haiku = 'claude-haiku-5-5'
const sonnet = 'claude-sonnet-5'
const opus = 'claude-opus-5'

export const ENGINE_ROUTES = Object.freeze({
  codex: { adaptive: ROUTES, fixed: FIXED_ROUTES, escalation: ROUTES.critical.implementation },
  claude: {
    adaptive: {
      simple: {
        implementation: { model: haiku, reasoning: 'low' },
        reviewers: [{ model: sonnet, reasoning: 'medium' }],
      },
      standard: {
        implementation: { model: sonnet, reasoning: 'medium' },
        reviewers: [{ model: sonnet, reasoning: 'medium' }],
      },
      complex: {
        implementation: { model: sonnet, reasoning: 'medium' },
        reviewers: [{ model: sonnet, reasoning: 'high' }],
      },
      critical: {
        implementation: { model: sonnet, reasoning: 'high' },
        reviewers: [{ model: sonnet, reasoning: 'high' }, { model: opus, reasoning: 'high' }],
      },
    },
    fixed: {
      orchestrator: { model: sonnet, reasoning: 'medium' },
      backlogSelector: { model: haiku, reasoning: 'low' },
      shipper: { model: sonnet, reasoning: 'medium' },
    },
    escalation: { model: sonnet, reasoning: 'high' },
  },
})

export function engineRoutes(engine = 'codex') {
  if (!Object.hasOwn(ENGINE_ROUTES, engine)) throw new Error(`Unknown engine: ${engine}`)
  return ENGINE_ROUTES[engine]
}
