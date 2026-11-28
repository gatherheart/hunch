import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, statSync } from 'node:fs';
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

test('creates hunch home and run dir with mode 0700', async () => {
  process.env.HUNCH_HOME = join(dir, 'fresh');
  const s = await serveChannel(['m'], () => {});
  if (process.platform !== 'win32') {
    expect(statSync(join(dir, 'fresh')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'fresh', 'run')).mode & 0o777).toBe(0o700);
  }
  await s.close();
});

test('a later server error does not crash', async () => {
  const s = await serveChannel(['e'], () => {});
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const servers = s.servers;
  expect(() => servers[0].emit('error', new Error('boom'))).not.toThrow();
  spy.mockRestore();
  await s.close();
});

test.skipIf(process.platform === 'win32')('too-long socket path fails with a clear error', async () => {
  process.env.HUNCH_HOME = join(dir, 'x'.repeat(80));
  await expect(serveChannel(['a', 'b'], () => {})).rejects.toThrow(/socket path too long.*shorter HUNCH_HOME/);
});
