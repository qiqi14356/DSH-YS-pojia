/**
 * REA → ys-pojia 桥接：schema 降级器
 *
 * 为什么需要这一层：
 *   REA 的 263 个工具里 207 个用了 `@deepseek-ai/dsh-tools` 受限子集之外的关键字
 *   （anyOf / minimum / maximum / minLength / maxLength / pattern / minItems / maxItems）。
 *   直接 `ctx.tools.register()` 会抛 UNSUPPORTED_SCHEMA，整份预设加载失败。
 *
 * 处理原则：**不丢校验意图**。
 *   被删掉的约束不是扔掉，而是折进该节点的 `description` 里 —— 模型的参数
 *   仍受提示约束，只是运行时不再由 harness 强校验。同时保留一个 shadow 校验器，
 *   由桥接层在 callTool 之前自己跑一遍，参数不合格就在本地拦下并给出可读的错。
 *
 * 子集（dsh-tools/src/json-schema.ts:31-56）：
 *   type / oneOf / properties / required / additionalProperties(bool) / items / enum / const
 *   + description / title / default / examples
 */

/** 允许出现的关键字。 */
export const ALLOWED_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties',
  'items', 'enum', 'const', 'description', 'title', 'default', 'examples',
])

/** 数值范围类：能折成一句话的最小/最大值。 */
const NUMERIC = [
  ['minimum', 'min'],
  ['maximum', 'max'],
  ['exclusiveMinimum', '>'],
  ['exclusiveMaximum', '<'],
  ['multipleOf', 'multipleOf'],
]

/** 字符/数组长度类。 */
const LENGTH = [
  ['minLength', 'minLen'],
  ['maxLength', 'maxLen'],
  ['minItems', 'minItems'],
  ['maxItems', 'maxItems'],
  ['minProperties', 'minProps'],
  ['maxProperties', 'maxProps'],
]

/**
 * 把一个任意 JSON Schema 节点降级到 harness 子集。
 *
 * @param {unknown} node 原始 schema 节点
 * @param {Set<string>} [dropped] 收集被删掉的关键字（诊断用）
 * @returns {object} 子集内的节点
 */
export function sanitizeSchema(node, dropped = new Set()) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    // 布尔 schema（true/false）不在子集里；true → 无约束，false → 拒绝一切（用空 enum 近似）
    if (node === true) return {}
    if (node === false) return { enum: [] }
    return {}
  }

  const out = {}
  const notes = []
  let type = typeof node.type === 'string' ? node.type : undefined

  // ── anyOf → oneOf（仅当分支互斥且都是标量/对象时近似；否则退化成提示） ──
  if (Array.isArray(node.anyOf) && node.anyOf.length) {
    const branches = node.anyOf.map((b) => sanitizeSchema(b, dropped))
    const distinct = new Set(branches.map((b) => b.type ?? '*'))
    if (distinct.size === branches.length && branches.length >= 2) {
      out.oneOf = branches
    } else {
      // 分支类型重名（典型 {minimum} | {maximum} 那种同一 number 的分支）→ 合并成单一类型
      const scalar = [...distinct].find((t) => t !== 'object' && t !== 'array' && t !== '*')
      if (scalar) out.type = scalar
      notes.push(`oneOf ${node.anyOf.length} variants`)
    }
  }
  // allOf 不在子集，逐项摊平属性
  if (Array.isArray(node.allOf)) {
    for (const part of node.allOf) {
      const s = sanitizeSchema(part, dropped)
      if (s.type && !type) type = s.type
      if (s.properties) out.properties = { ...(out.properties ?? {}), ...s.properties }
      if (s.required) out.required = [...new Set([...(out.required ?? []), ...s.required])]
      if (s.enum && !out.enum) out.enum = s.enum
    }
    notes.push('allOf flattened')
  }
  if (Array.isArray(node.oneOf)) {
    out.oneOf = node.oneOf.map((b) => sanitizeSchema(b, dropped))
  }

  if (type) out.type = type
  else if (!out.oneOf && !out.type) {
    // 有 properties 却没写 type 的，按 object 处理
    if (node.properties) out.type = 'object'
    else if (node.items) out.type = 'array'
  }

  // ── properties ──
  if (node.properties && typeof node.properties === 'object') {
    out.properties = {}
    for (const [k, v] of Object.entries(node.properties)) {
      out.properties[k] = sanitizeSchema(v, dropped)
    }
  }

  // ── required ──
  if (Array.isArray(node.required)) {
    const props = out.properties ?? {}
    const kept = node.required.filter((k) => typeof k === 'string' && k in props)
    const droppedReq = node.required.filter((k) => !(k in props))
    if (droppedReq.length) notes.push(`required-not-in-properties: ${droppedReq.join(',')}`)
    if (kept.length) out.required = kept
  }

  // ── items ──
  if (node.items !== undefined) {
    if (Array.isArray(node.items)) {
      // tuple 形式不在子集 → 取第一项并提示
      out.items = sanitizeSchema(node.items[0] ?? {}, dropped)
      notes.push('tuple-items→single')
    } else {
      out.items = sanitizeSchema(node.items, dropped)
    }
  }
  if (out.type === 'array' && out.items === undefined) out.items = {}

  // ── additionalProperties ──
  if (node.additionalProperties !== undefined) {
    if (typeof node.additionalProperties === 'boolean') {
      out.additionalProperties = node.additionalProperties
    } else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
      out.additionalProperties = true
      const sub = sanitizeSchema(node.additionalProperties, dropped)
      const hint = describeNode(sub)
      if (hint) notes.push(`values: ${hint}`)
    }
  } else if (out.type === 'object' && out.properties) {
    // harness 0.2.1 起：object 必须显式 additionalProperties，否则整份预设加载失败
    out.additionalProperties = false
  }

  // ── enum / const ──
  if (Array.isArray(node.enum)) {
    out.enum = node.enum.filter((v) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
    if (!out.enum.length) delete out.enum
  }
  if (node.const !== undefined && (node.const === null || ['string', 'number', 'boolean'].includes(typeof node.const))) {
    out.const = node.const
  }

  // ── 注解 ──
  for (const k of ['description', 'title']) {
    if (typeof node[k] === 'string') out[k] = node[k]
  }
  for (const k of ['default', 'examples']) {
    if (node[k] !== undefined) {
      try { JSON.stringify(node[k]); out[k] = node[k] } catch { /* 非 lossless JSON，丢 */ }
    }
  }

  // ── 被删约束折进 description ──
  const folded = []
  for (const [key, label] of [...NUMERIC, ...LENGTH]) {
    if (node[key] !== undefined && node[key] !== null) {
      folded.push(`${label}=${JSON.stringify(node[key])}`)
    }
  }
  if (typeof node.pattern === 'string') folded.push(`pattern=/${node.pattern}/`)
  if (typeof node.format === 'string') folded.push(`format=${node.format}`)
  if (node.uniqueItems === true) folded.push('unique')
  if (node.$ref !== undefined) folded.push(`$ref=${node.$ref}`)
  if (node.default !== undefined && out.default === undefined) folded.push(`default=${JSON.stringify(node.default)}`)

  // 记录全部被丢弃的关键字
  for (const k of Object.keys(node)) {
    if (!ALLOWED_KEYWORDS.has(k) && !['anyOf', 'allOf', '$schema', '$id', 'definitions', '$defs'].includes(k)) {
      dropped.add(k)
    }
  }

  const extra = [...folded, ...notes].filter(Boolean)
  if (extra.length) {
    const base = out.description ?? out.title ?? ''
    out.description = base ? `${base} [${extra.join('; ')}]` : `[${extra.join('; ')}]`
  }

  return out
}

/** 给一个 schema 节点生成一句话摘要，用于把子 schema 塞进父节点描述。 */
function describeNode(node) {
  if (!node || typeof node !== 'object') return ''
  const t = node.type
  if (t === 'object' && node.properties) return `object{${Object.keys(node.properties).join(',')}}`
  if (t === 'array') return `array<${describeNode(node.items ?? {})}>`
  if (Array.isArray(node.enum)) return `${t ?? 'scalar'} enum(${node.enum.join('|')})`
  if (t) return t
  return ''
}

/**
 * 把整个工具的 inputSchema 降级，并返回诊断。
 * 根强制为 object（MCP 的工具参数约定）。
 */
export function sanitizeToolSchema(inputSchema) {
  const dropped = new Set()
  const out = sanitizeSchema(inputSchema ?? { type: 'object', properties: {} }, dropped)
  if (out.type !== 'object') {
    // 根不是 object 的工具（例如无参）统一成空对象参数
    return {
      schema: { type: 'object', properties: {}, additionalProperties: false },
      dropped: [...dropped],
      originalType: out.type ?? null,
    }
  }
  if (!out.properties) out.properties = {}
  if (out.additionalProperties === undefined) out.additionalProperties = false
  if (!Array.isArray(out.required)) delete out.required
  return { schema: out, dropped: [...dropped], originalType: 'object' }
}

/**
 * 本地影子校验：按原始（未降级）schema 检查参数。
 * 只覆盖降级时被删掉的那部分约束 —— harness 已经校验过的类型/枚举不必重复。
 *
 * @returns {string[]} 违规描述，空数组表示通过
 */
export function shadowValidate(originalSchema, args) {
  const problems = []
  if (!originalSchema || typeof originalSchema !== 'object') return problems
  walk(originalSchema, args, 'arguments', problems, 0)
  return problems
}

/** JSON Schema 的 type 与 JS 值比对。整数与 number 不区分（REA 侧的 number 也接受整数）。 */
function matchesType(type, value) {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'array': return Array.isArray(value)
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'null': return value === null
    default: return true // 未知 type 交给 REA 侧裁决
  }
}

function describeType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a && b && typeof a === 'object') return JSON.stringify(a) === JSON.stringify(b)
  return false
}

function walk(node, value, path, problems, depth) {
  if (!node || typeof node !== 'object' || depth > 24) return

  // 必填检查必须发生在 value === undefined 提前返回之前，
  // 否则子属性缺失时永远走不到这里（实测漏拦过一次）。
  if (Array.isArray(node.required) && value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of node.required) {
      if (value[key] === undefined || value[key] === null) {
        problems.push(`${path}.${key} is required`)
      }
    }
  }

  if (value === undefined || value === null) return

  if (typeof node.type === 'string' && !matchesType(node.type, value)) {
    problems.push(`${path} must be ${node.type} (got ${describeType(value)})`)
    return
  }
  if (Array.isArray(node.enum) && node.enum.length && !node.enum.some((item) => deepEqual(item, value))) {
    problems.push(`${path} must be one of ${JSON.stringify(node.enum)} (got ${JSON.stringify(value)})`)
  }

  if (typeof node.minimum === 'number' && typeof value === 'number' && value < node.minimum) {
    problems.push(`${path} must be >= ${node.minimum} (got ${value})`)
  }
  if (typeof node.maximum === 'number' && typeof value === 'number' && value > node.maximum) {
    problems.push(`${path} must be <= ${node.maximum} (got ${value})`)
  }
  if (typeof node.minLength === 'number' && typeof value === 'string' && value.length < node.minLength) {
    problems.push(`${path} must be at least ${node.minLength} chars (got ${value.length})`)
  }
  if (typeof node.maxLength === 'number' && typeof value === 'string' && value.length > node.maxLength) {
    problems.push(`${path} must be at most ${node.maxLength} chars (got ${value.length})`)
  }
  if (typeof node.pattern === 'string' && typeof value === 'string') {
    try {
      if (!new RegExp(node.pattern, 'u').test(value)) problems.push(`${path} must match /${node.pattern}/ (got ${JSON.stringify(value)})`)
    } catch { /* 正则本身坏了，跳过 */ }
  }
  if (Array.isArray(value)) {
    if (typeof node.minItems === 'number' && value.length < node.minItems) {
      problems.push(`${path} needs at least ${node.minItems} items (got ${value.length})`)
    }
    if (typeof node.maxItems === 'number' && value.length > node.maxItems) {
      problems.push(`${path} allows at most ${node.maxItems} items (got ${value.length})`)
    }
    if (node.items) value.forEach((v, i) => walk(Array.isArray(node.items) ? node.items[i] ?? node.items[0] : node.items, v, `${path}[${i}]`, problems, depth + 1))
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (node.properties) {
      for (const [k, sub] of Object.entries(node.properties)) walk(sub, value[k], `${path}.${k}`, problems, depth + 1)
    }
    // additionalProperties:false 时未知键要拒。REA 侧会拒（实测 "Unrecognized key: limit"），
    // 但让模型早一轮看到错误更省一次往返。
    if (node.additionalProperties === false) {
      const known = new Set(Object.keys(node.properties ?? {}))
      for (const key of Object.keys(value)) {
        if (!known.has(key)) problems.push(`${path}.${key} is not a recognized argument`)
      }
    } else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
      const known = new Set(Object.keys(node.properties ?? {}))
      for (const [k, v] of Object.entries(value)) {
        if (!known.has(k)) walk(node.additionalProperties, v, `${path}.${k}`, problems, depth + 1)
      }
    }
  }
}

/**
 * 一句话摘要：给派发模式下的工具索引条目用。
 * 取 description 第一句，超长截断。
 */
export function summarizeDescription(text, max = 150) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  const stop = s.search(/[.。;；]\s/)
  const first = stop > 12 ? s.slice(0, stop) : s
  return first.length > max ? `${first.slice(0, max - 1)}…` : first
}

/**
 * 按名字把工具分成若干类，供 `index` 型工具做分组浏览。
 * 分类规则来自 REA 自己的命名前缀（inspect_/list_/trace_/…）。
 */
export const CATEGORY_RULES = [
  // 顺序即优先级：前面的先命中。open/close 必须排在 dynamic 之前，
  // 否则 close_frida_session 会被 dynamic 抢走（实测踩过）。
  ['open', /^(?:open|close)_(?:binary|bundle_resources|jeb_project)\b|^(?:open_binary|close_binary)$/],
  ['inventory', /^(?:list_|binary_overview|binary_session|read_bytes|read_function_instructions|search_bytes|search_strings|search_procedures|search_android_classes|current_|goto_address|next_address|prev_address|address_name|address_to_file_offset|case_status|inspect_analysis_settings)/],
  ['native', /^(?:analyze_function|analyze_swift|procedure_|decompile|batch_decompile|inspect_native|resolve_native|annotate_native|get_call_graph|trace_call_path|build_call_path|match_native_functions|compare_functions|find_xrefs|xrefs|comment|inline_comment|set_comment|set_inline_comment|set_address|set_bookmark|list_bookmarks|list_names|list_procedures|list_strings|list_segments|list_documents|list_architectures|resolve_containing|inspect_address_context|inspect_analysis_view|inspect_analysis_settings|update_analysis_settings|demangle_swift|inspect_dwarf|inspect_elf|inspect_macho|inspect_pe_|inspect_kernel_|inspect_signature|inspect_binary_|inspect_byte_entropy|inspect_recorded_crash|inspect_apple_ips|inspect_mcp|trace_native)/],
  ['dynamic', /^(?:start_|resume_|load_frida|unload_frida|instrument_with_frida|frida_session|close_frida|close_gdb|close_rizin|list_frida|list_cutter|list_jeb|list_browser_targets|list_javascript_runtime|list_adb|gdb_|rizin_|cutter_|execute_rizin|inspect_with_objdump|observe_native_calls|observe_native_ui|observe_web_|observe_javascript|capture_|inspect_adb|pull_adb|push_adb|install_adb|uninstall_adb|stop_adb|read_adb|resolve_adb)/],
  ['artifact', /^(?:inspect_artifact|extract_artifact|inspect_firmware|extract_firmware|inspect_uefi|extract_uefi|inspect_devicetree|inspect_ntfs|inspect_sqlite|inspect_model|inspect_go_binary|inspect_rust_binary|inspect_wasm|inspect_evm|inspect_gpu|inspect_erlang|inspect_python_pyc|inspect_v8|inspect_nuget|inspect_maven|inspect_playwright|inspect_windows_shortcut|inspect_packet|inspect_pcap|inspect_signal|decode_|identify_flutter|inspect_android|search_android|trace_android|decompile_jeb|project_.*_application_graph|compare_artifacts|compare_bundles|compare_javascript|compare_source_to_bundle|compare_managed_members|compare_application_versions|compare_static_and_observed|compare_process_captures|compare_web_|compare_wasm_|audit_release_exposure|inspect_desktop_application|inspect_electron|analyze_web_bundle|analyze_javascript_application|trace_javascript|trace_web_|trace_application_feature|recover_javascript|export_web_scripts|export_environment_bundle|export_build_environment|export_evidence_bundle|import_evidence_bundle|get_evidence_bundle|reconcile_javascript_runtime|inspect_asset_catalog|inspect_keyed_archive|inspect_plist)/],
  ['evidence', /(?:evidence|finding|hypothesis|record_|update_|verify_|reconstruction|correlate_static|find_changed_behavior|list_unknowns|reset_investigation)/],
  ['guidance', /^(?:search_guidance|read_guidance|guided_workflows)/],
]

/** 返回工具所属分类名。 */
export function categorize(name) {
  const raw = String(name ?? '')
  for (const [cat, re] of CATEGORY_RULES) {
    if (re.test(raw)) return cat
  }
  return 'other'
}