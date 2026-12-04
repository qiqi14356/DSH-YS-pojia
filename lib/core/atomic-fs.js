import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

function existingMode(fp) {
  try {
    return fs.statSync(fp).mode & 0o7777;
  } catch {
    return undefined;
  }
}

function restoreMode(fp, mode) {
  if (mode === undefined) return;
  try { fs.chmodSync(fp, mode); } catch { /* 权限补不回来不该让整次写入失败 */ }
}

export function atomicWriteSync(fp, content, encoding = "utf8") {
  const dir = path.dirname(fp);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  const mode = existingMode(fp);
  const fd = fs.openSync(tmp, "w");
  try {
    if (Buffer.isBuffer(content)) {
      let off = 0;
      while (off < content.length) off += fs.writeSync(fd, content, off, content.length - off);
    } else {
      fs.writeSync(fd, content, null, encoding);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  restoreMode(tmp, mode);
  try {
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  restoreMode(fp, mode);
}

export async function atomicWriteFile(fp, content, encoding = "utf8") {
  const dir = path.dirname(fp);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  const mode = existingMode(fp);
  await fsp.writeFile(tmp, content, encoding);
  restoreMode(tmp, mode);
  try {
    await fsp.rename(tmp, fp);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
  restoreMode(fp, mode);
}

export async function atomicCopyFile(src, dst) {
  const dir = path.dirname(dst);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.copytmp`;
  await fsp.copyFile(src, tmp);
  try {
    await fsp.rename(tmp, dst);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export function atomicCopyFileSync(src, dst) {
  const dir = path.dirname(dst);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.copytmp`;
  fs.copyFileSync(src, tmp);
  try {
    fs.renameSync(tmp, dst);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}
