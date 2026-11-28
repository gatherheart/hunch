import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface HunchConfig {
  enabled: boolean; tau: number; perSearchBudget: number;
  coldStartConfidence: number; coldStartRanks: number; coldStartSearches: number;
  maxConcurrent: number; perHostConcurrent: number;
  maxBytes: number; timeoutMs: number; freshnessMs: number;
  defaultMaxChars: number; dashboardPort: number;
}

export const DEFAULTS: HunchConfig = {
  enabled: false, tau: 0.15, perSearchBudget: 5,
  coldStartConfidence: 0.3, coldStartRanks: 3, coldStartSearches: 20,
  maxConcurrent: 4, perHostConcurrent: 2,
  maxBytes: 2 * 1024 * 1024, timeoutMs: 15000, freshnessMs: 600000,
  defaultMaxChars: 20000, dashboardPort: 7337,
};

export function hunchHome(): string {
  return process.env.HUNCH_HOME ?? join(homedir(), '.hunch');
}

// Returns {} for a missing file, bad JSON, or a non-object value.
function readJson(file: string): Partial<HunchConfig> {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// Precedence: DEFAULTS < global < project.
export function loadConfig(projectDir: string): HunchConfig {
  return {
    ...DEFAULTS,
    ...readJson(join(hunchHome(), 'config.json')),
    ...readJson(join(projectDir, '.hunch.json')),
  };
}
