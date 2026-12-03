import { closeSync, openSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { runOwnedProcess } from './owned-process.mjs'

export function buildClaudeCommand({ route, schema, tools = [], permissionMode = 'dontAsk', claudeBin = process.env.CLAUDE_BIN ?? 'claude' }) {
  const args = ['--print', '--no-session-persistence', '--model', route.model, '--effort', route.reasoning,
    '--output-format', 'stream-json', '--verbose', '--permission-mode', permissionMode, ...tools]
  if (schema) {
    // The local dialect declaration is unnecessary in Claude's structured output schema.
    const { $schema, ...shape } = JSON.parse(readFileSync(schema, 'utf8'))
    args.push('--json-schema', JSON.stringify(shape))
  }
  return { command: claudeBin, args }
}

export async function executeClaude({ command, args }, { cwd, route, prompt, stdout, stderr,
  timeoutMs = 2_147_483_647, signal, onStatus }, execute = runOwnedProcess) {
  const out = openSync(stdout, 'wx', 0o600)
  const { CLAUDECODE, ...env } = process.env
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
  try {
    const err = openSync(stderr, 'wx', 0o600)
    try {
      const execution = await execute({ command, args, cwd, env, stdio: ['pipe', out, err],
        input: prompt, timeoutMs, signal, onStatus })
      if (execution.status !== 0 || execution.error || execution.timedOut || execution.aborted) {
        throw new Error(`Claude process failed; inspect private log ${stderr}`)
      }
    } finally { closeSync(err) }
  } finally { closeSync(out) }
  return parseClaudeEvents(await readFile(stdout, 'utf8'), route)
}

export function parseClaudeEvents(raw, route) {
  const events = raw.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line))
  const result = events.at(-1)
  if (result?.type !== 'result' || result.subtype !== 'success' || result.is_error !== false
    || events.filter((event) => event.type === 'result').length !== 1) {
    throw new Error('Claude returned no successful terminal result')
  }
  const models = new Set([
    ...events.filter((event) => event.type === 'assistant').map((event) => event.message?.model).filter(Boolean),
    ...Object.keys(result.modelUsage ?? {}),
  ])
  models.delete('<synthetic>')
  if (models.size !== 1 || !models.has(route.model)) throw new Error('Claude ran an unverified or substituted model')
  return { result, events }
}

export function privateClaudeLogs(directory, prefix = 'claude') {
  return { stdout: resolve(directory, `${prefix}.stdout.log`), stderr: resolve(directory, `${prefix}.stderr.log`) }
}
