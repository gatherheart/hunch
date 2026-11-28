import { createServer } from 'node:net';
import { expect, test } from 'vitest';
import { startDashboard } from '../src/dashboard.js';
import type { HunchEvent } from '../src/events.js';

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
  expect(res.headers.get('content-security-policy')).toBe("default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'");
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
