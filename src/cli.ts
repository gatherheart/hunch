import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { EventLog } from './events.js';
import { Predictor } from './predictor.js';
import { computeStats, formatStats } from './stats.js';

const RULE = 'WebFetch';
const RESTART = 'Restart Claude Code for this to take effect.';

type Json = Record<string, any>;

function readObj(file: string): Json {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

function writeObj(file: string, v: Json): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(v, null, 2) + '\n');
}

export function enable(projectDir: string): string {
  const hunchFile = join(projectDir, '.hunch.json');
  const settingsFile = join(projectDir, '.claude', 'settings.local.json');
  const hunch = readObj(hunchFile);
  const settings = readObj(settingsFile);

  const perms: Json = settings.permissions && typeof settings.permissions === 'object' ? settings.permissions : {};
  const deny: unknown[] = Array.isArray(perms.deny) ? perms.deny : [];
  let added = false;
  if (!deny.includes(RULE)) { deny.push(RULE); added = true; }
  settings.permissions = { ...perms, deny };
  writeObj(settingsFile, settings);

  hunch.enabled = true;
  if (added) {
    const managed: unknown[] = Array.isArray(hunch.managedDenyRules) ? hunch.managedDenyRules : [];
    if (!managed.includes(RULE)) managed.push(RULE);
    hunch.managedDenyRules = managed;
  }
  writeObj(hunchFile, hunch);
  return `hunch enabled for this project. The built-in WebFetch tool is denied so web_fetch is used instead.\n${RESTART}`;
}

export function disable(projectDir: string): string {
  const hunchFile = join(projectDir, '.hunch.json');
  const settingsFile = join(projectDir, '.claude', 'settings.local.json');
  const hunch = readObj(hunchFile);
  const managed: unknown[] = Array.isArray(hunch.managedDenyRules) ? hunch.managedDenyRules : [];

  if (managed.length) {
    const settings = readObj(settingsFile);
    const perms = settings.permissions;
    if (perms && typeof perms === 'object' && Array.isArray(perms.deny)) {
      perms.deny = perms.deny.filter((r: unknown) => !managed.includes(r));
      writeObj(settingsFile, settings);
    }
  }
  delete hunch.managedDenyRules;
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
