// Text added to Claude's context after a search when `hint` is on.
export function formatHint(preds: { rank: number; url: string }[]): string {
  const items = [...preds].sort((a, b) => a.rank - b.rank).map(p => `#${p.rank} (${shortUrl(p.url)})`);
  const list = items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0];
  return `[hunch] Search results ${list} are being prefetched; web_fetch on them returns faster.`;
}

// host + path, at most 60 chars; parsed so it never carries raw text.
function shortUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const s = u.host + (u.pathname === '/' ? '' : u.pathname);
    return s.length > 60 ? s.slice(0, 59) + '…' : s;
  } catch {
    return '?';
  }
}
