import{createRequire}from'module';const require=createRequire(import.meta.url);

// src/cli.ts
import { mkdirSync as mkdirSync2, readFileSync as readFileSync3, realpathSync, renameSync as renameSync2, writeFileSync } from "node:fs";
import { dirname as dirname2, join as join3 } from "node:path";
import { fileURLToPath } from "node:url";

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

// src/events.ts
import { appendFileSync, existsSync, mkdirSync, readFileSync as readFileSync2, renameSync, statSync } from "node:fs";
import { dirname, join as join2 } from "node:path";
var EventLog = class {
  constructor(path, maxBytes = 10 * 1024 * 1024) {
    this.maxBytes = maxBytes;
    this.path = path ?? join2(hunchHome(), "events.jsonl");
    this.rotated = join2(dirname(this.path), "events.1.jsonl");
  }
  maxBytes;
  path;
  rotated;
  append(e) {
    mkdirSync(dirname(this.path), { recursive: true });
    try {
      if (statSync(this.path).size >= this.maxBytes) renameSync(this.path, this.rotated);
    } catch {
    }
    appendFileSync(this.path, JSON.stringify(e) + "\n");
  }
  // Rotated file first, then current. Bad lines are skipped.
  readAll() {
    const out = [];
    for (const f of [this.rotated, this.path]) {
      if (!existsSync(f)) continue;
      let text;
      try {
        text = readFileSync2(f, "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const v = JSON.parse(line);
          if (v && typeof v === "object") out.push(v);
        } catch {
        }
      }
    }
    return out;
  }
};

// src/predictor.ts
var DEFAULT_FETCH_MS = 1500;
function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}
var Predictor = class _Predictor {
  constructor(cfg) {
    this.cfg = cfg;
  }
  cfg;
  searches = 0;
  opens = /* @__PURE__ */ new Map();
  hostTimes = /* @__PURE__ */ new Map();
  totalSum = 0;
  totalN = 0;
  static fromEvents(events, cfg) {
    const p = new _Predictor(cfg);
    const seen = /* @__PURE__ */ new Set();
    for (const e of events) {
      if (e.type === "search") p.recordSearch();
      else if (e.type === "hit" || e.type === "join" || e.type === "miss") {
        if (typeof e.rank === "number") {
          const key = `${e.searchId ?? ""}\0${e.rank}`;
          if (!seen.has(key)) {
            seen.add(key);
            p.recordOpen(e.rank);
          }
        }
      }
      if ((e.type === "prefetch_done" || e.type === "miss") && e.host && typeof e.ms === "number") {
        p.recordFetchTime(e.host, e.ms);
      }
    }
    return p;
  }
  recordSearch() {
    this.searches++;
  }
  recordOpen(rank) {
    this.opens.set(rank, (this.opens.get(rank) ?? 0) + 1);
  }
  recordFetchTime(host, ms) {
    const h = this.hostTimes.get(host) ?? { sum: 0, n: 0 };
    h.sum += ms;
    h.n++;
    this.hostTimes.set(host, h);
    this.totalSum += ms;
    this.totalN++;
  }
  confidence(rank) {
    if (this.searches < this.cfg.coldStartSearches) {
      return rank <= this.cfg.coldStartRanks ? this.cfg.coldStartConfidence : 0;
    }
    return ((this.opens.get(rank) ?? 0) + 1) / (this.searches + 2);
  }
  // Host mean, then global mean, then default.
  expectedFetchMs(host) {
    const h = this.hostTimes.get(host);
    if (h && h.n > 0) return h.sum / h.n;
    if (this.totalN > 0) return this.totalSum / this.totalN;
    return DEFAULT_FETCH_MS;
  }
  predict(urls) {
    const out = [];
    urls.forEach((url, i) => {
      const host = hostOf(url);
      if (host === null) return;
      const rank = i + 1;
      const confidence = this.confidence(rank);
      if (confidence < this.cfg.tau) return;
      out.push({ rank, url, confidence, utility: confidence * this.expectedFetchMs(host) });
    });
    out.sort((a, b) => b.utility - a.utility || a.rank - b.rank);
    return out.slice(0, this.cfg.perSearchBudget);
  }
};

// src/stats.ts
function computeStats(events, session) {
  const list = session === void 0 ? events : events.filter((e) => e.session === session);
  let searches = 0, hits = 0, joins = 0, misses = 0, savedMs = 0, wasted = 0, wastedBytes = 0;
  const predicted = /* @__PURE__ */ new Map();
  const opened = /* @__PURE__ */ new Map();
  for (const e of list) {
    if (e.type === "search") {
      searches++;
      if (e.searchId && Array.isArray(e.predicted)) predicted.set(e.searchId, e.predicted);
    } else if (e.type === "discard") {
      wasted++;
      wastedBytes += e.bytes ?? 0;
    } else if (e.type === "hit" || e.type === "join" || e.type === "miss") {
      if (e.type === "hit") hits++;
      else if (e.type === "join") joins++;
      else misses++;
      savedMs += e.savedMs ?? 0;
      if (e.searchId && typeof e.rank === "number") {
        const s = opened.get(e.searchId) ?? /* @__PURE__ */ new Set();
        s.add(e.rank);
        opened.set(e.searchId, s);
      }
    }
  }
  let withOpens = 0, top1 = 0, ranks = 0, inTop3 = 0;
  for (const [id, set] of opened) {
    const pred = predicted.get(id);
    if (!pred) continue;
    withOpens++;
    if (pred.length > 0 && set.has(pred[0])) top1++;
    const top3 = pred.slice(0, 3);
    for (const r of set) {
      ranks++;
      if (top3.includes(r)) inTop3++;
    }
  }
  const fetches = hits + joins + misses;
  const rate = (n) => fetches ? n / fetches : 0;
  return {
    searches,
    fetches,
    hits,
    joins,
    misses,
    hitRate: rate(hits),
    joinRate: rate(joins),
    missRate: rate(misses),
    savedMs,
    wasted,
    wastedBytes,
    top1HitRate: withOpens ? top1 / withOpens : null,
    top3Recall: ranks ? inTop3 / ranks : null
  };
}
var pct = (v) => v === null ? "n/a" : `${(v * 100).toFixed(0)}%`;
function block(title, s) {
  return [
    `${title}`,
    `  searches: ${s.searches}   fetches: ${s.fetches}`,
    `  hit ${pct(s.hitRate)}   join ${pct(s.joinRate)}   miss ${pct(s.missRate)}`,
    `  time saved: ${(s.savedMs / 1e3).toFixed(1)}s`,
    `  wasted prefetches: ${s.wasted} (${s.wastedBytes} bytes)`,
    `  top-1 hit rate: ${pct(s.top1HitRate)}   top-3 recall: ${pct(s.top3Recall)}`
  ];
}
function formatStats(session, all, ranks) {
  const lines = [];
  if (session) lines.push(...block("Session", session), "");
  lines.push(...block("All time", all));
  if (ranks.length) {
    lines.push("", "Rank  Confidence  Prefetched");
    for (const r of ranks) lines.push(`${String(r.rank).padEnd(6)}${r.confidence.toFixed(2).padEnd(12)}${r.admitted ? "yes" : "no"}`);
  }
  return lines.join("\n");
}
function rankTable(events, cfg) {
  const predictor = Predictor.fromEvents(events, cfg);
  return [1, 2, 3, 4, 5].map((rank) => {
    const confidence = predictor.confidence(rank);
    return { rank, confidence, admitted: confidence >= cfg.tau };
  });
}

// src/cli.ts
var RULE = "WebFetch";
var RESTART = "Restart Claude Code for this to take effect.";
function readObj(file) {
  let text;
  try {
    text = readFileSync3(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return {};
    throw e;
  }
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
  }
  throw new Error(`${file} is not valid JSON; fix it and retry`);
}
function writeObj(file, v) {
  mkdirSync2(dirname2(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n");
  renameSync2(tmp, file);
}
function denyList(settings, file) {
  const p = settings.permissions;
  if (p === void 0) return { perms: {}, deny: null };
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error(`${file}: "permissions" is not an object; fix it and retry`);
  if (p.deny === void 0) return { perms: p, deny: null };
  if (!Array.isArray(p.deny)) throw new Error(`${file}: "permissions.deny" is not an array; fix it and retry`);
  return { perms: p, deny: p.deny };
}
function enable(projectDir) {
  const hunchFile = join3(projectDir, ".hunch.json");
  const settingsFile = join3(projectDir, ".claude", "settings.local.json");
  const hunch = readObj(hunchFile);
  const settings = readObj(settingsFile);
  const { perms, deny: existing } = denyList(settings, settingsFile);
  const deny = existing ? [...existing] : [];
  const added = !deny.includes(RULE);
  if (added) deny.push(RULE);
  hunch.enabled = true;
  if (added) {
    const managed = Array.isArray(hunch.managedDenyRules) ? hunch.managedDenyRules : [];
    if (!managed.includes(RULE)) managed.push(RULE);
    hunch.managedDenyRules = managed;
    if (!existing) hunch.createdDeny = true;
  }
  writeObj(hunchFile, hunch);
  if (added) writeObj(settingsFile, { ...settings, permissions: { ...perms, deny } });
  return `hunch enabled for this project. The built-in WebFetch tool is denied so web_fetch is used instead.
${RESTART}`;
}
function disable(projectDir) {
  const hunchFile = join3(projectDir, ".hunch.json");
  const settingsFile = join3(projectDir, ".claude", "settings.local.json");
  const hunch = readObj(hunchFile);
  const managed = Array.isArray(hunch.managedDenyRules) ? hunch.managedDenyRules : [];
  if (managed.length) {
    const settings = readObj(settingsFile);
    const { perms, deny } = denyList(settings, settingsFile);
    if (deny) {
      const kept = deny.filter((r) => !managed.includes(r));
      const next = { ...perms, deny: kept };
      if (!kept.length && hunch.createdDeny) delete next.deny;
      writeObj(settingsFile, { ...settings, permissions: next });
    }
  }
  delete hunch.managedDenyRules;
  delete hunch.createdDeny;
  hunch.enabled = false;
  writeObj(hunchFile, hunch);
  return `hunch disabled for this project. Managed deny rules were removed.
${RESTART}`;
}
function stats(projectDir) {
  const cfg = loadConfig(projectDir);
  const events = new EventLog().readAll();
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  const session = sid ? computeStats(events, sid) : null;
  return formatStats(session, computeStats(events), rankTable(events, cfg));
}
function main(argv) {
  try {
    run(argv);
  } catch (e) {
    console.log(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}
function run(argv) {
  const cmd = argv[0];
  const i = argv.indexOf("--project");
  const project = i >= 0 && argv[i + 1] ? argv[i + 1] : process.cwd();
  if (cmd === "enable") console.log(enable(project));
  else if (cmd === "disable") console.log(disable(project));
  else if (cmd === "stats") console.log(stats(project));
  else if (cmd === "dashboard") console.log(`http://127.0.0.1:${loadConfig(project).dashboardPort}/`);
  else {
    console.error("usage: hunch <enable|disable|stats|dashboard> [--project <dir>]");
    process.exitCode = 1;
  }
}
function isDirect() {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}
if (isDirect()) main(process.argv.slice(2));
export {
  disable,
  enable
};
