import { afterEach, beforeEach, expect, test } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, hunchHome, loadConfig } from '../src/config.js';

let tmp: string;
let proj: string;
let saved: string | undefined;
const home = () => process.env.HUNCH_HOME!;
const register = (dir: string) => writeFileSync(join(home(), 'projects.json'), JSON.stringify({ [realpathSync(dir)]: true }));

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
    coldStartConfidence: 0.3, coldStartRanks: 2, coldStartSearches: 20,
    maxConcurrent: 4, perHostConcurrent: 2, maxBytes: 2 * 1024 * 1024,
    timeoutMs: 15000, freshnessMs: 600000, defaultMaxChars: 20000, excerptChars: 6000, dashboardPort: 7337, hint: false, prefetch: true });
});

test('project tuning overrides global overrides defaults', () => {
  writeFileSync(join(home(), 'config.json'), '{"tau":0.2,"enabled":true,"maxConcurrent":8}');
  writeFileSync(join(proj, '.hunch.json'), '{"tau":0.25}');
  expect(loadConfig(proj)).toMatchObject({ tau: 0.25, enabled: true, maxConcurrent: 8 });
});

test('invalid JSON is ignored', () => {
  writeFileSync(join(proj, '.hunch.json'), '{bad');
  expect(loadConfig(proj).tau).toBe(0.15);
});

test('project .hunch.json cannot enable hunch', () => {
  writeFileSync(join(proj, '.hunch.json'), '{"enabled":true}');
  expect(loadConfig(proj).enabled).toBe(false);
});

test('registered project is enabled, also through a symlink', () => {
  register(proj);
  expect(loadConfig(proj).enabled).toBe(true);
  const link = join(tmp, 'link');
  symlinkSync(proj, link);
  expect(loadConfig(link).enabled).toBe(true);
  expect(loadConfig(tmp).enabled).toBe(false);
});

test('projects.json entries must be true', () => {
  writeFileSync(join(home(), 'projects.json'), JSON.stringify({ [realpathSync(proj)]: 'yes' }));
  expect(loadConfig(proj).enabled).toBe(false);
});

test('string "false" for global enabled gives false', () => {
  writeFileSync(join(home(), 'config.json'), '{"enabled":"false"}');
  expect(loadConfig(proj).enabled).toBe(false);
});

test('wrong types and bad numbers fall back to defaults', () => {
  writeFileSync(join(proj, '.hunch.json'), '{"tau":"x","maxConcurrent":0,"timeoutMs":-5,"perSearchBudget":null}');
  writeFileSync(join(home(), 'config.json'), '{"maxBytes":"big","freshnessMs":1e999}');
  expect(loadConfig(proj)).toMatchObject({ tau: 0.15, maxConcurrent: 4, timeoutMs: 15000, perSearchBudget: 5,
    maxBytes: DEFAULTS.maxBytes, freshnessMs: DEFAULTS.freshnessMs });
});

test('unknown keys are not copied', () => {
  writeFileSync(join(proj, '.hunch.json'), '{"managedDenyRules":["WebFetch"],"createdDeny":true}');
  expect(Object.keys(loadConfig(proj)).sort()).toEqual(Object.keys(DEFAULTS).sort());
});

test('empty HUNCH_HOME is treated as unset', () => {
  process.env.HUNCH_HOME = '';
  expect(hunchHome()).not.toBe('');
  expect(hunchHome().endsWith('.hunch')).toBe(true);
});
