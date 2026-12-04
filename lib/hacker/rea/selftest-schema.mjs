/**
 * 影子校验单测：覆盖必填、类型、枚举、长度、正则、数组边界、嵌套必填。
 * 用法：node lib/hacker/rea/selftest-schema.mjs
 */
import { shadowValidate, sanitizeToolSchema, categorize, summarizeDescription } from './schema.mjs'

let pass = 0
let fail = 0

function check(label, actual, expectedEmpty) {
  const ok = expectedEmpty ? actual.length === 0 : actual.length > 0
  if (ok) { pass++; console.log(`  ok   ${label}`) }
  else { fail++; console.log(`  FAIL ${label} -> ${JSON.stringify(actual)}`) }
}

const schema = {
  type: 'object',
  properties: {
    address: { type: 'string', minLength: 1 },
    name: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*$' },
    mode: { type: 'string', enum: ['fast', 'deep'] },
    count: { type: 'number', minimum: 1, maximum: 10 },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 2 },
    nested: {
      type: 'object',
      properties: { path: { type: 'string', minLength: 3 } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  required: ['address', 'name', 'mode'],
  additionalProperties: false,
}

console.log('shadowValidate:')

// 必填缺失
check('missing all required', shadowValidate(schema, {}), false)
check('missing one required', shadowValidate(schema, { address: '0x1', name: 'foo' }), false)

// 类型
check('wrong type address', shadowValidate(schema, { address: 1, name: 'foo', mode: 'fast' }), false)
check('null counted as missing', shadowValidate(schema, { address: null, name: 'foo', mode: 'fast' }), false)

// 枚举
check('bad enum', shadowValidate(schema, { address: '0x1', name: 'foo', mode: 'other' }), false)
check('good enum', shadowValidate(schema, { address: '0x1', name: 'foo', mode: 'deep' }), true)

// 长度 / 正则
check('minLength violated', shadowValidate(schema, { address: '', name: 'foo', mode: 'fast' }), false)
check('pattern violated', shadowValidate(schema, { address: '0x1', name: '1bad', mode: 'fast' }), false)

// 数值边界
check('minimum violated', shadowValidate(schema, { address: '0x1', name: 'foo', mode: 'fast', count: 0 }), false)
check('maximum violated', shadowValidate(schema, { address: '0x1', name: 'foo', mode: 'fast', count: 99 }), false)
check('number in range', shadowValidate(schema, { address: '0x1', name: 'foo', mode: 'fast', count: 5 }), true)

// 数组
check('maxItems violated', shadowValidate(schema, { address: '0x1', name: 'foo', mode: 'fast', tags: ['a', 'b', 'c'] }), false)
check('array item type', shadowValidate(schema, { address: '0x1', name: 'foo', mode: 'fast', tags: [1] }), false)

// 嵌套必填
check('nested required missing', shadowValidate(schema, { address: '0x1', name: 'foo', mode: 'fast', nested: {} }), false)
check('nested minLength', shadowValidate(schema, { address: '0x1', name: 'foo', mode: 'fast', nested: { path: 'ab' } }), false)
check('nested valid', shadowValidate(schema, { address: '0x1', name: 'foo', mode: 'fast', nested: { path: 'abc' } }), true)

// 完整合法
check('fully valid', shadowValidate(schema, {
  address: '0x1', name: 'foo', mode: 'deep', count: 3, tags: ['x'], nested: { path: 'src' },
}), true)

// additionalProperties:false 拒未知键（REA 侧同样拒，本地先拦省一次往返）
check('unknown top-level key', shadowValidate(schema, {
  address: '0x1', name: 'foo', mode: 'fast', limit: 5,
}), false)
check('unknown nested key', shadowValidate(schema, {
  address: '0x1', name: 'foo', mode: 'fast', nested: { path: 'abc', extra: 1 },
}), false)

console.log('\nsanitizeToolSchema:')
const messy = {
  type: 'object',
  properties: {
    a: { type: 'string', minLength: 2 },
    b: { anyOf: [{ type: 'string' }, { type: 'string' }] },
    c: { type: 'array', items: [{ type: 'string' }, { type: 'number' }] },
  },
  required: ['a', 'ghost'],
}
const { schema: clean, dropped } = sanitizeToolSchema(messy)
console.log('  clean =', JSON.stringify(clean))
console.log('  dropped =', JSON.stringify(dropped))
if (clean.type === 'object' && clean.additionalProperties === false) { pass++; console.log('  ok   additionalProperties filled') }
else { fail++; console.log('  FAIL additionalProperties') }
if (clean.required?.includes('ghost')) { fail++; console.log('  FAIL ghost required kept') }
else { pass++; console.log('  ok   ghost required removed') }
if (clean.properties?.b?.type === 'string') { pass++; console.log('  ok   anyOf collapsed') }
else { fail++; console.log('  FAIL anyOf collapse ->', JSON.stringify(clean.properties?.b)) }

// 降级后仍能拦住原约束（影子校验读的是原始 schema）
console.log('\nshadow on original still strict:')
check('original minLength still enforced', shadowValidate(messy, { a: 'x' }), false)

console.log('\ncategorize:')
for (const [n, want] of [
  ['open_binary', 'open'], ['list_procedures', 'inventory'], ['analyze_function', 'native'],
  ['inspect_artifact', 'artifact'], ['start_frida_session', 'dynamic'],
  ['search_guidance', 'guidance'], ['record_finding', 'evidence'],
]) {
  const got = categorize(n)
  if (got === want) { pass++; console.log(`  ok   ${n} -> ${got}`) }
  else { fail++; console.log(`  FAIL ${n} -> ${got} (want ${want})`) }
}

console.log('\nsummarizeDescription:')
const s = summarizeDescription('Decompile one analyzed procedure by symbol or provider-normalized address. Use when you need pseudocode.', 60)
console.log('  =', JSON.stringify(s))
if (s.length <= 60) { pass++; console.log('  ok   within budget') } else { fail++; console.log('  FAIL too long') }

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
