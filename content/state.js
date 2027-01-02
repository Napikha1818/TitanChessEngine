// ============================================================
// titan-chess :: shared runtime state
// ============================================================
//
// every module reads and writes to this object. if you're adding
// a new feature, register your variables here so other modules
// can access them without circular imports.
//
// heads up: don't rename these keys without updating every module
// that references them — there's no typescript here to catch you.
//
// load order matters! this file MUST be first in manifest.json
// so that window.TitanState exists before anything else runs.
// ============================================================

window.TitanState = {
    // canvas overlay (sits on top of the board, pointer-events: none)
    canvas: null,
    ctx: null,

    // position tracking
    currentFen: '',       // last FEN we processed
    previousFen: '',      // FEN before that (for new-game detection)
    arrows: [],           // active arrows to render [{move: 'e2e4'}, ...]
    pendingArrows: [],    // backup copy for redraw after resize
    forceRedraw: false,

    // display preferences (persisted in chrome.storage)
    arrowColor: '#00f2ff',
    arrowMode: 'arrow',   // 'arrow' or 'highlight'
    arrowStyle: 'classic', // 'classic' | 'center' | 'spear' | 'rail'

    // play style (persisted) — 'balanced' | 'aggressive' | 'defensive'
    // maps to a Stockfish Contempt value in engine.js (PLAY_STYLES).
    playStyle: 'balanced',

    // eval bar (unlocked for everyone) — persisted toggle.
    // evalScore is the latest score parsed from Stockfish `info`
    // lines, normalized to White's point of view:
    //   { kind: 'cp',   value: centipawns for White, depth }
    //   { kind: 'mate', value: mate-in moves for White (signed), depth }
    evalBarEnabled: true,
    evalScore: null,

    // top-moves mode (persisted): when on, Stockfish runs with
    // MultiPV 3 and the widget/board show the best 3 candidate
    // moves with percentage shares. candidates are filled from
    // `info ... multipv N ... pv <move>` lines during analysis:
    // [{ move, kind, value (White-relative), depth }, ...] by rank.
    multiPvEnabled: true,

    // Maia human-moves mode (persisted): the real Maia-2 neural
    // network (ONNX, runs in the offscreen document — see
    // maia/maia-worker.js) predicts the move a human at your ELO
    // would play; the heuristic humanizer in engine.js is only a
    // fallback while the model downloads or if it fails to load
    maiaMode: false,

    // active human-move neural profile (persisted) — one of the
    // four named Maia-2 personalities in engine.js HUMAN_PROFILES:
    // 'augushtera' | 'aeterna' | 'masruri' | 'witty'. Selecting a
    // profile implies maiaMode on, 0% Stockfish in move picking.
    maiaProfile: 'augushtera',

    // Titan Vision (persisted): opponent threat shading on the
    // board + neural prediction of the opponent's next human move
    visionMode: false,
    prediction: null,      // { uci, p, san } predicted opponent move

    // Maia-2 model download state: 'idle' | 'downloading' | 'ready'
    // | 'error' (+ percent while downloading). persisted so the
    // popup can show whether the 42MB model is already cached.
    maiaModelState: 'idle',
    maiaModelPct: 0,

    // stream mode (persisted): minimal overlay for streamers —
    // slim widget, single best arrow, no review list noise
    streamMode: false,

    // real-time review: the classification badge of the move that
    // was just played, drawn as a chip on its destination square
    // { dest: 'e4', tier: 'best', icon: '★' } or null
    reviewBadge: null,
    // last UCI played on the board (diffed from consecutive FENs in
    // content.js) — feeds the Maia en-passant plane and SAN display
    lastMoveUci: '',
    // real-time review log rows for the widget:
    // [{ num, san, tier, icon, mine }] newest last, capped
    reviewEntries: [],
    candidates: [],
    lastPos: null,        // last scanned piece array (a8 first), set by board.js
    lastPieceCount: 0,    // pieces found in the last scan (0 = board unreadable, e.g. lichess DOM change)

    // board DOM references (cached to avoid re-querying every 100ms)
    boardElement: null,
    observedBoard: null,   // board element the MutationObserver is currently bound to
    boardCache: null,      // { board: DOMElement, rect: {x,y,width,height,orientation} }
    playerColor: null,     // 'w' or 'b'

    // polling & observation
    monitorInterval: null,
    boardObserver: null,

    // stockfish engine (runs in a blob Worker)
    stockfishWorker: null,
    engineReady: false,
    currentElo: '1000',   // string key into ELO_CONFIG / COMBAT_CONFIG
    analyzing: false,      // true while waiting for bestmove
    myTurnColor: null,     // which color we're playing this game

    // mode flags
    combatMode: false,     // deeper analysis, higher depth/skill
    queueMode: false,      // pre-analyze on opponent's turn
    moveQueue: [],          // queued moves when queueMode is on
    currentMode: 'account', // 'account' | 'combat' | 'threat'

    // castling tracking — set to true once king/rook leaves
    // starting square during a game. reset on new game detection.
    // this prevents false castling rights in the FEN when a piece
    // has moved and returned to its original square.
    castleWhiteKingMoved: false,
    castleBlackKingMoved: false,
    castleWhiteRookAMoved: false,  // a1 rook
    castleWhiteRookHMoved: false,  // h1 rook
    castleBlackRookAMoved: false,  // a8 rook
    castleBlackRookHMoved: false   // h8 rook
};
