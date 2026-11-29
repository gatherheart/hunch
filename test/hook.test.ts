import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { serveChannel } from '../src/channel.js';
import { runHook, STEER } from '../src/hook.js';
import { readFileSync } from 'node:fs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/websearch-post-tool-use.json', import.meta.url), 'utf8'));

let home: string; let proj: string; let prev: string | undefined;
beforeEach(() => {
  prev = process.env.HUNCH_HOME;
  home = mkdtempSync(join(tmpdir(), 'hunch-hk-')); proj = mkdtempSync(join(tmpdir(), 'hunch-pj-'));
  process.env.HUNCH_HOME = home;
});
afterEach(() => {
  if (prev === undefined) delete process.env.HUNCH_HOME; else process.env.HUNCH_HOME = prev;
  rmSync(home, { recursive: true, force: true }); rmSync(proj, { recursive: true, force: true });
});

const register = () => writeFileSync(join(home, 'projects.json'), JSON.stringify({ [realpathSync(proj)]: true }));
const input = (over: object = {}) => ({ session_id: 's1', cwd: proj, tool_name: 'WebSearch', tool_response: fixture.tool_response, ...over });

test('enabled project: sends SearchMessage', async () => {
  register();
  const got: any[] = []; const s = await serveChannel(['s1'], m => got.push(m));
  await runHook(input(), { HUNCH_HOME: home });
  await vi.waitFor(() => expect(got).toHaveLength(1));
  expect(got[0]).toMatchObject({ type: 'search', sessionId: 's1', query: fixture.tool_response.query });
  expect(got[0].urls.length).toBeGreaterThan(0);
  await s.close();
});

test('falls back to pid key', async () => {
  register();
  const got: any[] = []; const s = await serveChannel(['pid-42'], m => got.push(m));
  await runHook(input({ session_id: 'other' }), { CLAUDE_PID: '42' });
  await vi.waitFor(() => expect(got).toHaveLength(1));
  await s.close();
});

test('CLAUDE_PROJECT_DIR takes precedence over cwd', async () => {
  register();
  const got: any[] = []; const s = await serveChannel(['s1'], m => got.push(m));
  await runHook(input({ cwd: join(proj, 'nowhere') }), { CLAUDE_PROJECT_DIR: proj });
  await vi.waitFor(() => expect(got).toHaveLength(1));
  await s.close();
});

test('disabled project: sends nothing', async () => {
  writeFileSync(join(proj, '.hunch.json'), '{"enabled":true}'); // ignored
  const got: any[] = []; const s = await serveChannel(['s1'], m => got.push(m));
  await runHook(input(), {});
  await new Promise(r => setTimeout(r, 100));
  expect(got).toEqual([]); await s.close();
});

test('other tool: sends nothing', async () => {
  register();
  const got: any[] = []; const s = await serveChannel(['s1'], m => got.push(m));
  await runHook(input({ tool_name: 'WebFetch' }), {});
  await new Promise(r => setTimeout(r, 100));
  expect(got).toEqual([]); await s.close();
});

test.each([null, 'x', {}, { tool_name: 'WebSearch' }, { tool_name: 'WebSearch', session_id: 5, tool_response: {} }])(
  'bad input %j does not throw', async v => { await runHook(v, {}); });

test('process: malformed stdin exits 0 with empty stdout/stderr', () => {
  const r = spawnSync('npx', ['tsx', 'src/hook.ts'], { input: '{not json', encoding: 'utf8' });
  expect(r.status).toBe(0); expect(r.stdout + r.stderr).toBe('');
}, 30000);

test('server hint follows the steering line', async () => {
  register();
  const s = await serveChannel(['s1'], () => ({ hint: '[hunch] Search results #1 (a.com) are being prefetched; web_fetch on them returns faster.' }));
  const out = JSON.parse((await runHook(input(), {}))!);
  expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
  expect(out.hookSpecificOutput.additionalContext).toBe(`${STEER}\n[hunch] Search results #1 (a.com) are being prefetched; web_fetch on them returns faster.`);
  await s.close();
});

test('no hint, bad hint, oversized hint or no server: steering line only', async () => {
  register();
  const only = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: STEER } });
  for (const reply of [undefined, { hint: 5 }, { hint: '' }, { hint: 'x'.repeat(2000) }]) {
    const s = await serveChannel(['s1'], () => reply);
    expect(await runHook(input(), {})).toBe(only);
    await s.close();
  }
  expect(await runHook(input(), {})).toBe(only);
});
