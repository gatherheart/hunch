import { loadConfig } from './config.js';
import { isDirectRun } from './direct.js';
import { requestChannel } from './channel.js';
import { extractSearch } from './parseSearch.js';
import type { SearchMessage } from './types.js';

const MAX_HINT = 1000;
// Shown after every search; points Claude to web_fetch without blocking anything.
export const STEER = '[hunch] To read any of these results, call web_fetch directly; it is faster than a web-fetch agent.';

// Returns the hook's stdout (a hint for Claude), if any.
export async function runHook(input: unknown, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (!input || typeof input !== 'object') return;
  const i = input as Record<string, unknown>;
  if (i.tool_name !== 'WebSearch' || typeof i.session_id !== 'string') return;
  const projectDir = env.CLAUDE_PROJECT_DIR ?? (typeof i.cwd === 'string' ? i.cwd : undefined);
  if (!projectDir || !loadConfig(projectDir).enabled) return;
  const parsed = extractSearch(i.tool_response);
  if (!parsed) return;
  const keys = [i.session_id];
  if (env.CLAUDE_PID) keys.push('pid-' + env.CLAUDE_PID);
  const msg: SearchMessage = { type: 'search', sessionId: i.session_id, ...parsed, at: Date.now() };
  const { reply } = await requestChannel(keys, msg, 300);
  const hint = (reply as { hint?: unknown } | null)?.hint;
  const ok = typeof hint === 'string' && hint && hint.length <= MAX_HINT;
  const context = ok ? `${STEER}\n${hint}` : STEER;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } });
}

async function readStdin(): Promise<string> {
  let s = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

async function main(): Promise<void> {
  try {
    const out = await runHook(JSON.parse(await readStdin()), process.env);
    if (out) process.stdout.write(out + '\n');
  } catch { /* never fail */ }
  process.exit(0);
}

if (isDirectRun(import.meta.url)) void main();
