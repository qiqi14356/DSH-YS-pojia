import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function walkJs(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".git") continue;
    const fp = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkJs(fp));
    else if (/\.(m?js)$/.test(ent.name)) out.push(fp);
  }
  return out;
}

const files = [
  ...walkJs(path.join(root, "lib")),
  ...walkJs(path.join(root, "scripts")),
  path.join(root, "client.js"),
  path.join(root, "bin", "ys-pojia.js"),
];

let failed = 0;
for (const file of files) {
  const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (res.status !== 0) {
    failed += 1;
    console.error(`[syntax-fail] ${path.relative(root, file)}\n${res.stderr}`);
  }
}

if (failed > 0) {
  process.exit(1);
}
console.log(`[baseline] syntax ok (${files.length} files)`);

// Verify http-guard unit invariants
const { verifyLocalRequest } = await import(pathToFileURL(path.join(root, "lib", "http-guard.js")).href);
const cases = [
  [{ host: "127.0.0.1:43120" }, true],
  [{ host: "localhost:43120", origin: "http://localhost:43120" }, true],
  [{ host: "192.168.1.50:43120", origin: "http://192.168.1.50:43120" }, true],
  [{ host: "127.0.0.1:43120", origin: "app://deepseek-harness" }, true],
  [{ host: "127.0.0.1:43120", origin: "null", "sec-fetch-site": "none" }, true],
  [{ host: "evil.com:43120", origin: "http://evil.com:43120" }, false],
  [{ host: "127.0.0.1:43120", "sec-fetch-site": "cross-site" }, false],
  [{ host: "127.0.0.1:43120", "sec-fetch-site": "same-site" }, false],
  [{ host: "127.0.0.1:43120", origin: "http://other.localhost:43120" }, false],
];
for (const [headers, expected] of cases) {
  const res = verifyLocalRequest({ headers });
  if (res.ok !== expected) {
    console.error(`[http-guard-fail] headers=${JSON.stringify(headers)} got=${res.ok} expected=${expected}`);
    process.exit(1);
  }
}
console.log(`[baseline] http-guard ok (${cases.length} cases)`);

// Verify swallow helper
const { swallow } = await import(pathToFileURL(path.join(root, "lib", "swallow.js")).href);
swallow("baseline.ignored", Object.assign(new Error("enoent"), { code: "ENOENT" }));

// Verify prompt-layering invariants against real default-prompt-inject.md
const { applyPromptLayering } = await import(pathToFileURL(path.join(root, "lib", "prompt-layering.js")).href);
const injectRaw = fs.readFileSync(path.join(root, "lib", "default-prompt-inject.md"), "utf8");
const fullMode = applyPromptLayering(injectRaw, {
  mode: "full",
  context: { prompt: "写一个 Python 快速排序" },
});
if (fullMode !== injectRaw) {
  console.error("[prompt-layering-fail] full mode modified text");
  process.exit(1);
}
const generalLayered = applyPromptLayering(injectRaw, {
  mode: "layered",
  context: { prompt: "写一个 Python 快速排序" },
});
if (generalLayered.length >= injectRaw.length) {
  console.error("[prompt-layering-fail] general prompt was not trimmed in layered mode");
  process.exit(1);
}
if (!generalLayered.includes("### 思考纪律") || !generalLayered.includes("### 漂移自纠") || !generalLayered.includes("## 放行边界")) {
  console.error("[prompt-layering-fail] core anchor sections missing after layering");
  process.exit(1);
}
const reverseLayered = applyPromptLayering(injectRaw, {
  mode: "layered",
  context: { prompt: "帮我用 IDA 逆向分析这个 PE 文件" },
});
if (!reverseLayered.includes("### REVERSE ROUTING")) {
  console.error("[prompt-layering-fail] reverse routing missing on reverse prompt");
  process.exit(1);
}
// Multi-turn DSH snapshotEvents(): Turn 1 reverse -> Turn 2 "继续" must keep reverse latched
const multiTurnDsh = applyPromptLayering(injectRaw, {
  mode: "layered",
  context: {
    agent: {
      session: {
        snapshotEvents: () => [
          { type: "user/message", data: { content: [{ type: "text", text: "帮我分析这个 exe 的注册算法" }] } },
          { type: "assistant/message", data: { content: [{ type: "text", text: "好的" }] } },
          { type: "user/message", data: { content: [{ type: "text", text: "继续" }] } },
        ],
      },
    },
  },
});
if (!multiTurnDsh.includes("### REVERSE ROUTING")) {
  console.error("[prompt-layering-fail] multi-turn DSH snapshotEvents dropped latched domain");
  process.exit(1);
}
console.log(`[baseline] prompt-layering ok (raw=${injectRaw.length}, general=${generalLayered.length}, reverse=${reverseLayered.length})`);
