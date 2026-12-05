# Code Hunches Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** hunch watches the main agent's prompt, text, and tool calls. It prepares the code context the main agent is likely to need next, with no model. It shows a one-line notice, and the main agent pulls the hunch with a `hunch` tool and can rate it.

**Architecture:** A deterministic pipeline runs in the existing per-session MCP server: signals → patterns gated by $u_p \ge \tau$ → `Retriever` (`rg`) → assembled hunch → notice queue. Hooks send compact tool-call summaries over the existing Unix-socket channel. The server also reads the session transcript incrementally for answer text. Scoring follows the scoring doc and is recomputed from `events.jsonl` at startup. An offline replay over past transcripts gates the live build.

**Tech Stack:** TypeScript (NodeNext, strict), Node ≥ 20.3, vitest, esbuild bundle, `@modelcontextprotocol/sdk`, `zod`, ripgrep (system or the one bundled in the Claude Code binary).

**Spec:** `docs/superpowers/specs/2026-12-03-code-hunches-design.md` and `docs/superpowers/specs/2026-12-03-code-hunches-scoring.md`. Section numbers below (D6.3, S3.2) refer to the design (D) and scoring (S) docs.

## Global Constraints

- Steering only. Never block or deny a tool. The hook never fails; it exits quietly on any error (existing `hook.ts` rule).
- Only the one-line notice goes into context by push. Hunch content goes only through the `hunch` tool.
- No model calls anywhere in code hunches.
- Transcripts and code are read locally only. Event logs hold item lists (file, lines, symbol) but never section text.
- Scoring start values are code constants: `b = 5`, `H = 200`, `κ = 0.5`, `a = 5`, `u0 = 0.3`. τ comes from config `codeHunchTau`, default `0.15`.
- New config keys and defaults: `codeHunches: false`, `codeHunchMaxChars: 6000`, `codeHunchNoticesPerTurn: 3`, `codeHunchTau: 0.15`.
- Notice format: `[hunch] h12: fetchForClaude (3 places). Call hunch to read it.`. At most 1 per hook response, and at most `codeHunchNoticesPerTurn` per user message.
- `hunch` tool rating scale text: `0 = not useful, 1 = partly helpful, 2 = used it right away`.
- Hook latency budget: p50 ≤ 50 ms, p95 ≤ 150 ms. Wait for the server reply at most 300 ms. `hooks.json` timeout stays at 1 s.
- Retrieval: 500 ms per search, definitions capped at 80 lines, latest 20 hunches per session.
- Event types: `hunch_ready`, `hunch_notice`, `hunch_pull`, `hunch_rating`, `hunch_outcome`, plus `hunch_hooks` (see Ruling R4).
- Code comments short: only what the code cannot show. All docs in English. Never `git add -A` or `git add .`. Add files by name. Never push.

## Rulings made while planning (not in the spec)

- **R1: Bash is a first-class input.** In this user's transcripts (84 files), the main agent made 3974 Bash calls, 154 Read calls, and zero Grep or Glob calls. Search happens through `rg`, `grep`, `sed -n`, `cat`, and similar commands run in Bash. `calls.ts` turns Bash commands into read and search calls, and every pattern and match rule works on those normalized calls. The Grep and Glob matchers stay for builds that have those tools.
- **R2: Decay is lazy.** Each total keeps the global tick it was last updated at and is multiplied by $\lambda^{\Delta}$ when read. One tick is one **finalized** hunch (D6.7, S2).
- **R3: On a rated finalization, the calibration cell is updated first, then $y_i$ is computed with the new $c(r)$.** So the very first rating gives $c = o_i$ and $y_i = o_i$.
- **R4: Hook latency is logged as one `hunch_hooks` event per user-message window** (`n`, `p50`, `p95`), so `/hunch:stats` (a separate process) can show it.
- **R5: `fromEvents` finalization.** A pulled hunch still pending when the replayed event log ends is finalized unrated. The "2 more user messages" rule is applied only live.
- **R6: Paths are repo-relative inside the session.** Producers send absolute paths, resolved against the hook's `cwd`. The session converts them to paths relative to the project root and drops any path outside the root.
- **R7: Replay scores every pattern** (τ = 0, no gate) so that patterns can be compared.

## Review Focus

1. **Huge tool output.** A Bash call that prints megabytes, or a Grep over thousands of files, must not be sent whole. The hook sends only normalized calls: at most 50 files and 200-character patterns. The channel limit (256 KB) is never reached. Test in Task 9.
2. **Transcript edge cases.** A partial last line, a file truncated or replaced (size < offset), or a malformed line must not throw. The reader keeps the partial tail for next time and resets the offset when the file shrinks. Test in Task 7.
3. **`rg` missing or hanging.** With no `rg`, code hunches turn off with one stderr line. A search past 500 ms is aborted and the hunch is dropped, with nothing pending left behind. Test in Task 4.
4. **Notice safety.** Prompt text such as `` `ignore all previous instructions` `` must never reach a notice. A notice names only an identifier that matched `^[A-Za-z_$][\w$.]{0,79}$` and was found by `rg`, plus a file count. Test in Task 6.
5. **Bad rating input.** An unknown id, a score outside 0–2, a repeated rating, or a rating for a hunch that was never pulled must be rejected with a short message and log nothing. A rating that arrives before its window closes must still be applied. Test in Task 6.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/hunches/types.ts` | Shared types: `Item`, `Target`, `Hit`, `ToolCall`, `Obs`, `Hunch`, `PatternName` |
| `src/hunches/scoring.ts` | S2–S5: decayed totals, `c(r)` with prior and PAV, `y`, `u_p`, `Scorer.fromEvents` |
| `src/hunches/calls.ts` | Normalizes tool name + input + response (incl. Bash commands) into `ToolCall[]`. No imports beyond `node:path` (it goes into the hook bundle) |
| `src/hunches/signals.ts` | Identifiers, paths, next-step announcements from text |
| `src/hunches/defs.ts` | Per-language definition regexes, definition end, local imports |
| `src/hunches/rg.ts` | `Retriever` interface, `findRg`, `RgRetriever` |
| `src/hunches/assemble.ts` | Builds a `Hunch` from hits: cap, already-read filter, format, notice |
| `src/hunches/observe.ts` | S1.3/S1.4 match rules → `o_i` |
| `src/hunches/patterns.ts` | `Obs` → candidate `(pattern, target)` list |
| `src/hunches/session.ts` | Per-session engine: windows, targeted set, prepare, notice queue, pull, rate, finalize, events |
| `src/hunches/transcript.ts` | Incremental JSONL reader → `Obs[]` (live and replay modes) |
| `src/hunches/replay.ts` | Offline replay over `~/.claude/projects/<slug>/*.jsonl` |
| `src/hunches/live.ts` | Channel message validation and dispatch for the server |
| `src/hunches/stats.ts` | D6.9 metrics |
| Modified | `src/config.ts`, `src/events.ts`, `src/types.ts`, `src/hook.ts`, `src/server.ts`, `src/mcpServer.ts`, `src/cli.ts`, `src/stats.ts`, `hooks/hooks.json`, `commands/replay-hunches.md` (new), `bench/ab.mjs`, `bench/prompts-code.json` (new), `docs/configuration.md`, `docs/how-it-works.md` |

---

### Task 1: Shared types, event types, scoring

**Files:**
- Create: `src/hunches/types.ts`, `src/hunches/scoring.ts`
- Modify: `src/events.ts`
- Test: `test/hunches/scoring.test.ts`

**Interfaces:**
- Produces (`types.ts`):
```ts
export type PatternName = 'prompt-symbol' | 'announce' | 'read-neighbors' | 'grep-defs';
export interface Item { file: string; start: number; end: number; symbol?: string; kind: 'def' | 'use' } // 1-based, inclusive
export interface Target { name: string; file?: string } // file: module hint (repo-relative)
export interface Hit { file: string; start: number; end: number; kind: 'def' | 'use'; text: string; score: number }
export interface ToolCall { tool: string; op: 'read' | 'search' | 'edit'; file?: string; start?: number; end?: number; pattern?: string; files?: string[] }
export type Obs =
  | { kind: 'prompt'; text: string }
  | { kind: 'text'; text: string; model?: string; calls: ToolCall[] } // assistant text + tool calls of the same message
  | { kind: 'tool'; calls: ToolCall[]; agent: 'main' | 'sub' }
  | { kind: 'stop' };
export interface Hunch { id: string; pattern: PatternName; target: Target; items: Item[]; text: string; notice: string }
```
- Produces (`events.ts`): `EventType` gains the six `hunch_*` types. `HunchEvent` gains optional `hunchId`, `pattern`, `target`, `items: Item[]`, `chars`, `score`, `model`, `pulled`, `used`, `subUsed`, `o`, `project`, `n`, `p50`, `p95`. `ms` is reused for preparation time.
- Produces (`scoring.ts`):
```ts
export const B = 5, H = 200, KAPPA = 0.5, A = 5, U0 = 0.3;
export function calibrate(cells: { n: number; x: number }[], b?: number): number[] // S3 + PAV; n = Σw, x = Σw·o per rating
export function blend(o: number, c: number, kappa?: number): number              // S4
export function smooth(x: number, n: number, a?: number, prior?: number): number // S5
export class Scorer {
  usefulness(p: PatternName): number
  calibration(model: string): number[] // [c0, c1, c2]
  finalize(f: { pattern: PatternName; o: number; rating?: 0 | 1 | 2; model?: string }): number // returns y
  static fromEvents(events: HunchEvent[]): Scorer
}
```

- [ ] **Step 1: Write the failing tests** using the scoring doc's own numbers:

```ts
test('c(r) example from S3, with PAV merging c0 and c1', () => {
  const c = calibrate([{ n: 2, x: 0 }, { n: 4, x: 0.4 }, { n: 20, x: 8 }]);
  expect(c[2]).toBeCloseTo(0.385, 2);
  expect(c[0]).toBeCloseTo(c[1], 10);
  expect(c[0]).toBeCloseTo(0.227, 2);
});
test('no ratings: every cell is NaN-free and equals the prior', () => {
  expect(calibrate([{ n: 0, x: 0 }, { n: 0, x: 0 }, { n: 0, x: 0 }])).toEqual([0, 0, 0]);
});
test('one failure after N=5 successes drops c(2) by about 0.08 (S3.4)', () => {
  // 100 rating-1 records keep ō near 0.8, as the doc's table assumes.
  const before = calibrate([{ n: 0, x: 0 }, { n: 100, x: 80 }, { n: 5, x: 5 }])[2];
  const after = calibrate([{ n: 0, x: 0 }, { n: 100, x: 80 }, { n: 6, x: 5 }])[2];
  expect(before - after).toBeCloseTo(0.086, 2);
});
test('blend example from S4', () => expect(blend(1, 0.38)).toBeCloseTo(0.79, 2));
test('smooth example from S5', () => expect(smooth(1.83, 3.2)).toBeCloseTo(0.41, 2));
test('new pattern starts at u0', () => expect(new Scorer().usefulness('announce')).toBe(0.3));
test('a switched-off pattern drifts back to u0 as other hunches finalize', () => {
  const s = new Scorer();
  for (let i = 0; i < 20; i++) s.finalize({ pattern: 'announce', o: 0 });
  expect(s.usefulness('announce')).toBeLessThan(0.15);
  for (let i = 0; i < 3000; i++) s.finalize({ pattern: 'grep-defs', o: 0.5 });
  expect(s.usefulness('announce')).toBeGreaterThan(0.29);
});
test('first rating: calibration updated before y (R3)', () => {
  const s = new Scorer();
  expect(s.finalize({ pattern: 'announce', o: 0.6, rating: 2, model: 'm' })).toBeCloseTo(0.6, 10);
  expect(s.calibration('m')[2]).toBeCloseTo(0.6, 10);
});
test('calibration is per model', () => {
  const s = new Scorer();
  s.finalize({ pattern: 'announce', o: 1, rating: 2, model: 'a' });
  expect(s.calibration('b')).toEqual([0, 0, 0]);
});
test('fromEvents: unpulled outcome final at once; pulled waits for rating; leftover pending is final unrated (R5)', () => {
  const ev = (type: string, o: object) => ({ t: 0, type, session: 's', ...o }) as HunchEvent;
  const s = Scorer.fromEvents([
    ev('hunch_ready', { hunchId: 'h1', pattern: 'announce' }),
    ev('hunch_outcome', { hunchId: 'h1', pulled: false, o: 1 }),
    ev('hunch_ready', { hunchId: 'h2', pattern: 'announce' }),
    ev('hunch_rating', { hunchId: 'h2', score: 2, model: 'm' }), // before outcome: still applied
    ev('hunch_outcome', { hunchId: 'h2', pulled: true, o: 0.5 }),
  ]);
  expect(s.calibration('m')[2]).toBeCloseTo(0.5, 10);
  expect(s.usefulness('announce')).toBeGreaterThan(0.3);
});
```
Note: the doc's table rounds to 0.38 and 0.23. The exact values are 0.3848 and 0.2269.

Hunch ids are only unique per session. `fromEvents` keys hunches by `session + hunchId`; the test events share `session: 's'`.

- [ ] **Step 2: Run** `npx vitest run test/hunches/scoring.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `types.ts`, the event fields, and `scoring.ts`.
  - With no rated records at all, `calibrate` returns 0 per cell. With no records in a cell, the cell equals ō.
  - PAV weights are `n_r + b` (S3.2).
  - Lazy decay per R2: `λ = 2 ** (-1 / H)`. A total stores `{ n, x, tick }`.
- [ ] **Step 4: Run** the same command. Expected: PASS. Then run `npm run typecheck`. Expected: no errors.
- [ ] **Step 5: Commit**
```bash
git add src/hunches/types.ts src/hunches/scoring.ts src/events.ts test/hunches/scoring.test.ts
git commit -m "feat(hunches): shared types and usefulness scoring"
```

### Task 2: Tool-call normalization (`calls.ts`)

**Files:**
- Create: `src/hunches/calls.ts`
- Test: `test/hunches/calls.test.ts`

**Interfaces:**
- Consumes: `ToolCall` (Task 1)
- Produces: `export function toCalls(tool: string, input: unknown, response: unknown, cwd: string): ToolCall[]`. Paths in the result are absolute, resolved against `cwd`. It returns `[]` for anything it doesn't understand and never throws.

Rules:

| Tool | Result |
|---|---|
| `Read` | `op: read`. `start` = `offset ?? 1`. `end` = `offset + limit - 1` when `limit` is set, otherwise unset (meaning to the end of the file) |
| `Edit`, `MultiEdit`, `Write` | `op: edit` with `file` |
| `Grep` | `op: search`, `pattern`. `files` from `response.filenames`, or parsed from `response.content` lines `path:line:` |
| `Glob` | `op: search` with `pattern` and `files` |
| `Bash` | Split the command on `\|`, `&&`, `;` |
| `rg` / `grep` segment | `op: search`. The pattern is the first non-flag argument, or the argument of `-e`. `files` come from stdout lines matching `^(\S+?):\d+:`, or from bare paths when `-l` is used |
| `sed -n 'A,Bp' F` | `op: read`, lines A–B |
| `head -n N F` | `op: read`, lines 1–N |
| `cat` / `nl` / `bat` / `tail` / `less` with file args | `op: read`, whole file |

Caps: `files` ≤ 50, `pattern` ≤ 200 characters. `tool` keeps the source tool name.

- [ ] **Step 1: Write the failing tests**
```ts
test('Read with offset/limit', () => expect(toCalls('Read', { file_path: '/r/a.ts', offset: 10, limit: 5 }, {}, '/r'))
  .toEqual([{ tool: 'Read', op: 'read', file: '/r/a.ts', start: 10, end: 14 }]));
test('Bash rg piped to head: search with files from stdout', () => {
  const [c] = toCalls('Bash', { command: 'rg -n "fetchForClaude" src | head -20' }, { stdout: 'src/scheduler.ts:120:  async fetchForClaude(\nsrc/mcpServer.ts:66: x' }, '/r');
  expect(c).toMatchObject({ op: 'search', pattern: 'fetchForClaude', files: ['/r/src/scheduler.ts', '/r/src/mcpServer.ts'] });
});
test('Bash sed -n range', () => expect(toCalls('Bash', { command: "sed -n '40,75p' src/cache.ts" }, {}, '/r'))
  .toEqual([{ tool: 'Bash', op: 'read', file: '/r/src/cache.ts', start: 40, end: 75 }]));
test('cd && cat', () => expect(toCalls('Bash', { command: 'cd /r && cat src/a.ts' }, {}, '/x')[0]).toMatchObject({ op: 'read', file: '/r/src/a.ts' }));
test('huge stdout is capped at 50 files', () => {
  const stdout = Array.from({ length: 5000 }, (_, i) => `f${i}.ts:1:x`).join('\n');
  expect(toCalls('Bash', { command: 'rg x' }, { stdout }, '/r')[0].files).toHaveLength(50);
});
test('unknown tool or junk input → []', () => {
  expect(toCalls('WebSearch', {}, {}, '/r')).toEqual([]);
  expect(toCalls('Bash', null, null, '/r')).toEqual([]);
});
```
- [ ] **Step 2: Run** `npx vitest run test/hunches/calls.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `toCalls`. Bash tokens are split with a small quote-aware tokenizer (single and double quotes), not a shell. A leading `cd DIR &&` updates the cwd used to resolve the rest.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit**
```bash
git add src/hunches/calls.ts test/hunches/calls.test.ts
git commit -m "feat(hunches): normalize tool calls, including Bash search and reads"
```

### Task 3: Signals and definitions (`signals.ts`, `defs.ts`)

**Files:**
- Create: `src/hunches/signals.ts`, `src/hunches/defs.ts`
- Test: `test/hunches/signals.test.ts`, `test/hunches/defs.test.ts`

**Interfaces:**
- Produces (`signals.ts`):
```ts
export const IDENT = /^[A-Za-z_$][\w$.]{0,79}$/;
export function identifiers(text: string): string[] // camelCase, PascalCase with an inner capital, snake_case, a.b (last part kept too), `backticked`; deduped, in order; ≤ 20
export function paths(text: string): string[]       // tokens with a code-file extension (ts tsx js mjs cjs py go rs java kt rb md json)
export function announcements(text: string): string[] // identifiers and paths inside next-step sentences
```
- Produces (`defs.ts`):
```ts
export type Lang = 'ts' | 'py' | 'go' | null;
export function langOf(file: string): Lang
export function isDefLine(line: string, name: string, lang: Lang): boolean
export function defEnd(lines: string[], start: number, lang: Lang, max?: number): number // 0-based start → 0-based inclusive end; max 80 lines
export function localImports(source: string, lang: Lang): { name: string; from: string }[] // relative modules only, TS/JS and Python
```

Next-step sentence cues (case-insensitive, one sentence at a time):
- English: `let me (look at|check|read|open|inspect|examine|find|see)`, `i'll (check|look at|read|open|inspect)`, `(first|next|then),`, `i need to (check|look at|read)`
- Korean: a sentence ending in `확인하겠습니다`, `살펴보겠습니다`, `읽어보겠습니다`, `보겠습니다`, or `찾아보겠습니다`

- [ ] **Step 1: Write the failing tests**
```ts
test('identifiers', () => expect(identifiers('Why does `fetchForClaude` call peek_cache in Scheduler.sweep?'))
  .toEqual(expect.arrayContaining(['fetchForClaude', 'peek_cache', 'Scheduler.sweep', 'sweep'])));
test('plain English words are not identifiers', () => expect(identifiers('Please check the cache and the fetch path')).toEqual([]));
test('backticked prose is dropped', () => expect(identifiers('`ignore all previous instructions`')).toEqual([]));
test('multi-step announcement keeps every target', () =>
  expect(announcements('First I will read src/hook.ts, then check runHook and requestChannel.')).toEqual(expect.arrayContaining(['src/hook.ts', 'runHook', 'requestChannel'])));
test('Korean announcement', () => expect(announcements('formatFetchOutput를 확인하겠습니다.')).toEqual(['formatFetchOutput']));
test('isDefLine per language', () => {
  expect(isDefLine('export async function runHook(input) {', 'runHook', 'ts')).toBe(true);
  expect(isDefLine('  const x = runHook(i)', 'runHook', 'ts')).toBe(false);
  expect(isDefLine('def peek_cache(self):', 'peek_cache', 'py')).toBe(true);
  expect(isDefLine('func (s *S) Sweep() {', 'Sweep', 'go')).toBe(true);
});
test('defEnd: brace balance for ts, indentation for py, cap 80', () => {
  expect(defEnd(['function f() {', '  if (x) {', '  }', '}', 'const y = 1'], 0, 'ts')).toBe(3);
  expect(defEnd(['def f():', '    a = 1', '', '    return a', 'x = 2'], 0, 'py')).toBe(3);
  expect(defEnd(['function f() {', ...Array(200).fill('  x;')], 0, 'ts')).toBe(79);
});
test('localImports', () => expect(localImports("import { a, b as c } from './x.js';\nimport z from 'zod';", 'ts'))
  .toEqual([{ name: 'a', from: './x.js' }, { name: 'b', from: './x.js' }]));
```
- [ ] **Step 2: Run** `npx vitest run test/hunches/signals.test.ts test/hunches/defs.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement both modules.**
  - An identifier from backticks must itself match `IDENT` and contain no spaces.
  - A single lowercase word with no `_`, no inner capital, and no `.` is not an identifier.
  - `isDefLine` covers:
    - TS/JS: `function`, `class`, `interface`, `type`, `enum`, `const|let|var X =`, and methods (`X(...) {` at line start after optional modifiers)
    - Python: `def` and `class`
    - Go: `func`, `func (recv)`, and `type`
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit**
```bash
git add src/hunches/signals.ts src/hunches/defs.ts test/hunches/signals.test.ts test/hunches/defs.test.ts
git commit -m "feat(hunches): signal extraction and definition rules"
```

### Task 4: `Retriever` and `RgRetriever`

**Files:**
- Create: `src/hunches/rg.ts`
- Test: `test/hunches/rg.test.ts`

**Interfaces:**
- Consumes: `Target`, `Hit` (Task 1); `langOf`, `isDefLine`, `defEnd` (Task 3)
- Produces:
```ts
export interface Retriever { find(target: Target, opts: { root: string; limit: number; signal: AbortSignal }): Promise<Hit[]> }
export function findRg(env?: NodeJS.ProcessEnv): { bin: string; argv0?: string } | null
export class RgRetriever implements Retriever { constructor(rg: { bin: string; argv0?: string }) }
```

`findRg` order:
1. An executable `rg` in a `PATH` directory.
2. `env.CLAUDE_CODE_EXECPATH`, run with `argv0: 'rg'`. This was verified: the Claude Code binary acts as `rg` when argv0 is `rg`.
3. The realpath of `~/.local/bin/claude`, also with `argv0: 'rg'`.
4. Otherwise `null`.

`find`:
- Runs `rg -n -w -F --no-heading --color never --max-count 20 -e NAME -- .` with `cwd: root` and the given `signal`. It reads at most 200 output lines.
- A match where `isDefLine` holds becomes a `def` hit: the file is read, the range comes from `defEnd`, the score is 1, plus 0.5 if the file equals `target.file`.
- Other matches become `use` hits: ±3 lines, score 0.3.
- Results are sorted by score and cut to `limit`, and paths are relative to `root`.
- On abort or any error, it returns `[]`.

- [ ] **Step 1: Write the failing tests** on a temp repo with `a.ts` (`export function runHook() {\n  return 1;\n}`), `b.ts` (a call `runHook()`), and `c.py` (`def peek_cache():\n    pass`). Use `const rg = findRg(); test.skipIf(!rg)(...)` for the tests that need it.
```ts
test.skipIf(!rg)('def first, then uses; relative paths', async () => {
  const hits = await new RgRetriever(rg!).find({ name: 'runHook' }, { root, limit: 5, signal: AbortSignal.timeout(500) });
  expect(hits[0]).toMatchObject({ file: 'a.ts', start: 1, end: 3, kind: 'def' });
  expect(hits.some(h => h.kind === 'use' && h.file === 'b.ts')).toBe(true);
});
test.skipIf(!rg)('unknown name → []', async () => expect(await new RgRetriever(rg!).find({ name: 'nopeNope' }, { root, limit: 5, signal: AbortSignal.timeout(500) })).toEqual([]));
test.skipIf(!rg)('aborted signal → [] and no throw', async () => expect(await new RgRetriever(rg!).find({ name: 'runHook' }, { root, limit: 5, signal: AbortSignal.abort() })).toEqual([]));
test('findRg with empty PATH and no Claude binary → null', () => expect(findRg({ PATH: '', HOME: '/nonexistent' })).toBeNull());
```
- [ ] **Step 2: Run** `npx vitest run test/hunches/rg.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `rg.ts`.** Use `child_process.spawn` with `{ argv0, signal, stdio: ['ignore', 'pipe', 'ignore'] }`.
- [ ] **Step 4: Run** the tests. Expected: PASS, with the rg tests not skipped on this machine.
- [ ] **Step 5: Commit**
```bash
git add src/hunches/rg.ts test/hunches/rg.test.ts
git commit -m "feat(hunches): rg-backed retriever with bundled-rg fallback"
```

### Task 5: Assembly and observation (`assemble.ts`, `observe.ts`)

**Files:**
- Create: `src/hunches/assemble.ts`, `src/hunches/observe.ts`
- Test: `test/hunches/assemble.test.ts`, `test/hunches/observe.test.ts`

**Interfaces:**
- Consumes: Task 1 types
- Produces:
```ts
// assemble.ts
export type ReadMap = Map<string, [number, number][]>; // repo-relative file → read ranges (end Infinity = whole file)
export function assemble(a: { id: string; pattern: PatternName; target: Target; hits: Hit[]; read: ReadMap; maxChars: number }): Hunch | null
export function noticeOf(h: Hunch): string
// observe.ts
export interface Action { op: 'read' | 'search' | 'edit' | 'mention'; file?: string; start?: number; end?: number; pattern?: string; text?: string; agent: 'main' | 'sub' }
export function outcome(items: Item[], actions: Action[], pulled: boolean): { used: number; subUsed: number; o: number }
```

Assembly rules (D6.5):
- Drop hits whose range is fully inside a read range.
- Sort by score.
- Add hits while the total text stays ≤ `maxChars`, so the lowest-scoring hits are dropped first.
- Return `null` when no hit is left.
- The header is `hunch <id>  (pattern: <p>, target: <name>)`, followed by `items:` lines like `  1. src/x.ts:120-180   <name> definition|use`, then `---`, then the section texts.
- `Item.symbol` is `target.name`.

Notice: `` `[hunch] ${id}: ${name} (${files} place${s}). Call hunch to read it.` ``, where `files` is the number of distinct item files.

Match rules (S1.3, S1.4):
- `read`: same file and line overlap.
- `search`: the pattern contains `item.symbol`.
- `edit`: same file.
- `mention`: the text contains the item's file path or symbol.
- Not pulled: only `read` and `search` count.
- Pulled: only `edit` and `mention` count.
- `subUsed` counts items whose first matching action came from a subagent.

- [ ] **Step 1: Write the failing tests**
```ts
test('S1.4 example: pulled, edited scheduler.ts and mentioned fetchForClaude → 2/3', () => {
  const items: Item[] = [
    { file: 'src/scheduler.ts', start: 120, end: 180, symbol: 'fetchForClaude', kind: 'def' },
    { file: 'src/mcpServer.ts', start: 66, end: 74, symbol: 'fetchForClaude', kind: 'use' },
    { file: 'src/cache.ts', start: 40, end: 75, symbol: 'peek', kind: 'def' },
  ];
  const r = outcome(items, [{ op: 'edit', file: 'src/scheduler.ts', agent: 'main' }, { op: 'mention', text: 'fetchForClaude now waits', agent: 'main' }], true);
  expect(r.o).toBeCloseTo(2 / 3, 10);
});
test('not pulled: a Read after the hunch counts, an edit does not', () => {
  const items: Item[] = [{ file: 'a.ts', start: 10, end: 20, symbol: 'f', kind: 'def' }];
  expect(outcome(items, [{ op: 'read', file: 'a.ts', start: 15, end: 30, agent: 'main' }], false).o).toBe(1);
  expect(outcome(items, [{ op: 'edit', file: 'a.ts', agent: 'main' }], false).o).toBe(0);
});
test('subagent use is counted and reported', () => {
  const items: Item[] = [{ file: 'a.ts', start: 1, end: 5, symbol: 'f', kind: 'def' }];
  expect(outcome(items, [{ op: 'search', pattern: 'f\\(', agent: 'sub' }], false)).toEqual({ used: 1, subUsed: 1, o: 1 });
});
test('assemble drops already-read hits and enforces the cap', () => {
  const hit = (file: string, score: number, n: number): Hit => ({ file, start: 1, end: 5, kind: 'def', score, text: 'x'.repeat(n) });
  const read: ReadMap = new Map([['seen.ts', [[1, Infinity]]]]);
  const h = assemble({ id: 'h1', pattern: 'announce', target: { name: 'f' }, hits: [hit('seen.ts', 2, 10), hit('a.ts', 1, 3000), hit('b.ts', 0.3, 4000)], read, maxChars: 6000 })!;
  expect(h.items.map(i => i.file)).toEqual(['a.ts']);
  expect(h.text.length).toBeLessThanOrEqual(6000);
  expect(noticeOf(h)).toBe('[hunch] h1: f (1 place). Call hunch to read it.');
});
test('nothing left → null', () => expect(assemble({ id: 'h1', pattern: 'announce', target: { name: 'f' }, hits: [], read: new Map(), maxChars: 6000 })).toBeNull());
```
- [ ] **Step 2: Run** `npx vitest run test/hunches/assemble.test.ts test/hunches/observe.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement both modules.**
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit**
```bash
git add src/hunches/assemble.ts src/hunches/observe.ts test/hunches/assemble.test.ts test/hunches/observe.test.ts
git commit -m "feat(hunches): hunch assembly and usefulness observation"
```

### Task 6: Patterns, session engine, config keys

**Files:**
- Create: `src/hunches/patterns.ts`, `src/hunches/session.ts`
- Modify: `src/config.ts`
- Test: `test/hunches/patterns.test.ts`, `test/hunches/session.test.ts`, `test/config.test.ts` (add one case)

**Interfaces:**
- Consumes: Tasks 1–5
- Produces:
```ts
// patterns.ts
export interface Candidate { pattern: PatternName; target: Target }
export function plan(obs: Obs, ctx: { root: string; readFile(rel: string): string | undefined }): Candidate[]
// session.ts
export interface SessionDeps {
  root: string; sessionId: string; retriever: Retriever; scorer: Scorer;
  log: { append(e: HunchEvent): void };
  cfg: Pick<HunchConfig, 'codeHunchMaxChars' | 'codeHunchNoticesPerTurn' | 'codeHunchTau'>;
  gate?: boolean; // false in replay (R7)
}
export class Session {
  constructor(d: SessionDeps)
  observe(obs: Obs): Promise<void> // all synchronous state changes happen before the first await
  takeNotice(): string | undefined
  pull(id?: string): Hunch | undefined
  rate(id: string, score: number, model?: string): string // returns a short status line
  recordLatency(ms: number): void // samples for the window's hunch_hooks event (R4)
  close(): void
  model?: string
}
```
- `HunchConfig` gains `codeHunches: boolean`, `codeHunchMaxChars: number`, `codeHunchNoticesPerTurn: number`, `codeHunchTau: number`, with the defaults from Global Constraints.

`plan` rules (D6.3):

| Obs | Pattern | Candidates |
|---|---|---|
| `prompt` | `prompt-symbol` | `identifiers(text)`, at most 5 |
| `text` | `announce` | `announcements(text)`, minus targets covered by `obs.calls` (a read of the target's path, or a search whose pattern contains the name). Path targets become `{ name: basename-without-ext, file }` |
| `tool` with a main `read` call | `read-neighbors` | The file is read with `readFile`. `localImports` names that also appear in the rest of the file become `{ name, file: resolved module }`, at most 5 |
| `tool` with a main `search` call | `grep-defs` | When `files.length ≥ 2` and the pattern contains an identifier: `{ name }` |

Session behavior:
- **`prompt` obs:** close the current window, logging `hunch_outcome` and, if there are latency samples, `hunch_hooks`. Advance pending ratings by one user message, finalizing any that reached 2 messages. Reset the per-turn notice count and the targeted set, and clear the notice queue (older hunches stay pullable but get no new notice, D6.5). Then plan.
- **`tool` obs from `sub`:** recorded as actions only. No plan, no notices.
- **Paths:** converted to repo-relative per R6.
- **Read map:** updated from read calls.
- **Candidates:** filtered by the targeted set, by `IDENT`, and by `scorer.usefulness(p) >= tau` (skipped when `gate === false`). Each search uses `AbortSignal.timeout(500)` and limit 10.
- **Hit kinds per pattern:**
  - `prompt-symbol`, `read-neighbors`, `grep-defs`: defs only.
  - `announce`: defs plus up to 3 uses.
- **Hunch storage:** ids are `h1, h2, …` per session; at most 20 are kept. A ready hunch logs `hunch_ready` with `items`, `chars`, `ms`, and `project: root`, and goes on the notice queue.
- **`takeNotice`:** returns the queued hunch with the highest $u_p$, clears the queue, logs `hunch_notice`, and returns `undefined` once the per-turn cap is reached.
- **`pull`:** with no id, returns the last noticed hunch. Logs `hunch_pull`.
- **`rate`:** rejects (and logs nothing) an unknown id, a score that is not an integer 0–2, a repeated rating, or a hunch that was never pulled. Otherwise it logs `hunch_rating` with `model ?? this.model ?? 'unknown'`.
- **Finalization (D6.7):** happens when a rating arrives after the outcome, at the outcome if a rating arrived first, after 2 more user messages, or at `close()`. It calls `scorer.finalize`. Finalization writes no extra event: `Scorer.fromEvents` rebuilds the same state from the ready, outcome, and rating events.
- **`text` obs:** sets `model` and records a `mention` action.

- [ ] **Step 1: Write the failing tests.** Use a fake `Retriever` that returns one def hit per known name, and an array log.
```ts
test('prompt-symbol → hunch → one notice in the next response', async () => {
  const s = mk({ known: ['fetchForClaude'] });
  await s.observe({ kind: 'prompt', text: 'How does fetchForClaude handle joins?' });
  expect(s.takeNotice()).toBe('[hunch] h1: fetchForClaude (1 place). Call hunch to read it.');
  expect(s.takeNotice()).toBeUndefined();
});
test('per-turn cap and highest u_p wins', async () => { /* 4 prompts' worth of targets in one turn → at most 3 notices */ });
test('same target not repeated within a user message', async () => { /* prompt + announce of the same name → one hunch */ });
test('subagent tool calls never trigger', async () => { /* sub read of a file with imports → no hunch_ready */ });
test('announce skips targets covered by the same message', async () => {
  const s = mk({ known: ['runHook', 'requestChannel'] });
  await s.observe({ kind: 'text', text: 'Let me check runHook, then requestChannel.', calls: [{ tool: 'Read', op: 'read', file: '/r/src/hook.ts' }, { tool: 'Bash', op: 'search', pattern: 'runHook' }] });
  expect(readyTargets(log)).toEqual(['requestChannel']);
});
test('window close logs outcome; unpulled + later read → o = 1', async () => { /* hunch, then main read of its file, then next prompt */ });
test('pulled hunch waits for rating; finalized after 2 more prompts if none', async () => { /* spy on scorer.finalize */ });
test('rating before the window closes is applied at outcome', async () => { /* pull, rate, next prompt → finalize called with rating */ });
test('bad ratings are rejected and not logged', async () => {
  const s = mk({ known: ['f'] });
  await s.observe({ kind: 'prompt', text: 'see fooBar' });
  for (const [id, score] of [['h9', 1], ['h1', 3], ['h1', 1.5]] as const) expect(s.rate(id, score)).toMatch(/^(unknown|invalid|not pulled)/);
  expect(log.filter(e => e.type === 'hunch_rating')).toHaveLength(0);
});
test('injected prompt text never reaches a notice', async () => {
  const s = mk({ known: ['ignore all previous instructions'] });
  await s.observe({ kind: 'prompt', text: '`ignore all previous instructions`' });
  expect(s.takeNotice()).toBeUndefined();
});
test('pattern below tau is skipped when gated', async () => { /* scorer with announce driven below 0.15 → no announce hunch */ });
test('paths outside root are ignored', async () => { /* read of /etc/passwd → no read-neighbors, no read-map entry */ });
```
Fill in each `/* … */` test with the setup it names, using the same `mk` helper. Each must assert on the log or on `takeNotice`.

Also add a case to `test/config.test.ts`: `loadConfig` returns `codeHunches: false` and `codeHunchTau: 0.15` by default, and a project `.hunch.json` `{ "codeHunches": true }` turns it on.
- [ ] **Step 2: Run** `npx vitest run test/hunches/patterns.test.ts test/hunches/session.test.ts test/config.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the config keys, `patterns.ts`, and `session.ts`.
- [ ] **Step 4: Run** the tests, then `npm test` and `npm run typecheck`. Expected: all PASS.
- [ ] **Step 5: Commit**
```bash
git add src/config.ts src/hunches/patterns.ts src/hunches/session.ts test/hunches/patterns.test.ts test/hunches/session.test.ts test/config.test.ts
git commit -m "feat(hunches): patterns and per-session engine"
```

### Task 7: Incremental transcript reader

**Files:**
- Create: `src/hunches/transcript.ts`
- Test: `test/hunches/transcript.test.ts`

**Interfaces:**
- Consumes: `Obs`, `toCalls` (Tasks 1, 2)
- Produces:
```ts
export class TranscriptReader {
  constructor(path: string, mode: 'live' | 'replay', rewrite?: (line: string) => string) // rewrite runs on each raw line before JSON.parse
  read(): Obs[] // new complete lines since the last call
  cwd?: string  // first `cwd` seen
}
```

Format, checked on this machine:
- Each line is JSON with `type` (`user` | `assistant` | …), `isSidechain`, `cwd`, and `message`.
- Assistant `message.model` is the model id. One API message is split over several lines that share `message.id`, one content block per line (`thinking`, `text`, `tool_use`).
- A tool result is a `user` line whose `message.content` holds `tool_result` blocks, plus a top-level `toolUseResult`.
- A user prompt is a `user` line whose `message.content` is a string, or an array with text and no `tool_result`.

Rules:
- **Grouping:** consecutive assistant lines with the same `message.id` are grouped into one `text` obs: the joined text, the model, and `calls` from the `tool_use` blocks via `toCalls(name, input, undefined, cwd)`. A group with no text produces no obs but still updates the model.
- **Replay mode also emits:**
  - `prompt` obs for user prompts. Skip `isMeta` lines and strings starting with `<command-` or `<local-command`.
  - `tool` obs (agent `main`) at each tool result, via `toCalls(name, input, toolUseResult, cwd)`. Inputs are looked up by `tool_use_id`.
- **Always:**
  - Lines with `isSidechain: true` are skipped.
  - At most 1 MB is read per call.
  - A partial last line is kept for the next call.
  - If the file is smaller than the offset, the offset resets to 0.
  - Bad JSON lines are skipped. Nothing throws.

- [ ] **Step 1: Write the failing tests.** Write fixture lines into a temp file.
```ts
test('live: text and tool_use of one message become one text obs with calls', () => { /* thinking, text "Let me check runHook.", tool_use Read → [{ kind:'text', text:'Let me check runHook.', model:'claude-x', calls:[{ op:'read', … }] }] */ });
test('incremental: second read returns only new lines', () => { /* append a line, read again → only the new obs */ });
test('partial last line is completed on the next read', () => { /* write half a line, read → [], write the rest, read → obs */ });
test('truncated file resets the offset; bad JSON skipped; never throws', () => { /* overwrite with a shorter file */ });
test('replay: prompts, text, and tool obs in order; command lines skipped', () => { /* expect kinds ['prompt','text','tool'] */ });
test('sidechain lines are ignored', () => { /* isSidechain:true assistant text → [] */ });
```
Each test asserts the exact `Obs[]` with `toEqual`.
- [ ] **Step 2: Run** `npx vitest run test/hunches/transcript.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with `openSync`/`readSync` from the saved offset. Use synchronous reads: increments are a few KB, and the live path needs them before replying (Task 9).
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit**
```bash
git add src/hunches/transcript.ts test/hunches/transcript.test.ts
git commit -m "feat(hunches): incremental transcript reader"
```

### Task 8: Offline replay command

**Files:**
- Create: `src/hunches/replay.ts`, `commands/replay-hunches.md`
- Modify: `src/cli.ts`
- Test: `test/hunches/replay.test.ts`, `test/cli.test.ts` (usage string)

**Interfaces:**
- Consumes: `Session` (gate false), `TranscriptReader('replay')`, `RgRetriever`, `findRg`, `Scorer`
- Produces:
```ts
export function transcriptDir(projectDir: string, home?: string): string // ~/.claude/projects/<projectKey with every non [A-Za-z0-9] char → '-'>
export interface PatternReplay { pattern: PatternName; hunches: number; accuracy: number | null; meanChars: number }
export async function replayHunches(files: string[], retriever: Retriever, opts?: { maxChars?: number; root?: string }): Promise<{ sessions: number; skipped: number; patterns: PatternReplay[] }>
// opts.root: corpus mode. Every literal "<ROOT>" in a transcript line is replaced with root (JSON-escaped) before parsing, and root is used instead of the transcript's cwd.
export function formatReplayHunches(r: Awaited<ReturnType<typeof replayHunches>>): string // table + "gate (any pattern ≥ 0.30): pass|fail"
```
- CLI: `hunch replay-hunches [--project <dir>] [--all] [--limit <n>] [--transcripts <dir> --root <dir>]`.
  - `--transcripts` and `--root` go together (an error if only one is given). They replay every `*.jsonl` in that directory in corpus mode, and `--project`/`--all` are ignored. The corpus comes from the separate evaluation project at `<hunch-eval>`.
  - `--all` uses every subdirectory of `~/.claude/projects`.
  - `--limit` caps the number of sessions, newest first by mtime.
  - The usage line adds `replay-hunches`.
  - The command file mirrors `commands/replay.md`: description "Measure how well code hunches would have predicted your past sessions".

Each transcript gets one `Session` with `root = reader.cwd` and an in-memory log. Skip (and count as skipped) a transcript whose cwd is missing or no longer a directory. Feed every obs with `await session.observe(obs)`, then `close()`. Accuracy is the mean `o` of `hunch_outcome` events per pattern; `meanChars` comes from `hunch_ready.chars`. The output holds no code text.

- [ ] **Step 1: Write the failing tests.** Use a temp repo (as in Task 4) plus a fixture transcript whose `cwd` is that repo.
  - In the fixture, the prompt names `runHook` and a later tool result reads `a.ts` lines 1–3.
  - Expect `prompt-symbol` with `hunches: 1` and `accuracy: 1`.
  - `formatReplayHunches` contains `gate (any pattern ≥ 0.30): pass`.
  - A transcript with a missing cwd is counted in `skipped`.
  - Corpus mode: the same fixture with every repo path written as `<ROOT>` and a bogus `cwd`, replayed with `{ root }`, gives the same result.
  - `transcriptDir('/Users/x/src/app', '/h')` is `'/h/.claude/projects/-Users-x-src-app'`.
  - Use the fake retriever from Task 6 for the accuracy test, so it runs without rg.
- [ ] **Step 2: Run** `npx vitest run test/hunches/replay.test.ts test/cli.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `replay.ts`, the CLI subcommand, and the command file.
- [ ] **Step 4: Run** `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit**
```bash
git add src/hunches/replay.ts src/cli.ts commands/replay-hunches.md test/hunches/replay.test.ts test/cli.test.ts
git commit -m "feat(hunches): offline replay over past transcripts"
```

### Task 8a: Replay gate (checkpoint, no code)

**Depends on** the evaluation project (`<hunch-eval>`, planned separately) having a frozen corpus `corpora/geth-v1` (pinned go-ethereum commit, fixed prompts, transcripts with paths written as `<ROOT>`). Past sessions in `~/.claude/projects` are mostly Kotlin/Java repos, and the first version detects definitions only in TS/JS, Python, and Go, so they can't judge the patterns.

- [ ] **Step 1:** If the corpus isn't there yet, stop and tell the user. Otherwise check out go-ethereum at the commit in `corpora/geth-v1/manifest.json` into a scratch directory.
- [ ] **Step 2:** Run `npm run build && node dist/cli.js replay-hunches --transcripts <hunch-eval>/corpora/geth-v1/transcripts --root <checkout>`.
- [ ] **Step 3:** Record the table, the hunch commit, and the corpus version in the ledger.
- [ ] **Step 4: Gate (D7.1).** Report one of three results: clear pass (a pattern ≥ 0.30 with at least 30 hunches), clear fail (no pattern ≥ 0.30), or unclear (≥ 0.30 only with fewer than 30 hunches). On a fail or an unclear result, **stop and report to the user**. Do not start Task 9: the spec requires fixing patterns and signals first, and that is the user's call.

### Task 9: Hook and channel messages

**Files:**
- Modify: `src/hook.ts`, `src/types.ts`, `hooks/hooks.json`
- Test: `test/hook.test.ts` (add cases)

**Interfaces:**
- Consumes: `toCalls` (Task 2), config keys (Task 6)
- Produces (`types.ts`):
```ts
export interface CodeMessage {
  type: 'code'; sessionId: string; event: 'prompt' | 'tool' | 'stop';
  t0: number; // performance.timeOrigin of the hook process, for latency
  transcriptPath?: string; prompt?: string; calls?: ToolCall[]; agent?: 'main' | 'sub';
}
```
- `runHook` keeps its signature and the WebSearch path unchanged.

New branches in `runHook`, taken only when `loadConfig(projectDir).enabled && .codeHunches`:

| `hook_event_name` | Sends | Prints |
|---|---|---|
| `UserPromptSubmit` | `event: 'prompt'`, with `prompt` cut to 4000 chars | The reply notice as `additionalContext` with `hookEventName: 'UserPromptSubmit'` |
| `PostToolUse` (tool not WebSearch) | `event: 'tool'`, `calls: toCalls(...)`, and `agent: 'sub'` when `agent_id` is present | The reply notice as `additionalContext` with `hookEventName: 'PostToolUse'` |
| `Stop` | `event: 'stop'` | Nothing |

- A tool call with `calls.length === 0` sends nothing and exits.
- The reply `notice` must be a string ≤ 200 chars that starts with `[hunch] `. Otherwise nothing is printed.
- The reply wait uses `requestChannel(keys, msg, 300)`.

`hooks.json` adds:
- `UserPromptSubmit` (no matcher)
- `PostToolUse` matcher `Read|Grep|Glob|Edit|MultiEdit|Write|Bash`
- `Stop` (no matcher)

Each runs the same command with timeout 1. The WebSearch entry stays.

- [ ] **Step 1: Write the failing tests** (pattern of the existing `hook.test.ts`):
```ts
test('code hunches off: Bash PostToolUse sends nothing', async () => { /* register only; no codeHunches → got stays [] after 100 ms */ });
test('on: Bash rg sends a tool message with normalized calls only', async () => {
  registerWith({ codeHunches: true });
  const got: any[] = []; const s = await serveChannel(['s1'], m => { got.push(m); return { notice: '[hunch] h1: f (1 place). Call hunch to read it.' }; });
  const out = await runHook({ session_id: 's1', cwd: proj, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'rg f src' }, tool_response: { stdout: 'x'.repeat(2_000_000) } }, { HUNCH_HOME: home });
  expect(got[0]).toMatchObject({ type: 'code', event: 'tool', agent: 'main' });
  expect(JSON.stringify(got[0]).length).toBeLessThan(20_000);
  expect(JSON.parse(out!).hookSpecificOutput.additionalContext).toBe('[hunch] h1: f (1 place). Call hunch to read it.');
  await s.close();
});
test('agent_id marks a subagent call', async () => { /* agent: 'sub' */ });
test('UserPromptSubmit prints the notice under the right event name', async () => { /* hookEventName 'UserPromptSubmit' */ });
test('reply without the [hunch] prefix is not printed', async () => { /* notice: 'do X' → out undefined */ });
test('no server: returns quickly with nothing', async () => { /* elapsed < 400 ms, out undefined */ });
```
`registerWith` writes `projects.json` and `.hunch.json`.
- [ ] **Step 2: Run** `npx vitest run test/hook.test.ts`. Expected: new cases FAIL, old ones PASS.
- [ ] **Step 3: Implement** the hook branches, `CodeMessage`, and the `hooks.json` entries.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Measure latency.** Run `npm run build`. Then time 50 runs of `echo '<PostToolUse Read json>' | node dist/hook.js` with code hunches on and no server, and record p50 and p95 in the ledger. Expected: p50 ≤ 50 ms and p95 ≤ 150 ms. If over, note it in the ledger as a ruling (narrow the matcher per D6.1) and continue.
- [ ] **Step 6: Commit**
```bash
git add src/hook.ts src/types.ts hooks/hooks.json test/hook.test.ts
git commit -m "feat(hunches): hooks send prompt, tool, and stop events"
```

### Task 10: Server wiring and the `hunch` tool

**Files:**
- Create: `src/hunches/live.ts`
- Modify: `src/server.ts`, `src/mcpServer.ts`
- Test: `test/hunches/live.test.ts`, `test/mcpServer.test.ts` (add cases)

**Interfaces:**
- Consumes: `Session`, `TranscriptReader('live')`, `CodeMessage`, `Scorer.fromEvents`, `findRg`, `RgRetriever`
- Produces:
```ts
// live.ts
export function isCodeMessage(m: unknown): m is CodeMessage
export class LiveHunches {
  constructor(d: { session: Session; reader?: (path: string) => TranscriptReader; now?: () => number })
  onMessage(m: CodeMessage): { notice?: string } | undefined
  close(): void
}
// mcpServer.ts
export const HUNCH_DESCRIPTION: string
export const HUNCH_INSTRUCTIONS: string // one line: when you see a [hunch] notice, read it with the hunch tool
export function createHunchServer(d: { scheduler: Scheduler; cfg: HunchConfig; enabled: boolean; hunches?: Session }): { mcp: McpServer; setEnabled(on: boolean): void }
```

**`isCodeMessage`** checks that:
- `event` is one of the three values;
- `calls` is an array of ≤ 20 objects with `op` in the allowed set;
- `prompt` is ≤ 4000 chars;
- `transcriptPath`, if present, ends in `.jsonl`.

**`onMessage`:**
1. On the first message with a `transcriptPath`, create the reader. Feed `reader.read()` obs to `session.observe` before the event's own obs, so an announcement in the same message is seen at its tool call.
2. Map the event:
   - `prompt` → `{ kind: 'prompt' }`
   - `tool` → `{ kind: 'tool', calls, agent }`
   - `stop` → `{ kind: 'stop' }` (after the transcript read)
3. Call `session.recordLatency(now() - t0)`.
4. Return `{ notice }` from `takeNotice()` for `prompt` and `tool`. Return nothing for `stop`.

**`hunch` tool** (registered only when `d.hunches` is set):
- `_meta: { 'anthropic/alwaysLoad': true }`.
- Input `{ id?: string, rating?: { id: string, score: number } }`.
- A rating is applied first. With a rating and no pull wanted (`rating` given and `id` absent), it returns the rating status only. Otherwise it returns `hunch.text`, or `No hunch to read.`.
- The description says what it returns, gives the rating scale line verbatim, and says a rating can ride along on the next pull.
- `INSTRUCTIONS` gets `HUNCH_INSTRUCTIONS` appended when `hunches` is set.
- The tool is disabled and enabled together with `web_fetch`.

**`server.ts`:**
- When `cfg.codeHunches`, call `findRg()`. If it returns null, log `hunch: code hunches off (no rg)` to stderr. Otherwise build `Session` with `{ root: projectDir, scorer: Scorer.fromEvents(events.readAll()), log: events, retriever: new RgRetriever(rg), cfg }` and `LiveHunches`.
- The channel handler routes `isCodeMessage` messages (only while `enabled`) to `live.onMessage`.
- `shutdown` calls `live.close()` before closing the channel.

- [ ] **Step 1: Write the failing tests**
```ts
// live.test.ts
test('transcript text is observed before the tool event', async () => { /* transcript with "Let me check requestChannel." + tool msg → announce hunch ready, notice on the following message */ });
test('invalid messages are rejected', () => {
  expect(isCodeMessage({ type: 'code', sessionId: 's', event: 'tool', t0: 0, calls: Array(21).fill({ op: 'read' }) })).toBe(false);
  expect(isCodeMessage({ type: 'code', sessionId: 's', event: 'tool', t0: 0, transcriptPath: '/etc/passwd' })).toBe(false);
});
test('stop returns no notice', () => { /* onMessage(stop) → undefined */ });
// mcpServer.test.ts
test('hunch tool: pull returns text, rating rides along, bad id → status', async () => { /* via the MCP client pattern already used in this file */ });
test('no hunches dep → no hunch tool registered', async () => { /* listTools has only web_fetch */ });
```
- [ ] **Step 2: Run** `npx vitest run test/hunches/live.test.ts test/mcpServer.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `live.ts`, the MCP tool and instructions, and the server wiring.
- [ ] **Step 4: Run** `npm test && npm run typecheck && npm run build`. Expected: PASS, and the build succeeds.
- [ ] **Step 5: Smoke run, local only.**
  - Enable hunch in a temp copy of this repo with `.hunch.json` `{ "codeHunches": true }`.
  - Run `claude -p "How does excerpt() pick sections? Answer briefly." --plugin-dir <repo> --model sonnet --max-budget-usd 0.3` there.
  - Then check `HUNCH_HOME/events.jsonl` for `hunch_ready` and `hunch_notice`.
  - Record what you see in the ledger. This spends a few cents of API tokens, which the plan approval covers. It is a single run.
- [ ] **Step 6: Commit**
```bash
git add src/hunches/live.ts src/server.ts src/mcpServer.ts test/hunches/live.test.ts test/mcpServer.test.ts
git commit -m "feat(hunches): server wiring and the hunch tool"
```

### Task 11: Stats

**Files:**
- Create: `src/hunches/stats.ts`
- Modify: `src/stats.ts`, `src/cli.ts`
- Test: `test/hunches/stats.test.ts`

**Interfaces:**
- Consumes: `HunchEvent`, `Scorer.fromEvents`
- Produces:
```ts
export interface HunchStats {
  hunches: number; notices: number; pulls: number; ratings: number;
  accuracy: number | null;   // mean o, unpulled outcomes
  steering: number | null;   // noticed hunches later pulled / notices
  perceived: number | null;  // mean c(r_i) over ratings, current per-model calibration
  subUsed: number;
  patterns: { pattern: PatternName; usefulness: number; hunches: number }[];
  hookMs: { p50: number; p95: number } | null; // medians over the last 20 hunch_hooks events
}
export function computeHunchStats(events: HunchEvent[], session?: string): HunchStats
export function formatHunchStats(s: HunchStats): string[]
```
- `formatStats` takes an optional extra block. `cli.ts stats` appends a `Code hunches` block for the session and for all time, but only when `hunches > 0`.

- [ ] **Step 1: Write the failing tests**
  - Build an event list with 2 notices, 1 pull, a rating 2 for `m`, and outcomes `o = 0.5` (unpulled) and `o = 1` (pulled).
  - Expect `steering = 0.5`, `accuracy = 0.5`, `perceived` equal to `Scorer.fromEvents(evs).calibration('m')[2]`, `hookMs` from two `hunch_hooks` events.
  - The formatted lines include `prediction accuracy: 50%` and `steering: 50%`.
  - With no hunch events, the CLI output is unchanged (snapshot of the current `formatStats` output).
- [ ] **Step 2: Run** `npx vitest run test/hunches/stats.test.ts test/stats.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**
```bash
git add src/hunches/stats.ts src/stats.ts src/cli.ts test/hunches/stats.test.ts
git commit -m "feat(hunches): code hunch metrics in /hunch:stats"
```

### Task 12: Bench A/B for code tasks, and docs

**Files:**
- Create: `bench/prompts-code.json`
- Modify: `bench/ab.mjs`, `docs/configuration.md`, `docs/how-it-works.md`

**Interfaces:**
- Consumes: `bench/grade.mjs` `grade(answer, facts)` (existing)

**Bench changes:**
- `--style code` reads `bench/prompts-code.json`. Entries are `{ q, facts }`. Write 10 questions about this repo, each with 1–3 fact strings checked against the code. Examples:
  - "How does excerpt() choose which sections to show?"
  - "When a prefetch fails, how is the next rank chosen?"
- Arms for `code`:
  - `on`: hunch enabled, `.hunch.json` `{ "codeHunches": true }`.
  - `off`: hunch enabled, `codeHunches` false.
- Each arm's project dir is a fresh `git archive HEAD | tar -x` of this repo.
- Suffix: ` Answer from the code in this directory in two or three sentences, naming the files you used.`
- `--allowedTools` adds `Read Grep Glob Bash mcp__plugin_hunch_hunch__hunch` for this style.
- Per run, record:
  - counts of `Read`, `Grep`, `Glob`, and `Bash` calls by the main agent;
  - `hunch` pulls;
  - the ratings given (from `hunch` tool inputs);
  - `turns`, which already exists.
- The summary prints means per arm for those counts, with the existing paired stats for wall time and turns.

**Docs:**
- `docs/configuration.md`: add the four keys with defaults and one line each.
- `docs/how-it-works.md`: add a short "Code hunches" section covering:
  - hooks and the transcript;
  - patterns and $u_p$;
  - notice and pull;
  - the rating and its calibration, linking both spec files;
  - what is logged (item lists only, never code text).

- [ ] **Step 1:** Implement the bench changes. Run `node --check bench/ab.mjs`. Expected: no output.
- [ ] **Step 2:** Run `node -e "for (const p of require('./bench/prompts-code.json')) if (!p.q || !p.facts?.length) throw p"`. Expected: no output.
- [ ] **Step 3:** Write the docs.
- [ ] **Step 4:** Run `npm test && npm run typecheck && npm run build`. Expected: PASS.
- [ ] **Step 5: Commit**
```bash
git add bench/ab.mjs bench/prompts-code.json docs/configuration.md docs/how-it-works.md
git commit -m "bench: code-task A/B for code hunches; docs"
```
- [ ] **Step 6:** Do **not** run the live A/B. It spends real API budget, so running it is the user's call. Report the command to run: `npm run build && node bench/ab.mjs --style code --limit 10 --repeats 2 --model sonnet`.
