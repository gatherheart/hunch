import { createServer } from 'node:http';
import type { HunchEvent } from './events.js';
import { computeStats } from './stats.js';

type Rank = { rank: number; confidence: number; admitted: boolean };

const CSP = "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'";

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>hunch</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#14171a;--mute:#6b7480;--line:#e3e6ea;--hit:#1a9a55;--join:#2f6fe4;--miss:#d9534f;--warn:#c98a00}
@media(prefers-color-scheme:dark){:root{--bg:#101215;--card:#1a1d21;--fg:#e8eaed;--mute:#8b94a0;--line:#2a2e34;--hit:#3ecf84;--join:#6b9bff;--miss:#ff7b76;--warn:#e8b030}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.4 system-ui,sans-serif}
main{max-width:1000px;margin:0 auto;padding:20px 16px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--mute);margin:0 0 10px}
.sub{color:var(--mute);margin-bottom:16px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}
.big{font-size:30px;font-weight:650;font-variant-numeric:tabular-nums}.lbl{color:var(--mute);font-size:13px}
.hit{color:var(--hit)}.join{color:var(--join)}.miss{color:var(--miss)}.warn{color:var(--warn)}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
td,th{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line)}th{color:var(--mute);font-weight:500;font-size:13px}
.two{display:grid;grid-template-columns:1fr 2fr;gap:12px}@media(max-width:700px){.two{grid-template-columns:1fr}}
.url{max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tag{font-weight:600}
</style></head><body><main>
<h1>hunch</h1><div class="sub" id="sub">waiting for data...</div>
<div class="grid" id="tiles"></div>
<div class="two">
<div class="card"><h2>Confidence by rank</h2><table><thead><tr><th>Rank</th><th>Confidence</th><th>Prefetched</th></tr></thead><tbody id="ranks"></tbody></table></div>
<div class="card"><h2>Recent events</h2><table><thead><tr><th>Time</th><th>Type</th><th>Rank</th><th>URL</th></tr></thead><tbody id="recent"></tbody></table></div>
</div></main>
<script>
var $=function(id){return document.getElementById(id)};
var pct=function(v){return v==null?'n/a':Math.round(v*100)+'%'};
function el(tag,text,cls){var e=document.createElement(tag);if(text!=null)e.textContent=String(text);if(cls)e.className=cls;return e}
function tile(label,value,cls){var c=el('div',null,'card');c.appendChild(el('div',value,'big '+(cls||'')));c.appendChild(el('div',label,'lbl'));return c}
function row(cells){var tr=document.createElement('tr');cells.forEach(function(c){var td=el('td',c[0],c[1]);tr.appendChild(td)});return tr}
function render(d){
  var a=d.all;
  $('sub').textContent=a.searches+' searches, '+a.fetches+' fetches, '+Object.keys(d.sessions).length+' session(s)';
  var t=$('tiles');t.textContent='';
  t.appendChild(tile('hits',a.hits,'hit'));t.appendChild(tile('joins',a.joins,'join'));t.appendChild(tile('misses',a.misses,'miss'));
  t.appendChild(tile('seconds saved',(a.savedMs/1000).toFixed(1)+'s','hit'));
  t.appendChild(tile('prefetch precision',pct(a.precision)));t.appendChild(tile('wasted prefetches',a.wasted,'warn'));
  t.appendChild(tile('top-1 hit rate',pct(a.top1HitRate)));t.appendChild(tile('top-3 recall',pct(a.top3Recall)));
  var r=$('ranks');r.textContent='';
  d.ranks.forEach(function(x){r.appendChild(row([[x.rank],[x.confidence.toFixed(2)],[x.admitted?'yes':'no',x.admitted?'hit':'']]))});
  var rc=$('recent');rc.textContent='';
  d.recent.slice().reverse().forEach(function(e){
    rc.appendChild(row([[new Date(e.t).toLocaleTimeString()],[e.type,'tag '+(e.type==='hit'?'hit':e.type==='join'?'join':e.type==='miss'?'miss':'')],[e.rank==null?'-':e.rank],[e.url||e.host||'','url']]));
  });
}
function poll(){fetch('/api/stats').then(function(r){return r.json()}).then(render).catch(function(){$('sub').textContent='disconnected'})}
poll();setInterval(poll,2000);
</script></body></html>`;

function hostAllowed(host: string | undefined, port: number): boolean {
  if (!host) return false;
  try {
    const u = new URL('http://' + host);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && u.port === String(port);
  } catch { return false; }
}

export function startDashboard(
  port: number, readEvents: () => HunchEvent[], ranks: (events: HunchEvent[]) => Rank[],
): Promise<{ close(): Promise<void> } | null> {
  const server = createServer((req, res) => {
    try {
      // Block DNS rebinding: only loopback hosts on our port.
      if (!hostAllowed(req.headers.host, port)) {
        res.writeHead(403, { 'content-type': 'text/plain' }).end('forbidden');
        return;
      }
      const path = (req.url ?? '').split('?')[0];
      if (req.method !== 'GET' || (path !== '/' && path !== '/api/stats')) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
        return;
      }
      const base = { 'content-security-policy': CSP, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
      if (path === '/') {
        res.writeHead(200, { ...base, 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
        return;
      }
      const events = readEvents();
      const sessions: Record<string, ReturnType<typeof computeStats>> = {};
      for (const id of new Set(events.map(e => e.session))) sessions[id] = computeStats(events, id);
      const body = { all: computeStats(events), sessions, ranks: ranks(events), recent: events.slice(-50) };
      res.writeHead(200, { ...base, 'content-type': 'application/json' }).end(JSON.stringify(body));
    } catch {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('error');
    }
  });
  server.unref();

  return new Promise(resolve => {
    server.once('error', () => resolve(null));
    server.listen(port, '127.0.0.1', () => {
      server.removeAllListeners('error');
      server.on('error', () => { /* ignore */ });
      resolve({
        close: () => new Promise<void>(r => { server.close(() => r()); server.closeAllConnections(); }),
      });
    });
  });
}

type Handle = { close(): Promise<void> };

// Serialized on/off control; retries a failed start on the next set(true).
export function dashboardSwitch(start: () => Promise<Handle | null>): { set(on: boolean): Promise<void> } {
  let handle: Handle | null = null;
  let chain = Promise.resolve();
  return {
    set(on) {
      chain = chain.then(async () => {
        if (on && !handle) handle = await start().catch(() => null);
        else if (!on && handle) {
          const h = handle;
          handle = null;
          await h.close().catch(() => {});
        }
      });
      return chain;
    },
  };
}
