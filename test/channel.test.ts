import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { channelPath, serveChannel, sendToChannel } from '../src/channel.js';

let dir: string;
let prev: string | undefined;
beforeEach(() => { prev = process.env.HUNCH_HOME; dir = mkdtempSync(join(tmpdir(), 'hunch-ch-')); process.env.HUNCH_HOME = dir; });
afterEach(() => {
  if (prev === undefined) delete process.env.HUNCH_HOME; else process.env.HUNCH_HOME = prev;
  rmSync(dir, { recursive: true, force: true });
});

test('roundtrip on first key', async () => {
  const got: unknown[] = []; const s = await serveChannel(['sess-a'], m => got.push(m));
  expect(await sendToChannel(['sess-a'], { x: 1 }, 300)).toBe(true);
  await vi.waitFor(() => expect(got).toEqual([{ x: 1 }])); await s.close();
});

test('falls back to second key (session id changed after /clear)', async () => {
  const got: unknown[] = []; const s = await serveChannel(['old-sess', 'pid-123'], m => got.push(m));
  expect(await sendToChannel(['new-sess', 'pid-123'], { y: 2 }, 300)).toBe(true);
  await vi.waitFor(() => expect(got).toEqual([{ y: 2 }])); await s.close();
});

test('no server -> false within timeout', async () => {
  const t = Date.now(); expect(await sendToChannel(['nobody'], {}, 300)).toBe(false);
  expect(Date.now() - t).toBeLessThan(400);
});

test('stale socket file is replaced and removed on close', async () => {
  const p = channelPath('k');
  mkdirSync(join(dir, 'run'), { recursive: true });
  writeFileSync(p, 'stale');
  const got: unknown[] = []; const s = await serveChannel(['k'], m => got.push(m));
  expect(await sendToChannel(['k'], { z: 3 }, 300)).toBe(true);
  await vi.waitFor(() => expect(got).toEqual([{ z: 3 }]));
  await s.close();
  expect(existsSync(p)).toBe(false);
});

test('path is short and hashed', () => {
  expect(channelPath('some-long-session-id').length).toBeLessThan(100);
});
