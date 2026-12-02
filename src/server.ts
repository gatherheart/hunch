import { unwatchFile, watchFile } from 'node:fs';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { serveChannel } from './channel.js';
import { hunchHome, loadConfig, projectsFile } from './config.js';
import { dashboardSwitch, startDashboard } from './dashboard.js';
import { EventLog } from './events.js';
import { fetchPage } from './fetcher.js';
import { createHunchServer } from './mcpServer.js';
import { createConvertPool } from './convertPool.js';
import { formatHint } from './hint.js';
import { Predictor } from './predictor.js';
import { Scheduler } from './scheduler.js';
import { rankTable } from './stats.js';
import type { SearchMessage } from './types.js';

function isSearchMessage(m: unknown): m is SearchMessage {
  if (!m || typeof m !== 'object') return false;
  const o = m as Record<string, unknown>;
  return o.type === 'search' && typeof o.sessionId === 'string'
    && Array.isArray(o.urls) && o.urls.length <= 50 && o.urls.every(u => typeof u === 'string')
    && (o.titles === undefined || (Array.isArray(o.titles) && o.titles.length <= 50 && o.titles.every(t => typeof t === 'string' && t.length <= 300)));
}

// Log and keep running.
process.on('unhandledRejection', e => console.error('hunch: unhandled rejection:', e instanceof Error ? e.message : e));
process.on('uncaughtException', e => console.error('hunch: uncaught exception:', e instanceof Error ? e.message : e));

async function main(): Promise<void> {
  const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const cfg = loadConfig(projectDir);
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? 'pid-' + process.pid;

  const pool = createConvertPool();
  const events = new EventLog();
  const predictor = Predictor.fromEvents(events.readAll(), cfg);
  const scheduler = new Scheduler({
    cfg, predictor, events, sessionId,
    fetchFn: (url, o) => fetchPage(url, { guard: o.speculative, signal: o.signal, maxBytes: cfg.maxBytes, timeoutMs: cfg.timeoutMs, convert: pool.convert }),
  });

  let enabled = cfg.enabled;
  const { mcp, setEnabled } = createHunchServer({ scheduler, cfg, enabled });

  const keys = [process.env.CLAUDE_CODE_SESSION_ID, 'pid-' + process.ppid].filter((k): k is string => !!k);
  let channel: { close(): Promise<void> } | undefined;
  try {
    channel = await serveChannel(keys, msg => {
      try {
        if (enabled && isSearchMessage(msg)) {
          const hint = cfg.hint && cfg.prefetch;
          const r = scheduler.onSearch(msg, { hinted: hint });
          if (hint && r.predicted.length) return { hint: formatHint(r.predicted) };
        }
      } catch { /* ignore */ }
      return undefined;
    });
  } catch (e) {
    console.error('hunch: prefetch channel unavailable:', e instanceof Error ? e.message : e);
  }

  // Dashboard runs only while enabled.
  let closing = false;
  const dashboard = dashboardSwitch(() => startDashboard(cfg.dashboardPort, () => events.readAll(), evs => rankTable(evs, cfg)));
  const syncDashboard = () => dashboard.set(enabled && !closing);

  const refresh = () => {
    try {
      const on = loadConfig(projectDir).enabled;
      if (on === enabled) return;
      enabled = on;
      setEnabled(on);
      void syncDashboard();
    } catch { /* ignore */ }
  };
  // Enable state: global config and the projects.json registry.
  const watched = [projectsFile(), join(hunchHome(), 'config.json')];
  for (const f of watched) watchFile(f, { persistent: false, interval: 2000 }, refresh);

  const shutdown = async () => {
    if (closing) return;
    closing = true;
    for (const f of watched) unwatchFile(f);
    try { scheduler.close(); } catch { /* ignore */ }
    try { await pool.close(); } catch { /* ignore */ }
    try { await channel?.close(); } catch { /* ignore */ }
    try { await syncDashboard(); } catch { /* ignore */ }
    try { await mcp.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  setInterval(() => { try { scheduler.sweep(); } catch { /* ignore */ } }, 60_000).unref();

  await mcp.connect(new StdioServerTransport());
  void syncDashboard();
}

main().catch(err => {
  console.error('hunch: server failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
