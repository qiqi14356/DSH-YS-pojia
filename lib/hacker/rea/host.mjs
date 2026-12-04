/**
 * 宿主模块解析 + REA 落点发现（零依赖）
 *
 * ys-pojia 打包后目录里 **没有 node_modules**，所以任何 `@deepseek-ai/*`
 * 或 `@modelcontextprotocol/*` 都不能静态 import —— 必须按宿主（dsh 安装目录）
 * 反查。同 `lib/hacker/tools.js:58-100 loadDefineTool()` 的思路，但更严：
 * 找到 dsh 根之后按固定子路径取文件，不做 node 的包解析（避免 profiles 里的
 * 空壳 package.json 抢先命中）。
 *
 * 另外负责从已装的 `dsh-mcp-rea` bundle 里读回 REA 的启动参数（command/args/env），
 * 这样用户升级 bundle 里的路径后桥接自动跟随，不用两处维护。
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 用户 dsh 数据目录。 */
export function userDshHome() {
  if (process.env.DSH_HOME) return process.env.DSH_HOME
  if (process.env.DSH_DATA_DIR) return process.env.DSH_DATA_DIR
  return join(homedir(), '.dsh')
}

/** 在一组候选 package.json 里找出 @deepseek-ai/dsh 安装根（返回 app/dsh 那一层）。 */
function dshRootCandidates() {
  const out = []
  const push = (p) => { if (p) out.push(p) }

  // 1) 从当前进程可执行文件/入口反推（Electron / node 两种）
  const argv1 = process.argv?.[1]
  if (argv1) {
    let dir = dirname(argv1)
    for (let i = 0; i < 8; i++) {
      push(join(dir, 'node_modules', '@deepseek-ai', 'dsh'))
      push(join(dir, 'app', 'node_modules', '@deepseek-ai', 'dsh'))
      push(join(dir, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
      const next = dirname(dir)
      if (next === dir) break
      dir = next
    }
  }
  if (process.execPath) {
    let dir = dirname(process.execPath)
    for (let i = 0; i < 6; i++) {
      push(join(dir, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
      push(join(dir, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
      push(join(dir, 'node_modules', '@deepseek-ai', 'dsh'))
      const next = dirname(dir)
      if (next === dir) break
      dir = next
    }
  }
  if (process.resourcesPath) {
    push(join(process.resourcesPath, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    push(join(process.resourcesPath, 'app.asar.unpacked', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }

  // 2) 用户 home 下的全局安装
  const home = userDshHome()
  for (const p of ['web', 'desktop', 'default']) {
    push(join(home, 'profiles', p, 'node_modules', '@deepseek-ai', 'dsh'))
  }
  push(join(home, 'node_modules', '@deepseek-ai', 'dsh'))

  // 3) 动态安装目录探测（优先环境变量与 LOCALAPPDATA，保留常见默认兜底）
  if (process.env.DSH_INSTALL_DIR) {
    push(join(process.env.DSH_INSTALL_DIR, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    push(join(process.env.DSH_INSTALL_DIR, 'node_modules', '@deepseek-ai', 'dsh'))
  }
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  push(join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  if (process.env.ProgramFiles) {
    push(join(process.env.ProgramFiles, 'DeepSeek Harness', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }

  return out
}

let cachedRoot = null
let cachedRootError = null

/**
 * 返回 dsh 的 `node_modules` 所在目录（即 .../app/dsh/node_modules）。
 * @returns {string}
 */
export function hostNodeModules() {
  if (cachedRoot) return cachedRoot
  if (cachedRootError) throw cachedRootError
  for (const cand of dshRootCandidates()) {
    try {
      if (!existsSync(cand) || !existsSync(join(cand, 'package.json'))) continue
      const real = realpathSync(cand)
      const nm = dirname(real) // .../@deepseek-ai/dsh → .../@deepseek-ai → ...
      // real = <root>/node_modules/@deepseek-ai/dsh
      const modules = dirname(dirname(real))
      if (existsSync(join(modules, '@modelcontextprotocol', 'client')) || existsSync(join(modules, '@deepseek-ai', 'dsh-tools'))) {
        cachedRoot = modules
        return cachedRoot
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') console.warn(`[ys-pojia/rea] host probe failed (${cand}):`, err?.message || err)
    }
  }
  cachedRootError = new Error(
    'ys-pojia/rea: cannot locate the DeepSeek Harness node_modules tree. '
    + 'Set ys-pojia config `rea.hostModules` to the absolute path of the host\'s node_modules directory.',
  )
  throw cachedRootError
}

/** 手动指定宿主 node_modules（配置项 rea.hostModules 用）。 */
export function forceHostNodeModules(dir) {
  if (!dir) return
  const p = resolve(String(dir))
  if (existsSync(p)) {
    cachedRoot = p
    cachedRootError = null
  }
}

/** 解析出一个宿主包的内置 ESM 入口 URL。 */
function hostModuleUrl(pkg, relative) {
  const base = join(hostNodeModules(), ...pkg.split('/'))
  const target = join(base, ...relative.split('/'))
  if (!existsSync(target)) {
    throw new Error(`ys-pojia/rea: host module file not found: ${target}`)
  }
  return pathToFileURL(target).href
}

/**
 * 动态加载 MCP 客户端 SDK（宿主里那份）。
 * @returns {Promise<{ Client: any, StdioClientTransport: any }>}
 */
export async function loadMcpClient() {
  const { Client } = await import(hostModuleUrl('@modelcontextprotocol/client', 'dist/index.mjs'))
  const { StdioClientTransport } = await import(hostModuleUrl('@modelcontextprotocol/client', 'dist/stdio.mjs'))
  return { Client, StdioClientTransport }
}

/**
 * 动态加载 dsh-tools 的 schema 断言（自检用；不在关键路径）。
 * @returns {Promise<{ assertSupportedJsonSchema: (s: unknown) => void }>}
 */
export async function loadSchemaGuard() {
  try {
    return await import(hostModuleUrl('@deepseek-ai/dsh-tools', 'lib/types/json-schema.js'))
  } catch {
    return { assertSupportedJsonSchema: () => {} }
  }
}

// ─────────────────────────────────────────────────────────────
// 从 dsh-mcp-rea bundle 读回 REA 启动参数
// ─────────────────────────────────────────────────────────────

/** bundle 里 cordis.patch.yml 的候选位置。 */
export function reaBundleCandidates() {
  const home = userDshHome()
  return [
    join(home, 'local-plugins', 'dsh-mcp-rea', 'cordis.patch.yml'),
    join(home, 'local-plugins', 'dsh-mcp-rea', 'cordis.yml'),
    join(home, 'plugins', 'dsh-mcp-rea', 'cordis.patch.yml'),
  ]
}

/**
 * 极简块式 YAML 读取 —— 只覆盖 cordis.patch.yml 用到的形状：
 * `- key: value`、嵌套 mapping、`- scalar` 列表、`env:` 二级 mapping。
 * 不支持锚点/多文档/flow 集合。解析失败返回 null（调用方回退默认值）。
 *
 * @param {string} text
 * @returns {any[] | null}
 */
export function parseBundlePatch(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const root = []
  const stack = [{ indent: -1, container: root }]

  const clean = (s) => {
    let v = s.trim()
    if (!v) return null
    // 去注释（引号外的 #）
    let inS = false, inD = false, cut = -1
    for (let i = 0; i < v.length; i++) {
      const c = v[i]
      if (c === "'" && !inD) inS = !inS
      else if (c === '"' && !inS) inD = !inD
      else if (c === '#' && !inS && !inD && (i === 0 || /\s/.test(v[i - 1]))) { cut = i; break }
    }
    if (cut >= 0) v = v.slice(0, cut).trim()
    if (!v) return null
    // 去引号
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) {
      return v.slice(1, -1)
    }
    // !!js 标签：留着原文，调用方不解释
    if (v.startsWith('!!')) return v
    if (v === 'true') return true
    if (v === 'false') return false
    if (v === 'null' || v === '~') return null
    if (/^-?\d+$/.test(v)) return Number(v)
    return v
  }

  for (const raw of lines) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue
    const indent = raw.length - raw.replace(/^\s+/, '').length
    const body = raw.trim()

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1]

    if (body.startsWith('- ')) {
      const rest = body.slice(2).trim()
      const item = {}
      if (Array.isArray(parent.container)) {
        const idx = parent.container.length
        parent.container.push(item)
        // 允许 `- key: v` 后接更深缩进的同 item 字段
        const kv = rest.match(/^([A-Za-z_][\w.-]*)\s*:\s*(.*)$/)
        if (kv) {
          const val = clean(kv[2])
          if (val === null && kv[2].trim() === '') {
            item[kv[1]] = {}
            stack.push({ indent, container: item[kv[1]], key: kv[1], parent: item })
          } else {
            item[kv[1]] = val
            stack.push({ indent, container: item, key: null, parent: parent.container })
          }
        } else if (rest) {
          parent.container[idx] = clean(rest)
          stack.push({ indent, container: parent.container, key: null, parent })
        }
      }
      continue
    }

    const kv = body.match(/^([A-Za-z_][\w.-]*)\s*:\s*(.*)$/)
    if (!kv) continue
    const [, key, restRaw] = kv
    const container = parent.container
    if (Array.isArray(container)) continue
    const val = clean(restRaw)
    if (val === null && restRaw.trim() === '') {
      // 下一层：看后续是 list 还是 map，先按 map 建，遇到 `- ` 时改成数组
      container[key] = {}
      stack.push({ indent, container: container[key], key, parent: container })
    } else {
      container[key] = val
    }
  }

  // 后处理：把 `- ` 列表占位改成真正的数组
  fixArrays(root)
  return root
}

function fixArrays(node) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach(fixArrays); return }
  for (const [k, v] of Object.entries(node)) {
    // 空 object 且原文是列表的，无法事后判断；保持 object。
    if (v && typeof v === 'object') fixArrays(v)
  }
}

/**
 * 按缩进切出一个 YAML block 的正文行（不含 key 那一行）。
 *
 * 不能用「下一行必须立刻匹配」的正则：bundle 里 args / env 内部常夹注释行
 * （`# --- Ghidra 引擎（必需） ---`），一旦夹注释，整块就匹配失败、静默返回空。
 * 这里改成走行：跳过空行与注释，遇到缩进回退或同级 key 就结束。
 *
 * @param {string[]} lines 全文按行切好
 * @param {number} keyIndex `env:` / `args:` 所在行的下标
 * @returns {string[]} 块内正文行（保留原始缩进）
 */
function readIndentBlock(lines, keyIndex) {
  const keyLine = lines[keyIndex]
  const keyIndent = keyLine.length - keyLine.trimStart().length
  const body = []
  for (let i = keyIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) continue
    const indent = line.length - line.trimStart().length
    // 缩进不深于 key → 块结束（同级或更浅的兄弟键）
    if (indent <= keyIndent) break
    if (trimmed.startsWith('#')) continue
    body.push(line)
  }
  return body
}

/** 找到第一个匹配 `key:` 的行下标（键必须是该行唯一的键，不是 `key: value` 里的子串）。 */
function findKeyLine(lines, key, fromIndex = 0) {
  for (let i = fromIndex; i < lines.length; i += 1) {
    const m = lines[i].match(/^(\s*)([A-Za-z_][\w-]*)\s*:(.*)$/)
    if (!m) continue
    if (m[2] === key) return i
  }
  return -1
}

/**
 * 从上一条 insert 里抽出 REA 的 launcher 配置。
 * @returns {{command:string,args:string[],env:Record<string,string>,source:string} | null}
 */
export function readReaBundleConfig() {
  for (const path of reaBundleCandidates()) {
    let text
    try {
      if (!existsSync(path)) continue
      text = readFileSync(path, 'utf8')
    } catch { continue }

    const lines = text.split(/\r?\n/)

    const commandIndex = findKeyLine(lines, 'command')
    if (commandIndex === -1) continue
    const command = stripScalar(lines[commandIndex].replace(/^\s*command\s*:/, ''))
    if (!command) continue

    // args：块内每个 `- x` 一项
    const args = []
    const argsIndex = findKeyLine(lines, 'args')
    if (argsIndex !== -1) {
      for (const line of readIndentBlock(lines, argsIndex)) {
        const m = line.match(/^\s*-\s*(.+)$/)
        if (m) {
          const value = stripScalar(m[1])
          if (value) args.push(value)
        }
      }
    }

    // env：块内每个 `KEY: value`
    const env = {}
    const envIndex = findKeyLine(lines, 'env')
    if (envIndex !== -1) {
      for (const line of readIndentBlock(lines, envIndex)) {
        if (/^\s*-/.test(line)) continue
        const m = line.match(/^\s*([A-Za-z_][\w]*)\s*:\s*(.*)$/)
        if (!m) continue
        const value = stripScalar(m[2])
        // 空值不写进 env —— 否则会把 undefined 传给 spawn
        if (value) env[m[1]] = value
      }
    }

    if (!args.length) continue
    return { command, args, env, source: path }
  }
  return null
}

function stripScalar(raw) {
  let v = String(raw ?? '').trim()
  // 行尾注释
  const cut = v.search(/\s#/)
  if (cut > 0) v = v.slice(0, cut).trim()
  if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) {
    v = v.slice(1, -1)
  }
  return v
}

/**
 * 合并出最终 launcher：显式配置 > bundle 文件 > 环境变量 > 报错。
 * @param {Record<string, any>} config ys-pojia 的 rea 配置段
 */
export function resolveLauncher(config = {}) {
  const bundled = readReaBundleConfig()
  const command = config.command
    || process.env.REA_MCP_COMMAND
    || bundled?.command
    || null
  const args = Array.isArray(config.args) && config.args.length
    ? config.args.map(String)
    : (bundled?.args?.length ? bundled.args : null)
  // 默认引擎：ghidra 与 ida 同时可用时 auto 会判 ambiguous 直接失败，
  // 必须显式钉一个。优先级：默认值 < bundle < 环境变量 < 显式配置。
  const env = {
    REA_ANALYSIS_PROVIDER: 'ghidra',
    ...(bundled?.env ?? {}),
    ...(process.env.REA_ANALYSIS_PROVIDER
      ? { REA_ANALYSIS_PROVIDER: process.env.REA_ANALYSIS_PROVIDER }
      : {}),
    ...(config.env && typeof config.env === 'object' ? config.env : {}),
  }
  if (!command || !args || !args.length) {
    throw new Error(
      'ys-pojia/rea: no REA launcher resolved. Install the dsh-mcp-rea bundle, '
      + 'or set ys-pojia config `rea.command` + `rea.args`.',
    )
  }
  return { command, args, env, source: bundled?.source ?? 'config' }
}
