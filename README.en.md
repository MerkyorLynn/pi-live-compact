# Pi Live Compact

<p align="center">
  <img src="docs/penro-v120-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.0 Capability Matrix" width="100%">
</p>

[中文](README.md) · v0.3.6

Pi Live Compact archives long tool results, trims finished tasks, and invites the model to summarize earlier work when the expected savings justify a rewrite. Pi keeps the original session history and handles native compaction near the context limit.

## Install

Use Node.js 22.19 or newer and `@earendil-works/pi-coding-agent` `^1.5.2`.

```sh
pi install npm:pi-live-compact
```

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

## Changes in v0.3.6

L2 keeps results larger than 8 MiB intact. Normal L3 folds must still save tokens after counting the final projected call and result. If a fold is dropped, invalidated or fails to save tokens, the same work and budget enter a 32-step backoff. A new user message during streaming clears the per-turn pause, subject to the remaining cooldown. After 32 consecutive high-pressure turns without a confirmed L2 cut, a confirmed L3 fold or a fresh L3 invitation, the UI warns once and suggests `/compact`.

Search reports the zero-based UTF-16 `matchColumn` on the logical line. For wrapped transcripts, `line` and optional `endLine` identify the physical lines to read. A hit with `more: true` has another match on the same line. See the [changelog](CHANGELOG.md) for compatibility fixes.

## Replay and archive feedback

Signed or redacted Pi replay blocks protect earlier messages from edits. Cuts already confirmed by Pi still count if the guard activates later. With `latest`, a successful command or search can be archived before it reaches Pi’s automatic compaction threshold if the full preview fits and saves enough space.

`latest` counts each archive source once per user turn. Pages, aliases, catalogs and empty searches add no extra feedback. After an evaluated turn without an archive miss, the miss weight and excess reuse horizon each fall by 10%. Idle turns have no effect.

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

The IDs above are examples. With `end_id` omitted, `"start_id":"r4a1f23bc..r73bc20ab"` selects the same range. Each notice lists up to eight separate blocks within an estimated 800 tokens. A range includes all intervening groups of the same kind in one user turn. Use one summary per block. Split changes at block boundaries and leave the protected tail intact. A rejected range identifies the blocking group and gives a split hint.

L3 prices the checkpoint with its actual directory. Archives split at complete group boundaries to fit 8 MiB of UTF-8 JSON each. A single group over the limit stays intact and logs `fold_excluded`. Experimental revision-only notices list individual summary IDs. For a merge with explicit deletions, keep one recipient per affected pool (completed work, active work or summaries). Only that checkpoint gets the deleted entries’ archive links and savings.

Notices appear only in the outgoing request. A usage refresh on the same step and projection repeats the same decision. Continuing without folding pauses ordinary notices for 8, then 16, then 32 requests, capped at 32. Even a newly urgent notice waits four requests after an ignored ordinary offer. A successful solo `find` counts toward this backoff and keeps the original scope available silently for one more step. A new user turn, a confirmed fold or native compaction resets the skip count.

A rejected fold, including a schema error, gets at most one immediate retry for unchanged, still-authorized groups. Two consecutive rejections pause folding for the rest of the turn. If the user starts another turn immediately, seven quiet requests remain after the second failed step completes.

After Pi confirms a fold, ordinary notices pause for eight requests. An emergency can interrupt this pause only if projected savings after the checkpoint and maintenance exchange reach 256 tokens. Maintenance-only tool exchanges cannot trigger another fold. Pi’s native compaction remains independent of these timers. Explicit merges can combine adjacent summaries. Reading context preserves existing message boundaries and the cached prefix.

## Verification

Run `npm test` for the unit and integration suite. `npm run test:compat` checks pinned and current Pi hosts, including offline payloads for Anthropic, OpenAI Completions, OpenAI Responses and Google. With cached hosts, `npm_config_offline=true npm run test:compat` tests the pinned and cached Pi 1.x versions with an in-memory event stream and skips the registry lookup.

## Benchmarks

The **v0.3.4** Paper §4.2 benchmark (`arXiv:2612.27532` Table 3) ran **306/306** native `1M` turns on Pi 1.7.0 + **DeepSeek-V4.1-Flash**:
- **Multi-step SWE React-8**: strict binary pass rate jumped from **`0/8` to `4/8` (`+50.0 pp`)** (`100%` on S1–S4, `97.62%` on S5–S7, beating stock on all `8/8` stages), continuous mean **`82.26% → 88.39% (+6.13 pp)`**, total input **`-27.7%` (`-51.65M`)**, peak context **`982.5K → 385.1K (-60.8%)`**, and **`0`** native compactions (`1 → 0`).
- **LongDS-145 & combined**: **`0`** native compactions (`1 → 0`), peak **`983.6K → 850.2K`** (`623K` after late L2+L3, `98.20%` KV), combined 306-turn input **`401.21M → 369.83M (-7.8%, -31.38M)`**. LongDS-145 accuracy was `79/145` vs stock `86/145` (`-4.83 pp`, with 5 of the 7-turn difference occurring in the first 33-turn `food` project before L2/L3 fired; `football` led stock `32/42` vs `28/42`).

![Pi Live Compact v0.3.4 Paper §4.2 native 1M benchmark](docs/benchmark-pi-v034-ds41flash-1m.png)

<details>
<summary>Earlier benchmark charts · v0.3.3 (STEP-5 1M & 275K) and v0.3.0 (frontend/backend & HY4 Flash 1M)</summary>

The **v0.3.3** Paper §4.2 benchmark (`arXiv:2612.27532` Table 3) covered 612 STEP-5 runs across native `1M` and `275K` windows. LongDS-145 rose from `27.59%` to `49.66%` at `1M` (`+22.07 pp`, `+32` solved, `99.53%` KV, `0` native compactions) and from `37.24%` to `45.52%` at `275K` (`+8.28 pp`). See the [Chinese README](README.md) for test conditions, React-8 regressions, and earlier frontend and backend results.

![Pi Live Compact v0.3.3 Paper §4.2 dual-track benchmark (1M & 275K)](docs/benchmark-pi-v033-paper-1m-275k.png)

![Pi Live Compact v0.3.0 frontend and backend benchmarks](docs/benchmark-pi-v030-fe-be.png)

![Pi Live Compact v0.3.0 multi-step SWE and LongDS results](docs/benchmark-pi-v030-paper-swe-longds.png)

</details>
