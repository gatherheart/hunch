// Mechanism benchmark: runs the built plugin (dist/) against real pages.
// Measures hook cost, startup, memory, and prefetched vs. on-demand fetch time.
// Usage: npm run build && npm run bench [-- --json out.json]
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SERVER = process.env.HUNCH_BENCH_SERVER ?? join(ROOT, 'dist/server.js'); // override to compare builds
const HOOK = join(ROOT, 'dist/hook.js');
const CLI = join(ROOT, 'dist/cli.js');
const THINK_MS = Number(process.env.THINK_MS ?? 3000);

// Each group mimics one search; ranks 1-3 are opened in order.
const GROUPS = [
  ['https://nodejs.org/api/fs.html', 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise', 'https://en.wikipedia.org/wiki/Futures_and_promises'],
  ['https://docs.python.org/3/library/asyncio-task.html', 'https://en.wikipedia.org/wiki/Async/await', 'https://realpython.com/async-io-python/'],
  ['https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html', 'https://en.wikipedia.org/wiki/Rust_(programming_language)', 'https://developer.mozilla.org/en-US/docs/WebAssembly'],
  ['https://developer.mozilla.org/en-US/docs/Web/HTTP/Caching', 'https://www.rfc-editor.org/rfc/rfc9111.html', 'https://en.wikipedia.org/wiki/HTTP_caching'],
  ['https://modelcontextprotocol.io/specification/2025-06-18', 'https://github.com/modelcontextprotocol/typescript-sdk', 'https://en.wikipedia.org/wiki/Model_Context_Protocol'],
];
const JOIN = ['https://go.dev/doc/effective_go', 'https://kotlinlang.org/docs/coroutines-overview.html', 'https://en.wikipedia.org/wiki/Coroutine'];

const home = mkdtempSync(join(tmpdir(), 'hunch-bench-home-'));
const proj = mkdtempSync(join(tmpdir(), 'hunch-bench-proj-'));
const off = mkdtempSync(join(tmpdir(), 'hunch-bench-off-'));
const env = { ...process.env, HUNCH_HOME: home };
execFileSync('node', [CLI, 'enable', '--project', proj], { env });
// Prefetch ranks 1-3 so every opened page tests the mechanism, not the model.
writeFileSync(join(proj, '.hunch.json'), JSON.stringify({ coldStartRanks: 3 }));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rssMb = pid => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) / 1024;

async function startServer(session, cwd) {
  const t0 = performance.now();
  const transport = new StdioClientTransport({
    command: 'node', args: [SERVER], cwd, stderr: 'pipe',
    env: { ...env, CLAUDE_PROJECT_DIR: cwd, CLAUDE_CODE_SESSION_ID: session },
  });
  const client = new Client({ name: 'hunch-bench', version: '0' });
  await client.connect(transport);
  const tools = (await client.listTools()).tools.map(t => t.name);
  const readyMs = performance.now() - t0;
  await sleep(300); // let the channel start listening
  return { client, readyMs, tools, pid: transport.pid };
}

function runHook(session, cwd, urls) {
  const input = {
    session_id: session, cwd, hook_event_name: 'PostToolUse', tool_name: 'WebSearch', tool_input: { query: 'q' },
    tool_response: { query: 'q', results: [{ tool_use_id: 'x', content: urls.map(url => ({ title: 't', url })) }, 'summary'] },
  };
  const t0 = performance.now();
  spawnSync('node', [HOOK], { input: JSON.stringify(input), env: { ...env, CLAUDE_PROJECT_DIR: cwd } });
  return performance.now() - t0;
}

async function webFetch(client, url) {
  const t0 = performance.now();
  const r = await client.callTool({ name: 'web_fetch', arguments: { url } });
  const ms = performance.now() - t0;
  const text = r.content?.[0]?.text ?? '';
  const kind = r.isError ? 'error' : /\[hunch\] prefetched/.test(text) ? 'hit' : /\[hunch\] joined/.test(text) ? 'join' : 'miss';
  return { url, ms, kind };
}

const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const fmt = a => `p50 ${pct(a, 0.5).toFixed(0)} ms, p90 ${pct(a, 0.9).toFixed(0)} ms`;

const out = { thinkMs: THINK_MS };
try {
  // Hook cost, not-enabled vs enabled project.
  const h = await startServer('bench-hook', proj);
  out.hookOffMs = Array.from({ length: 15 }, () => runHook('bench-hook', off, ['https://example.com/']));
  out.hookOnMs = Array.from({ length: 15 }, () => runHook('bench-hook', proj, ['https://example.invalid/']));
  out.startup = { enabled: { readyMs: h.readyMs, tools: h.tools, idleRssMb: rssMb(h.pid) } };
  await h.client.close();
  const o = await startServer('bench-off', off);
  out.startup.notEnabled = { readyMs: o.readyMs, tools: o.tools, idleRssMb: rssMb(o.pid) };
  await o.client.close();

  // Search -> think -> open ranks 1-3.
  out.prefetched = [];
  const s = await startServer('bench-hit', proj);
  for (const g of GROUPS) {
    runHook('bench-hit', proj, g);
    await sleep(THINK_MS);
    for (const u of g) out.prefetched.push(await webFetch(s.client, u));
  }
  out.rssAfterPrefetchMb = rssMb(s.pid);
  await s.client.close();

  // Open almost immediately: joins an in-flight prefetch.
  out.immediate = [];
  const j = await startServer('bench-join', proj);
  runHook('bench-join', proj, JOIN);
  await sleep(200);
  for (const u of JOIN) out.immediate.push(await webFetch(j.client, u));
  await j.client.close();

  // Cache hits while a heavy page (nodejs.org fs docs, ~0.7 s to convert) is being prefetched.
  out.hitsDuringHeavy = [];
  const c = await startServer('bench-heavy', proj);
  runHook('bench-heavy', proj, ['https://example.com/']);
  await sleep(2000);
  runHook('bench-heavy', proj, ['https://nodejs.org/api/fs.html']);
  const until = performance.now() + 2500;
  while (performance.now() < until) {
    out.hitsDuringHeavy.push((await webFetch(c.client, 'https://example.com/')).ms);
    await sleep(20);
  }
  await c.client.close();

  // Baseline: same pages without a search. Runs last, so CDNs are warm (conservative).
  out.baseline = [];
  const b = await startServer('bench-base', proj);
  for (const u of [...GROUPS.flat(), ...JOIN]) out.baseline.push(await webFetch(b.client, u));
  out.rssAfterBaselineMb = rssMb(b.pid);
  await b.client.close();
} finally {
  for (const d of [home, proj, off]) rmSync(d, { recursive: true, force: true });
}

const base = Object.fromEntries(out.baseline.map(x => [x.url, x.ms]));
const hits = out.prefetched.filter(x => x.kind === 'hit');
const hitMs = hits.map(x => x.ms);
const baseMs = hits.map(x => base[x.url]);
const sum = a => a.reduce((s, x) => s + x, 0);
console.log(`hook (not enabled):  ${fmt(out.hookOffMs)}`);
console.log(`hook (enabled):      ${fmt(out.hookOnMs)}`);
console.log(`server ready:        ${out.startup.enabled.readyMs.toFixed(0)} ms enabled, ${out.startup.notEnabled.readyMs.toFixed(0)} ms not enabled`);
console.log(`server memory:       ${out.startup.enabled.idleRssMb.toFixed(0)} MB idle, ${out.rssAfterPrefetchMb.toFixed(0)} MB after prefetch, ${out.rssAfterBaselineMb.toFixed(0)} MB after baseline`);
console.log(`prefetched opens:    ${hits.length}/${out.prefetched.length} hits after ${THINK_MS} ms think time`);
console.log(`  hunch:             ${fmt(hitMs)}, total ${sum(hitMs).toFixed(0)} ms`);
console.log(`  on-demand:         ${fmt(baseMs)}, total ${sum(baseMs).toFixed(0)} ms`);
console.log(`hits during a heavy conversion: ${out.hitsDuringHeavy.length} calls, max ${Math.max(...out.hitsDuringHeavy).toFixed(0)} ms, ${fmt(out.hitsDuringHeavy)}`);
console.log('immediate opens (200 ms after search):');
for (const x of out.immediate) console.log(`  ${x.kind.padEnd(5)} ${x.ms.toFixed(0).padStart(6)} ms vs ${base[x.url].toFixed(0).padStart(6)} ms  ${x.url}`);
const i = process.argv.indexOf('--json');
if (i > 0 && process.argv[i + 1]) writeFileSync(process.argv[i + 1], JSON.stringify(out, null, 2));
