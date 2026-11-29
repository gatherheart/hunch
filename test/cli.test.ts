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

test('enable registers the project and adds no deny rule; disable unregisters', () => {
  seed({ permissions: { deny: ['Bash(rm:*)'] }, model: 'x' });
  const before = readFileSync(settingsPath(), 'utf8');
  expect(enable(proj)).toContain('the built-in tools stay available');
  expect(readFileSync(settingsPath(), 'utf8')).toBe(before);
  expect(existsSync(hunchPath())).toBe(false);
  expect(projects()).toEqual({ [realpathSync(proj)]: true });
  expect(loadConfig(proj).enabled).toBe(true);
  disable(proj);
  expect(readFileSync(settingsPath(), 'utf8')).toBe(before);
  expect(projects()).toEqual({});
  expect(loadConfig(proj).enabled).toBe(false);
});

test('enable removes the WebFetch deny an older version added, keeps the user rules', () => {
  seed({ permissions: { deny: ['Bash(rm:*)', 'WebFetch'] }, model: 'x' });
  writeFileSync(hunchPath(), JSON.stringify({ tau: 0.2, managedDenyRules: ['WebFetch'] }));
  enable(proj);
  expect(settings()).toEqual({ permissions: { deny: ['Bash(rm:*)'] }, model: 'x' });
  expect(hunchJson()).toEqual({ tau: 0.2 });
});

test('disable also removes an older managed deny, and the deny list it created', () => {
  seed({ permissions: { allow: ['Bash(ls)'], deny: ['WebFetch'] } });
  writeFileSync(hunchPath(), JSON.stringify({ managedDenyRules: ['WebFetch'], createdDeny: true }));
  disable(proj);
  expect(settings().permissions).toEqual({ allow: ['Bash(ls)'] });
  expect(hunchJson()).toEqual({});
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


test('a user WebFetch deny is never touched', () => {
  seed({ permissions: { deny: ['WebFetch'] } });
  enable(proj);
  disable(proj);
  expect(settings().permissions.deny).toEqual(['WebFetch']);
});

test('drops legacy enabled key, keeps others, pretty prints; messages end with restart note', () => {
  writeFileSync(hunchPath(), JSON.stringify({ tau: 0.2, enabled: true }));
  expect(enable(proj).endsWith('Restart Claude Code for this to take effect.')).toBe(true);
  expect(readFileSync(hunchPath(), 'utf8')).toBe('{\n  "tau": 0.2\n}\n');
  expect(disable(proj).endsWith('Restart Claude Code for this to take effect.')).toBe(true);
});

test('older managed rule with invalid settings: enable throws, nothing is written', () => {
  for (const v of ['{ "model": "x", }', JSON.stringify({ permissions: { deny: 'WebFetch' } }), JSON.stringify({ permissions: [] })]) {
    mkdirSync(join(proj, '.claude'), { recursive: true });
    writeFileSync(settingsPath(), v);
    writeFileSync(hunchPath(), JSON.stringify({ managedDenyRules: ['WebFetch'] }));
    expect(() => enable(proj)).toThrow(/not valid JSON|fix it and retry/);
    expect(readFileSync(settingsPath(), 'utf8')).toBe(v);
    expect(hunchJson()).toEqual({ managedDenyRules: ['WebFetch'] });
    expect(existsSync(projectsPath())).toBe(false);
  }
});
