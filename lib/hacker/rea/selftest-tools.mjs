/**
 * 集成自检：用假 ctx 跑 rea-tools.js 的 apply()，验证
 *   ① 派发器 4 个全部注册成功
 *   ② hybrid 模式下热工具全部注册成功
 *   ③ 真调 rea_status / rea_tools / rea_call，拿到真数据
 *   ④ 参数原样透传（minLength / pattern 不被降级），非法参数由 REA 侧拒绝
 *   ⑤ dispose 把工具撤干净、连接关掉
 *
 * 用法：node lib/hacker/rea/selftest-tools.mjs
 */
import { apply, name, inject } from '../rea-tools.js'

console.log('module name =', name, '| inject =', JSON.stringify(inject))

const registry = new Map()
const disposers = []
let effectCleanup = null

const ctx = {
  logger: {
    debug: (m) => {},
    info: (m) => console.log('[info]', m),
    warn: (m) => console.log('[warn]', m),
    error: (m) => console.log('[error]', m),
  },
  tools: {
    register(definition) {
      if (registry.has(definition.name)) {
        throw new Error(`tool "${definition.name}" is already registered`)
      }
      // 复刻 ToolsService.register() 的真实校验：output 必须带 render
      if (!definition.output || typeof definition.output.render !== 'function') {
        throw new Error(`tool "${definition.name}" must declare output { schema, render }`)
      }
      registry.set(definition.name, definition)
      const dispose = () => registry.delete(definition.name)
      disposers.push(dispose)
      return dispose
    },
  },
  effect(fn) {
    effectCleanup = fn()
  },
}

const t0 = Date.now()
apply(ctx, { mode: 'hybrid' })
console.log(`apply() returned in ${Date.now() - t0}ms, sync-registered = ${registry.size}`)

// 等 autoStart 落定
await new Promise((r) => setTimeout(r, 2500))
console.log(`after autostart: ${registry.size} tools registered`)

const names = [...registry.keys()].sort()
console.log('\ndispatchers =', names.filter((n) => /^rea_(status|tools|call|restart)$/.test(n)))
console.log('proxied count =', names.filter((n) => n.startsWith('rea_') && !/^rea_(status|tools|call|restart)$/.test(n)).length)
console.log('proxied sample =', names.filter((n) => n.startsWith('rea_')).slice(0, 12))

// ── ① rea_status ────────────────────────────────────────────────
const status = registry.get('rea_status')
const statusOut = await status.execute({ verbose: true }, {})
console.log('\n[rea_status] isError=', statusOut.isError)
const snap = JSON.parse(statusOut.text)
console.log('  state =', snap.state, '| toolCount =', snap.toolCount, '| server =', snap.server?.name, snap.server?.version)
console.log('  byCategory =', JSON.stringify(snap.byCategory))

// ── ② rea_tools 搜索 ────────────────────────────────────────────
const tools = registry.get('rea_tools')
const search = JSON.parse((await tools.execute({ query: 'pseudo', limit: 2 }, {})).text)
console.log('\n[rea_tools query=pseudo]', JSON.stringify(search.tools.map((t) => t.name)))

const byCat = JSON.parse((await tools.execute({ category: 'open', limit: 3 }, {})).text)
console.log('[rea_tools category=open]', JSON.stringify(byCat.tools.map((t) => t.name)), 'total=', byCat.total)

// ── ③ 参数 schema 是否原样保留 ───────────────────────────────────
const proxied = [...registry.values()].find((d) => d.name === 'rea_set_address_name')
if (proxied) {
  console.log('\n[params passthrough] set_address_name.parameters =', JSON.stringify(proxied.parameters))
}

// ── ④ 真调一个代理工具（热工具里最无害的一个：binary_overview）──────────
const overviewTool = registry.get('rea_binary_overview')
const session = await overviewTool.execute({}, {})
console.log('\n[rea_binary_overview] isError=', session.isError, '| chars=', session.text.length)
console.log('  head =', session.text.slice(0, 120).replace(/\n/g, ' '))

// ④b binary_session 不在热工具里，应通过 rea_call 走到
const viaDispatch = await registry.get('rea_call').execute({ tool: 'binary_session' }, {})
console.log('[rea_call binary_session] isError=', viaDispatch.isError, '| chars=', viaDispatch.text.length)

// ── ⑤ rea_call 派发到未注册的工具 ────────────────────────────────
const call = registry.get('rea_call')
const dispatched = await call.execute({ tool: 'list_documents' }, {})
console.log('\n[rea_call list_documents] isError=', dispatched.isError, '| chars=', dispatched.text.length)
console.log('  head =', dispatched.text.slice(0, 160).replace(/\n/g, ' '))

// ── ⑥ 不存在的工具被拦 ──────────────────────────────────────────
try {
  await call.execute({ tool: 'definitely_not_a_rea_tool' }, {})
  console.log('\n[unknown tool] FAIL: accepted')
} catch (e) {
  console.log('\n[unknown tool] ok:', e.message.slice(0, 110))
}

// ── ⑦ 缺必填参数被拦 ────────────────────────────────────────────
// 注意：address_name 在 REA 侧没有 required（document/address 都是可选），
// 拿它测必填会得到假阴性。用 inspect_address_context，它真要求 address。
try {
  await call.execute({ tool: 'inspect_address_context', arguments: {} }, {})
  console.log('[missing required] FAIL: accepted')
} catch (e) {
  console.log('[missing required] ok:', e.message.slice(0, 130))
}

// ── ⑦b 无 required 的工具不应被误拦 ──────────────────────────────
const noRequired = await call.execute({ tool: 'address_name', arguments: {} }, {})
console.log('[no-required tool] isError=', noRequired.isError, '(REA 侧报 target_unavailable 属预期，说明请求真的发过去了)')

// ── ⑧ dispose ───────────────────────────────────────────────────
const beforeDispose = registry.size
effectCleanup?.()
await new Promise((r) => setTimeout(r, 600))
console.log(`\n[dispose] registry ${beforeDispose} -> ${registry.size}`)

process.exit(registry.size === 0 ? 0 : 1)
