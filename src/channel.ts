import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { hunchHome } from './config.js';

// sun_path limit: 104 bytes on macOS, 108 on Linux (incl. NUL).
const MAX_SOCKET_PATH = 103;
const MAX_MESSAGE = 256 * 1024;

// Hashed so the path stays short (Unix socket limit ~104 chars).
export function channelPath(key: string): string {
  const h = createHash('sha1').update(key).digest('hex').slice(0, 16);
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\hunch-${h}`
    : join(hunchHome(), 'run', `${h}.sock`);
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      // Later errors must not crash the process.
      server.on('error', e => console.error('hunch: channel error:', e.message));
      resolve();
    });
  });
}

export async function serveChannel(
  keys: string[], onMessage: (msg: unknown) => unknown, // an object return is sent back as the reply
): Promise<{ close(): Promise<void>; servers: Server[] }> {
  if (process.platform !== 'win32') mkdirSync(join(hunchHome(), 'run'), { recursive: true, mode: 0o700 });
  const servers: { server: Server; path: string }[] = [];
  const close = async () => {
    await Promise.all(servers.map(({ server }) => new Promise<void>(r => server.close(() => r()))));
    if (process.platform !== 'win32') for (const { path } of servers) rmSync(path, { force: true });
  };
  try {
    for (const key of keys) {
      const path = channelPath(key);
      // Longer Unix socket paths are silently truncated by the OS.
      if (process.platform !== 'win32' && Buffer.byteLength(path) > MAX_SOCKET_PATH) {
        throw new Error(`socket path too long (${Buffer.byteLength(path)} bytes, max ${MAX_SOCKET_PATH}); use a shorter HUNCH_HOME`);
      }
      if (process.platform !== 'win32') rmSync(path, { force: true });
      const server = createServer(sock => {
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('error', () => {});
        sock.on('data', chunk => {
          buf += chunk;
          if (buf.length > MAX_MESSAGE) { sock.destroy(); return; }
          let i: number;
          // One message per connection; always close so the sender never waits.
          if ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i); buf = '';
            let reply: unknown;
            try { reply = onMessage(JSON.parse(line)); } catch { /* ignore bad line */ }
            if (reply && typeof reply === 'object') sock.end(JSON.stringify(reply) + '\n');
            else sock.end();
          }
        });
      });
      await listen(server, path);
      servers.push({ server, path });
    }
  } catch (e) {
    await close();
    throw e;
  }
  return { close, servers: servers.map(s => s.server) };
}

function sendOne(key: string, line: string, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    let done = false;
    const sock = createConnection(channelPath(key));
    const finish = (ok: boolean) => {
      if (done) return;
      done = true; clearTimeout(timer); sock.destroy(); resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.on('error', () => finish(false));
    sock.on('connect', () => sock.end(line, () => finish(true)));
  });
}

// First key that accepts wins; timeoutMs is the total budget.
export async function sendToChannel(keys: string[], msg: unknown, timeoutMs: number): Promise<boolean> {
  const line = JSON.stringify(msg) + '\n';
  const deadline = Date.now() + timeoutMs;
  for (const key of keys) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    if (await sendOne(key, line, left)) return true;
  }
  return false;
}

// Sends one message and waits for a reply line. Tries keys in order until one connects.
export async function requestChannel(keys: string[], msg: unknown, timeoutMs: number): Promise<{ delivered: boolean; reply: unknown }> {
  const line = JSON.stringify(msg) + '\n';
  const deadline = Date.now() + timeoutMs;
  for (const key of keys) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const r = await requestOne(key, line, left);
    if (r.delivered) return r;
  }
  return { delivered: false, reply: null };
}

function requestOne(key: string, line: string, timeoutMs: number): Promise<{ delivered: boolean; reply: unknown }> {
  return new Promise(resolve => {
    let delivered = false;
    let done = false;
    let buf = '';
    const sock = createConnection(channelPath(key));
    const finish = (reply: unknown) => {
      if (done) return;
      done = true; clearTimeout(timer); sock.destroy(); resolve({ delivered, reply });
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('error', () => finish(null));
    sock.on('connect', () => { sock.write(line, () => { delivered = true; }); });
    sock.on('data', chunk => {
      buf += chunk;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      try { finish(JSON.parse(buf.slice(0, i))); } catch { finish(null); }
    });
    sock.on('end', () => finish(null));
  });
}
