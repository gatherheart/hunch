import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// True when this module is the entry script; resolves symlinks.
export function isDirectRun(importMetaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  try { return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(argv1); } catch { return false; }
}
