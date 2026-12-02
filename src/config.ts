import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface HunchConfig {
  enabled: boolean; tau: number; perSearchBudget: number;
  coldStartConfidence: number; coldStartRanks: number; coldStartSearches: number;
  maxConcurrent: number; perHostConcurrent: number;
  maxBytes: number; timeoutMs: number; freshnessMs: number;
  defaultMaxChars: number; excerptChars: number; dashboardPort: number;
  hint: boolean; prefetch: boolean;
}

export const DEFAULTS: HunchConfig = {
  enabled: false, tau: 0.15, perSearchBudget: 5,
  coldStartConfidence: 0.3, coldStartRanks: 2, coldStartSearches: 20,
  maxConcurrent: 4, perHostConcurrent: 2,
  maxBytes: 2 * 1024 * 1024, timeoutMs: 15000, freshnessMs: 600000,
  defaultMaxChars: 20000, excerptChars: 6000, dashboardPort: 7337,
  hint: false, prefetch: true,
};

export function hunchHome(): string {
  return process.env.HUNCH_HOME || join(homedir(), '.hunch');
}

// Opt-in registry: { "<realpath of project>": true }.
export function projectsFile(): string {
  return join(hunchHome(), 'projects.json');
}

export function projectKey(dir: string): string {
  try { return realpathSync(dir); } catch { return resolve(dir); }
}

// Returns {} for a missing file, bad JSON, or a non-object value.
function readJson(file: string): Record<string, unknown> {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// Keeps known keys with the default's type; numbers must be finite and > 0.
function valid(o: Record<string, unknown>): Partial<HunchConfig> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(DEFAULTS) as (keyof HunchConfig)[]) {
    const v = o[k];
    if (typeof v !== typeof DEFAULTS[k]) continue;
    if (typeof v === 'number' && !(Number.isFinite(v) && v > 0)) continue;
    out[k] = v;
  }
  return out;
}

export function isProjectRegistered(projectDir: string): boolean {
  return readJson(projectsFile())[projectKey(projectDir)] === true;
}

// Tuning: DEFAULTS < global < project. Enabled: global flag or registry only,
// never the project file (it can come from a clone).
export function loadConfig(projectDir: string): HunchConfig {
  const global = valid(readJson(join(hunchHome(), 'config.json')));
  const { enabled: _ignored, ...project } = valid(readJson(join(projectDir, '.hunch.json')));
  return {
    ...DEFAULTS,
    ...global,
    ...project,
    enabled: global.enabled === true || isProjectRegistered(projectDir),
  };
}
