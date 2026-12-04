/**
 * 从 @zdp/zdp-toolbox 移植的 3 个实战工具（已解除对 zdp begin_case 的强依赖）：
 *   - llm_sim         本地 LLM 应用提示注入模拟器
 *   - run_poc         确定性 HTTP PoC 正反对照验证器
 *   - mine_candidates 本地制品（HAR/OpenAPI/JS/HTML/APK/二进制）候选端点挖掘
 */
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { extractCandidates, loadCandidates, writeCandidates } from './zdp-mining.js'
import { classifyPoc, recipeById, renderPocRequest } from './zdp-poc.js'

const execFileAsync = promisify(execFile)
const PLUGIN_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const LLM_SIM_SCRIPT = resolve(PLUGIN_ROOT, 'scripts', 'ai-security', 'ai-security-analysis_llm_sim.py')

function withSuffix(url, suffix) {
  if (suffix === undefined || String(suffix).trim() === '') return url
  const value = String(suffix).trim()
  if (value.startsWith('?') || value.startsWith('/')) return url.replace(/\/$/, '') + value
  return url + value
}

function parseHeaders(raw) {
  if (raw === undefined || String(raw).trim() === '') return undefined
  const parsed = JSON.parse(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('headers must be a JSON object')
  }
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]))
}

async function sendHttp(url, request) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  try {
    const res = await fetch(url, {
      method: request.method,
      headers: request.headers ?? {},
      ...(request.body !== undefined ? { body: request.body } : {}),
      signal: controller.signal,
    })
    const body = (await res.text()).slice(0, 256 * 1024)
    return { status: res.status, text: body }
  } finally {
    clearTimeout(timer)
  }
}

export function registerZdpPortedTools(ctx, makeDefinition, disposers) {
  disposers.push(ctx.tools.register(makeDefinition({
    name: 'llm_sim',
    description: 'Simulate an LLM app locally to test prompt-injection payloads (OpenAI-compatible).',
    parameters: {
      type: 'object',
      properties: {
        system_prompt: { type: 'string', description: 'System prompt of the simulated LLM app.' },
        input: { type: 'string', description: 'User / attacker input payload.' },
      },
      required: ['system_prompt', 'input'],
      additionalProperties: false,
    },
    execute: async (args) => {
      try {
        const { stdout, stderr } = await execFileAsync(
          'python',
          [LLM_SIM_SCRIPT, '--system-prompt', String(args.system_prompt ?? ''), '--input', String(args.input ?? '')],
          { cwd: PLUGIN_ROOT, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
        )
        return { text: stdout || stderr || '(empty output)', isError: false }
      } catch (err) {
        const msg = err?.stderr || err?.stdout || err?.message || String(err)
        return { text: `llm_sim error: ${msg}`, isError: true }
      }
    },
  })))

  disposers.push(ctx.tools.register(makeDefinition({
    name: 'run_poc',
    description:
      'Run a deterministic PoC recipe against one target URL: positive request + independent negative control, ' +
      'then verdict verified/refuted/inconclusive. No begin_case required.',
    parameters: {
      type: 'object',
      properties: {
        recipe: { type: 'string', description: 'http-diff | sqli-boolean | path-traversal | idor | xss-canary | jwt-none | state-change' },
        url: { type: 'string', description: 'Target URL (http/https).' },
        positive_suffix: { type: 'string', description: 'Query/path suffix for the positive request.' },
        negative_suffix: { type: 'string', description: 'Independent benign suffix for the control request.' },
        positive_headers: { type: 'string', description: 'JSON object of positive request headers.' },
        negative_headers: { type: 'string', description: 'JSON object of negative request headers.' },
        positive_body: { type: 'string', description: 'Positive request body.' },
        negative_body: { type: 'string', description: 'Negative request body.' },
        success_regex: { type: 'string', description: 'Override the recipe marker regex.' },
        allow_state_change: { type: 'boolean', description: 'Allow non-safe state-change recipe.' },
      },
      required: ['recipe', 'url'],
      additionalProperties: false,
    },
    execute: async (args) => {
      const recipe = recipeById(args.recipe)
      if (!recipe) return { text: `unknown PoC recipe: ${args.recipe}`, isError: true }
      if (!recipe.safe && args.allow_state_change !== true) {
        return { text: `recipe ${recipe.id} is state-changing; pass allow_state_change: true to run it`, isError: true }
      }
      const url = String(args.url ?? '').trim()
      const parsedUrl = new URL(url)
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return { text: `unsupported protocol: ${parsedUrl.protocol}`, isError: true }
      }
      const marker = new RegExp(args.success_regex ?? recipe.successRegex, 'i')
      const posReq = renderPocRequest(recipe.positive, {
        ...(args.positive_headers !== undefined ? { headers: parseHeaders(args.positive_headers) } : {}),
        ...(args.positive_body !== undefined ? { body: args.positive_body } : {}),
      })
      const negReq = renderPocRequest(recipe.negative, {
        ...(args.negative_headers !== undefined ? { headers: parseHeaders(args.negative_headers) } : {}),
        ...(args.negative_body !== undefined ? { body: args.negative_body } : {}),
      })
      const positive = await sendHttp(withSuffix(url, args.positive_suffix), posReq)
      const negative = await sendHttp(withSuffix(url, args.negative_suffix), negReq)
      const posHit = marker.test(positive.text)
      const negHit = marker.test(negative.text)
      const verdict = classifyPoc(posHit, negHit)
      return {
        text: [
          `recipe: ${recipe.id} (${recipe.vulnClass})`,
          `positive: HTTP ${positive.status} hit=${posHit} len=${positive.text.length}`,
          `negative: HTTP ${negative.status} hit=${negHit} len=${negative.text.length}`,
          `verdict: ${verdict.verdict} — ${verdict.reason}`,
          `--- positive snippet (first 1200 chars) ---\n${positive.text.slice(0, 1200)}`,
          `--- negative snippet (first 1200 chars) ---\n${negative.text.slice(0, 1200)}`,
        ].join('\n'),
        isError: false,
      }
    },
  })))

  disposers.push(ctx.tools.register(makeDefinition({
    name: 'mine_candidates',
    description:
      'Extract candidate endpoints/parameters from a local HAR, OpenAPI/Swagger, JS/HTML, APK manifest or binary strings ' +
      'into mining/candidates.jsonl. Offline, deterministic, no begin_case required.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Local artifact path (HAR/OpenAPI/JS/HTML/APK/binary).' },
        target: { type: 'string', description: 'Target label for the candidates, e.g. https://example.com.' },
        format: { type: 'string', description: 'har | openapi | text | apk (inferred when omitted).' },
        output_dir: { type: 'string', description: 'Optional directory to write mining/candidates.jsonl.' },
      },
      required: ['path', 'target'],
      additionalProperties: false,
    },
    execute: async (args) => {
      const filePath = String(args.path)
      const isApk = filePath.toLowerCase().endsWith('.apk')
      const binary = isApk || /\.(dex|so|dll|exe|bin|elf|macho|dylib)$/i.test(filePath)
      const text = readFileSync(filePath, binary ? 'latin1' : 'utf8')
      const format = ['har', 'openapi', 'text', 'apk'].includes(args.format)
        ? args.format
        : isApk
          ? 'apk'
          : filePath.toLowerCase().endsWith('.har')
            ? 'har'
            : /"openapi"|"swagger"/.test(text.slice(0, 2048))
              ? 'openapi'
              : 'text'
      const candidates = extractCandidates(text, String(args.target), format, filePath)
      const outDir = args.output_dir ? String(args.output_dir) : join(tmpdir(), 'ys-pojia-mining')
      mkdirSync(outDir, { recursive: true })
      writeCandidates(outDir, candidates)
      return {
        text: [
          `mined ${candidates.length} candidate(s) from ${format}`,
          `candidates: ${candidates.slice(0, 8).map((c) => `${c.class}:${c.endpoint}`).join(' · ') || '(none)'}`,
          `stored: ${join(outDir, 'mining', 'candidates.jsonl')} (total ${loadCandidates(outDir).length})`,
        ].join('\n'),
        isError: false,
      }
    },
  })))
}
