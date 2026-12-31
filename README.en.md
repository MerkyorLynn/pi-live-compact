# Pi Live Compact

<p align="center">
  <img src="docs/penro-v121-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.1 4-Repo Capability Alignment Matrix" width="100%">
</p>

[中文](README.md) · Penro Loop v1.2.1

**v0.4.2 · P0 hotfix (2027-01-01)** Cancelling a streamed reply (Esc/Ctrl-C), a turn timeout, or a streaming error can leave an assistant message with an unexecuted `toolCall` and `stopReason: "aborted"` or `"error"`. Previously, `soloCall()` then rejected every subsequent standalone `live_compact_context fold` in that session with `Fold must be called alone`. Pairing now skips these messages. They remain non-foldable (`complete: false`) so Pi’s `transformMessages` cannot discard a checkpoint with them.

**L3 is now the primary semantic engine. L2 is the lossless fallback under high pressure.** L1 archives long tool results on arrival. L3 invites the model to summarize completed stages. When space runs low, L2 can replace older results with cards that point back to the originals. Pi keeps the session history and handles native compaction.

- **Full alignment with Penro Loop v1.2.1.** The `latest` preset accumulates `archiveMisses` across turns to slow folding when the model revisits archives. `resolvePiReserveTokens` uses Pi’s live `compaction` settings when available. Only the disk fallback merges `modelOverrides` across files. Persisted sessions restore totals from `counters.json` (64 KiB limit) on `/reload`. Unified validation in `live_compact_context` keeps read and write arguments separate.
- **L3 gets the full context before routine L2 cuts.** The adaptive hybrid start threshold tracks the usable window and L3 availability. By default, L2 protects the last two user turns below 75% usage. Monotonic retention fixes the 48K reversal, so rising pressure no longer makes fewer rounds eligible. A mutual L2 ↔ L3 cooldown keeps routine cuts from trimming the material L3 is about to summarize.
- **Local, zero-cost and flat-rate models accrue no phantom cloud rent.** Select the billing mode with `PI_LIVE_COMPACT_BILLING_MODE` and cap the window with `PI_LIVE_COMPACT_USABLE_WINDOW`. Both `local` and `flat` use `rentCost: () => 0` and weight L1 work with `LOCAL_COMPUTE_RATES = [10, 1, 25]`. Only window pressure triggers a fold, avoiding premature cache prefix breaks that can hurt time to first token (TTFT) and accuracy.

## v0.4.0 Native 1M Paper §4.2 Benchmark (`Penro Loop v1.2.1` · `DeepSeek-V4.1-Flash` · K3.2 Flash Judge)

Aligned with **`arXiv:2612.27532` §4.2 Table 3**, Pi 1.7.0 + **DeepSeek-V4.1-Flash** (native `1,000K` window) completed all four same-window arms (`React-8` verified by official Playwright + Vitest; all 4 `LongDS-145` arms judged uniformly by **Kimi Code `K3.2 Flash` (`temp=1`)**; raw structured JSON in [`docs/benchmark-pi-v040-1m.json`](docs/benchmark-pi-v040-1m.json)):

- **Multi-step SWE `React-8` (`known_cloud` metered) hits record `98.88%` mean**: continuous mean rose from **`82.26% → 98.88% (+16.62 pp vs Stock, +10.49 pp vs v0.3.4)`** (`S1–S7` all `99%–100%`, final stage **`S8 13.76% → 94.35% (+80.6 pp)`**), total input **`186.67M → 174.01M (−6.8%)`**, peak **`982.5K → 542.8K (−44.8%)`**, **`−41.0%` faster than `v0.3.4`** (`−23.4%` vs Stock), and **`0`** native compactions.
- **`LongDS-145` (`known_cloud`) #1 KV `99.32%` + `L2=0` / `0` native compactions**: `L1=21 / L2=0 / L3=32`, peak **`983.6K → 605.5K (−38.4%)`**, uncached input **`2.17M` (`−48.8%` vs `v0.3.4`, below Stock)**, **`−28.3%` faster than `v0.3.4`**, scoring **`63/145`** (`+14` vs `flat` `49/145`, `movies 2 → 13/34`).
- **Zero-cost `local/flat` mode (`rentCost: () => 0`)**: consecutive **`5/8` strict `100%` solves (`S4–S8`)** on `React-8`, `4,354.2s` (`−41%` vs `v0.3.4`), `L2=0`, **`0`** native compactions.

![Pi Live Compact v0.4.0 Native 1M Paper §4.2 Benchmark](docs/benchmark-pi-v040-ds41flash-1m.png)

## Install

Use Node.js 22.19 or newer and `@earendil-works/pi-coding-agent` `^1.5.2`.

```sh
pi install npm:pi-live-compact
```

## Live Compact family

| Project | Host | Version | Install |
| --- | --- | --- | --- |
| [dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) | DSH | `v1.4.1` | `dsh plugin --profile web add dsh-live-compact` |
| **pi-live-compact** | Pi | `v0.4.2` | `pi install npm:pi-live-compact` |
| [codex-live-compact](https://github.com/MerkyorLynn/codex-live-compact) | Codex | `v0.3.1` | `npx codex-live-compact install` |
| [agy-live-compact](https://github.com/MerkyorLynn/agy-live-compact) | Antigravity | `v0.3.1` | `npx agy-live-compact install` |

## Control the display

The single-line status bar at the bottom of Pi is visible by default. To hide it for the current session, run `/live-compact statusbar off`. Use `/live-compact statusbar on` to show the latest counters immediately. The three-line panel has its own switch. Hiding either display leaves compaction and commands active.

To start Pi with the status bar hidden by default, run

```sh
PI_LIVE_COMPACT_STATUS=0 pi
```

`false` and `off` also hide the line by default. An explicit choice with `/live-compact statusbar on|off` or its alias `/live-compact status-bar on|off` takes precedence over the environment setting.

| Command | Effect |
| --- | --- |
| `/live-compact status` | Show the current counters and status bar setting. |
| `/live-compact help` | List commands and show the current status bar setting. |
| `/live-compact statusbar on\|off` | Show or hide the bottom line. |
| `/live-compact panel on\|off` | Show or hide the three-line panel. `widget` is an alias for `panel`. |
| `/live-compact preset latest` | Select the default preset. Other choices are `paper-v1` and `experimental`. |
| `/live-compact freeze` | Pause new offloads, cuts and folds. Archived results remain readable. |
| `/live-compact unfreeze` | Clear the freeze. The session must also be enabled. |
| `/live-compact disable` | Stop offloads, cuts, folds and notices for this session. Existing archives stay readable. |
| `/live-compact enable` | Resume the configured layers unless still frozen. Global defaults stay unchanged. |

Persisted sessions remember explicit status bar and panel choices alongside the preset, enablement and freeze state in the private shadow directory. In-memory sessions keep these choices until the session ends. Forks have independent settings and archives.

## Billing modes and fold thresholds

`PI_LIVE_COMPACT_BILLING_MODE` defaults to `auto`. Zero-cost cards, local provider IDs and local engines select `local`. On a loopback or private proxy, an explicit positive price or rate selects `known_cloud`. Unpriced models stay `local`. Use `metered` to force metered billing when a proxy omits prices. Use `flat` for a subscription with no marginal token charge. Both `local` and `flat` keep L1 offloads and urgent L3 folds active across all presets. They use `[10, 1, 25]` as relative L1 weights and skip routine and price-cliff folds. L2 can step in only inside the braking band when L3 is disabled, paused or unavailable.

Unlisted cloud models use the host tariff when available and `[1, 0.05, 5]` otherwise. For positive input costs with a zero cache-read price, the policy estimates the cache rate from the catalog ratio or 5% of the input rate. In automatic mode, `latest` and `experimental` start unlisted models at λ=2. Among requests with at least 4,096 input tokens, three consecutive requests without cache reads raise λ to 3. A cache hit on a qualifying request or a route change resets the streak and returns λ to 2.

Routine L3 decisions check occupancy, payback and net savings from at most four ranges. With a usable window of 1M tokens, occupancy must reach 96,000 tokens and the selected ranges must save at least 32,000. The submitted changes must still meet that minimum after accounting for the summaries and tool exchange. Urgent decisions, pricing cliffs and `paper-v1` bypass both minimums.

Persisted sessions restore saved tokens, L1 offloads, L2 cuts, L3 ranges and calls, and native compactions from `counters.json` on `/reload`. One fold call can cover several ranges. The peak, cache ratio and policy estimates start fresh. See the [changelog](CHANGELOG.md) for more details.

## Usable window and L2 retention

The extension uses Pi’s live `compaction` settings as supplied, even when they contain only some fields. Only when live settings are unavailable does it read `~/.pi/agent/settings.json` and the project’s `.pi/settings.json`. Project settings override global settings field by field, including within each entry in `modelOverrides`. Pi uses the exact `provider/id` override, then `compaction.reserveTokens`, then 16,384. With native compaction enabled, any positive budget left after that reserve caps the usable window. A 20,000-token window leaves 3,616 tokens by default. Set `PI_LIVE_COMPACT_USABLE_WINDOW` to lower the budget, for example `400k`, `0.5m` or `80%` of the full host window. Pressure warnings use this effective window.

If the reserve fills or exceeds the window, Pi can compact at the first token. Earlier intervention is impossible. Penro caps its default reserve at half the window. For a configured Pi reserve, it leaves at least 1,024 tokens or half the window, whichever is smaller. The policy has a one-token minimum. These limits do not change Pi's own threshold.

With L3 available, L2 starts at the larger of 30% of the usable window and the smaller of 48,000 tokens or 55%. With L3 off, the default is the larger of 48,000 or 15%. Both defaults start no later than the braking band. `PI_LIVE_COMPACT_START` accepts a token count or percentage.

L2 protects two recent user spans, then one from 75% usage. It releases all span guards when remaining space reaches 12,000 tokens or 35% of the usable window, whichever is smaller. On small windows this can happen before 75% usage. This boundary stays fixed as the emergency braking margin adapts. L2 stops at the usable limit. Protected rounds count toward the default three retained rounds. Explicit retention settings apply separately to closed spans. L2 preserves results larger than 8 MiB.

## Replay and archive feedback

Signed or redacted Pi replay blocks protect earlier messages from edits. Cuts already confirmed by Pi still count if the guard activates later. With `latest`, a successful command or search can be archived before it reaches Pi’s automatic compaction threshold if the full preview fits and saves enough space.

`latest` counts each archive source once per user turn. Pages, aliases, catalogs and empty searches add no extra feedback. Misses accumulate across turns. Only `experimental` decays archive feedback and relaxes the reuse horizon toward its baseline on turns without a miss.

## Limit cache rewrites

Below the pressure threshold, L2 defers a turn-end batch if the estimated suffix rewrite exceeds **8 times the net tokens saved**. The estimate counts the suffix once, from the first replacement card to the end, including later cards at their new sizes. It includes shell output, branch and compaction summaries, custom messages and retained images (1,200 tokens each). Excluded shell commands cost zero. Unknown message shapes defer the cut while the gate is active. For example, a batch saving 1,000 tokens can rewrite up to 8,000 tokens. A deferred batch remains eligible for a later turn.

Set `PI_LIVE_COMPACT_MAX_REWRITE_RATIO` to a positive number to change the multiplier or `0` to disable the gate. At or above the pressure threshold (`PI_LIVE_COMPACT_PRESSURE`), normal cut protections still apply and the ratio no longer delays cuts.

## Fold a range

When a fold notice appears, the model can call `live_compact_context` alone with action `fold` or `replace`. For a range `A..B`, use `{"start_id":"A","end_id":"B"}` with both endpoints included. For a single group, omit `end_id`.

```json
{
  "action": "fold",
  "changes": [
    { "start_id": "r4a1f23bc", "end_id": "r73bc20ab", "text": "Tests passed for both changes." }
  ]
}
```

The IDs above are examples. With `end_id` omitted, `"start_id":"r4a1f23bc..r73bc20ab"` selects the same range. Omit `queries` for both write actions. Routine invitations allow four changes. Urgent and price-cliff invitations allow eight. The notice budget is 800 tokens. A range includes all intervening groups of the same kind in one user turn. Use one summary per block. Split changes at block boundaries and leave the protected tail intact. A rejected range identifies the blocking group and gives a split hint.

L3 prices the checkpoint with its actual directory. Archives split at complete group boundaries to fit 8 MiB of UTF-8 JSON each. A single group over the limit stays intact and logs `fold_excluded`. Experimental revision-only notices list individual summary IDs. For a merge with explicit deletions, keep one recipient per affected pool (completed work, active work or summaries). Only that checkpoint gets the deleted entries’ archive links and savings.

Notices appear only in the outgoing request. A usage refresh on the same step and projection repeats the same decision. Ignoring a notice keeps accruing rent and pauses ordinary notices for 8, then 16, then 32 requests, capped at 32. Even a newly urgent notice waits four requests after an ignored ordinary offer. A successful solo `find` counts toward this backoff and keeps the original scope available silently for one more step. A new user turn, a confirmed fold or native compaction resets the skip count.

A rejected fold, including a schema error, gets at most one immediate retry for unchanged, still-authorized groups. Two consecutive rejections pause folding for the rest of the turn. If the user starts another turn immediately, seven quiet requests remain after the second failed step completes.

After Pi confirms a fold, ordinary notices and rent accrual pause for eight requests. An L2 cut pauses both for four. A current fold grant and the first four steps after a confirmed fold suppress non-urgent L2 cuts. An emergency can interrupt this pause only if projected savings after the checkpoint and maintenance exchange reach 256 tokens. Maintenance-only tool exchanges cannot trigger another fold. Pi’s native compaction remains independent of these timers. Explicit merges can combine adjacent summaries. Reading context preserves existing message boundaries and the cached prefix.

## Verification

Run `npm test` for the unit and integration suite. `npm run test:compat` checks pinned and current Pi hosts, including offline payloads for Anthropic, OpenAI Completions, OpenAI Responses and Google. With cached hosts, `npm_config_offline=true npm run test:compat` tests the pinned and cached Pi 1.x versions with an in-memory event stream and skips the registry lookup.

## Benchmarks

### v0.4.0 Native 1M Paper §4.2 Benchmark (`DeepSeek-V4.1-Flash` · K3.2 Flash Judge)

Aligned with **`arXiv:2612.27532` §4.2 Table 3** (`1,000K` context window on Pi 1.7.0 + **DeepSeek-V4.1-Flash**; all four arms on LongDS-145 judged uniformly by **Kimi Code `K3.2 Flash` (`temp=1`)**; structured JSON in [`docs/benchmark-pi-v040-1m.json`](docs/benchmark-pi-v040-1m.json)):

- **Multi-step SWE React-8 (metered `known_cloud`)**: new record **`98.88%`** continuous mean (`+16.62 pp` vs Stock `82.26%`, `+10.49 pp` vs `v0.3.4` `88.39%`; `S8` surged **`13.76% → 94.35%`**), total input **`186.67M → 174.01M (−6.8%)`**, peak context **`982.5K → 542.8K (−44.8%)`**, **`−41.0%` faster than `v0.3.4`**, and **`0`** native compactions.
- **LongDS-145 (metered)**: **`L2=0 / L3=32 / 0 native compactions`**, peak **`983.6K → 605.5K (−38.4%)`**, **#1 KV cache hit `99.32%`**, uncached input **`2.17M` (`−48.8%` vs `v0.3.4`, lower than Stock)**, **`−28.3%` faster than `v0.3.4`**, **`63/145`** (`+14` over zero-cost `flat` arm `49/145`).
- **Zero-cost `local/flat` mode (`rentCost: () => 0`)**: **`5/8` consecutive `100%` React-8 solves (`S4–S8`)**, `4,354.2s` (`−41%` vs `v0.3.4`), `L2=0`, `0` native compactions.

![Pi Live Compact v0.4.0 Paper §4.2 native 1M benchmark](docs/benchmark-pi-v040-ds41flash-1m.png)

<details>
<summary>Earlier benchmarks · v0.3.4 (DS-V4.1-Flash 1M), v0.3.3 (model-a 1M &amp; 275K) and v0.3.0 (frontend/backend &amp; HY4 Flash 1M)</summary>

The **v0.3.4** Paper §4.2 benchmark (`arXiv:2612.27532` Table 3) ran **306/306** native `1M` turns on Pi 1.7.0 + **DeepSeek-V4.1-Flash**:
- **Multi-step SWE React-8**: strict binary pass rate jumped from **`0/8` to `4/8` (`+50.0 pp`)** (`100%` on S1–S4, `97.62%` on S5–S7, beating stock on all `8/8` stages), continuous mean **`82.26% → 88.39% (+6.13 pp)`**, total input **`-27.7%` (`-51.65M`)**, peak context **`982.5K → 385.1K (-60.8%)`**, and **`0`** native compactions (`1 → 0`).
- **LongDS-145 & combined**: **`0`** native compactions (`1 → 0`), peak **`983.6K → 850.2K`** (`623K` after late L2+L3, `98.20%` KV), combined 306-turn input **`401.21M → 369.83M (-7.8%, -31.38M)`**. LongDS-145 accuracy was `79/145` vs stock `86/145` (`-4.83 pp`, with 5 of the 7-turn difference occurring in the first 33-turn `food` project before L2/L3 fired; `football` led stock `32/42` vs `28/42`).

![Pi Live Compact v0.3.4 Paper §4.2 native 1M benchmark](docs/benchmark-pi-v034-ds41flash-1m.png)

The **v0.3.3** Paper §4.2 benchmark (`arXiv:2612.27532` Table 3) covered 612 model-a runs across native `1M` and `275K` windows. LongDS-145 rose from `27.59%` to `49.66%` at `1M` (`+22.07 pp`, `+32` solved, `99.53%` KV, `0` native compactions) and from `37.24%` to `45.52%` at `275K` (`+8.28 pp`). See the [Chinese README](README.md) for test conditions, React-8 regressions, and earlier frontend and backend results.

[Pi Live Compact v0.3.3 Paper §4.2 dual-track benchmark (1M & 275K)](docs/benchmark-pi-historical.md#033)

[Pi Live Compact v0.3.0 frontend and backend benchmarks](docs/benchmark-pi-historical.md#030)

![Pi Live Compact v0.3.0 multi-step SWE and LongDS results](docs/benchmark-pi-v030-paper-swe-longds.png)

</details>

<details>
<summary>Historical capability matrix · Penro Loop v1.2.0</summary>

<p align="center">
  <img src="docs/penro-v120-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.0 Capability Matrix" width="100%">
</p>

</details>
