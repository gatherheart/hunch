import { unwatchFile, watchFile } from 'node:fs';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { serveChannel } from './channel.js';
import { hunchHome, loadConfig } from './config.js';
import { startDashboard } from './dashboard.js';
import { EventLog } from './events.js';
import { fetchPage } from './fetcher.js';
import { createHunchServer } from './mcpServer.js';
import { Predictor } from './predictor.js';
import { Scheduler } from './scheduler.js';
import { rankTable } from './stats.js';
import type { SearchMessage } from './types.js';

function isSearchMessage(m: unknown): m is SearchMessage {
  if (!m || typeof m !== 'object') return false;
  const o = m as Record<string, unknown>;
  return o.type === 'search' && typeof o.sessionId === 'string'
    && Array.isArray(o.urls) && o.urls.length <= 50 && o.urls.every(u => typeof u === 'string');
}

async function main(): Promise<void> {
  const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const cfg = loadConfig(projectDir);
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? 'pid-' + process.pid;

  const events = new EventLog();
  const predictor = Predictor.fromEvents(events.readAll(), cfg);
  const scheduler = new Scheduler({
    cfg, predictor, events, sessionId,
    fetchFn: (url, o) => fetchPage(url, { guard: o.speculative, signal: o.signal, maxBytes: cfg.maxBytes, timeoutMs: cfg.timeoutMs }),
  });

  let enabled = cfg.enabled;
  const { mcp, setEnabled } = createHunchServer({ scheduler, cfg, enabled });

  const keys = [process.env.CLAUDE_CODE_SESSION_ID, 'pid-' + process.ppid].filter((k): k is string => !!k);
  let channel: { close(): Promise<void> } | undefined;
  try {
    channel = await serveChannel(keys, msg => {
      try {
        if (enabled && isSearchMessage(msg)) scheduler.onSearch(msg);
      } catch { /* ignore */ }
    });
  } catch (e) {
    console.error('hunch: prefetch channel unavailable:', e instanceof Error ? e.message : e);
  }

  const refresh = () => {
    try {
      const on = loadConfig(projectDir).enabled;
      if (on === enabled) return;
      enabled = on;
      setEnabled(on);
    } catch { /* ignore */ }
  };
  const watched = [join(projectDir, '.hunch.json'), join(hunchHome(), 'config.json')];
  for (const f of watched) watchFile(f, { persistent: false, interval: 2000 }, refresh);

  let dashboard: { close(): Promise<void> } | null = null;
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    for (const f of watched) unwatchFile(f);
    try { await channel?.close(); } catch { /* ignore */ }
    try { await dashboard?.close(); } catch { /* ignore */ }
    try { await mcp.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  setInterval(() => { try { scheduler.sweep(); } catch { /* ignore */ } }, 60_000).unref();

  await mcp.connect(new StdioServerTransport());

  try {
    dashboard = await startDashboard(cfg.dashboardPort, () => events.readAll(), () => rankTable(events.readAll(), cfg));
  } catch { /* dashboard is optional */ }
}

main().catch(err => {
  console.error('hunch: server failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
