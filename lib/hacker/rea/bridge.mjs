/**
 * REA 桥接核心：一条到 REA MCP 的持久 stdio 连接 + 工具目录缓存。
 *
 * 生命周期与 cordis 的 ctx.effect 对齐：apply 时建连，插件 dispose 时断开。
 * 连接断了按指数退避重连（最多 maxReconnect），期间 `call()` 直接报错，
 * 不排队 —— 排队的调用会在重连成功后一次性倾泻，反而更容易打挂 REA。
 */
import { loadMcpClient, resolveLauncher, forceHostNodeModules } from './host.mjs'
import { sanitizeToolSchema, shadowValidate, summarizeDescription, categorize } from './schema.mjs'

/** 连接状态。 */
export const CONNECTION_STATES = ['idle', 'connecting', 'ready', 'reconnecting', 'failed', 'closed']

/**
 * 一个 REA 连接。
 *
 * 用法：
 *   const rea = new ReaBridge({ launcher, logger })
 *   await rea.start()            // 建连 + 拉工具目录
 *   await rea.call('open_binary', { path })
 *   await rea.stop()
 */
export class ReaBridge {
  /**
   * @param {object} options
   * @param {{command:string,args:string[],env:Record<string,string>}} options.launcher
   * @param {(level:string, msg:string, ...rest:any[]) => void} [options.logger]
   * @param {number} [options.toolCallTimeoutMs] 单次 callTool 超时，默认 450s（Ghidra 分析慢）
   * @param {number} [options.maxReconnect] 连续重连上限，默认 5；0 = 不自动重连
   * @param {string} [options.cwd] 子进程工作目录
   */
  constructor(options) {
    this.launcher = options.launcher
    this.logger = options.logger ?? (() => {})
    this.toolCallTimeoutMs = options.toolCallTimeoutMs ?? 450_000
    this.maxReconnect = options.maxReconnect ?? 5
    this.cwd = options.cwd

    this.state = 'idle'
    this.client = null
    this.transport = null
    /** @type {Map<string, {raw:any, schema:any, dropped:string[], category:string, summary:string}>} */
    this.catalog = new Map()
    this.serverInfo = null
    this.startedAt = null
    this.lastError = null
    this.reconnectAttempts = 0
    this._stopping = false
    this._startPromise = null
    this._reconnectTimer = null
  }

  /** 建连并把工具目录拉下来。重复调用返回同一个 promise。 */
  async start() {
    if (this.state === 'ready') return this
    if (this._startPromise) return this._startPromise
    this._startPromise = this.#connect().finally(() => { this._startPromise = null })
    return this._startPromise
  }

  async #connect() {
    this.state = this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting'
    const t0 = Date.now()
    try {
      const { Client, StdioClientTransport } = await loadMcpClient()

      // 宿主里那份 SDK 自带 shim；env 必须显式给全（子进程不继承 —— 显式合并更可控）
      const transport = new StdioClientTransport({
        command: this.launcher.command,
        args: this.launcher.args,
        env: { ...process.env, ...this.launcher.env },
        ...(this.cwd ? { cwd: this.cwd } : {}),
        stderr: 'pipe',
      })

      const client = new Client(
        { name: 'ys-pojia-rea-bridge', version: '1.0.0' },
        { capabilities: {} },
      )

      // 子进程 stderr 只在本插件 verbose 时转发，避免淹没日志
      transport.stderr?.on?.('data', (chunk) => {
        const line = String(chunk ?? '').trim()
        if (line) this.logger('debug', `[rea stderr] ${line.slice(0, 400)}`)
      })

      client.onerror = (err) => {
        this.lastError = err?.message ?? String(err)
        this.logger('warn', `[rea] client error: ${this.lastError}`)
      }
      client.onclose = () => {
        if (this._stopping) return
        this.state = 'closed'
        this.logger('warn', '[rea] connection closed')
        this.#scheduleReconnect()
      }

      await client.connect(transport)

      this.client = client
      this.transport = transport
      this.serverInfo = typeof client.getServerVersion === 'function' ? client.getServerVersion() : null
      this.startedAt = new Date().toISOString()

      await this.#refreshCatalog()

      this.state = 'ready'
      this.reconnectAttempts = 0
      this.lastError = null
      this.logger('info', `[rea] ready in ${Date.now() - t0}ms, ${this.catalog.size} tools`)
      return this
    } catch (error) {
      this.lastError = error?.message ?? String(error)
      this.state = 'failed'
      this.logger('error', `[rea] connect failed: ${this.lastError}`)
      this.#scheduleReconnect()
      throw error
    }
  }

  /** 拉一次完整工具目录（含 schema 降级）。 */
  async #refreshCatalog() {
    const listed = await this.client.listTools(undefined, { cacheMode: 'refresh' })
    const tools = listed?.tools ?? []
    const next = new Map()
    for (const tool of tools) {
      if (!tool || typeof tool.name !== 'string') continue
      const { schema, dropped } = sanitizeToolSchema(tool.inputSchema)
      next.set(tool.name, {
        raw: tool,
        schema,
        dropped,
        category: categorize(tool.name),
        summary: summarizeDescription(tool.description, 160),
      })
    }
    this.catalog = next
    return this.catalog
  }

  #scheduleReconnect() {
    if (this._stopping) return
    if (this.maxReconnect <= 0) {
      this.state = 'failed'
      return
    }
    if (this.reconnectAttempts >= this.maxReconnect) {
      this.state = 'failed'
      this.logger('error', `[rea] giving up after ${this.reconnectAttempts} reconnect attempts`)
      return
    }
    this.reconnectAttempts += 1
    const delay = Math.min(30_000, 500 * 2 ** (this.reconnectAttempts - 1))
    this.state = 'reconnecting'
    this.logger('info', `[rea] reconnect ${this.reconnectAttempts}/${this.maxReconnect} in ${delay}ms`)
    clearTimeout(this._reconnectTimer)
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null
      this.#connect().catch(() => { /* 已由 #connect 记录并再次排程 */ })
    }, delay)
    // 别让定时器吊住进程退出
    this._reconnectTimer.unref?.()
  }

  /** 确保可用，否则抛出带状态说明的错误。 */
  #assertReady() {
    if (this.state === 'ready' && this.client) return
    const detail = this.lastError ? ` (last error: ${this.lastError})` : ''
    throw new Error(`REA bridge is ${this.state}${detail}. Call rea_status, or rea_restart to reconnect.`)
  }

  /**
   * 调一个 REA 工具。
   *
   * @param {string} name REA 原始工具名（不带 mcp__ 前缀）
   * @param {object} args 参数
   * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
   * @returns {Promise<{ content: any[], structuredContent?: any, isError: boolean, text: string}>}
   */
  async call(name, args, options = {}) {
    this.#assertReady()
    const entry = this.catalog.get(name)
    if (!entry) {
      throw new Error(
        `REA has no tool named "${name}". Use rea_tools to search the ${this.catalog.size}-tool catalog.`,
      )
    }

    // 影子校验：降级时被删的约束在本地补一次，错误信息比 REA 侧更直接
    const problems = shadowValidate(entry.raw.inputSchema, args ?? {})
    if (problems.length) {
      throw new Error(`invalid arguments for ${name}: ${problems.join('; ')}`)
    }

    const signals = [options.signal].filter(Boolean)
    const signal = signals.length === 1
      ? signals[0]
      : (signals.length ? AbortSignal.any(signals) : undefined)

    const result = await this.client.callTool(
      { name, arguments: args ?? {} },
      {
        ...(signal ? { signal } : {}),
        timeout: options.timeoutMs ?? this.toolCallTimeoutMs,
        toolDefinition: entry.raw,
      },
    )

    const content = Array.isArray(result?.content) ? result.content : []
    const text = content
      .filter((b) => b && b.type === 'text')
      .map((b) => String(b.text ?? ''))
      .join('\n')

    return {
      content,
      structuredContent: result?.structuredContent,
      isError: result?.isError === true,
      text,
    }
  }

  /** 断开并清理。可重复调用。 */
  async stop() {
    this._stopping = true
    clearTimeout(this._reconnectTimer)
    this._reconnectTimer = null
    const client = this.client
    this.client = null
    this.transport = null
    this.state = 'closed'
    if (client) {
      try { await client.close() } catch (error) {
        this.logger('debug', `[rea] close error: ${error?.message ?? error}`)
      }
    }
    return this
  }

  /** 状态快照（给 rea_status 用）。 */
  snapshot() {
    const byCategory = {}
    for (const entry of this.catalog.values()) {
      byCategory[entry.category] = (byCategory[entry.category] ?? 0) + 1
    }
    return {
      state: this.state,
      toolCount: this.catalog.size,
      byCategory,
      server: this.serverInfo
        ? { name: this.serverInfo.name, version: this.serverInfo.version }
        : null,
      startedAt: this.startedAt,
      lastError: this.lastError,
      reconnectAttempts: this.reconnectAttempts,
      launcher: {
        command: this.launcher.command,
        args: this.launcher.args,
        envKeys: Object.keys(this.launcher.env ?? {}),
      },
    }
  }

  /** 按关键词搜工具目录。 */
  search(query, limit = 30) {
    const q = String(query ?? '').trim().toLowerCase()
    if (!q) return []
    const scored = []
    for (const [name, entry] of this.catalog) {
      const lower = name.toLowerCase()
      const desc = String(entry.raw.description ?? '').toLowerCase()
      let score = 0
      if (lower === q) score = 100
      else if (lower.startsWith(q)) score = 80
      else if (lower.includes(q)) score = 60
      else if (desc.includes(q)) score = 30
      else {
        // 按词元命中
        const tokens = q.split(/\s+/).filter(Boolean)
        if (tokens.length > 1 && tokens.every((t) => lower.includes(t) || desc.includes(t))) score = 20
      }
      if (score > 0) scored.push({ name, score, entry })
    }
    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    return scored.slice(0, limit).map(({ name, entry }) => ({
      name,
      category: entry.category,
      summary: entry.summary,
      params: Object.keys(entry.raw.inputSchema?.properties ?? {}),
      required: entry.raw.inputSchema?.required ?? [],
    }))
  }

  /** 按分类列出。 */
  listByCategory(category, limit = 200) {
    const out = []
    for (const [name, entry] of this.catalog) {
      if (category && entry.category !== category) continue
      out.push({ name, category: entry.category, summary: entry.summary })
      if (out.length >= limit) break
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }
}

export { sanitizeToolSchema, shadowValidate, summarizeDescription, categorize, forceHostNodeModules, resolveLauncher }
