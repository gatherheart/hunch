import { lookup } from 'node:dns';
import { lookup as lookupAsync } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, type Dispatcher } from 'undici';

function privateError(msg: string): Error {
  return Object.assign(new Error(msg), { code: 'EHUNCH_PRIVATE' });
}

function v4Private(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

// Expand an IPv6 string into 8 16-bit groups
function parseV6(ip: string): number[] | null {
  let s = ip.split('%')[0];
  const dot = s.lastIndexOf('.');
  if (dot !== -1) {
    const i = s.lastIndexOf(':');
    const p = s.slice(i + 1).split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !(n >= 0 && n <= 255))) return null;
    s = s.slice(0, i + 1) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

export function isPublicAddress(ip: string): boolean {
  const kind = isIP(ip.split('%')[0]);
  if (kind === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return !v4Private(a, b, c);
  }
  if (kind === 6) {
    const g = parseV6(ip);
    if (!g) return false;
    if (g.every((x) => x === 0)) return false; // ::
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
    // Embedded v4 (last 32 bits): mapped, SIIT (::ffff:0:0/96), compatible (::/96), NAT64, local NAT64
    const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
    const mapped = zero(0, 5) && g[5] === 0xffff;
    const siit = zero(0, 4) && g[4] === 0xffff && g[5] === 0;
    const compat = zero(0, 6);
    const nat64 = g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6);
    const nat64Local = g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1; // 64:ff9b:1::/48
    if (mapped || siit || compat || nat64 || nat64Local) return !v4Private(g[6] >> 8, g[6] & 255, g[7] >> 8);
    if ((g[0] & 0xfe00) === 0xfc00) return false; // fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return false; // fe80::/10
    if ((g[0] & 0xff00) === 0xff00) return false; // ff00::/8
    return true;
  }
  return false;
}

// Reject when the signal aborts before the promise settles
export function raceAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    if (signal.aborted) onAbort();
  });
}

// Reject literal private hosts and names that resolve to private addresses
export async function assertHopAllowed(url: URL, signal?: AbortSignal): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw privateError(`blocked private address: ${host}`);
    return;
  }
  const addrs = await raceAbort(lookupAsync(host, { all: true }), signal);
  if (addrs.length === 0) throw privateError(`no addresses for ${host}`);
  for (const { address } of addrs) {
    if (!isPublicAddress(address)) throw privateError(`blocked private address: ${host} -> ${address}`);
  }
}

// Re-check at connect time to block DNS rebinding
export function guardedDispatcher(): Dispatcher {
  return new Agent({
    connect: {
      lookup: (hostname: string, options: any, cb: any) => {
        lookup(hostname, options, (err, address, family) => {
          if (err) return cb(err, address, family);
          const list: { address: string }[] = Array.isArray(address) ? address : [{ address: address as string }];
          const bad = list.find((a) => !isPublicAddress(a.address));
          if (bad) return cb(privateError(`blocked private address: ${hostname} -> ${bad.address}`), address, family);
          cb(null, address, family);
        });
      },
    },
  });
}
