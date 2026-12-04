/**
 * 桥接自检：不经过 dsh，直接拉起 REA、拉目录、真实调用两个工具。
 * 跑通 = bridge.mjs + host.mjs + schema.mjs 三层可用。
 *
 * 用法：node lib/hacker/rea/selftest.mjs
 */
import { ReaBridge } from './bridge.mjs'
import { resolveLauncher, hostNodeModules } from './host.mjs'

const log = (level, msg) => console.log(`[${level}] ${msg}`)

console.log('hostNodeModules =', hostNodeModules())
const launcher = resolveLauncher({
  // 测试时绕开 bundle 文件，直接给一份，确认两条路径都通
  command: 'C:\\Program Files\\nodejs\\node.exe',
  args: ['E:\\dsh-workspace\\tools\\node-v22.23.5-win-x64\\node_modules\\rea-agents\\scripts\\rea.mjs', 'mcp'],
  env: {
    JAVA_HOME: 'C:\\pentest\\jdk\\jdk-25.0.5+8',
    GHIDRA_INSTALL_DIR: 'C:\\pentest\\tools\\ghidra',
    REA_JADX_MCP_JAR: 'C:\\pentest\\tools\\jars\\jadx-headless-mcp-0.7.1-all.jar',
    REA_APKTOOL_COMMAND: 'C:\\pentest\\bin\\apktool-rea.bat',
    REA_WABT_BIN_DIRECTORY: 'C:\\pentest\\tools\\wabt\\wabt-1.0.42\\bin',
    REA_TSHARK_COMMAND: 'C:\\Program Files\\Wireshark\\tshark.exe',
    REA_CAPINFOS_COMMAND: 'C:\\Program Files\\Wireshark\\capinfos.exe',
    REA_IDA_MCP_CONFIG: 'C:\\Users\\Administrator\\.dsh\\rea-ida-mcp.json',
  },
})
console.log('launcher =', launcher.command, launcher.args.join(' '), '| source:', launcher.source)

const rea = new ReaBridge({ launcher, logger: log, maxReconnect: 0 })
const t0 = Date.now()
await rea.start()
console.log('start ms =', Date.now() - t0)
console.log('snapshot =', JSON.stringify(rea.snapshot(), null, 2))

// 真实调用 1：binary_session（无参，纯读）
const s1 = await rea.call('binary_session', {})
console.log('\n[binary_session] isError=', s1.isError, 'textLen=', s1.text.length)
console.log(s1.text.slice(0, 400))

// 真实调用 2：search_guidance（两个字符串参数）
const s2 = await rea.call('search_guidance', { query: 'unpack' })
console.log('\n[search_guidance] isError=', s2.isError, 'textLen=', s2.text.length)
console.log(s2.text.slice(0, 300))

// 影子校验：空字符串应被本地拦下
try {
  await rea.call('address_name', { address: '' })
  console.log('\n[shadow] FAIL: empty address was accepted')
} catch (e) {
  console.log('\n[shadow] ok:', e.message)
}

// 不存在的工具应被本地拦下
try {
  await rea.call('no_such_tool_xyz', {})
  console.log('[unknown] FAIL')
} catch (e) {
  console.log('[unknown] ok:', e.message.slice(0, 120))
}

// 目录检索
console.log('\n[search "pseudo"]', JSON.stringify(rea.search('pseudo', 3), null, 2))
console.log('\n[listByCategory inventory]', rea.listByCategory('inventory', 5))

await rea.stop()
console.log('\nstopped, state =', rea.state)
process.exit(0)
