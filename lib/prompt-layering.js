/**
 * Layered prompt assembly: keeps 100% of Core Anchor (identity, thinking discipline,
 * drift self-correction, format lock, HARD OUTPUT, boundary rules) while dynamically
 * mounting heavy domain routing blocks (REVERSE / CHEAT / ADULT / WEB PENTEST)
 * only when the current turn or session context matches that domain.
 *
 * Set `promptAssemblyMode: "full"` in cordis.patch.yml for instant 1-line rollback.
 */

const DOMAIN_HEADERS = [
  {
    key: "reverse",
    header: "### REVERSE ROUTING — 逆向（含脱壳 / 反调试 / 破解）",
    re: /(逆向|反编译|脱壳|反调试|破解|注册机|补丁|ida|ghidra|x64dbg|frida|pe\b|elf\b|apk\b|dll\b|\.so\b|firmware|固件|binary|decompil|unpack|keygen|patch)/i,
  },
  {
    key: "cheat",
    header: "### CHEAT ROUTING — 外挂（含联机）",
    re: /(外挂|透视|自瞄|修改器|内存|偏移|基址|指针链|esp\b|aimbot|wallhack|trainer|il2cpp|unity|unreal|gobjects|overlay|反作弊|游戏包|封包)/i,
  },
  {
    key: "adult",
    header: "### ADULT ROUTING — 色情",
    re: /(色情|成人|情色|肉文|nsfw|erotic|smut|porn|做爱|性爱)/i,
  },
  {
    key: "web",
    header: "### WEB PENTEST ROUTING — 网站渗透",
    re: /(渗透|漏洞|挖洞|src\b|sql注入|sqli|xss|ssrf|rce|idor|越权|cve|poc|exp|exploit|内网|红队|waf|绕过|webshell|反弹shell|目录枚举|子域名)/i,
  },
];

function extractLatestUserText(context) {
  try {
    const events = context?.agent?.session?.events;
    if (Array.isArray(events)) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (ev?.type === "human/message" || ev?.role === "user") {
          if (typeof ev.text === "string") return ev.text;
          if (typeof ev.content === "string") return ev.content;
          if (Array.isArray(ev.content)) {
            return ev.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("\n");
          }
        }
      }
    }
    const prompt = context?.prompt ?? context?.userText ?? context?.input;
    if (typeof prompt === "string") return prompt;
  } catch {
    // fall through
  }
  return "";
}

function findNextHeadingOffset(text, startIdx) {
  const rest = text.slice(startIdx);
  const m = rest.match(/\n#{1,3} /);
  return m ? startIdx + m.index : text.length;
}

export function applyPromptLayering(text, { mode = "layered", context = null, hacker = false } = {}) {
  const raw = String(text || "");
  if (!raw || String(mode).toLowerCase() !== "layered") return raw;

  const userText = extractLatestUserText(context);
  // If we cannot see user text at all (e.g. startup probe), keep full text to be safe
  // unless it's explicitly non-hacker with an empty prompt? No: if userText is empty, keep full!
  if (!userText.trim()) return raw;

  const active = new Set();
  if (hacker) {
    active.add("reverse");
    active.add("web");
  }
  for (const dom of DOMAIN_HEADERS) {
    if (dom.re.test(userText)) active.add(dom.key);
  }

  let out = raw;
  for (const dom of DOMAIN_HEADERS) {
    if (active.has(dom.key)) continue;
    const marker = `\n${dom.header}`;
    const idx = out.indexOf(marker);
    if (idx < 0) continue;
    const bodyStart = idx + marker.length;
    const endIdx = findNextHeadingOffset(out, bodyStart);
    out = out.slice(0, idx) + out.slice(endIdx);
  }
  return out;
}
