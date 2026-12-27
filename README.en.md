# Pi Live Compact

<p align="center">
  <img src="docs/penro-v120-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.0 Capability Matrix" width="100%">
</p>

[中文](README.md) · v0.3.3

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

## Replay and archive feedback

Signed or redacted Pi replay blocks protect earlier messages from edits. Cuts already confirmed by Pi still count if the guard activates later. With `latest`, a successful command or search can be archived before it reaches Pi’s automatic compaction threshold if the full preview fits and saves enough space.

`latest` counts each archive source once per user turn. Pages, aliases, catalogs and empty searches add no extra feedback. After an evaluated turn without an archive miss, the miss weight and excess reuse horizon each fall by 10%. Idle turns have no effect.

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

The IDs above are examples. Copy IDs from the current notice. With `end_id` omitted, `"start_id":"r4a1f23bc..r73bc20ab"` selects the same range. Every group in it must be listed, adjacent, of the same type, and within the same user turn.

## Benchmarks

Latest **v0.3.3** dual-track Paper §4.2 (`arXiv:2612.27532` Table 3, STEP-5, native `1M` + `275K`, 612 runs: `1M` LongDS-145 `27.59% → 49.66%` (`+22.07 pp`, `+32` solved, `99.53%` KV, `0` native compactions); `275K` LongDS-145 `37.24% → 45.52%` (`+8.28 pp`)) and frontend/backend full-matrix runs. See the [Chinese README](README.md) for detailed test conditions, caveats, and earlier results.

![Pi Live Compact v0.3.3 Paper §4.2 dual-track benchmark (1M & 275K)](docs/benchmark-pi-v033-paper-1m-275k.png)

![Pi Live Compact v0.3.0 frontend and backend benchmarks](docs/benchmark-pi-v030-fe-be.png)

<details>
<summary>Earlier paper benchmark chart · v0.3.0 (HY4 Flash 1M)</summary>

![Pi Live Compact v0.3.0 multi-step SWE and LongDS results](docs/benchmark-pi-v030-paper-swe-longds.png)

</details>
