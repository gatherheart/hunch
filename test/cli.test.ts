import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { disable, enable } from '../src/cli.js';
import { loadConfig } from '../src/config.js';

let proj: string;
let home: string;
let prev: string | undefined;
const settingsPath = () => join(proj, '.claude', 'settings.local.json');
const settings = () => JSON.parse(readFileSync(settingsPath(), 'utf8'));
const hunchPath = () => join(proj, '.hunch.json');
const hunchJson = () => JSON.parse(readFileSync(hunchPath(), 'utf8'));
const projectsPath = () => join(home, 'projects.json');
const projects = () => JSON.parse(readFileSync(projectsPath(), 'utf8'));
const seed = (v: unknown) => { mkdirSync(join(proj, '.claude'), { recursive: true }); writeFileSync(settingsPath(), JSON.stringify(v)); };

beforeEach(() => {
  proj = mkdtempSync(join(tmpdir(), 'hunch-cli-'));
  home = join(mkdtempSync(join(tmpdir(), 'hunch-clih-')), 'home');
  prev = process.env.HUNCH_HOME;
  process.env.HUNCH_HOME = home;
});
afterEach(() => {
  if (prev === undefined) delete process.env.HUNCH_HOME; else process.env.HUNCH_HOME = prev;
  rmSync(proj, { recursive: true, force: true });
});

test('enable registers the project and marks deny managed; disable removes only it', () => {
  seed({ permissions: { deny: ['Bash(rm:*)'] }, model: 'x' });
  enable(proj);
  expect(settings().permissions.deny).toEqual(['Bash(rm:*)', 'WebFetch']);
  expect(hunchJson()).toEqual({ managedDenyRules: ['WebFetch'] });
  expect(projects()).toEqual({ [realpathSync(proj)]: true });
  expect(loadConfig(proj).enabled).toBe(true);
  disable(proj);
  expect(settings()).toEqual({ permissions: { deny: ['Bash(rm:*)'] }, model: 'x' });
  expect(projects()).toEqual({});
  expect(loadConfig(proj).enabled).toBe(false);
});

test('hunch home is created with mode 0700', () => {
  enable(proj);
  if (process.platform !== 'win32') expect(statSync(home).mode & 0o777).toBe(0o700);
});

test('enable through a symlink registers the real path', () => {
  const link = join(mkdtempSync(join(tmpdir(), 'hunch-lnk-')), 'p');
  symlinkSync(proj, link);
  enable(link);
  expect(Object.keys(projects())).toEqual([realpathSync(proj)]);
  expect(loadConfig(proj).enabled).toBe(true);
});

test('other registered projects are kept', () => {
  mkdirSync(home, { recursive: true });
  writeFileSync(projectsPath(), JSON.stringify({ '/other': true }));
  enable(proj);
  disable(proj);
  expect(projects()).toEqual({ '/other': true });
});

test('pre-existing WebFetch deny is left alone on disable', () => {
  seed({ permissions: { deny: ['WebFetch'] } });
  enable(proj);
  expect(existsSync(hunchPath())).toBe(false);
  disable(proj);
  expect(settings().permissions.deny).toEqual(['WebFetch']);
});

test('keeps other .hunch.json keys, drops legacy enabled, pretty prints', () => {
  writeFileSync(hunchPath(), JSON.stringify({ tau: 0.2, enabled: true }));
  const msg = enable(proj);
  expect(hunchJson()).toEqual({ tau: 0.2, managedDenyRules: ['WebFetch'], createdDeny: true });
  expect(readFileSync(settingsPath(), 'utf8')).toBe('{\n  "permissions": {\n    "deny": [\n      "WebFetch"\n    ]\n  }\n}\n');
  expect(msg.endsWith('Restart Claude Code for this to take effect.')).toBe(true);
  expect(disable(proj).endsWith('Restart Claude Code for this to take effect.')).toBe(true);
  expect(hunchJson()).toEqual({ tau: 0.2 });
});

test('invalid JSON settings: enable throws and nothing is written', () => {
  mkdirSync(join(proj, '.claude'), { recursive: true });
  const bad = '{ "model": "x", }';
  writeFileSync(settingsPath(), bad);
  expect(() => enable(proj)).toThrow(/not valid JSON/);
  expect(readFileSync(settingsPath(), 'utf8')).toBe(bad);
  expect(existsSync(hunchPath())).toBe(false);
  expect(existsSync(projectsPath())).toBe(false);
});

test('invalid JSON .hunch.json: enable throws and file is unchanged', () => {
  writeFileSync(hunchPath(), '{ nope');
  expect(() => enable(proj)).toThrow(/not valid JSON/);
  expect(readFileSync(hunchPath(), 'utf8')).toBe('{ nope');
  expect(existsSync(projectsPath())).toBe(false);
});

test('invalid JSON projects.json: enable throws, nothing is written', () => {
  mkdirSync(home, { recursive: true });
  writeFileSync(projectsPath(), '[1');
  expect(() => enable(proj)).toThrow(/not valid JSON/);
  expect(existsSync(settingsPath())).toBe(false);
  expect(readFileSync(projectsPath(), 'utf8')).toBe('[1');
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
    expect(existsSync(hunchPath())).toBe(false);
    expect(existsSync(projectsPath())).toBe(false);
  }
});
