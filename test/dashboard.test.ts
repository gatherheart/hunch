import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { dashboardSwitch, startDashboard } from '../src/dashboard.js';
import { EventLog, type HunchEvent } from '../src/events.js';

const ev = (type: HunchEvent['type'], o: Partial<HunchEvent> = {}): HunchEvent => ({ t: 1, type, session: 'A', ...o });
let next = 18400 + Math.floor(Math.random() * 500);

test('serves stats json', async () => {
  const port = next++;
  const evs = [ev('hit'), ev('join', { session: 'B' }), ev('miss'), ...Array.from({ length: 60 }, () => ev('search'))];
  const ranks = [{ rank: 1, confidence: 0.3, admitted: true }];
  const d = await startDashboard(port, () => evs, () => ranks);
  const res = await fetch(`http://127.0.0.1:${port}/api/stats`);
  const j = await res.json();
  expect(j.all.fetches).toBe(3);
  expect(Object.keys(j.sessions).sort()).toEqual(['A', 'B']);
  expect(j.sessions.B.joins).toBe(1);
  expect(j.ranks).toEqual(ranks);
  expect(j.recent.length).toBe(50);
  await d!.close();
});

test('serves html with CSP', async () => {
  const port = next++;
  const d = await startDashboard(port, () => [], () => []);
  const res = await fetch(`http://127.0.0.1:${port}/`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/html');
  expect(res.headers.get('content-security-policy')).toBe("default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  expect(await res.text()).not.toContain('innerHTML');
  expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404);
  await d!.close();
});

test('port in use gives null, no throw', async () => {
  const port = next++;
  const blocker = createServer();
  await new Promise<void>(r => blocker.listen(port, '127.0.0.1', r));
  expect(await startDashboard(port, () => [], () => [])).toBeNull();
  await new Promise(r => blocker.close(r));
});

const status = (port: number, host: string) => new Promise<number>((resolve, reject) => {
  const r = request({ host: '127.0.0.1', port, path: '/api/stats', headers: { host } }, res => { res.resume(); resolve(res.statusCode ?? 0); });
  r.on('error', reject); r.end();
});

test('rejects foreign Host headers', async () => {
  const port = next++;
  const d = await startDashboard(port, () => [], () => []);
  expect(await status(port, `evil.example:${port}`)).toBe(403);
  expect(await status(port, 'localhost:1')).toBe(403);
  expect(await status(port, `127.0.0.1:${port}`)).toBe(200);
  expect(await status(port, `localhost:${port}`)).toBe(200);
  expect(await status(port, `[::1]:${port}`)).toBe(200);
  await d!.close();
});

test('malformed events file still returns 200', async () => {
  const port = next++;
  const file = join(mkdtempSync(join(tmpdir(), 'hunch-dash-')), 'events.jsonl');
  writeFileSync(file, 'not json\n{"t":1,"type":"hit","session":"A","url":5}\n{"t":2,"type":"miss","session":"A","host":{}}\n');
  const log = new EventLog(file);
  const d = await startDashboard(port, () => log.readAll(), () => []);
  const res = await fetch(`http://127.0.0.1:${port}/api/stats`);
  expect(res.status).toBe(200);
  expect((await res.json()).all.fetches).toBe(2);
  await d!.close();
});

test('dashboardSwitch starts on enable and closes on disable', async () => {
  let started = 0; let closed = 0;
  const sw = dashboardSwitch(async () => { started++; return { close: async () => { closed++; } }; });
  await sw.set(false);
  expect(started).toBe(0);
  await Promise.all([sw.set(true), sw.set(true)]);
  expect([started, closed]).toEqual([1, 0]);
  await sw.set(false);
  expect([started, closed]).toEqual([1, 1]);
  await sw.set(true);
  await sw.set(false);
  expect([started, closed]).toEqual([2, 2]);
});

test('dashboardSwitch retries when the port was taken', async () => {
  let n = 0;
  const sw = dashboardSwitch(async () => (++n === 1 ? null : { close: async () => {} }));
  await sw.set(true);
  await sw.set(true);
  expect(n).toBe(2);
});
