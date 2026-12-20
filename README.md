# Trace Companion

Localhost-only translucent macOS companion and unified timeline for reading live AI model thinking traces across Claude Code, Codex, Antigravity, Grok, and `teamup`.

Trace Companion reads local session transcripts in read-only mode, binds strictly to `127.0.0.1`, and opens as a frosted-glass AppKit window docked beside WezTerm and `herdr`. No trace data leaves your machine.

## Why this exists

CLI coding agents print full tool inputs and outputs inline while hiding or truncating model reasoning. Reading reasoning traces in real time exposes wrong assumptions, unverified workarounds, and skipped checks before an agent burns minutes going down the wrong path.

Trace Companion pulls live thinking traces out of the terminal into a dedicated companion pane beside your editor or terminal multiplexer, collapses tool noise until you want it, and merges parallel agents onto a single time-anchored timeline.

## Features

- **Native macOS Liquid Glass companion (`dist/TraceCompanion.app`):** Compiled directly with Swift 6. Uses native macOS 26+ Liquid Glass (`NSGlassEffectView` in clear style behind a transparent `WKWebView`) with automatic `NSVisualEffectView` fallback on macOS 14 to 25. Automatically detects WezTerm's window frame, docks flush with an 8pt gap, tracks moves and resizes, and rises beside WezTerm without stealing keyboard focus. Includes `Clear`, `Frosted`, and `Smoke` glass presets (`Cmd+Shift+G`), `Dock` (`Cmd+Shift+D`), and `Pin` (`Cmd+Shift+P`).
- **Live multi-provider trace ingestion:** Streams local JSONL logs incrementally over Server-Sent Events (`< 50ms` local append latency) across Claude Code (`~/.claude/projects/`), OpenAI Codex (`~/.codex/sessions/`), Antigravity (`~/.gemini/antigravity-cli/brain/`), Grok (`~/.grok/`), and `teamup` (`.teamup/runs/`).
- **Live `herdr` pane binding and active swarm tracking:** Polls `herdr api snapshot` on `/api/herdr/stream` to follow whichever agent pane you focus (`f` shortcut). Reads Antigravity `.system_generated/swarm/members.json` and Claude subagent logs so named swarm workers appear live with accurate `working` and `waiting` states even while a coordinator sits parked in `swarm_wait`.
- **Signature lab shading and universal inline mention highlights:** Each lab's thinking blocks sit in a borderless mineral wash with a slender left thread (Claude terracotta clay, Codex sage emerald, Gemini alpine blue, Grok dusty plum). Mentions of any provider inside any block, prompt, or reply are shaded inline in that lab's color.
- **Unified time-anchored Timeline (`2` shortcut):** Merges up to four parallel agents (or an entire live swarm via `Swarm` / `?expandSwarm=1`) onto one chronological `TIME` axis. Hover any card to expand full thinking prose and its grouped commands inline, click to pin, zoom across `Compact`, `Balanced`, and `Detailed` (`-`/`+` or `Cmd/Ctrl + Wheel`), and scrub through time on the right-edge minimap ruler. Distinguishes human prompts (`YOU`), subagent dispatches (`SUBAGENT`), and inter-agent handoffs, and surfaces withheld or encrypted reasoning trace indicators when a provider omits raw thinking text.
- **Signal tagging and Camera Safe redaction:** Flags potential workarounds, assumptions, effort drops, tempo bias, and skipped checks inside thinking text. Camera Safe (`c` shortcut or `--camera-safe`) masks emails, API keys, Bearer tokens, RFC 6598 tailnet IPs, local user paths, local username/hostname, `--blur` terms, and `TRACE_REDACT_TERMS` in memory across REST, SSE, and the UI without modifying files on disk.

## Architecture

```text
Local JSONL transcripts + swarm state (read-only)
  ├── src/parsers/{claude,codex,agy,grok,teamup}.ts   Incremental line readers, signal tagging, swarm linkage
  ├── src/shared/{types,redact,signals}.ts            Shared schema + in-memory Camera Safe masking
  └── src/server/{index,watcher,herdr,timeline}.ts    Bun 127.0.0.1 HTTP + SSE server (port 47890)
        ├── src/ui/                                   React 19 reading pane, lab highlighting, animated Timeline
        └── macos/*.swift                             Swift 6 AppKit frosted glass + WezTerm docking shell
```

## Requirements

- macOS 14+ with Swift toolchain (for the native frosted-glass app; `--browser` mode works anywhere Bun runs)
- [Bun](https://bun.sh) 1.2+
- Optional: [WezTerm](https://wezfurlong.org/wezterm/) and `herdr` for automatic side-by-side docking and live pane following

## Quick start

```bash
git clone https://github.com/DDay-FG/trace-companion.git
cd trace-companion
bun install
bun run build
./bin/traceCompanion
```

Optionally symlink `bin/traceCompanion` onto your `PATH`:

```bash
ln -sf "$PWD/bin/traceCompanion" ~/.local/bin/traceCompanion
```

Launch with Camera Safe masking and custom redacted terms:

```bash
traceCompanion --camera-safe --blur acme,internal-project
```

Or export standing redaction terms in your shell profile (`~/.zshrc`):

```bash
export TRACE_REDACT_TERMS="Your Name,your-host,private-client"
traceCompanion --camera-safe
```

Open in your default web browser:

```bash
traceCompanion --browser
```

## CLI options

- `--port <number>`: Port to bind on `127.0.0.1` (default `47890`, or `PORT` env var).
- `--camera-safe`: Enable Camera Safe masking on launch.
- `--blur <csv>`: Extra comma-separated terms to mask under Camera Safe mode.
- `--browser`: Open in the default web browser.
- `--no-open`: Start the server without opening the native app or a browser tab.
- `--no-dock`: Launch the native macOS window without docking beside WezTerm.
- `--pin`: Pin the native macOS window always on top.
- `--help`: Print usage details and exit.

If a healthy Trace Companion server is already running on the target port, `bin/traceCompanion` reuses it and opens the requested client.

## Scripts

- `bun run build:ui`: Bundle the React frontend into `dist/`.
- `bun run build:app`: Compile and ad-hoc sign `dist/TraceCompanion.app` using `swiftc`.
- `bun run build`: Build both the frontend bundle and `dist/TraceCompanion.app`.
- `bun run start`: Start the HTTP and SSE server directly on `127.0.0.1`.
- `bun run dev`: Build the frontend and start the server.
- `bun run typecheck`: Run TypeScript type checks.
- `bun test`: Run parser, redaction, swarm, server, `herdr`, and timeline tests.

## Local HTTP and SSE endpoints

- `GET /api/health`: Server status, version, and process ID.
- `GET /api/sessions`: Filtered session summaries (`provider`, `q`, `limit`, `includeSubagents`, `cameraSafe`, `blur`).
- `GET /api/session/:id`: Full session trace, subagents, and linked runs (`cameraSafe`, `blur`).
- `GET /api/stream`: Live SSE stream for a session (`init`, `append`, `subagents`, `summary`, `heartbeat`).
- `GET /api/timeline`: Merged chronological timeline across parallel sessions (`ids`, `expandSwarm`, `cameraSafe`, `blur`).
- `GET /api/timeline/stream`: Live SSE stream for timeline updates across watched sessions and active swarms.
- `GET /api/herdr`: Current live `herdr` panes matched to local sessions (`cameraSafe`, `blur`).
- `GET /api/herdr/stream`: Live SSE stream for `herdr` pane focus, active-swarm status, and session matches.
- `GET /fonts/*.otf`: Allowlisted local font files served from `~/Library/Fonts` when installed, falling back cleanly to system sans/mono fonts otherwise.

## Keyboard shortcuts

- `1` / `2`: Switch between Single and Timeline views.
- `f`: Toggle Follow Herdr mode.
- `j` / `k`: Step between thinking blocks.
- `n` / `p`: Jump between signal highlights.
- `t`: Expand or collapse all tool drawers.
- `c`: Toggle Camera Safe masking.
- `[`: Toggle the sessions drawer.
- `/`: Focus session search.
- `-` / `+`: Adjust Timeline zoom density (`Compact`, `Balanced`, `Detailed`).
- `?`: Open the shortcut reference overlay.
- `Cmd+Shift+G` / `Cmd+Shift+D` / `Cmd+Shift+P` (macOS app): Cycle glass preset, snap to WezTerm, toggle always-on-top.

## Privacy and security model

- Strictly binds to `127.0.0.1` and rejects non-loopback host flags.
- Validates every session ID and resolved file path against allowed transcript roots to block path traversal and escaping symlinks.
- Reads transcripts strictly read-only; Camera Safe masking runs in memory before serialization.
- Zero telemetry, zero external requests, and zero bundled proprietary fonts.

## License

MIT. See [LICENSE](LICENSE).
