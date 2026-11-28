import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import { disable, enable } from '../src/cli.js';

let proj: string;
const settingsPath = () => join(proj, '.claude', 'settings.local.json');
const settings = () => JSON.parse(readFileSync(settingsPath(), 'utf8'));
const hunchJson = () => JSON.parse(readFileSync(join(proj, '.hunch.json'), 'utf8'));
const seed = (v: unknown) => { mkdirSync(join(proj, '.claude'), { recursive: true }); writeFileSync(settingsPath(), JSON.stringify(v)); };

beforeEach(() => { proj = mkdtempSync(join(tmpdir(), 'hunch-cli-')); });

test('enable adds deny and marks it managed; disable removes only it', () => {
  seed({ permissions: { deny: ['Bash(rm:*)'] }, model: 'x' });
  enable(proj);
  expect(settings().permissions.deny).toEqual(['Bash(rm:*)', 'WebFetch']);
  expect(hunchJson()).toMatchObject({ enabled: true, managedDenyRules: ['WebFetch'] });
  disable(proj);
  expect(settings()).toEqual({ permissions: { deny: ['Bash(rm:*)'] }, model: 'x' });
  expect(hunchJson().enabled).toBe(false);
});

test('pre-existing WebFetch deny is left alone on disable', () => {
  seed({ permissions: { deny: ['WebFetch'] } });
  enable(proj);
  expect(hunchJson().managedDenyRules).toBeUndefined();
  disable(proj);
  expect(settings().permissions.deny).toEqual(['WebFetch']);
});

test('creates files, keeps other .hunch.json keys, pretty prints', () => {
  writeFileSync(join(proj, '.hunch.json'), JSON.stringify({ tau: 0.2 }));
  const msg = enable(proj);
  expect(hunchJson()).toMatchObject({ tau: 0.2, enabled: true });
  expect(readFileSync(settingsPath(), 'utf8')).toBe('{\n  "permissions": {\n    "deny": [\n      "WebFetch"\n    ]\n  }\n}\n');
  expect(msg.endsWith('Restart Claude Code for this to take effect.')).toBe(true);
  expect(disable(proj).endsWith('Restart Claude Code for this to take effect.')).toBe(true);
});

test('invalid JSON settings: enable throws and file is unchanged', () => {
  mkdirSync(join(proj, '.claude'), { recursive: true });
  const bad = '{ "model": "x", }';
  writeFileSync(settingsPath(), bad);
  expect(() => enable(proj)).toThrow(/not valid JSON/);
  expect(readFileSync(settingsPath(), 'utf8')).toBe(bad);
  expect(existsSync(join(proj, '.hunch.json'))).toBe(false);
});

test('invalid JSON .hunch.json: enable throws and file is unchanged', () => {
  writeFileSync(join(proj, '.hunch.json'), '{ nope');
  expect(() => enable(proj)).toThrow(/not valid JSON/);
  expect(readFileSync(join(proj, '.hunch.json'), 'utf8')).toBe('{ nope');
});

test('permissions without deny: adds deny, keeps other keys; disable removes the empty deny', () => {
  seed({ permissions: { allow: ['Bash(ls)'] } });
  enable(proj);
  expect(settings().permissions).toEqual({ allow: ['Bash(ls)'], deny: ['WebFetch'] });
  disable(proj);
  expect(settings().permissions).toEqual({ allow: ['Bash(ls)'] });
  expect(hunchJson().createdDeny).toBeUndefined();
});

test('non-array deny or non-object permissions: throws, file unchanged', () => {
  for (const v of [{ permissions: { deny: 'WebFetch' } }, { permissions: [] }]) {
    seed(v);
    const before = readFileSync(settingsPath(), 'utf8');
    expect(() => enable(proj)).toThrow(/fix it and retry/);
    expect(readFileSync(settingsPath(), 'utf8')).toBe(before);
    expect(existsSync(join(proj, '.hunch.json'))).toBe(false);
  }
});
