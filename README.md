# Queue Relay · `dsh-queue-relay`

Cross-session queue and relay for [DeepSeek Harness](https://www.deepseek.com/en/harness/) (DSH).
Write the next prompt for each session, enqueue it, and let Queue Relay deliver it when the
target session goes idle — in order, after a configurable cooldown, through the official
`sessionController.prompt({ mode: 'queue' })` path.

中文说明见 [README.zh.md](README.zh.md)。

![Queue Relay panel: queued items above the session list, with fixed status columns and colour bars](docs/screenshots/panel-en.png)

## Who it is for

- **Low-VRAM / low-RAM machines.** The default is **strict serial**: while any session is active,
  the next prompt is not sent. That avoids piling up concurrent inference and KV-cache pressure
  on small GPUs and tight memory budgets. It does not shrink the model's own weight footprint —
  the model still has to fit on your machine.
- **A single DGX Spark (GB10).** Keep concurrency at **1**. Sessions run one after another.
- **Two DGX Sparks (GB10) / several model sources.** Raise concurrency only when a second node,
  endpoint or account can actually serve work in parallel (2 = one slot per node). Extra slots on
  a single account mostly split throughput; they do not make one node faster.

The plugin itself adds **no extra model calls, no daemon, no SQLite and no runtime dependencies**.
When the panel is closed it has no timers, no subscriptions doing work, and reads nothing from the host.

## Features

- Sidebar panel listing your non-blank sessions, with a fixed status column and colour bar for idle/running.
- Queued items appear above the session list; pending items can be edited until they are sent.
  Running, finished and uncertain items are read-only, enforced in both the panel and the host.
- Per-session instruction box and a peek card that shows the last exchange before you write the next prompt.
- Persistent queue (survives restarts), drafts, hidden-session list and concurrency setting.
- Manual **投 / Send** button that ignores cooldown and idle checks.
- **Auto relay** toggle (`开启自动接力` / `关闭自动接力`) with a configurable cooldown (default 60 s).
- Concurrency **1–4** (default 1). The session that is currently running gets its pending items
  shown at the top of the list; the stored order is never changed.
- Switching a session's model from its row, opening a blank sibling session in the same folder,
  and a read-only degradation when another DSH instance holds the queue lock.
- All queue data is local; logs record counts and timings only, never prompt text.

## Requirements

- DSH **0.3.0-rc.2 or newer in the 0.3 line** (`engines.dsh: ^0.3.0-rc.2`).
- The Web UI with `webServer` and `sessionController` services (any normal desktop/Web profile).
- No build step and no install script.

## Install

From the DSH plugin market, or from the Plugins page: **Plugins → Add plugin → `dsh-queue-relay`
→ Install → Enable**. Command-line equivalent:

```sh
dsh plugin --profile desktop add dsh-queue-relay
```

Use your own profile name instead of `desktop` if needed. Brand-new npm releases may be held by
pnpm's release-age wait (typically 24 hours); wait it out, or follow the release-age-wait guide
on [dshmarket.com](https://dshmarket.com/guides/publish-a-plugin/) for the safe override.

Restart the DSH desktop app completely (including the tray icon) after installing or upgrading.

## Quick start

1. Open **Queue Relay** (Chinese UI: **会话队列**) from the sidebar. Nothing runs until the panel is open.
2. Pick a session, write the next instruction in its row (or click the row to open the peek card).
3. Press **排入 / Enqueue**. The item lands in the queue; while it is still pending, **编辑 / Edit** opens its text for editing.
4. Press **投 / Send** to deliver immediately, or switch on **开启自动接力 / Auto relay** to let
   Queue Relay send it when the session is idle and the cooldown has passed.

**Keep the panel open while the queue is running.** Closing the panel (or the last open panel tab)
stops the relay by design. The queue resumes the next time you open the panel.

## Low-resource deployment notes

| Setup | Concurrency | Notes |
|---|---|---|
| One small GPU / 8–24 GB VRAM | 1 | Strict serial. Reduces peak concurrent inference/KV-cache use; the model must still fit. |
| One DGX Spark (GB10, 128 GB unified memory) | 1 | One session at a time; leave headroom for the model, context and the OS. |
| Two DGX Sparks (GB10) with separate endpoints/accounts | 2 (one per node) | Raise the top-bar concurrency to 2 only when both nodes can serve in parallel. |
| More than two nodes/accounts | 2–4 | Up to the number of nodes/accounts that can serve concurrently. |

What the queue does **not** do: it does not shut down model servers, change context windows, pick
quantisation levels, or choose models for you. It only orders prompts across DSH sessions. The
relay is per DSH instance; if two DSH instances share the same data directory, `queue.lock` makes
one the writer and the others read-only until you press **接管 / Take over**.

## Configuration

Plugin settings live in the bundle's `config` block (Plugins → Queue Relay → settings). Values are
validated and clamped; invalid numbers fall back to defaults.

| Key | Default | Meaning |
|---|---|---|
| `tickMs` | `5000` | Poll interval while the panel is open (ms). |
| `staleMs` | `25000` | Heartbeat timeout before a panel is considered gone (ms). |
| `cooldownMs` | `60000` | Wait after a session goes idle before sending the next prompt (ms). |
| `graceMs` | `8000` | Grace period before a freshly sent prompt can be marked done (ms). |
| `modelsTtlMs` | `300000` | Model list cache lifetime (ms). |
| `maxItems` | `300` | Queue item cap; oldest finished items are trimmed first. |
| `maxText` | `20000` | Maximum characters per queued prompt. |
| `logMaxBytes` | `1000000` | Rotate the log when it reaches this size (bytes). |
| `dataDir` | `""` | Data directory; empty means `<DSH_HOME>/data/queue-relay`. |

Environment variables override the config block, which overrides built-in defaults:
`DSH_QR_TICK_MS`, `DSH_QR_STALE_MS`, `DSH_QR_COOLDOWN_MS`, `DSH_QR_GRACE_MS`,
`DSH_QR_MODELS_TTL_MS`, `DSH_QR_MAX_ITEMS`, `DSH_QR_MAX_TEXT`, `DSH_QR_LOG_BYTES`, `DSH_QR_DATA`,
`DSH_QR_TRASH`. Legacy `DSH_SQ_*` names are still accepted. Env-first precedence keeps automated
tests isolated from saved settings (`DSH_QR_DATA` also overrides `dataDir`).

## Data and privacy

- Queue, drafts, hidden sessions and concurrency: `<DSH_HOME>/data/queue-relay/data/queue.json`
- Log: `<DSH_HOME>/data/queue-relay/logs/queue.jsonl` (metadata only)
- Cross-process lock: `<DSH_HOME>/data/queue-relay/data/queue.lock`
- Upgrading from `session-queue`: the old
  `<DSH_HOME>/data/session-queue/data/queue.json` is **copied** (never deleted) on first load.
- If both copies changed, the old file is kept beside the new one as `queue.json.from-legacy-*`.

Prompt text is stored locally in `queue.json` so the queue survives a restart. It is not sent
anywhere except into the target DSH session.

## Guarantees and limits

- **Closed panel = stopped.** No timers, no host reads and no delivery while the panel is closed;
  a 25 s heartbeat watchdog also stops the engine if a panel tab disappears without closing cleanly.
- **Panel-scoped writes.** State-changing and content-reading routes require the per-panel token
  issued when the panel opens; a fabricated token is rejected. The token scopes requests to a live
  panel; it is not an authorization boundary (DSH login / same-origin access remains the boundary).
- **No model calls by the plugin itself.** Delivery uses the official session controller; the
  plugin never invokes a model directly.
- **Not a substitute for DSH's in-session message queue.** It schedules instructions *across*
  sessions; the target session still executes them normally.
- **Manual send is not throttled** by cooldown/concurrency; the sort order on screen is display-only.
- **No background service, tray icon, startup entry or listening port** is added by this plugin.

## Development

The repository keeps the host plugin (`index.js`), browser plugin (`client.js`) and a set of
self-checks under `tools/`. A quick start:

```sh
# from the repository root (uses the DSH runtime's node; plain node works too)
node tools/sq-unit.mjs
node tools/sq-closecheck.mjs <url>      # closed-panel freeze check
node tools/sq-guard.mjs <url>           # token / write-protection checks
node tools/sq-hidden.mjs <url>          # responsive layout checks
node tools/qr-e2e.mjs <url> <sessionId> # two-session auto-relay E2E (isolated lab + local model)
node tools/qr-ui-check.mjs <url> en     # 1500/980/700/560/420 px, DPR 1.75, light/dark, en/zh panel
node tools/qr-detail-check.mjs <url> en # plugin detail page, preview image, 390 px, en/zh
```

Use `DSH_QR_DATA=<temp dir>` (or the legacy `DSH_SQ_DATA`) to run a lab instance against isolated
data. Never point tests at the real profile's data directory.

## License

MIT © 2026 IndieZhang
