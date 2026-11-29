// A/B test with real Claude Code sessions: hunch enabled vs. not enabled.
// Spends API tokens. Usage:
//   npm run build && node bench/ab.mjs --limit 20 --repeats 1 --model sonnet [--arms on,off]
// Arms: on (hunch enabled), off (not enabled), hint (enabled + search hint),
// base (enabled, same web_fetch, prefetch off: the PASTE-style baseline).
// --style research uses bench/prompts-research.json and asks for several sources.
// --style exact uses bench/prompts-exact.json and grades answers against known facts.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { grade } from './grade.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'dist/cli.js');
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const style = arg('style', 'fact');
const PROMPT_FILES = { fact: 'bench/prompts.json', research: 'bench/prompts-research.json', exact: 'bench/prompts-exact.json' };
// Entries are strings or { q, facts } for graded prompts.
const items = JSON.parse(readFileSync(arg('prompts', join(ROOT, PROMPT_FILES[style] ?? PROMPT_FILES.fact)), 'utf8'))
  .slice(0, Number(arg('limit', 20))).map(p => (typeof p === 'string' ? { q: p } : p));
const prompts = items.map(p => p.q);
const factsOf = new Map(items.map(p => [p.q, p.facts]));
const repeats = Number(arg('repeats', 1));
const model = arg('model', 'sonnet');
const budget = arg('budget', '1');
const timeoutMs = Number(arg('timeout', 300)) * 1000;
const SUFFIX = style === 'research'
  ? ' Use web search and read at least three source pages, comparing what they say. Answer in one short paragraph and cite every URL you read.'
  : ' Use web search, then read at least one source page before answering. Answer in two or three sentences and cite the URL you read.';

// Short temp root: Unix socket paths must stay under ~104 bytes.
const root = mkdtempSync(join(tmpdir(), 'hab-'));
const ARM_NAMES = arg('arms', 'on,off').split(',');
if (ARM_NAMES.length !== 2 || ARM_NAMES.some(a => !['on', 'off', 'hint', 'base'].includes(a))) throw new Error('--arms takes two of on, off, hint, base');
const arms = Object.fromEntries(ARM_NAMES.map(a => [a, { home: join(root, a), proj: join(root, `p${a}`) }]));
for (const a of Object.values(arms)) { mkdirSync(a.home); mkdirSync(a.proj); }
const outFile = join(root, 'runs.jsonl');

// Do not leak this shell's Claude session vars into the runs.
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CLAUDE_')));

const FETCH = new Set(['WebFetch', 'mcp__plugin_hunch_hunch__web_fetch']);
// Without hunch, Claude Code may hand page reads to a web-fetch subagent.
const isFetch = (name, input) => FETCH.has(name) || (name === 'Agent' && input?.subagent_type === 'web-fetch');
const enabledArms = ARM_NAMES.filter(a => a !== 'off');
for (const a of enabledArms) {
  execFileSync('node', [CLI, 'enable', '--project', arms[a].proj], { env: { ...baseEnv, HUNCH_HOME: arms[a].home } });
  const extra = a === 'hint' ? { hint: true } : a === 'base' ? { prefetch: false } : null;
  if (extra) {
    const f = join(arms[a].proj, '.hunch.json');
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), ...extra }));
  }
}

// Token totals from the result message, split into the main model and helpers
// (the built-in WebFetch summarizes pages with a small model).
function tokensOf(result) {
  const t = { main: 0, helper: 0, output: 0 };
  for (const [name, u] of Object.entries(result?.modelUsage ?? {})) {
    const all = (u.inputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheCreationInputTokens ?? 0) + (u.outputTokens ?? 0);
    if (name.includes(model)) t.main += all; else t.helper += all;
    t.output += u.outputTokens ?? 0;
  }
  return t;
}

function runOnce(arm, prompt) {
  const { home, proj } = arms[arm];
  const args = [
    '-p', prompt + SUFFIX, '--plugin-dir', ROOT, '--setting-sources', 'project,local',
    '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    '--model', model, '--max-budget-usd', budget,
    '--allowedTools', 'WebSearch', 'WebFetch', 'mcp__plugin_hunch_hunch__web_fetch',
  ];
  return new Promise(resolve => {
    const t0 = performance.now();
    const child = spawn('claude', args, { cwd: proj, env: { ...baseEnv, HUNCH_HOME: home }, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const pending = new Map(); // tool_use id -> { name, start }
    const tools = [];
    let result = null;
    let peakContext = 0, fetchChars = 0;
    const fetchArgs = []; // argument names per page read
    createInterface({ input: child.stdout }).on('line', line => {
      const now = performance.now() - t0;
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.type === 'result') result = m;
      // Context size of each main-model call: everything sent as input.
      // Only the main conversation; subagent messages carry parent_tool_use_id.
      if (m.parent_tool_use_id) return;
      const u = m.type === 'assistant' ? m.message?.usage : null;
      if (u) peakContext = Math.max(peakContext, (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0));
      const content = m.message?.content;
      if (!Array.isArray(content)) return;
      for (const c of content) {
        if (c.type === 'tool_use') {
          pending.set(c.id, { name: c.name, fetch: isFetch(c.name, c.input), start: now });
          if (isFetch(c.name, c.input)) fetchArgs.push(Object.keys(c.input ?? {}).sort().join(','));
        }
        if (c.type === 'tool_result' && pending.has(c.tool_use_id)) {
          const p = pending.get(c.tool_use_id);
          // What a page fetch put into Claude's context.
          if (p.fetch) fetchChars += JSON.stringify(c.content ?? '').length;
          tools.push({ name: p.name, fetch: p.fetch, ms: now - p.start, error: !!c.is_error });
        }
      }
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({
        arm, prompt, code, wallMs: performance.now() - t0, session: result?.session_id,
        durationMs: result?.duration_ms, turns: result?.num_turns, costUsd: result?.total_cost_usd, error: result?.is_error ?? true,
        searches: tools.filter(t => t.name === 'WebSearch').length,
        fetches: tools.filter(t => t.fetch).map(t => t.ms),
        fetchTool: [...new Set(tools.filter(t => t.fetch).map(t => t.name))],
        answer: result?.result, peakContext, fetchChars, fetchArgs, tokens: tokensOf(result),
        ...(factsOf.get(prompt) ? { grade: grade(result?.result, factsOf.get(prompt)) } : {}),
      });
    });
  });
}

const runs = [];
console.log(`results: ${root}`);
for (let r = 0; r < repeats; r++) {
  for (let i = 0; i < prompts.length; i++) {
    // Alternate which arm goes first to spread time-of-day effects.
    const order = (i + r) % 2 === 0 ? ARM_NAMES : [...ARM_NAMES].reverse();
    for (const arm of order) {
      const x = await runOnce(arm, prompts[i]);
      runs.push(x);
      appendFileSync(outFile, JSON.stringify(x) + '\n');
      console.log(`${arm.padEnd(3)} #${i + 1} ${(x.wallMs / 1000).toFixed(1)}s fetches=${x.fetches.length} cost=$${(x.costUsd ?? 0).toFixed(3)}${x.grade ? (x.grade.correct ? ' correct' : ` WRONG ${x.grade.hits}`) : ''}${x.error ? ' ERROR' : ''}`);
    }
  }
}

const sum = a => a.reduce((t, x) => t + x, 0);
const mean = a => (a.length ? sum(a) / a.length : NaN);
const p90 = a => { if (!a.length) return NaN; const v = [...a].sort((x, y) => x - y); return v[Math.min(v.length - 1, Math.floor(v.length * 0.9))]; };
const sd = a => { const m = mean(a); return Math.sqrt(sum(a.map(x => (x - m) ** 2)) / Math.max(1, a.length - 1)); };
// Two-sided 95% t values by degrees of freedom.
const T95 = [NaN, 12.71, 4.30, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23, 2.20, 2.18, 2.16, 2.14, 2.13, 2.12, 2.11, 2.10, 2.09, 2.09];
const t95 = df => T95[df] ?? 1.96;
const s1 = ms => (ms / 1000).toFixed(1) + 's';
const ok = x => !x.error;
// Fetch latency as hunch saw it (PASTE's observed tool latency): miss = fetch time,
// join = time left after joining, hit ~ 0. Client stream timing is too coarse.
const spans = new Map(); // session -> [start, end][]
for (const a of enabledArms) {
  let text = '';
  try { text = readFileSync(join(arms[a].home, 'events.jsonl'), 'utf8'); } catch { continue; }
  for (const line of text.split('\n')) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (!['hit', 'join', 'miss'].includes(e.type)) continue;
    const waited = Math.max(0, (e.ms ?? 0) - (e.type === 'miss' ? 0 : e.savedMs ?? 0));
    const list = spans.get(e.session) ?? [];
    list.push([e.t - waited, e.t]);
    spans.set(e.session, list);
  }
}
const latencies = x => (spans.get(x.session) ?? []).map(([a, b]) => b - a);
// Union of wait intervals, so parallel fetches are not double-counted.
const stall = x => {
  const v = [...(spans.get(x.session) ?? [])].sort((a, b) => a[0] - b[0]);
  let total = 0, end = -Infinity;
  for (const [a, b] of v) { if (b <= end) continue; total += b - Math.max(a, end); end = b; }
  return total;
};

const lines = ['', 'Arm   Runs Err  Task mean  Task p90  Stall mean  Fetch mean  Fetch p90  Fetches/run  Cost'];
for (const arm of ARM_NAMES) {
  const xs = runs.filter(x => x.arm === arm), good = xs.filter(ok), f = good.flatMap(latencies);
  lines.push(`${arm.padEnd(6)}${String(xs.length).padEnd(5)}${String(xs.length - good.length).padEnd(5)}${s1(mean(good.map(x => x.wallMs))).padStart(9)}${s1(p90(good.map(x => x.wallMs))).padStart(10)}${s1(mean(good.map(stall))).padStart(12)}${(mean(f).toFixed(0) + 'ms').padStart(12)}${(p90(f).toFixed(0) + 'ms').padStart(11)}${(good.flatMap(x => x.fetches).length / (good.length || 1)).toFixed(1).padStart(13)}  $${sum(xs.map(x => x.costUsd ?? 0)).toFixed(2)}`);
}

const k = n => (n / 1000).toFixed(1) + 'k';
lines.push('', 'Arm   Tokens main  Tokens helper  Output  Peak context  Fetch result chars');
for (const arm of ARM_NAMES) {
  const good = runs.filter(x => x.arm === arm && ok(x));
  lines.push(`${arm.padEnd(6)}${k(mean(good.map(x => x.tokens.main))).padStart(11)}${k(mean(good.map(x => x.tokens.helper))).padStart(15)}${k(mean(good.map(x => x.tokens.output))).padStart(8)}${k(mean(good.map(x => x.peakContext))).padStart(14)}${k(mean(good.map(x => x.fetchChars))).padStart(20)}`);
}

// Paired by prompt: mean over repeats per arm, then A - B.
const [A, B] = ARM_NAMES;
const paired = (metric, keep = ok) => {
  const d = [];
  prompts.forEach(p => {
    const a = runs.filter(x => x.arm === A && x.prompt === p && keep(x)).map(metric);
    const b = runs.filter(x => x.arm === B && x.prompt === p && keep(x)).map(metric);
    if (a.length && b.length) d.push(mean(a) - mean(b));
  });
  const half = d.length > 1 ? t95(d.length - 1) * sd(d) / Math.sqrt(d.length) : NaN;
  return { n: d.length, mean: mean(d), lo: mean(d) - half, hi: mean(d) + half, wins: d.filter(x => x < 0).length };
};
for (const [label, metric] of [['task time', x => x.wallMs], ['stall time', stall]]) {
  const r = paired(metric);
  lines.push(`paired ${label} (${A} - ${B}): ${s1(r.mean)} [95% CI ${s1(r.lo)} .. ${s1(r.hi)}], ${A} faster in ${r.wins}/${r.n} prompts`);
}
for (const [label, metric] of [['total tokens', x => x.tokens.main + x.tokens.helper], ['peak context', x => x.peakContext]]) {
  const r = paired(metric);
  lines.push(`paired ${label} (${A} - ${B}): ${k(r.mean)} [95% CI ${k(r.lo)} .. ${k(r.hi)}], ${A} lower in ${r.wins}/${r.n} prompts`);
}
// Answer quality on graded prompts. Errors count as wrong.
if (items.some(p => p.facts)) {
  const pct = v => (100 * v).toFixed(0) + '%';
  lines.push('');
  for (const arm of ARM_NAMES) {
    const g = runs.filter(x => x.arm === arm && x.grade);
    lines.push(`accuracy ${arm}: ${pct(mean(g.map(x => (x.grade.correct ? 1 : 0))))} fully correct, ${pct(mean(g.map(x => x.grade.score)))} of facts (${g.length} runs)`);
  }
  const r = paired(x => (x.grade.correct ? 1 : 0), x => !!x.grade);
  lines.push(`paired accuracy (${A} - ${B}): ${(100 * r.mean).toFixed(1)} pts [95% CI ${(100 * r.lo).toFixed(1)} .. ${(100 * r.hi).toFixed(1)}]`);
  for (const p of prompts) {
    const per = ARM_NAMES.map(a => runs.filter(x => x.arm === a && x.prompt === p && x.grade));
    if (per.every(xs => xs.every(x => x.grade.correct))) continue;
    lines.push(`  ${per.map((xs, i) => `${ARM_NAMES[i]} ${xs.filter(x => x.grade.correct).length}/${xs.length}`).join('  ')}  ${p.slice(0, 70)}`);
  }
}
for (const a of enabledArms) {
  const env = { ...baseEnv, HUNCH_HOME: arms[a].home };
  lines.push('', `--- hunch stats (${a}) ---`, execFileSync('node', [CLI, 'stats', '--project', arms[a].proj], { env }).toString().trim());
  lines.push('', `--- model replay (${a}) ---`, execFileSync('node', [CLI, 'replay', '--project', arms[a].proj], { env }).toString().trim());
}
const report = lines.join('\n');
console.log(report);
writeFileSync(join(root, 'summary.txt'), report + '\n');
