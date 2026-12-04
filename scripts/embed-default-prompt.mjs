import { createDecipheriv } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";
import { mixKey, sealSlot } from "../lib/table-key.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = path.join(root, "lib", "default-prompt-inject.md");
const dest = path.join(root, "lib", "asset-table.js");
const checkOnly = process.argv.includes("--check");

if (!fs.existsSync(src)) {
  throw new Error(`missing local source: ${src}`);
}

const text = fs.readFileSync(src, "utf8");
if (!text.trim()) throw new Error("local source is empty");

if (checkOnly) {
  if (!fs.existsSync(dest)) {
    console.error(`missing sealed table: ${dest}`);
    process.exit(1);
  }
  const mod = await import(`${pathToFileURL(dest).href}?t=${Date.now()}`);
  const decipher = createDecipheriv("aes-256-gcm", mixKey(mod.MASK), Buffer.from(mod.IV, "base64"));
  decipher.setAuthTag(Buffer.from(mod.TAG, "base64"));
  const packed = Buffer.concat([decipher.update(Buffer.from(mod.SLOT, "base64")), decipher.final()]);
  const decoded = inflateSync(packed).toString("utf8");
  if (decoded !== text) {
    console.error(`asset-table.js out of sync with default-prompt-inject.md (table=${decoded.length}, src=${text.length})`);
    process.exit(1);
  }
  process.stdout.write(`ok ${path.relative(root, dest)} matches ${path.relative(root, src)} bytes=${text.length}\n`);
  process.exit(0);
}

const packed = sealSlot(text);
const chunk = (s, n = 96) => {
  const out = [];
  for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
  return out;
};

const out = `const SLOT_ROWS = ${JSON.stringify(chunk(packed.SLOT), null, 2)};

export const SLOT = SLOT_ROWS.join("");
export const MASK = ${JSON.stringify(packed.MASK)};
export const TAG = ${JSON.stringify(packed.TAG)};
export const IV = ${JSON.stringify(packed.IV)};
`;

fs.writeFileSync(dest, out, "utf8");
process.stdout.write(`wrote ${path.relative(root, dest)} bytes=${text.length}\n`);
