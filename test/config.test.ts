import { afterEach, beforeEach, expect, test } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, loadConfig } from '../src/config.js';

let tmp: string;
let proj: string;
let saved: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hunch-cfg-'));
  proj = join(tmp, 'proj');
  mkdirSync(proj);
  saved = process.env.HUNCH_HOME;
  process.env.HUNCH_HOME = join(tmp, 'home');
  mkdirSync(process.env.HUNCH_HOME);
});

afterEach(() => {
  if (saved === undefined) delete process.env.HUNCH_HOME;
  else process.env.HUNCH_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

test('defaults match spec', () => {
  expect(DEFAULTS).toMatchObject({ enabled: false, tau: 0.15, perSearchBudget: 5,
    coldStartConfidence: 0.3, coldStartRanks: 3, coldStartSearches: 20,
    maxConcurrent: 4, perHostConcurrent: 2, maxBytes: 2 * 1024 * 1024,
    timeoutMs: 15000, freshnessMs: 600000, defaultMaxChars: 20000, dashboardPort: 7337 });
});

test('project overrides global overrides defaults', () => {
  writeFileSync(join(process.env.HUNCH_HOME!, 'config.json'), '{"tau":0.2,"enabled":true}');
  writeFileSync(join(proj, '.hunch.json'), '{"tau":0.25}');
  expect(loadConfig(proj)).toMatchObject({ tau: 0.25, enabled: true });
});

test('invalid JSON is ignored', () => {
  writeFileSync(join(proj, '.hunch.json'), '{bad');
  expect(loadConfig(proj).tau).toBe(0.15);
});
