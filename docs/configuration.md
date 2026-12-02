# Configuration

## Opt-in

`/hunch:enable` registers the project's real path in `~/.hunch/projects.json`. It changes no permissions: hunch steers Claude toward `web_fetch` (see [Tool choice](how-it-works.md#tool-choice)) and never blocks the built-in tools.

Older versions added a deny rule for `WebFetch` to `.claude/settings.local.json` and recorded it in `.hunch.json`. `enable` and `disable` remove that rule if hunch added it, and leave a rule you added yourself.

The opt-in lives in your home directory, not in the project. A project `.hunch.json` can be committed or come with a clone, so `enabled` in it is ignored. To enable hunch for every project, put `{"enabled": true}` in `~/.hunch/config.json`.

## Tuning

Values merge in this order: defaults, then `~/.hunch/config.json`, then `<project>/.hunch.json`. A value with the wrong type (for example `"tau": "0.2"`) or a number that isn't positive is ignored, and the default applies.

| Key | Default | Meaning |
|---|---|---|
| `tau` | 0.15 | Minimum confidence to prefetch a rank |
| `perSearchBudget` | 5 | Maximum prefetches per search |
| `coldStartConfidence` | 0.3 | Confidence used during cold start |
| `coldStartRanks` | 2 | Ranks prefetched during cold start |
| `coldStartSearches` | 20 | Searches before learned confidence takes over |
| `maxConcurrent` | 4 | Concurrent fetches per session |
| `perHostConcurrent` | 2 | Concurrent fetches per host |
| `maxBytes` | 2097152 | Response size cap (2 MB) |
| `timeoutMs` | 15000 | Fetch timeout |
| `freshnessMs` | 600000 | How long a prefetched page stays usable (10 minutes) |
| `defaultMaxChars` | 20000 | Characters returned per `web_fetch` call before paging |
| `excerptChars` | 6000 | With a `query`, pages longer than this return an outline and the matching sections, up to this size |
| `dashboardPort` | 7337 | Dashboard port |
| `hint` | false | After each search, tell Claude which results are being prefetched (see [How it works](how-it-works.md#hint)) |

Example `.hunch.json`:

```json
{ "tau": 0.2, "perSearchBudget": 3 }
```

## State directory

State lives in `~/.hunch`, which hunch creates readable only by you. Override it with `HUNCH_HOME`, but keep the path short, because Unix socket paths are limited to about 100 bytes.

| File | Contents |
|---|---|
| `projects.json` | Enabled projects |
| `config.json` | Global settings |
| `events.jsonl` | Event log, used for stats, learning and replay |
| `run/` | Sockets between the hook and the server |

## Dashboard

<http://127.0.0.1:7337/> shows live counters, per-rank confidence and recent events. It runs only while hunch is enabled. When several sessions are open, the first one to bind the port serves it.

## CLI

The slash commands call the bundled CLI, which also works directly:

```bash
node dist/cli.js <enable|disable|stats|replay|dashboard> --project <dir> [--events <file>]
```
