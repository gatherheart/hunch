import{createRequire}from'module';const require=createRequire(import.meta.url);

// src/hook.ts
import { pathToFileURL } from "node:url";

// src/config.ts
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
var DEFAULTS = {
  enabled: false,
  tau: 0.15,
  perSearchBudget: 5,
  coldStartConfidence: 0.3,
  coldStartRanks: 3,
  coldStartSearches: 20,
  maxConcurrent: 4,
  perHostConcurrent: 2,
  maxBytes: 2 * 1024 * 1024,
  timeoutMs: 15e3,
  freshnessMs: 6e5,
  defaultMaxChars: 2e4,
  dashboardPort: 7337
};
function hunchHome() {
  return process.env.HUNCH_HOME ?? join(homedir(), ".hunch");
}
function readJson(file) {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
function loadConfig(projectDir) {
  return {
    ...DEFAULTS,
    ...readJson(join(hunchHome(), "config.json")),
    ...readJson(join(projectDir, ".hunch.json"))
  };
}

// src/channel.ts
import { createHash } from "node:crypto";
import { createConnection, createServer } from "node:net";
import { join as join2 } from "node:path";
function channelPath(key) {
  const h = createHash("sha1").update(key).digest("hex").slice(0, 16);
  return process.platform === "win32" ? `\\\\.\\pipe\\hunch-${h}` : join2(hunchHome(), "run", `${h}.sock`);
}
function sendOne(key, line, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const sock = createConnection(channelPath(key));
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.on("error", () => finish(false));
    sock.on("connect", () => sock.end(line, () => finish(true)));
  });
}
async function sendToChannel(keys, msg, timeoutMs) {
  const line = JSON.stringify(msg) + "\n";
  const deadline = Date.now() + timeoutMs;
  for (const key of keys) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    if (await sendOne(key, line, left)) return true;
  }
  return false;
}

// src/url.ts
var TRACKING = /^(utm_|gclid$|fbclid$|msclkid$|mc_cid$|mc_eid$)/;
function normalizeUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  u.username = "";
  u.password = "";
  const kept = [...u.searchParams].filter(([k]) => !TRACKING.test(k.toLowerCase()));
  kept.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  u.search = new URLSearchParams(kept).toString();
  if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.slice(0, -1);
  return u.toString();
}

// src/parseSearch.ts
var isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
function extractSearch(toolResponse) {
  let r = toolResponse;
  if (typeof r === "string") {
    try {
      r = JSON.parse(r);
    } catch {
      return null;
    }
  }
  if (!isObj(r) || !Array.isArray(r.results)) return null;
  const urls = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of r.results) {
    if (!isObj(entry) || !Array.isArray(entry.content)) continue;
    for (const item of entry.content) {
      if (!isObj(item) || typeof item.url !== "string") continue;
      const n = normalizeUrl(item.url);
      if (n && !seen.has(n)) {
        seen.add(n);
        urls.push(n);
      }
    }
  }
  if (urls.length === 0) return null;
  return { query: typeof r.query === "string" ? r.query : "", urls };
}

// src/hook.ts
async function runHook(input, env) {
  if (!input || typeof input !== "object") return;
  const i = input;
  if (i.tool_name !== "WebSearch" || typeof i.session_id !== "string") return;
  const projectDir = env.CLAUDE_PROJECT_DIR ?? (typeof i.cwd === "string" ? i.cwd : void 0);
  if (!projectDir || !loadConfig(projectDir).enabled) return;
  const parsed = extractSearch(i.tool_response);
  if (!parsed) return;
  const keys = [i.session_id];
  if (env.CLAUDE_PID) keys.push("pid-" + env.CLAUDE_PID);
  const msg = { type: "search", sessionId: i.session_id, ...parsed, at: Date.now() };
  await sendToChannel(keys, msg, 300);
}
async function readStdin() {
  let s = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) s += chunk;
  return s;
}
async function main() {
  try {
    await runHook(JSON.parse(await readStdin()), process.env);
  } catch {
  }
  process.exit(0);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
export {
  runHook
};
