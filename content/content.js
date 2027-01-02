// ============================================================
// titan-chess :: main entry point
// ============================================================
//
// this is the last file loaded (see manifest.json content_scripts
// order). by the time this runs, all other modules are ready:
//   state.js → board.js → drawing.js → engine.js → widget.js
//
// this file does three things:
//   1. runs the monitor loop (polls the board every 100ms)
//   2. handles chrome.runtime messages from popup/background
//   3. boots everything up (canvas, widget, engine, observer)
//
// === THE MONITOR LOOP ===
//
// monitor() runs every 100ms via setInterval. it:
//   - reads the current FEN from the DOM
//   - detects new games (starting position after a non-start)
//   - triggers analysis when the position changes on our turn
//   - pre-analyzes during opponent's turn if queue mode is on
//   - clears arrows on opponent's turn
//   - restores pending arrows when it becomes our turn
//   - triggers analysis if it's our turn with no arrows
//
// monitor() is the SINGLE SOURCE OF TRUTH for arrow visibility.
// arrows are shown only on our turn, cleared on opponent's turn.
// don't add turn checks in draw() or showMove() — keep it here.
//
// 100ms is a good balance between responsiveness and CPU usage.
// going lower (50ms) makes it snappier but burns more cycles.
// going higher (200ms+) feels laggy on fast time controls.
//
// === NEW GAME DETECTION ===
//
// we detect a new game by checking if the current FEN is the
// starting position AND the previous FEN was NOT. this avoids
// false positives when the page first loads (which also shows
// the starting position).
//
// on new game: we disconnect the mutation observer, clear all
// cached board references, send `ucinewgame` to reset the hash
// table, and re-run setup() to find the new board element.
//
// === BOOT SEQUENCE ===
//
// 1. load persisted settings from chrome.storage
// 2. init stockfish engine (async, takes ~1-2 seconds)
// 3. after 1 second delay: create canvas, inject widget, start monitor
//
// the 1-second delay gives chess.com time to render the board.
// without it, findBoard() often returns null on page load.
//
// === WHAT NOT TO CHANGE ===
//
// - the setTimeout delay (1000ms) — lower values cause the
//   widget to inject before the board exists
// - the monitor interval (100ms) — tested across bullet, blitz,
//   and rapid; this is the sweet spot
// - the message listener return value (must return true for
//   async chrome.runtime.onMessage compatibility)
// ============================================================

(function () {
    const T = window.TitanState;
    const B = window.TitanBoard;
    const D = window.TitanDraw;
    const Eng = window.TitanEngine;
    const W = window.TitanWidget;

    // --- live review: diff consecutive FENs into the played UCI -----
    function pieceMapOf(fen) {
        const map = {};
        const rows = String(fen || '').split(' ')[0].split('/');
        for (let r = 0; r < 8; r++) {
            const rankIdx = 7 - r;
            let f = 0;
            for (const ch of rows[r] || '') {
                if (ch >= '1' && ch <= '8') f += parseInt(ch, 10);
                else if (f < 8) { map['abcdefgh'[f] + (rankIdx + 1)] = ch; f++; }
            }
        }
        return map;
    }

    // the UCI that turns prevFen into newFen, or null when the jump
    // isn't a single move (takeback, navigation, resync)
    function inferMoveUci(prevFen, newFen) {
        if (!prevFen || !newFen) return null;
        const moverWhite = (prevFen.split(' ')[1] || 'w') === 'w';
        const A = pieceMapOf(prevFen), Bp = pieceMapOf(newFen);
        const mine = pc => !!pc && (moverWhite ? (pc >= 'A' && pc <= 'Z') : (pc >= 'a' && pc <= 'z'));
        const froms = [], tos = [];
        for (const sq of Object.keys(A)) if (mine(A[sq]) && Bp[sq] !== A[sq]) froms.push(sq);
        for (const sq of Object.keys(Bp)) if (mine(Bp[sq]) && A[sq] !== Bp[sq]) tos.push(sq);
        // castling changes two own pieces; the king move identifies it
        const kingCh = moverWhite ? 'K' : 'k';
        const kingFrom = froms.find(sq => A[sq] === kingCh);
        if (kingFrom) {
            const kingTo = tos.find(sq => Bp[sq] === kingCh);
            if (kingTo) return kingFrom + kingTo;
        }
        if (froms.length !== 1 || tos.length !== 1) return null;
        const from = froms[0], to = tos[0];
        let uci = from + to;
        const moved = A[from];
        if (moved && moved.toUpperCase() === 'P' &&
            ((to[1] === '8' && moverWhite) || (to[1] === '1' && !moverWhite))) {
            uci += (Bp[to] || 'q').toLowerCase();
        }
        return uci;
    }

    // one live-review result -> board chip + widget log row
    function emitReview(res) {
        if (!res || !res.badge) return;
        const playerColor = B.getPlayerColor ? B.getPlayerColor() : null;
        const mine = !playerColor || (playerColor === 'w') === !!res.moverWhite;
        if (D.setReviewBadge) D.setReviewBadge(res.dest, res.badge.tier, res.badge.icon);
        if (W.addReviewEntry) W.addReviewEntry({
            num: res.num, san: res.san, tier: res.badge.tier, icon: res.badge.icon,
            moverWhite: res.moverWhite, mine, acc: res.acc, winLoss: res.winLoss
        });
    }
    if (Eng.setReviewHandler) Eng.setReviewHandler(emitReview);

    // core polling loop — called every 100ms.
    // reads the board state and decides what to do.
    // wrapped in try/catch so a DOM error doesn't kill the loop.
    function monitor() {
        try {
            const fen = B.getFen(), rect = B.getBoardRect();
            if (!fen || !rect) return;

            // SPA navigation (lichess puzzle -> next puzzle, game ->
            // analysis) replaces the board element under us: rebind
            // the rect observer to the live board so cache
            // invalidation keeps tracking the right subtree
            const liveBoard = B.findBoard();
            if (liveBoard && liveBoard !== T.observedBoard) {
                if (T.boardObserver) { T.boardObserver.disconnect(); T.boardObserver = null; }
                T.observedBoard = liveBoard;
                T.boardCache = null;
                T.boardObserver = new MutationObserver(() => { T.boardCache = null; });
                T.boardObserver.observe(liveBoard, { childList: true, subtree: true });
            }

            // analysis-like pages (lichess /analysis etc.): no
            // "my turn" concept — always analyze the side to move,
            // even when the board is flipped to the other color.
            const analysisCtx = B.isAnalysisContext ? B.isAnalysisContext() : false;
            const puzzleCtx = B.isPuzzleContext ? B.isPuzzleContext() : false;
            T.puzzleCtx = puzzleCtx;
            T.analysisCtx = analysisCtx;

            const isStart = fen.includes('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR');
            const wasNotStart = T.previousFen && !T.previousFen.includes('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR');

            // new game: starting position appeared after a non-starting position.
            // reset everything and re-attach to the (possibly new) board element.
            if (!analysisCtx && !puzzleCtx && isStart && wasNotStart) {
                if (T.boardObserver) { T.boardObserver.disconnect(); T.boardObserver = null; }
                T.boardElement = T.boardCache = T.playerColor = T.myTurnColor = null;
                T.moveQueue = [];
                T.pendingArrows = [];
                T.evalScore = null;
                T.lastMoveUci = '';
                T.reviewBadge = null;
                if (D.clearReviewBadge) D.clearReviewBadge();
                if (W.clearReview) W.clearReview();
                if (W.updateEvalDisplay) W.updateEvalDisplay();
                // reset castling tracking for the new game
                T.castleWhiteKingMoved = T.castleBlackKingMoved = false;
                T.castleWhiteRookAMoved = T.castleWhiteRookHMoved = false;
                T.castleBlackRookAMoved = T.castleBlackRookHMoved = false;
                W.updateQueueDisplay();
                D.clearArrows();
                // reset hash table on new game so stale positions don't pollute results
                if (T.stockfishWorker && T.engineReady) {
                    T.stockfishWorker.postMessage('ucinewgame');
                }
                setup();
            }

            const turn = fen.split(' ')[1] || 'w';
            T.myTurnColor = B.getPlayerColor();
            // analysis: always the side to move. puzzles + live games:
            // only the bottom side's turn (so puzzle-opponent replies
            // don't flicker their arrow on our board during training)
            const isMyTurn = analysisCtx || (turn === T.myTurnColor);

            // position changed — new move was made
            if (fen !== T.currentFen) {
                // live review: grade the move that just landed the
                // instant the new position is read (instant when it
                // is in the cached analysis lines, otherwise as soon
                // as the new position's analysis completes)
                const prevFenForMove = T.currentFen;
                const playedUci = prevFenForMove ? inferMoveUci(prevFenForMove, fen) : null;
                if (playedUci) {
                    T.lastMoveUci = playedUci;
                    const cls = Eng.classifyPlayedMove ? Eng.classifyPlayedMove(prevFenForMove, playedUci, fen) : null;
                    if (cls && cls !== 'pending') emitReview(cls);
                }
                T.previousFen = T.currentFen;
                T.currentFen = fen;
                T.pendingArrows = [];
                D.clearArrows();

                // only analyze on our turn (or pre-analyze in queue mode)
                if (isMyTurn) {
                    Eng.analyze(fen);
                } else if (T.queueMode) {
                    Eng.preAnalyze(fen);
                }

                // puzzle hints never survive a move
                if (T.hintSquare && D.setHintSquare) D.setHintSquare(null);
            }

            // Titan Vision: while the opponent is thinking, show the
            // neural model's most likely human reply (dashed arrow)
            if (T.visionMode && !isMyTurn && !analysisCtx && !puzzleCtx) {
                if (T._predFen !== fen) {
                    T._predFen = fen;
                    const seq = (T._predSeq = (T._predSeq || 0) + 1);
                    Eng.predictMove(fen).then(pred => {
                        if (!pred) return;
                        if (T._predSeq !== seq || T.currentFen !== fen || !T.visionMode) return;
                        if (D.setPrediction) D.setPrediction(pred);
                    });
                }
            } else if (T.prediction) {
                T._predFen = null;
                if (D.setPrediction) D.setPrediction(null);
            }

            // opponent's turn — make sure arrows are cleared
            if (!isMyTurn && T.arrows.length > 0) {
                D.clearArrows();
            }

            // our turn — restore pending arrows if they got cleared
            if (isMyTurn && T.pendingArrows.length > 0 && T.arrows.length === 0) {
                T.arrows = [...T.pendingArrows];
                T.forceRedraw = true;
                D.draw(true);
            }

            // our turn, no arrows, not analyzing — trigger analysis
            if (isMyTurn && T.pendingArrows.length === 0 && T.arrows.length === 0 && !T.analyzing) {
                Eng.analyze(fen);
            }
        } catch (err) {
            console.error('[TitanChess] monitor error', err);
        }
    }

    // start (or restart) the monitor loop and board observer.
    // called on initial boot and after each new game detection.
    function setup() {
        if (T.monitorInterval) clearInterval(T.monitorInterval);
        if (T.boardObserver) { T.boardObserver.disconnect(); T.boardObserver = null; }

        // poll the board every 100ms
        T.monitorInterval = setInterval(monitor, 100);

        // watch for DOM changes on the board (piece moves, etc.)
        // so we can invalidate the cached bounding rect
        const board = B.findBoard();
        if (board) {
            T.observedBoard = board;
            T.boardObserver = new MutationObserver(() => { T.boardCache = null; });
            T.boardObserver.observe(board, { childList: true, subtree: true });
        }
    }

    // handle messages from the popup or background script.
    // the popup sends SET_ELO when user changes elo there,
    // CLEAR_ARROWS to manually wipe arrows, and SET_ARROW_COLOR
    // for color changes from the popup UI.
    chrome.runtime.onMessage.addListener((msg) => {
        if (!msg || typeof msg.type !== 'string') return true;
        if (msg.type === 'SET_ELO' && msg.elo) Eng.setElo(msg.elo);
        else if (msg.type === 'CLEAR_ARROWS') D.clearArrows();
        else if (msg.type === 'SET_ARROW_COLOR' && msg.color) {
            T.arrowColor = msg.color;
            chrome.storage.local.set({ arrowColor: msg.color });
            if (T.arrows.length) D.draw(true);
        }
        else if (msg.type === 'SET_EVAL_BAR') {
            T.evalBarEnabled = !!msg.enabled;
            chrome.storage.local.set({ evalBarEnabled: T.evalBarEnabled });
            if (W.syncEvalUi) W.syncEvalUi(T.evalBarEnabled);
            if (W.updateEvalDisplay) W.updateEvalDisplay();
            if (D.updateEvalBar) D.updateEvalBar();
        }
        else if (msg.type === 'SET_PLAY_STYLE' && msg.style) {
            Eng.setPlayStyle(msg.style);
            chrome.storage.local.set({ playStyle: T.playStyle });
            if (W.updateInfoDisplay) W.updateInfoDisplay();
        }
        else if (msg.type === 'SET_STREAM_MODE') {
            if (W.setStreamEnabled) W.setStreamEnabled(!!msg.enabled);
        }
        return true; // required for async message handling
    });

    // === BOOT ===
    // load saved settings first, then start the engine.
    // engine init is async (fetches WASM, creates blob worker).
    chrome.storage.local.get(['arrowColor', 'elo', 'arrowMode', 'playStyle', 'evalBarEnabled', 'multiPvEnabled', 'arrowStyle', 'maiaMode', 'streamMode', 'maiaModelState', 'maiaProfile', 'visionMode'], (r) => {
        if (r.arrowColor) T.arrowColor = r.arrowColor;
        if (r.arrowMode) T.arrowMode = r.arrowMode;
        if (r.elo) T.currentElo = r.elo;
        if (r.evalBarEnabled !== undefined) T.evalBarEnabled = !!r.evalBarEnabled;
        if (r.multiPvEnabled !== undefined) T.multiPvEnabled = !!r.multiPvEnabled;
        if (r.arrowStyle && ['classic', 'center', 'spear', 'rail'].includes(r.arrowStyle)) T.arrowStyle = r.arrowStyle;
        if (r.playStyle && Eng.PLAY_STYLES && Eng.PLAY_STYLES[r.playStyle]) T.playStyle = r.playStyle;
        if (r.maiaMode !== undefined) T.maiaMode = !!r.maiaMode;
        if (r.streamMode !== undefined) T.streamMode = !!r.streamMode;
        if (r.maiaModelState) T.maiaModelState = r.maiaModelState;
        if (r.maiaProfile) T.maiaProfile = r.maiaProfile;
        if (r.visionMode !== undefined) T.visionMode = !!r.visionMode;
        Eng.initEngine();
    });

    // wait for the host site to finish rendering before we inject.
    // 1 second is enough for most connections; on very slow pages
    // the monitor loop will just return early until the board appears.
    // the widget retry guards against SPA pages (lichess) where the
    // first injection attempt can land before <body> is usable or
    // throw — without it the widget would silently never appear.
    function ensureWidget() {
        if (document.getElementById('titan-widget')) return;
        try {
            W.createFloatingWidget();
        } catch (err) {
            console.error('[TitanChess] widget creation failed', err);
        }
    }

    setTimeout(() => {
        D.initCanvas();
        ensureWidget();
        setup();
        setTimeout(ensureWidget, 2500);
    }, 1000);
})();
