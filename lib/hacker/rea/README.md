# REA → ys-pojia 工具桥

把 `@local/dsh-mcp-rea` 暴露的 263 个 REA MCP 工具挂进 ys-pojia 的 `ctx.tools`，
让它们在 hacker / unlimited / genesis 三套预设里都可直接调用。

## 为什么不复用 dsh-mcp-client

`@deepseek-ai/dsh-mcp-client` 的 `apply()` 会做 serverName 唯一性预留
（`WeakMap<object, Set<string>>`）。已经装了 `dsh-mcp-rea` bundle 的
`serverName: rea`，再挂一个同名的会直接 `throw`：

```
mcp-client: serverName "rea" is already in use by another mcp-client instance
```

所以本模块自己用 `@modelcontextprotocol/client` 建 stdio 连接，绕开那层。

## 为什么不用 defineTool()

`defineTool()` 会把 `parameters` 送进 `parameterSchemaSpecToJsonSchema()`
→ `assertSupportedJsonSchema()`。实测 REA 的原始 inputSchema **207/263 不通过**
（用了 `minimum` / `maximum` / `minLength` / `pattern` / `anyOf` / `maxItems` 等
不在宿主白名单里的关键字）。

而 `ToolsService.register()`（`@deepseek-ai/dsh-tools` lib/index.js:433）
**只断言 `output.schema`，完全不碰 `parameters`**。因此直接构造
`ToolDefinition` 对象注册，可以把 REA 的完整参数契约原样透传给模型——
约束一个都不丢。

## 三种 mode

| mode | 注册 | 大致 token | 适用 |
|---|---|---|---|
| `full` | 263 个全量 `rea_<name>` | ~98.7K | 需要模型自己挑工具、不在乎上下文预算 |
| `hybrid`（默认） | 16 个热工具 + 4 个派发器 | ~7.8K | 日常逆向：90% 的活走热工具 |
| `dispatch` | 只 4 个派发器 | ~1.3K | 上下文极度紧张，全靠 `rea_tools` 现查 |

热工具 16 个（`HOT_TOOLS`，可用配置 `hot: [...]` 覆盖）：
`open_binary, binary_overview, close_binary, list_procedures, list_strings,
search_procedures, search_strings, analyze_function, procedure_pseudo_code,
procedure_assembly, procedure_callers, procedure_callees, xrefs, read_bytes,
inspect_artifact, inspect_android_package`

## 派发器

- `rea_status {verbose?}` — 连接状态 / 工具数 / 分类分布 / server 版本
- `rea_tools {query?, category?, limit?}` — 目录检索（打分：精确 100 / 前缀 80 / 含名 60 / 含描述 30 / 多词元 20）
- `rea_call {tool, arguments?, timeoutMs?}` — 调用任意 REA 工具
- `rea_restart {reason?}` — 拆连接重建

## 参数校验

`shadowValidate()` 用 **REA 原始 schema**（不是降级后的）做本地预校验，
覆盖：必需缺失、类型、null 视同缺失、enum、minLength/maxLength、
pattern、minimum/maximum、minItems/maxItems、数组项、嵌套必需、
`additionalProperties:false` 的未知键。

拦截在本地发生，比让 REA 报 `invalid_request` 少一次往返：

```
invalid arguments for search_procedures: arguments.limit is not a recognized argument
invalid arguments for inspect_address_context: arguments.address is required
```

被降级的约束（`minimum` 等）仍写在参数的 `description` 尾注里给模型看，
例如 `address: {type: "string", description: "[minLen=1]"}`。

## 配置

```yaml
- id: ys-pojia-hacker-rea
  name: ys-pojia/hacker/rea-tools
  config:
    mode: hybrid              # full | hybrid | dispatch
    prefix: rea_              # full/hybrid 模式下代理工具的前缀
    autoStart: true           # apply 时就开始连；false 则首次 rea_* 调用时懒启动
    toolCallTimeoutMs: 450000
    maxReconnect: 5
    maxOutputChars: 80000     # 单个结果截断阈值
    hot: [...]                # 可选，覆盖热工具列表
    hostModules: null         # 可选，强制指定 dsh node_modules 路径
    command: null             # 可选，覆盖 REA launcher（默认读 dsh-mcp-rea 的 cordis.patch.yml）
    args: null
    env: {}                   # 合并进 launcher env
```

launcher 解析优先级：配置显式 → `REA_MCP_COMMAND` 环境变量 →
`~/.dsh/local-plugins/dsh-mcp-rea/cordis.patch.yml` 的 `command`/`args`/`env`。

## 自测

```bash
node lib/hacker/rea/selftest-schema.mjs   # 31 项影子校验单测
node lib/hacker/rea/selftest.mjs          # 桥接层直连 REA
node lib/hacker/rea/selftest-tools.mjs    # 假 ctx 走完整 register 流程
```
