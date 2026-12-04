/**
 * REA 工具接入 ys-pojia：把 rea-agents MCP 的 263 个工具注册成 ys-pojia 的工具。
 *
 * 为什么要绕开 dsh-mcp-client：
 *   1. dsh-mcp-client 会做 serverName 唯一性预留，与已装的 dsh-mcp-rea 冲突；
 *   2. 它把 263 个工具原样塞进 registry，实测 93.5K tokens，每轮请求都付这笔钱。
 * 这里直接拿 MCP SDK 建连，注册走 ctx.tools.register()，名字加前缀避免和
 * 已装的 mcp__rea__* 重复。
 *
 * 三种装载模式（config.mode）：
 *   hybrid    默认。热工具直连注册 + 派发器兜住剩下全部（约 8.5K tokens）
 *   full      全注册（约 93.5K tokens，谨慎）
 *   dispatch  只注册 4 个派发器（约 600 tokens，最省）
 *
 * 默认守卫（config.guard）拦掉 18 个工具，注册数 263 → 245：
 *   - 5 个证据台账写入类，避免与 ys-pojia 的 hacker_unknown_* 两本账
 *   - 13 个不可撤销本地副作用类（起进程 / 改 adb 设备 / 开虚拟机）
 * 拦截是拒绝并给出覆盖方式，不是静默丢弃；被拦工具用 rea_call 也不会漏过去。
 *
 * 参数 schema 不做降级：register() 只校验 output.schema，parameters 原样透传，
 * 所以 minLength / pattern / anyOf 这些全部保留，模型拿到的参数契约和 REA 完全一致。
 */
import { ReaBridge } from './rea/bridge.mjs'
import { resolveLauncher, forceHostNodeModules } from './rea/host.mjs'
import { registerZdpPortedTools } from './zdp-ported-tools.js'

export const name = 'ys-pojia-hacker-rea'

/** 只依赖 tools —— 和其它服务抢 inject 会让插件在精简 profile 里永远 PENDING。 */
export const inject = ['tools']

/** 派发器占用这四个名字，代理工具名撞上就让位。 */
const RESERVED = new Set(['rea_status', 'rea_tools', 'rea_call', 'rea_restart'])

/**
 * 守卫名单 —— 两类必须拦掉的 REA 工具。
 *
 * denyEvidence：REA 自己维护一份未知问题 / 证据账本（存在 REA 进程内存里，
 *   只有 export_evidence_bundle 才落盘）。ys-pojia 有一套 hacker_unknown_record
 *   存在 ~/.dsh/hacker/ 的 case 文件里。两套并存时，一边登记另一边查不到，
 *   收尾会以为"没有未解问题"。默认只挡写入型，读取型（list_unknowns /
 *   verify_unknown_resolution）放行 —— 它们不改账本。
 *
 * denyDangerous：会在本机产生真实副作用的工具 —— 起进程、开虚拟机、装/卸
 *   adb 包、往设备写文件、清空全部 Evidence。模型误触的代价不可逆，
 *   默认拦下，需要时用 config.guard.allowDangerous 放开。
 */
const DENY_EVIDENCE = [
  'record_unknown', 'update_unknown', 'reset_investigation',
  'record_build_consent', 'import_managed_reconstruction',
]

const DENY_DANGEROUS = [
  // 在本机起真实进程 / 容器
  'capture_process_scenario',
  // agentenv 虚拟机的全套生命周期
  'start_build_computer', 'act_on_build_computer', 'close_build_computer',
  'start_build_capture', 'stop_build_capture', 'export_build_environment',
  // 改动 adb 设备状态
  'install_adb_package', 'uninstall_adb_package', 'push_adb_file',
  'start_adb_activity', 'start_adb_app', 'stop_adb_app',
]

/**
 * 热工具：逆向分析里最高频的一条链路（打开 → 盘点 → 读函数 → 追引用 → 关）。
 * 直连注册的好处是模型不用先查目录，坏处是 token。
 * 实测这 16 个约 6.5K tokens，剩下 247 个走 rea_tools / rea_call 兜底。
 *
 * 想加就改 config.hot（数组），不用动这个常量。
 */
const HOT_TOOLS = [
  // 打开 / 概览 / 关闭
  'open_binary', 'binary_overview', 'close_binary',
  // 盘点
  'list_procedures', 'list_strings', 'search_procedures', 'search_strings',
  // 单函数深度
  'analyze_function', 'procedure_pseudo_code', 'procedure_assembly',
  'procedure_callers', 'procedure_callees',
  // 交叉引用与字节
  'xrefs', 'read_bytes',
  // 打包体 / APK
  'inspect_artifact', 'inspect_android_package',
]

/** 派发器自身的参数 schema（已符合 dsh-tools 的受支持子集）。 */
const DISPATCH_STATUS_PARAMS = {
  type: 'object',
  properties: {
    verbose: { type: 'boolean', description: '包含 byCategory 分布与 launcher 详情' },
  },
  additionalProperties: false,
}

const DISPATCH_TOOLS_PARAMS = {
  type: 'object',
  properties: {
    query: { type: 'string', description: '关键词；留空则按 category 列表' },
    category: {
      type: 'string',
      description: 'other / native / artifact / inventory / dynamic / open / guidance / evidence',
    },
    limit: { type: 'number', description: '最多返回条数，默认 30' },
  },
  additionalProperties: false,
}

const DISPATCH_CALL_PARAMS = {
  type: 'object',
  properties: {
    tool: { type: 'string', description: 'REA 原始工具名，例如 procedure_pseudo_code' },
    arguments: { type: 'object', description: '该工具的参数对象；无参工具传 {}' },
    timeoutMs: { type: 'number', description: '覆盖默认 450s 超时' },
  },
  required: ['tool'],
  additionalProperties: false,
}

const DISPATCH_RESTART_PARAMS = {
  type: 'object',
  properties: {
    reason: { type: 'string', description: '记录到日志的重启原因' },
  },
  additionalProperties: false,
}

/**
 * 输出 schema：register() 会断言它落在受支持子集内。
 * 真实返回是 REA 的 JSON 文本，这里只声明外壳。
 */
const TEXT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    isError: { type: 'boolean' },
    truncated: { type: 'boolean' },
    tool: { type: 'string' },
  },
  required: ['text'],
  additionalProperties: false,
}

/**
 * 注册用定义工厂 —— 不走 defineTool。
 *
 * defineTool 会把 parameters 当 ValueSchemaSpec 编译，而 REA 给的是原始
 * JSON Schema（带 minLength/pattern/anyOf），实测 207/263 会被拒。
 * 直接构造 ToolDefinition 可以原样保留 parameters：register() 只断言
 * output.schema，不碰 parameters。
 */
function makeDefinition({ name, description, parameters, execute, timeoutMs, render }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: TEXT_OUTPUT_SCHEMA,
      render(args, value) {
        const text = typeof value?.text === 'string' ? value.text : JSON.stringify(value)
        return [{ type: 'text', text }]
      },
    },
    ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
    async execute(args, exec) {
      return execute(args ?? {}, exec)
    },
    isConcurrencySafe() {
      // REA 是单进程有状态服务：open_binary 的会话状态不能并发改写。
      return false
    },
  }
}

function text(value) {
  return [{ type: 'text', text: String(value ?? '') }]
}

/** 把 REA 的长输出截断到预算内，尾部留标记，完整内容提示用 dispatch 分段取。 */
function clip(text, maxBytes) {
  if (typeof text !== 'string') return { text: '', truncated: false }
  if (text.length <= maxBytes) return { text, truncated: false }
  return {
    text: `${text.slice(0, maxBytes)}\n\n[… output truncated at ${maxBytes} chars of ${text.length}; narrow the call or use a pagination argument]`,
    truncated: true,
  }
}

function readConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const mode = ['hybrid', 'full', 'dispatch'].includes(raw.mode) ? raw.mode : 'hybrid'
  const guardRaw = raw.guard && typeof raw.guard === 'object' ? raw.guard : {}

  // 守卫默认全开。显式 false 才关，且额外名单只增不减（防手抖把默认项抹掉）。
  //   guard.allow        —— 逐项放行（从 deny 里删）
  //   guard.extraDeny    —— 逐项追加拦截
  //   guard.allowDangerous / allowEvidence —— 整组放行
  const deny = new Set()
  if (guardRaw.denyEvidence !== false) for (const t of DENY_EVIDENCE) deny.add(t)
  if (guardRaw.denyDangerous !== false) for (const t of DENY_DANGEROUS) deny.add(t)
  if (Array.isArray(guardRaw.allow)) for (const t of guardRaw.allow) deny.delete(String(t))
  if (guardRaw.allowDangerous === true) for (const t of DENY_DANGEROUS) deny.delete(t)
  if (guardRaw.allowEvidence === true) for (const t of DENY_EVIDENCE) deny.delete(t)
  // extraDeny 最后生效 —— 与 allow 冲突时以更严的一侧为准。
  if (Array.isArray(guardRaw.extraDeny)) for (const t of guardRaw.extraDeny) deny.add(String(t))

  // launcher 覆盖：让本插件不依赖 dsh-mcp-rea bundle 目录也能启动。
  // 没写 command 时保持 undefined，resolveLauncher 会退回去读 bundle 文件。
  const launcherRaw = raw.launcher && typeof raw.launcher === 'object' ? raw.launcher : null
  const launcher = launcherRaw && typeof launcherRaw.command === 'string' && launcherRaw.command
    ? {
      command: launcherRaw.command,
      args: Array.isArray(launcherRaw.args) ? launcherRaw.args.map(String) : [],
      env: launcherRaw.env && typeof launcherRaw.env === 'object' ? launcherRaw.env : undefined,
    }
    : null

  return {
    mode,
    prefix: typeof raw.prefix === 'string' ? raw.prefix : 'rea_',
    autoStart: raw.autoStart !== false,
    toolCallTimeoutMs: Number.isFinite(raw.toolCallTimeoutMs) ? raw.toolCallTimeoutMs : 450_000,
    maxReconnect: Number.isFinite(raw.maxReconnect) ? raw.maxReconnect : 5,
    maxOutputChars: Number.isFinite(raw.maxOutputChars) ? raw.maxOutputChars : 80_000,
    hostModules: typeof raw.hostModules === 'string' && raw.hostModules ? raw.hostModules : undefined,
    hot: Array.isArray(raw.hot) && raw.hot.length ? raw.hot : HOT_TOOLS,
    launcher,
    deny,
  }
}

/**
 * 守卫判定。返回 null 表示放行，否则返回给模型的拒因字符串。
 * 两种被拦下的情况走不同的提示语：证据类指向 ys-pojia 的等价工具，
 * 危险类说明为什么要人工确认。
 */
function guardReason(cfg, toolName) {
  if (!cfg.deny.has(toolName)) return null
  if (DENY_EVIDENCE.includes(toolName)) {
    return [
      `rea_call: "${toolName}" is blocked by the evidence guard.`,
      'REA keeps its own unknown/evidence ledger in process memory; ys-pojia keeps',
      'hacker_unknown_record / hacker_unknown_resolve / hacker_unknown_list in the',
      'case directory. Writing to both makes one of them silently empty at wrap-up.',
      'Use the hacker_unknown_* tools for the case ledger. Read-only REA views',
      '(list_unknowns / verify_unknown_resolution / get_evidence_bundle) still pass.',
      'Override: config.guard.allowEvidence = true (or guard.allow = ["<name>"]).',
    ].join(' ')
  }
  return [
    `rea_call: "${toolName}" is blocked by the dangerous-tool guard.`,
    'It launches a real process, boots or tears down an agentenv VM, installs/removes',
    'an app on a device, writes to a device path, or discards session state — side',
    'effects that are not undoable from inside this call.',
    'Override: config.guard.allowDangerous = true (or guard.allow = ["<name>"]).',
  ].join(' ')
}

export function apply(ctx, config) {
  const cfg = readConfig(config)
  const log = (level, message) => {
    const logger = ctx.logger ?? console
    const fn = typeof logger[level] === 'function' ? logger[level] : logger.info ?? console.log
    try { fn.call(logger, `[ys-pojia/rea] ${message}`) } catch { /* logger 不可写时静默 */ }
  }

  let bridge = null
  let starting = null
  const registered = new Map()

  const getBridge = async () => {
    if (bridge) return bridge
    if (starting) return starting
    starting = (async () => {
      if (cfg.hostModules) forceHostNodeModules(cfg.hostModules)
      const launcher = resolveLauncher({
        ...(cfg.hostModules ? { hostModules: cfg.hostModules } : {}),
        ...(cfg.launcher ? cfg.launcher : {}),
      })
      const instance = new ReaBridge({
        launcher,
        logger: log,
        toolCallTimeoutMs: cfg.toolCallTimeoutMs,
        maxReconnect: cfg.maxReconnect,
      })
      await instance.start()
      bridge = instance
      log('info', `connected: ${instance.catalog.size} tools via ${launcher.source}`)
      if (cfg.mode !== 'dispatch') registerProxyTools()
      return instance
    })()
    try {
      return await starting
    } finally {
      starting = null
    }
  }

  /** 把 REA 工具注册成 ys-pojia 工具。 */
  const registerProxyTools = () => {
    const wanted = cfg.mode === 'full'
      ? [...bridge.catalog.keys()]
      : cfg.hot.filter((toolName) => bridge.catalog.has(toolName))

    if (cfg.mode === 'hybrid') {
      const missing = cfg.hot.filter((toolName) => !bridge.catalog.has(toolName))
      if (missing.length) log('warn', `hot list has ${missing.length} names REA does not expose: ${missing.join(', ')}`)
    }

    let count = 0
    let blocked = 0
    for (const toolName of wanted) {
      const entry = bridge.catalog.get(toolName)
      // 守卫在注册前生效：被拦的工具连直连入口都不出现，模型看不到也就不会调。
      if (cfg.deny.has(toolName)) { blocked += 1; continue }
      const publicName = `${cfg.prefix}${toolName}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
      if (RESERVED.has(publicName) || registered.has(publicName)) continue

      const definition = makeDefinition({
        name: publicName,
        description: String(entry.raw.description ?? toolName),
        parameters: entry.schema,
        timeoutMs: 0, // 由 bridge 内部按 toolCallTimeoutMs 控制
        execute: async (args) => {
          const b = await getBridge()
          const result = await b.call(toolName, args)
          const body = clip(result.text, cfg.maxOutputChars)
          return { tool: toolName, isError: result.isError, text: body.text, truncated: body.truncated }
        },
      })

      try {
        const dispose = ctx.tools.register(definition)
        registered.set(publicName, dispose)
        count += 1
      } catch (error) {
        log('warn', `register ${publicName} failed: ${error?.message ?? error}`)
      }
    }
    log('info', `mode=${cfg.mode}: registered ${count} proxied tools (prefix "${cfg.prefix}")` +
      (blocked ? `, ${blocked} guarded` : ''))
  }

  // ── 派发器：四个固定工具，无论什么模式都注册 ────────────────────────────
  const disposers = []

  disposers.push(ctx.tools.register(makeDefinition({
    name: 'rea_status',
    description:
      'Show the REA bridge state: connection, tool count, per-category breakdown, server version, launcher, last error. Call this first when any rea_* tool fails.',
    parameters: DISPATCH_STATUS_PARAMS,
    execute: async (args) => {
      if (!bridge) {
        const started = await getBridge()
        return { text: JSON.stringify(started.snapshot(), null, 2), isError: false }
      }
      const snapshot = bridge.snapshot()
      if (args?.verbose === true) return { text: JSON.stringify(snapshot, null, 2), isError: false }
      return {
        text: JSON.stringify({
          state: snapshot.state,
          toolCount: snapshot.toolCount,
          server: snapshot.server,
          reconnectAttempts: snapshot.reconnectAttempts,
          lastError: snapshot.lastError,
        }, null, 2),
        isError: snapshot.state !== 'ready',
      }
    },
  })))

  disposers.push(ctx.tools.register(makeDefinition({
    name: 'rea_tools',
    description:
      'Search the REA tool catalog (263 tools for binary/firmware/APK reversing, function analysis, debugging lanes). Returns name, category, one-line summary, accepted parameters and required ones. Use before rea_call when you are not sure which REA tool fits.',
    parameters: DISPATCH_TOOLS_PARAMS,
    execute: async (args) => {
      const b = await getBridge()
      const limit = Number.isFinite(args?.limit) ? Math.max(1, Math.min(200, args.limit)) : 30
      const rows = (args?.query
        ? b.search(args.query, 400)
        : b.listByCategory(args?.category, 400)
      ).filter((row) => !cfg.deny.has(row.name)).slice(0, limit)
      return { text: JSON.stringify({ total: b.catalog.size, returned: rows.length, tools: rows }, null, 2), isError: false }
    },
  })))

  disposers.push(ctx.tools.register(makeDefinition({
    name: 'rea_call',
    description:
      'Invoke any REA tool by its original name with a raw argument object. Use for tools not registered directly (only the hot set is direct in hybrid mode). Arguments are validated against the real REA schema before dispatch. A guarded subset (evidence-ledger writers and tools with real local side effects) is refused; the refusal names the override.',
    parameters: DISPATCH_CALL_PARAMS,
    execute: async (args) => {
      const toolName = String(args?.tool ?? '').trim()
      if (!toolName) throw new Error('rea_call: "tool" is required')
      const denial = guardReason(cfg, toolName)
      if (denial) return { tool: toolName, isError: true, text: denial, truncated: false }
      const b = await getBridge()
      const result = await b.call(toolName, args?.arguments ?? {}, {
        ...(Number.isFinite(args?.timeoutMs) ? { timeoutMs: args.timeoutMs } : {}),
      })
      const body = clip(result.text, cfg.maxOutputChars)
      return { tool: toolName, isError: result.isError, text: body.text, truncated: body.truncated }
    },
  })))

  disposers.push(ctx.tools.register(makeDefinition({
    name: 'rea_restart',
    description:
      'Tear down and re-establish the REA connection. Use after REA state is wedged (a stuck open_binary, a crashed Ghidra worker) instead of guessing.',
    parameters: DISPATCH_RESTART_PARAMS,
    execute: async (args) => {
      log('info', `restart requested: ${args?.reason ?? 'no reason given'}`)
      for (const dispose of registered.values()) {
        try { dispose() } catch { /* 已注销 */ }
      }
      registered.clear()
      if (bridge) {
        try { await bridge.stop() } catch (error) { log('warn', `stop failed: ${error?.message ?? error}`) }
        bridge = null
      }
      const fresh = await getBridge()
      return { text: JSON.stringify(fresh.snapshot(), null, 2), isError: fresh.state !== 'ready' }
    },
  })))

  // ── 移植自 zdp-toolbox 的 3 个实战工具（已解除 begin_case 依赖）────────
  registerZdpPortedTools(ctx, makeDefinition, disposers)

  // 插件 dispose 时把注册和连接一起撤掉
  ctx.effect(() => () => {
    for (const dispose of registered.values()) {
      try { dispose() } catch { /* 已注销 */ }
    }
    registered.clear()
    for (const dispose of disposers) {
      try { dispose() } catch { /* 已注销 */ }
    }
    if (bridge) {
      const dying = bridge
      bridge = null
      void dying.stop().catch(() => {})
    }
  })

  if (cfg.autoStart) {
    getBridge().catch((error) => {
      log('error', `auto-start failed, dispatchers stay available for retry: ${error?.message ?? error}`)
    })
  }

  log('info', `loaded (mode=${cfg.mode}, prefix="${cfg.prefix}", autoStart=${cfg.autoStart})`)
}

export default { name, inject, apply }
