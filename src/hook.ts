import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { sendToChannel } from './channel.js';
import { extractSearch } from './parseSearch.js';
import type { SearchMessage } from './types.js';

export async function runHook(input: unknown, env: NodeJS.ProcessEnv): Promise<void> {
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
  await sendToChannel(keys, msg, 300);
}

async function readStdin(): Promise<string> {
  let s = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

async function main(): Promise<void> {
  try { await runHook(JSON.parse(await readStdin()), process.env); } catch { /* never fail */ }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
