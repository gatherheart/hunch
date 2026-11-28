import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { EventLog } from './events.js';
import { Predictor } from './predictor.js';
import { computeStats, formatStats } from './stats.js';

const RULE = 'WebFetch';
const RESTART = 'Restart Claude Code for this to take effect.';

type Json = Record<string, any>;

// {} only for a missing file; invalid JSON throws before anything is written.
function readObj(file: string): Json {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (e: any) {
    if (e?.code === 'ENOENT') return {};
    throw e;
  }
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* fall through */ }
  throw new Error(`${file} is not valid JSON; fix it and retry`);
}

// Write via temp file, then rename.
function writeObj(file: string, v: Json): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n');
  renameSync(tmp, file);
}

// Validates the shape; never replaces a user's value.
function denyList(settings: Json, file: string): { perms: Json; deny: unknown[] | null } {
  const p = settings.permissions;
  if (p === undefined) return { perms: {}, deny: null };
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`${file}: "permissions" is not an object; fix it and retry`);
  if (p.deny === undefined) return { perms: p, deny: null };
  if (!Array.isArray(p.deny)) throw new Error(`${file}: "permissions.deny" is not an array; fix it and retry`);
  return { perms: p, deny: p.deny };
}

export function enable(projectDir: string): string {
  const hunchFile = join(projectDir, '.hunch.json');
  const settingsFile = join(projectDir, '.claude', 'settings.local.json');
  const hunch = readObj(hunchFile);
  const settings = readObj(settingsFile);
  const { perms, deny: existing } = denyList(settings, settingsFile);

  const deny = existing ? [...existing] : [];
  const added = !deny.includes(RULE);
  if (added) deny.push(RULE);

  hunch.enabled = true;
  if (added) {
    const managed: unknown[] = Array.isArray(hunch.managedDenyRules) ? hunch.managedDenyRules : [];
    if (!managed.includes(RULE)) managed.push(RULE);
    hunch.managedDenyRules = managed;
    if (!existing) hunch.createdDeny = true;
  }
  // Track the rule first so a failure never leaves it untracked.
  writeObj(hunchFile, hunch);
  if (added) writeObj(settingsFile, { ...settings, permissions: { ...perms, deny } });
  return `hunch enabled for this project. The built-in WebFetch tool is denied so web_fetch is used instead.\n${RESTART}`;
}

export function disable(projectDir: string): string {
  const hunchFile = join(projectDir, '.hunch.json');
  const settingsFile = join(projectDir, '.claude', 'settings.local.json');
  const hunch = readObj(hunchFile);
  const managed: unknown[] = Array.isArray(hunch.managedDenyRules) ? hunch.managedDenyRules : [];

  if (managed.length) {
    const settings = readObj(settingsFile);
    const { perms, deny } = denyList(settings, settingsFile);
    if (deny) {
      const kept = deny.filter(r => !managed.includes(r));
      const next: Json = { ...perms, deny: kept };
      if (!kept.length && hunch.createdDeny) delete next.deny;
      writeObj(settingsFile, { ...settings, permissions: next });
    }
  }
  delete hunch.managedDenyRules;
  delete hunch.createdDeny;
  hunch.enabled = false;
  writeObj(hunchFile, hunch);
  return `hunch disabled for this project. Managed deny rules were removed.\n${RESTART}`;
}

function stats(projectDir: string): string {
  const cfg = loadConfig(projectDir);
  const events = new EventLog().readAll();
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  const session = sid ? computeStats(events, sid) : null;
  const predictor = Predictor.fromEvents(events, cfg);
  const ranks = [1, 2, 3, 4, 5].map(rank => {
    const confidence = predictor.confidence(rank);
    return { rank, confidence, admitted: confidence >= cfg.tau };
  });
  return formatStats(session, computeStats(events), ranks);
}

function main(argv: string[]): void {
  try { run(argv); } catch (e) {
    console.log(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

function run(argv: string[]): void {
  const cmd = argv[0];
  const i = argv.indexOf('--project');
  const project = i >= 0 && argv[i + 1] ? argv[i + 1] : process.cwd();
  if (cmd === 'enable') console.log(enable(project));
  else if (cmd === 'disable') console.log(disable(project));
  else if (cmd === 'stats') console.log(stats(project));
  else if (cmd === 'dashboard') console.log(`http://127.0.0.1:${loadConfig(project).dashboardPort}/`);
  else { console.error('usage: hunch <enable|disable|stats|dashboard> [--project <dir>]'); process.exitCode = 1; }
}

// Run only when executed directly (resolve symlinks).
function isDirect(): boolean {
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); } catch { return false; }
}
if (isDirect()) main(process.argv.slice(2));
