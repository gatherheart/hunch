// A/B test with real Claude Code sessions: hunch enabled vs. not enabled.
// Spends API tokens. Usage:
//   npm run build && node bench/ab.mjs --limit 20 --repeats 1 --model sonnet [--hint]
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'dist/cli.js');
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const prompts = JSON.parse(readFileSync(arg('prompts', join(ROOT, 'bench/prompts.json')), 'utf8')).slice(0, Number(arg('limit', 20)));
const repeats = Number(arg('repeats', 1));
const model = arg('model', 'sonnet');
const budget = arg('budget', '1');
const timeoutMs = Number(arg('timeout', 300)) * 1000;
const SUFFIX = ' Use web search, then read at least one source page before answering. Answer in two or three sentences and cite the URL you read.';

// Short temp root: Unix socket paths must stay under ~104 bytes.
const root = mkdtempSync(join(tmpdir(), 'hab-'));
const arms = {
  on: { home: join(root, 'on'), proj: join(root, 'pon') },
  off: { home: join(root, 'off'), proj: join(root, 'poff') },
};
for (const a of Object.values(arms)) { mkdirSync(a.home); mkdirSync(a.proj); }
const outFile = join(root, 'runs.jsonl');

// Do not leak this shell's Claude session vars into the runs.
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CLAUDE_')));

const FETCH = new Set(['WebFetch', 'mcp__plugin_hunch_hunch__web_fetch']);
execFileSync('node', [CLI, 'enable', '--project', arms.on.proj], { env: { ...baseEnv, HUNCH_HOME: arms.on.home } });
// --hint: the "on" arm also tells Claude which results are prefetched.
if (process.argv.includes('--hint')) writeFileSync(join(arms.on.proj, '.hunch.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(arms.on.proj, '.hunch.json'), 'utf8')), hint: true }));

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
    createInterface({ input: child.stdout }).on('line', line => {
      const now = performance.now() - t0;
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.type === 'result') result = m;
      const content = m.message?.content;
      if (!Array.isArray(content)) return;
      for (const c of content) {
        if (c.type === 'tool_use') pending.set(c.id, { name: c.name, start: now });
        if (c.type === 'tool_result' && pending.has(c.tool_use_id)) {
          const p = pending.get(c.tool_use_id);
          tools.push({ name: p.name, ms: now - p.start, error: !!c.is_error });
        }
      }
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({
        arm, prompt, code, wallMs: performance.now() - t0,
        durationMs: result?.duration_ms, turns: result?.num_turns, costUsd: result?.total_cost_usd, error: result?.is_error ?? true,
        searches: tools.filter(t => t.name === 'WebSearch').length,
        fetches: tools.filter(t => FETCH.has(t.name)).map(t => t.ms),
        fetchTool: [...new Set(tools.filter(t => FETCH.has(t.name)).map(t => t.name))],
      });
    });
  });
}

const runs = [];
console.log(`results: ${root}`);
for (let r = 0; r < repeats; r++) {
  for (let i = 0; i < prompts.length; i++) {
    // Alternate which arm goes first to spread time-of-day effects.
    const order = (i + r) % 2 === 0 ? ['on', 'off'] : ['off', 'on'];
    for (const arm of order) {
      const x = await runOnce(arm, prompts[i]);
      runs.push(x);
      appendFileSync(outFile, JSON.stringify(x) + '\n');
      console.log(`${arm.padEnd(3)} #${i + 1} ${(x.wallMs / 1000).toFixed(1)}s fetches=${x.fetches.length} cost=$${(x.costUsd ?? 0).toFixed(3)}${x.error ? ' ERROR' : ''}`);
    }
  }
}

const med = a => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const p90 = a => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]; };
const sum = a => a.reduce((s, x) => s + x, 0);
const lines = ['', 'Arm  Runs  Errors  Task median  Task mean  Fetch median  Fetch p90  Fetches/run  Cost'];
for (const arm of ['on', 'off']) {
  const xs = runs.filter(x => x.arm === arm);
  const ok = xs.filter(x => !x.error);
  const f = ok.flatMap(x => x.fetches);
  lines.push(`${arm.padEnd(5)}${String(xs.length).padEnd(6)}${String(xs.length - ok.length).padEnd(8)}${(med(ok.map(x => x.wallMs)) / 1000).toFixed(1).padStart(10)}s ${(sum(ok.map(x => x.wallMs)) / ok.length / 1000).toFixed(1).padStart(9)}s ${med(f).toFixed(0).padStart(11)}ms ${p90(f).toFixed(0).padStart(8)}ms ${(f.length / (ok.length || 1)).toFixed(1).padStart(11)}  $${sum(xs.map(x => x.costUsd ?? 0)).toFixed(2)}`);
}
const env = { ...baseEnv, HUNCH_HOME: arms.on.home };
lines.push('', '--- hunch stats (enabled arm) ---', execFileSync('node', [CLI, 'stats', '--project', arms.on.proj], { env }).toString().trim());
lines.push('', '--- model replay (enabled arm log) ---', execFileSync('node', [CLI, 'replay', '--project', arms.on.proj], { env }).toString().trim());
const report = lines.join('\n');
console.log(report);
writeFileSync(join(root, 'summary.txt'), report + '\n');
