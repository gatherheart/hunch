import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { isDirectRun } from '../src/direct.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hunch-dr-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('true through a symlinked directory', () => {
  const real = join(dir, 'real');
  mkdirSync(real);
  writeFileSync(join(real, 'hook.js'), '');
  symlinkSync(real, join(dir, 'link'));
  expect(isDirectRun(pathToFileURL(join(real, 'hook.js')).href, join(dir, 'link', 'hook.js'))).toBe(true);
  expect(isDirectRun(pathToFileURL(join(dir, 'link', 'hook.js')).href, join(real, 'hook.js'))).toBe(true);
});

test('false for another file or a missing path', () => {
  writeFileSync(join(dir, 'a.js'), '');
  writeFileSync(join(dir, 'b.js'), '');
  const a = pathToFileURL(join(dir, 'a.js')).href;
  expect(isDirectRun(a, join(dir, 'b.js'))).toBe(false);
  expect(isDirectRun(a, join(dir, 'nope.js'))).toBe(false);
  expect(isDirectRun(a, undefined)).toBe(false);
});
