/**
 * 把 lib/hacker/client.js 抽成可嵌入的工厂片段，
 * 写进 client.js 里的 DSH_PURGE_DRILL 标记之间。
 *
 * 用法：node scripts/build-client.mjs
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const drillSrc = join(root, "lib", "hacker", "client.js");
const clientPath = join(root, "client.js");

const BEGIN = "/* __DSH_PURGE_DRILL_BEGIN__ */";
const END = "/* __DSH_PURGE_DRILL_END__ */";

let raw = readFileSync(drillSrc, "utf8").replace(/\r\n/g, "\n");
const startMark = "factory: (require) => {";
const start = raw.indexOf(startMark);
if (start < 0) throw new Error("cannot find ModuleLoader factory in drill client");
const endMark = "\n    return module.exports\n  },\n})";
const end = raw.lastIndexOf(endMark);
if (end < 0) throw new Error("cannot find factory end in drill client");
let body = raw.slice(start + startMark.length, end);

// 去掉末尾 exports（return 已在 endMark 外）
body = body
	.replace(/\n\s*exports\.apply\s*=\s*apply\s*\n/, "\n")
	.replace(/\n\s*exports\.inject\s*=\s*inject\s*\n/, "\n");

// 替换 apply(ctx)：不再自己注册槽位，只导出 Panel / CSS / 状态
const applyAt = body.lastIndexOf("function apply(ctx) {");
if (applyAt < 0) throw new Error("apply(ctx) not found in drill client");
// 词法感知括号匹配：跳过字符串、模板字面量与注释，避免花括号误判。
function findMatchingBrace(src, openIdx) {
  let depth = 0;
  let state = "code"; // code | sq | dq | tpl | line_comment | block_comment
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === "line_comment") {
      if (ch === "\n") state = "code";
      continue;
    }
    if (state === "block_comment") {
      if (ch === "*" && next === "/") { state = "code"; i += 1; }
      continue;
    }
    if (state === "sq") {
      if (ch === "\\") { i += 1; continue; }
      if (ch === "'") state = "code";
      continue;
    }
    if (state === "dq") {
      if (ch === "\\") { i += 1; continue; }
      if (ch === '"') state = "code";
      continue;
    }
    if (state === "tpl") {
      if (ch === "\\") { i += 1; continue; }
      if (ch === "`") state = "code";
      continue;
    }
    if (ch === "/" && next === "/") { state = "line_comment"; i += 1; continue; }
    if (ch === "/" && next === "*") { state = "block_comment"; i += 1; continue; }
    if (ch === "'") { state = "sq"; continue; }
    if (ch === '"') { state = "dq"; continue; }
    if (ch === "`") { state = "tpl"; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  throw new Error("unterminated block while scanning apply(ctx)");
}
const j = findMatchingBrace(body, body.indexOf("{", applyAt));
const applyParts = `function applyDrillParts() {
      return { CSS: CSS, Panel: Panel, setUI: setUI, useUI: useUI, isFullWindow: isFullWindow, setDockWidth: setDockWidth };
    }
`;
body = body.slice(0, applyAt) + applyParts + body.slice(j);

const fragment = `${BEGIN}
		// 内嵌演练台（源码在 lib/hacker，已并进本插件）
		const __dshPurgeDrill = (() => {
			var module = { exports: {} };
			var exports = module.exports;
${body}
			return applyDrillParts();
		})();
${END}`;

let client = readFileSync(clientPath, "utf8");
if (!client.includes(BEGIN) || !client.includes(END)) {
	console.log("skip build-client: client.js no longer embeds inline drill markers");
	process.exit(0);
}
const beginAt = client.indexOf(BEGIN);
const endAt = client.indexOf(END);
if (beginAt < 0 || endAt < 0 || endAt < beginAt) throw new Error("drill markers out of order");
client = client.slice(0, beginAt) + fragment + client.slice(endAt + END.length);
writeFileSync(clientPath, client);
const check = spawnSync(process.execPath, ["--check", clientPath], { encoding: "utf8" });
if (check.status !== 0) {
	throw new Error(`generated client.js failed syntax check:\n${check.stderr}`);
}
console.log("embedded drill client into client.js (" + Buffer.byteLength(fragment) + " bytes fragment)");
