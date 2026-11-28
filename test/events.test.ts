import { afterEach, beforeEach, expect, test } from 'vitest';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLog } from '../src/events.js';

let dir: string;
let prev: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hunch-ev-'));
  prev = process.env.HUNCH_HOME;
  process.env.HUNCH_HOME = dir;
});
afterEach(() => {
  if (prev === undefined) delete process.env.HUNCH_HOME; else process.env.HUNCH_HOME = prev;
  rmSync(dir, { recursive: true, force: true });
});

test('append/readAll roundtrip and rotation', () => {
  const log = new EventLog(join(dir, 'events.jsonl'), 200);
  for (let i = 0; i < 10; i++) log.append({ t: i, type: 'search', session: 's' });
  expect(log.readAll().map(e => e.t)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(existsSync(join(dir, 'events.1.jsonl'))).toBe(true);
});

test('bad lines skipped', () => {
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, 'oops\n');
  const log = new EventLog(p);
  log.append({ t: 1, type: 'search', session: 's' });
  expect(log.readAll()).toHaveLength(1);
});

test('creates missing parent dir and defaults to home', () => {
  const log = new EventLog();
  log.append({ t: 1, type: 'hit', session: 's' });
  expect(existsSync(join(dir, 'events.jsonl'))).toBe(true);
  const nested = new EventLog(join(dir, 'a', 'b', 'events.jsonl'));
  nested.append({ t: 2, type: 'hit', session: 's' });
  expect(nested.readAll()).toHaveLength(1);
});

test('readAll on missing file returns empty', () => {
  expect(new EventLog(join(dir, 'none.jsonl')).readAll()).toEqual([]);
});

test('creates hunch home with mode 0700', () => {
  const home = join(dir, 'fresh');
  process.env.HUNCH_HOME = home;
  new EventLog().append({ t: 1, type: 'search', session: 's' });
  if (process.platform !== 'win32') expect(statSync(home).mode & 0o777).toBe(0o700);
});
