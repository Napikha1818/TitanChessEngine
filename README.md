# Titan Chess

Open-source chess analysis extension for [chess.com](https://chess.com) and [lichess.org](https://lichess.org) (plus chessground-based boards).
Powered by Stockfish WASM — runs entirely in your browser, no server needed.

![Version](https://img.shields.io/badge/version-1.3.0-blue)
![Manifest V3](https://img.shields.io/badge/manifest-v3-green)
![Engine](https://img.shields.io/badge/engine-Stockfish%20WASM-orange)
![License](https://img.shields.io/badge/license-MIT-lightgrey)

---

## Overview

Titan Chess is a browser extension that overlays move suggestions on chess.com and lichess games using a local Stockfish engine. Everything runs client-side — no accounts, no servers, no data collection.

### Key Features

- **Local Stockfish Engine** — Runs Stockfish via WebAssembly in a Blob Worker, fully offline
- **14 ELO Levels** — Bronze (1000) through Stockfish (3000) with calibrated skill/depth settings
- **Combat Mode** — Higher depth and skill for each ELO level when you need an edge
- **Queue Mode** — Pre-analyzes during opponent's turn for faster suggestions
- **Arrow & Highlight Modes** — Visual move suggestions via DOM injection (works on desktop and mobile)
- **Top 3 Moves** — MultiPV candidate arrows (blue/amber/red) with percentage shares and a live top-moves list in the widget
- **Chess.com-style Badges (Classification V2)** — `★` Best stars the engine's top move in any position; `!!` Brilliant only for a sound piece sacrifice (minor piece or better, not already won without it); `!` Great for critical only-good-moves; human (Maia) picks graded by expected points lost: `✓` Excellent/Good, `?!` Inaccuracy, `?` Mistake, `??` Blunder
- **Maia · Human Moves — 4 neural profiles (0% Stockfish picking)** — the suggested move comes purely from the REAL [Maia-2](https://github.com/CSSLab/maia2) neural network (ONNX Runtime Web, locally in an offscreen worker); Stockfish only grades/badges. Pick a personality in the ENGINE tab: **AUGUSHTERA V5** (rapid, follows your ELO slider, master's instinct — model's top choice), **AETERNA V4** (blitz, follows slider, balanced club play), **MASRURI** (rapid, fixed casual bucket, relaxed sampling), **WITTY ALIEN** (blitz, low bucket, high chaos — wonderfully unpredictable). Both model exports (rapid + blitz, ~42 MB each) are **bundled in `maia/models/`** — zero download, works fully offline; a heuristic humanizer covers the brief load until the session is ready
- **Live Game Review + real-time accuracy** — every move you (or your opponent) play is graded the instant it lands, using the same chess.com Classification V2 expected-points tiers: a chip (`★`/`!!`/`!`/`✓`/`?!`/`?`/`??`) appears on the destination square, the move is appended to the widget's Live Review list in SAN with its per-move accuracy %, and the header shows your running accuracy (Lichess-style curve on win-% lost). Graded from the analysis snapshot of the position it was played in — zero extra engine searches in the common case
- **Titan Vision · Predict** — optional overlay intelligence: squares your opponent attacks are shaded red, and the active neural profile's most likely human reply is drawn as a dashed violet arrow while the opponent is thinking
- **Stream Mode** — one tap (header ◉ button or popup) collapses the widget to a clean slim bar (classification + top move only) and shows a single best-move arrow: a distraction-free overlay for streamers
- **4 Arrow Styles** — Classic, Center Tip, Tactical Spear, Hollow Rail; top-3 arrows use the cyan/gold/red reference palette
- **Engine Presets + ELO Slider** — one-tap strength presets (Bronze/Gold/IM/Stockfish) and a click-to-set ELO range bar
- **Eval Bar** — Live evaluation bar on the board edge + score readout in the widget (from your side)
- **Play Styles** — Aggressive / Balanced / Defensive engine personalities (Stockfish Contempt)
- **Everything unlocked** — ELO 1000–3000, eval bar, and play styles included; no premium tier, no account
- **6 Themes** — Dark, Light, Purple, Green, Orange, Gold
- **Draggable Widget** — Floating dashboard with tabbed interface
- **Settings Persistence** — All preferences saved via `chrome.storage`
- **Hash Table Caching** — 16MB/32MB transposition table for faster repeated analysis
- **Smart Time Management** — High ELO levels use movetime caps to balance quality and speed
- **Castling Tracking** — Detects when king/rook have moved to generate accurate FEN castling rights
- **Mobile Compatible** — Works on mobile browsers that support extensions (e.g. Lemur Browser)

## Installation

### Chrome / Edge / Brave / Lemur (Android)

1. Download or clone this repository
2. Open `chrome://extensions` (or `edge://extensions`)
3. Enable **Developer mode** (toggle in top-right)
4. Click **Load unpacked**
5. Select the project folder
6. Navigate to [chess.com](https://chess.com) or [lichess.org](https://lichess.org) and start a game

## Android App (PWA)

`app/` is a standalone web version of the same brain (no build step, no server): open `app/index.html` from any static host, or add it to the Android home screen ("Install app") — it runs fullscreen as a PWA. You play against the four neural profiles (AUGUSHTERA V5, AETERNA V4, MASRURI, WITTY ALIEN) with live human-move grading, evaluation bar, hints, and a clean Stream view. The models are bundled (`../maia/models/`, loaded from device storage — no download; remote mirrors exist only if the app is deployed without them); until loaded, a clearly-labeled demo bot keeps the board playable. To ship a true APK later, wrap this folder with Capacitor or an Android Trusted Web Activity — no code changes needed.

## Project Structure

```
├── manifest.json              # Extension config (MV3)
├── background/
│   └── service-worker.js      # Background script (settings relay)
├── content/
│   ├── state.js               # Shared runtime state (window.TitanState)
│   ├── board.js               # Board detection, FEN parser, castling tracking
│   ├── drawing.js             # DOM-injected arrow/highlight rendering
│   ├── engine.js              # Stockfish WASM engine wrapper
│   ├── widget.js              # Floating widget UI & event handlers
│   ├── content.js             # Main loop, message handler, boot sequence
│   └── widget.css             # Widget styles with CSS custom properties
├── engine/
│   ├── stockfish.js           # Stockfish JS (compiled from C++)
│   └── stockfish.wasm         # Stockfish WebAssembly binary
├── maia/
│   ├── maia-lib.js            # Maia-2 encoding (18 planes), legal move gen, policy decode, SAN
│   ├── maia-worker.js         # ONNX Runtime Web inference worker (model download + session)
│   ├── ort.wasm.min.js        # ONNX Runtime Web runtime (Microsoft, MIT)
│   ├── ort-wasm-simd-threaded.wasm # ORT WASM backend (single-threaded, no COOP/COEP needed)
│   ├── moves.json             # Canonical 1880-move list for the policy head
│   ├── models/                # Bundled Maia-2 weights (rapid + blitz, works offline)
│   └── NOTICE.txt             # Model/runtime attribution (Maia-2 MIT, ORT MIT)
├── offscreen/
│   ├── engine-host.html       # Offscreen document: Stockfish + Maia-2 host for strict-CSP pages
│   └── engine-host.js         # Per-tab engine workers + Maia encoding/inference relay
├── app/
│   ├── index.html             # Android/web app (PWA) entry
│   ├── app.js                 # Play vs neural profiles, live grading, eval bar
│   ├── app.css                # Mobile-first board + stream view styles
│   ├── manifest.webmanifest   # PWA manifest (installable on Android)
│   └── icon.svg               # App icon
├── popup/
│   ├── popup.html             # Extension popup page
│   ├── popup.js               # Popup logic
│   └── popup.css              # Popup styles
└── icons/
    ├── icon.svg
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```

### Module Load Order

Files are loaded in this exact order (defined in `manifest.json`):

```
state.js → board.js → drawing.js → maia-lib.js → engine.js → widget.js → content.js
```

All modules share state through `window.TitanState`. Each module exposes its API on `window.Titan*` (e.g. `window.TitanEngine`, `window.TitanBoard`).

## Architecture

### How It Works

1. **Board Detection** (`board.js`) — Multi-site adapters scrape the board DOM and build a FEN string:
   - **chess.com**: pieces like `.piece.wk.square-51`; side-to-move guessed from last-move highlight squares.
   - **lichess / chessground**: `.cg-board-wrap` board containing a `<cg-board>` element; pieces are `<piece class="white pawn">` **tag** elements positioned by `transform: translate(px, py)` (there is no `.piece` class and no square class on lichess — selecting only `.piece` reads zero pieces); orientation from the `.cg-wrap.orientation-*` ancestor or the coordinate strips; side to move from chessground's `last-move` squares, FENs embedded in the page JSON, the analysis FEN box, or the running clock. Analysis/study pages always analyze the side to move, board flipped or not; **training puzzles** analyze on the puzzle side's turn (like the site's own hint) and clear while the puzzle opponent replies. If lichess's CSP refuses the content-script engine worker, Stockfish automatically falls back to an MV3 offscreen document (`offscreen/engine-host.js`) that runs outside page CSP.
   - **generic**: `data-square`/`data-piece` boards and chessboard.js-style images.
   Castling rights are tracked the same way on every site.
2. **Monitor Loop** (`content.js`) — Polls the board every 100ms, detects position changes and new games. Only triggers analysis on the player's turn. Clears arrows on opponent's turn. Resets castling tracking on new game.
3. **Engine Analysis** (`engine.js`) — Sends the FEN to Stockfish via a Blob Worker. Levels 1000-2800 use `UCI_LimitStrength = true` to cap engine strength. Level 3000 disables this for full, unrestricted Stockfish power.
4. **Rendering** (`drawing.js`) — Injects highlight divs and SVG arrows directly into the board DOM element (site-agnostic percentage positioning), so it's pixel-perfect on chess.com, lichess, desktop and mobile.
5. **Widget** (`widget.js`) — Floating dashboard with tabs (Engine, Info, Style, Arrow, Eval), draggable header, theme switching, and settings persistence.

### DOM Injection Rendering

Previous versions used a canvas overlay, which had alignment issues on mobile due to viewport scaling and DPR differences. The current approach injects elements directly into the board:

- **Highlight mode**: Colored `div` elements positioned with `transform: translate(X%, Y%)` — the same coordinate system chess.com uses for pieces
- **Arrow mode**: SVG elements with an 800×800 viewBox (8 squares × 100 units each), with glow effect and arrowhead markers
- **No pixel math needed** — elements inherit the board's layout automatically
- **Works identically on desktop and mobile**

### Blob Worker Pattern

Chrome MV3 content scripts can't create Workers from `chrome-extension://` URLs. We work around this by:

1. Fetching `stockfish.js` and `stockfish.wasm` as raw data
2. Wrapping the JS in a Blob with WASM fetch interception
3. Creating the Worker from `URL.createObjectURL(blob)`

This is the only pattern that works reliably in MV3 content scripts. Don't try to simplify it.

### Analysis Flow

```
Position change detected (monitor loop)
  → Is it my turn?
    → Yes: analyze(fen) → stockfish worker → bestmove → showMove() → draw arrow
    → No + queue mode: preAnalyze(fen) at reduced depth → store in pendingArrows
    → No + no queue: skip (wait for my turn)
  → My turn + pendingArrows exist: restore arrows from pending
  → My turn + no arrows + not analyzing: trigger analyze()
```

### Abort & Retry

When a new position arrives while analysis is in progress:
- `stop` is sent to the worker to abort the current search
- The resulting bestmove from `stop` is discarded via `ignoreNextBestmove` counter
- A fresh analysis starts immediately for the new position

### Watchdog Timer

A safety timeout prevents permanently stuck analysis:
- Timeout scales with config: `movetime + 5s` if movetime is set, otherwise `15s + 1.5s per depth above 10`
- On timeout: resets `analyzing` flag, sends `stop`, increments `ignoreNextBestmove`

### Castling Rights Tracking

FEN castling rights are determined by tracking king and rook movement throughout the game:
- Each king/rook starting square is monitored every poll cycle
- Once a piece leaves its starting square, castling is permanently disabled for that side
- Flags are reset on new game detection
- This prevents illegal castling suggestions when a king/rook has moved and returned to its original square

## Configuration

### ELO Levels (Normal Mode)

Defined in `ELO_CONFIG` in `engine.js`:

| Level | Label | Skill | Depth | UCI ELO | Error Rate | Movetime |
|-------|-------|-------|-------|---------|------------|----------|
| 1000 | BRONZE | 1 | 5 | 800 | 30% | — |
| 1200 | BRONZE+ | 3 | 7 | 1100 | 22% | — |
| 1300 | SILVER | 5 | 8 | 1250 | 18% | — |
| 1400 | SILVER+ | 7 | 9 | 1350 | 14% | — |
| 1500 | SILVER++ | 9 | 10 | 1450 | 10% | — |
| 1600 | GOLD | 11 | 11 | 1550 | 8% | — |
| 1700 | GOLD+ | 13 | 12 | 1650 | 6% | — |
| 1800 | GOLD++ | 15 | 13 | 1750 | 4% | — |
| 1900 | EXPERT | 17 | 14 | 1850 | 3% | — |
| 2000 | MASTER | 18 | 16 | 2000 | 2% | — |
| 2200 | IM | 19 | 18 | 2200 | 1% | — |
| 2500 | GM | 20 | 20 | 2500 | 0.5% | 5s |
| 2800 | SUPER GM | 20 | 20 | 2800 | 0% | 6s |
| 3000 | STOCKFISH | 20 | 22 | — | 0% | 3s |

### UCI_LimitStrength

This is the key mechanism that controls engine strength:

- **Levels 1000-2800**: `UCI_LimitStrength = true`, `UCI_Elo = <target>`. Stockfish artificially weakens itself to play at the target rating. Combined with Skill Level and error rate for human-like play.
- **Level 3000**: `UCI_LimitStrength = false`. No artificial cap — Stockfish plays at full, unrestricted strength. Hash table is bumped to 32MB, `Contempt 50` (anti-draw bias). This is raw Stockfish, the strongest possible play in browser WASM.

### Combat Mode

Same ELO keys but cranked up — higher depth, higher skill, lower error rates. Defined in `COMBAT_CONFIG` in `engine.js`. Combat mode 3000 uses depth 25 with a 5s movetime cap and full unlimited Stockfish strength (`UCI_LimitStrength = false`, hash 32MB, `Contempt 50`).

### Performance Optimizations

- **Hash table** (16MB / 32MB): Stockfish caches evaluated positions in a transposition table. Mode 3000 uses 32MB for deeper search caching; all other levels use 16MB.
- **No `ucinewgame` per move**: The hash table is only reset on new game detection, not on every analysis call. This preserves cached positions across moves.
- **Movetime caps**: High ELO levels use `go depth X movetime Y` — Stockfish searches as deep as possible within the time limit.
- **Contempt 50** (mode 3000 only): Makes Stockfish play aggressively and avoid draws.

To add a new ELO level, update `ELO_LEVELS`, `ELO_LABELS`, `ELO_CONFIG`, and `COMBAT_CONFIG` in `engine.js`. Keep them in sync.

### Desktop vs Mobile

The extension works on any browser that supports Chrome extensions (MV3):
- **Desktop** (Chrome, Edge, Brave): Full performance, Stockfish reaches higher depths within movetime
- **Mobile** (Lemur Browser on Android): Functional but slower — mobile CPUs are weaker, so the same movetime yields lower search depth. Arrow/highlight rendering is identical thanks to DOM injection.

Stockfish WASM in the browser is inherently weaker than desktop Stockfish due to:
- Single thread only (WASM Worker limitation)
- Limited hash table (32MB max vs 1GB+ on desktop)
- ~50-70% of native C++ calculation speed

## Troubleshooting

- **Arrows don't appear on a page** — reload the extension at `chrome://extensions` (needed after updates that change permissions/files), then refresh the game tab. On lichess, open DevTools Console and look for `[TitanChess]` lines: `direct engine unavailable ... falling back to offscreen engine` is normal on strict-CSP pages and the offscreen engine should still produce arrows moments later.
- **Widget missing entirely** — the content script may have injected before the page was ready; it retries automatically, but a hard refresh always fixes a stuck tab.
- **Arrows missing on lichess puzzles** — by design they appear on *your* turn only (like lichess's own hint) and clear while the puzzle opponent replies.
- **Board unreadable after a site update** — chess.com/lichess periodically change their markup. The widget status pill shows OFFLINE only for engine failures; board-read failures show as a persistent "No suggestion yet". Please report the site + page type (live game / analysis / puzzle) so the adapter in `board.js` can be updated.
- **Maia mode still shows heuristic suggestions** — the Maia-2 models are bundled in `maia/models/` (no download needed, works offline). The first activation loads the session from disk (a few seconds; the widget row under the toggle shows progress) and the heuristic humanizer covers until ready. If loading fails, tap LOAD MODEL again — Stockfish arrows are unaffected either way.

## Contributing

The codebase is modular and well-commented. Each file has a block header explaining what it does, what's safe to change, and what you should leave alone.

### Quick Guide

- **Adjust ELO strength** → Edit `ELO_CONFIG` / `COMBAT_CONFIG` in `engine.js`
- **Change arrow/highlight appearance** → Edit `createArrowSvg()` / `createHighlightEl()` in `drawing.js`
- **Add a new widget tab** → Add HTML in `widget.js`, the tab handler is generic
- **Add a new setting** → Save in the relevant handler, restore in `loadWidgetSettings()` in `widget.js`
- **Board detection broken** → Update selectors in `findBoard()` / `getFen()` in `board.js`
- **Add a new state variable** → Register it in `state.js` so all modules can access it

### Things to Watch Out For

- **Site DOM changes** — chess.com and lichess update their markup periodically. Board selectors/parsers in `board.js` may need updating.
- **Lichess move animations** — While a piece is sliding, its scanned square can be briefly wrong; it settles within a poll or two. Dragging ghosts (`dragging`/`ghost` clones at the cursor) are skipped.
- **Trusted Types (lichess)** — The widget DOM is built with `createElement`/`textContent` (never `innerHTML`), which lichess's Trusted Types policy would otherwise reject, leaving the widget invisible.
- **CSS conflicts** — chess.com's styles are aggressive. Use `!important` in `widget.css` as needed.
- **Blob Worker** — Don't change the Worker creation pattern in `engine.js`. It's the only way that works in MV3.
- **Load order** — `state.js` must be first, `content.js` must be last.
- **Turn detection** — `monitor()` in `content.js` is the single source of truth for show/hide arrow logic. Don't add turn checks elsewhere.
- **Hash table** — `ucinewgame` resets the hash table. Only send it on actual new games, not on every analysis.
- **Castling flags** — Reset in `content.js` on new game detection. Don't reset them elsewhere.
- **DOM injection** — Arrow/highlight elements are injected into the board element. Don't switch back to canvas — it doesn't work reliably on mobile.

## Tech Stack

- **Runtime**: Chrome Extension Manifest V3
- **Engine**: Stockfish (compiled to WASM)
- **UI**: Vanilla JS + CSS Custom Properties
- **Rendering**: DOM injection (SVG arrows + div highlights)
- **Storage**: `chrome.storage.local`
- **Build Tools**: None — zero dependencies, no bundler

## License

MIT — free to use, modify, and distribute.

---

Built with ♟️ by the Titan Chess team
