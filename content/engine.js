// ============================================================
// titan-chess :: stockfish WASM engine
// ============================================================
//
// this is the brain of the extension. we run stockfish entirely
// in the browser using WebAssembly — no server needed.
//
// IMPORTANT: chrome content scripts can't do `new Worker(url)`
// with extension URLs. so we fetch the JS + WASM files, stuff
// them into a Blob, and create the Worker from that. don't try
// to "simplify" this — it'll break with a DOMException.
//
// === HOW ELO WORKS ===
//
// each elo level maps to a stockfish config:
//   - skillLevel: stockfish's internal skill (0-20)
//   - depth: how many moves ahead to search
//   - uciElo: UCI_Elo option (limits engine strength)
//   - errorRate: chance to intentionally skip a move
//     (makes the engine feel more human at lower levels)
//   - movetime: (optional) max analysis time in ms for high elo
//     levels. when set, stockfish uses `go depth X movetime Y`
//     so it searches as deep as possible within the time cap.
//
// want to add a new elo level? add it to ELO_LEVELS, ELO_LABELS,
// ELO_CONFIG, and COMBAT_CONFIG. keep them in sync or the widget
// will break.
//
// COMBAT mode uses COMBAT_CONFIG instead — same elo keys but
// with higher depth and skill for each level. it's basically
// "try harder" mode.
//
// === PERFORMANCE ===
//
// - hash table (16MB): set on engine init via `setoption name
//   Hash value 16`. caches evaluated positions so subsequent
//   moves in the same game are faster.
// - no `ucinewgame` per analysis: only sent on new game
//   detection (in content.js). this preserves the hash table
//   across moves within the same game.
// - movetime caps: high elo levels (2500+) use movetime to
//   prevent analysis from taking too long on complex positions.
//
// === ABORT & RETRY ===
//
// when a new position arrives while analysis is in progress:
//   1. send 'stop' to abort the current search
//   2. increment ignoreNextBestmove so the stale bestmove
//      from 'stop' is discarded
//   3. start fresh analysis for the new position
//
// === WHAT NOT TO CHANGE ===
//
// - the blob Worker creation in initEngine() — the direct pattern
//   for content scripts. if a page CSP refuses it (lichess), the
//   offscreen fallback (offscreen/engine-host.js) runs the same
//   worker in extension context instead; the UCI retry loop is
//   what detects the failure and switches over
// - the WASM_BUFFER message handshake — the worker needs the
//   binary before it can initialize stockfish
// - the uci retry loop — stockfish sometimes needs a few pokes
//   before it responds with 'uciok'
// ============================================================

(function () {
    const T = window.TitanState;
    const D = window.TitanDraw;

    // elo levels shown in the widget slider.
    const ELO_LEVELS = [1000, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000, 2200, 2500, 2800, 3000];
    const ELO_LABELS = ['BRONZE', 'BRONZE+', 'SILVER', 'SILVER+', 'SILVER++', 'GOLD', 'GOLD+', 'GOLD++', 'EXPERT', 'MASTER', 'IM', 'GM', 'SUPER GM', 'STOCKFISH'];

    // normal mode config — tweak these if you want different
    // playing strength at each level. errorRate is the probability
    // that the engine "misses" a move (0.25 = 25% chance to skip).
    // human-like: lower elo = shallower depth + more errors.
    // higher elo = deeper search, near-zero error rate.
    //
    // === UCI_LimitStrength ===
    // levels 1000-2800: UCI_LimitStrength = true, UCI_Elo = <uciElo>
    //   stockfish artificially weakens itself to play at the target rating.
    // level 3000 (unlimited: true): UCI_LimitStrength = false
    //   stockfish plays at FULL, unrestricted strength. no elo cap.
    //   this is raw stockfish — the strongest possible play in WASM.
    const ELO_CONFIG = {
        '1000': { skillLevel: 1,  depth: 5,  uciElo: 800,  errorRate: 0.30 },
        '1200': { skillLevel: 3,  depth: 7,  uciElo: 1100, errorRate: 0.22 },
        '1300': { skillLevel: 5,  depth: 8,  uciElo: 1250, errorRate: 0.18 },
        '1400': { skillLevel: 7,  depth: 9,  uciElo: 1350, errorRate: 0.14 },
        '1500': { skillLevel: 9,  depth: 10, uciElo: 1450, errorRate: 0.10 },
        '1600': { skillLevel: 11, depth: 11, uciElo: 1550, errorRate: 0.08 },
        '1700': { skillLevel: 13, depth: 12, uciElo: 1650, errorRate: 0.06 },
        '1800': { skillLevel: 15, depth: 13, uciElo: 1750, errorRate: 0.04 },
        '1900': { skillLevel: 17, depth: 14, uciElo: 1850, errorRate: 0.03 },
        '2000': { skillLevel: 18, depth: 16, uciElo: 2000, errorRate: 0.02 },
        '2200': { skillLevel: 19, depth: 18, uciElo: 2200, errorRate: 0.01 },
        '2500': { skillLevel: 20, depth: 20, uciElo: 2500, errorRate: 0.005, movetime: 5000 },
        '2800': { skillLevel: 20, depth: 20, uciElo: 2800, errorRate: 0.0,   movetime: 6000 },
        '3000': { skillLevel: 20, depth: 22, uciElo: 3000, errorRate: 0.0, movetime: 3000, unlimited: true }
    };

    // combat mode — same keys, but cranked up.
    // depth is higher, skill is higher, error rate is lower.
    // this is what kicks in when the user hits the COMBAT button.
    const COMBAT_CONFIG = {
        '1000': { skillLevel: 3,  depth: 10, uciElo: 1100, errorRate: 0.15 },
        '1200': { skillLevel: 6,  depth: 12, uciElo: 1350, errorRate: 0.12 },
        '1300': { skillLevel: 9,  depth: 14, uciElo: 1450, errorRate: 0.10 },
        '1400': { skillLevel: 12, depth: 16, uciElo: 1550, errorRate: 0.08 },
        '1500': { skillLevel: 15, depth: 18, uciElo: 1650, errorRate: 0.06 },
        '1600': { skillLevel: 17, depth: 20, uciElo: 1750, errorRate: 0.04 },
        '1700': { skillLevel: 18, depth: 22, uciElo: 1850, errorRate: 0.03 },
        '1800': { skillLevel: 19, depth: 24, uciElo: 1950, errorRate: 0.02 },
        '1900': { skillLevel: 20, depth: 26, uciElo: 2100, errorRate: 0.01 },
        '2000': { skillLevel: 20, depth: 28, uciElo: 2300, errorRate: 0.005 },
        '2200': { skillLevel: 20, depth: 30, uciElo: 2500, errorRate: 0.0 },
        '2500': { skillLevel: 20, depth: 32, uciElo: 2800, errorRate: 0.0,   movetime: 8000 },
        '2800': { skillLevel: 20, depth: 24, uciElo: 3000, errorRate: 0.0,   movetime: 10000 },
        '3000': { skillLevel: 20, depth: 25, uciElo: 3200, errorRate: 0.0, movetime: 5000, unlimited: true }
    };

    // play styles (STYLE tab) — unlocked for everyone.
    // a style is a Stockfish Contempt value: contempt shifts how the
    // engine values a draw relative to a win/loss at the root.
    //   aggressive (positive): avoids draws, hunts winning chances
    //   balanced   (null):     engine default (ELO 3000 keeps its
    //                          Contempt 50, other levels stay at 0)
    //   defensive  (negative): drawish — solidifies, prefers holding
    const PLAY_STYLES = {
        aggressive: { label: 'AGGRESSIVE', contempt: 70 },
        balanced:   { label: 'BALANCED',   contempt: null },
        defensive:  { label: 'DEFENSIVE',  contempt: -60 }
    };

    // stuck analysis timeout — if analyzing stays true for >10s,
    // something went wrong (worker crash, no bestmove response).
    // we force-reset it so future analysis isn't permanently blocked.
    let analyzeWatchdog = null;

    // when we send 'stop' to abort a previous analysis, stockfish
    // responds with a bestmove we need to ignore. this counter
    // tracks how many 'stop' bestmoves to skip.
    let ignoreNextBestmove = 0;

    function startAnalyzeWatchdog() {
        clearTimeout(analyzeWatchdog);
        // scale timeout: use movetime if set (+ 5s buffer), otherwise
        // base 15s + 1.5s per depth level above 10.
        const configTable = T.combatMode ? COMBAT_CONFIG : ELO_CONFIG;
        const cfg = configTable[T.currentElo] || configTable['1000'];
        const timeout = cfg.movetime
            ? cfg.movetime + 5000
            : 15000 + Math.max(0, cfg.depth - 10) * 1500;
        analyzeWatchdog = setTimeout(() => {
            if (T.analyzing) {
                setAnalyzingUi(false);
                console.warn(`[TitanChess] analysis stuck for >${timeout/1000}s, force-resetting`);
                T.analyzing = false;
                if (T.stockfishWorker) {
                    try {
                        T.stockfishWorker.postMessage('stop');
                        ignoreNextBestmove++;
                    } catch (e) {}
                }
            }
        }, timeout);
    }

    function clearAnalyzeWatchdog() {
        clearTimeout(analyzeWatchdog);
        analyzeWatchdog = null;
    }

    // widget pill feedback: pulse while a search is running so the
    // user can tell "thinking" from "stale arrows"
    function setAnalyzingUi(active) {
        if (window.TitanWidget && window.TitanWidget.setAnalyzing) {
            window.TitanWidget.setAnalyzing(active);
        }
    }

    // ---- engine transport --------------------------------------------
    // Stockfish runs in a blob Worker created from the content
    // script. Most sites allow that, but strict-CSP pages (lichess)
    // may refuse worker creation / WASM from a page-adjacent
    // context — the arrows then never appear even though the board
    // reads fine. If the direct worker fails to reach `uciok`, we
    // fall back to an MV3 offscreen document (see
    // offscreen/engine-host.js + background/service-worker.js)
    // which runs the identical worker in extension context, fully
    // outside page CSP. Lines are relayed per-tab:
    //   content -> background -> offscreen (UCI commands)
    //   offscreen -> background -> tab     (engine output)
    //
    // T.stockfishWorker is a small transport object exposing
    // postMessage(), so every existing call site (setElo, analyze,
    // watchdog, content.js ucinewgame) works unchanged either way.

    let engineTransport = null; // { mode: 'direct'|'offscreen', worker, postMessage }
    let offscreenStarted = false;
    let uciRetryTimer = null;

    function handleEngineLine(line) {
        if (line === 'uciok') {
            T.engineReady = true;
            // default: limit strength. setElo() will override this
            // to false for mode 3000 (unlimited full power).
            T.stockfishWorker.postMessage('setoption name UCI_LimitStrength value true');
            // allocate hash table for position caching (16MB default,
            // setElo() bumps to 32MB for mode 3000).
            T.stockfishWorker.postMessage('setoption name Hash value 16');
            setElo(T.currentElo);
            if (window.TitanWidget) window.TitanWidget.updateStatus(true);
        } else if (line.startsWith('info depth')) {
            handleInfoLine(line);
        } else if (line.startsWith('bestmove')) {
            if (ignoreNextBestmove > 0) {
                // this bestmove is from a 'stop' command — discard it
                ignoreNextBestmove--;
                return;
            }
            const match = line.match(/bestmove ([a-h][1-8][a-h][1-8])/);
            if (match) showMove(match[1]);
            // final eval push (the last info line may have been throttled)
            if (window.TitanWidget && window.TitanWidget.updateEvalDisplay) window.TitanWidget.updateEvalDisplay();
            if (window.TitanDraw && window.TitanDraw.updateEvalBar) window.TitanDraw.updateEvalBar();
            T.analyzing = false;
            clearAnalyzeWatchdog();
            setAnalyzingUi(false);
        }
    }

    function notifyEngineFailed(text) {
        if (!window.TitanWidget) return;
        window.TitanWidget.updateStatus(false);
        if (text) window.TitanWidget.showStatusNotification(text);
    }

    // stockfish needs a few 'uci' pokes before it responds.
    // retry every 500ms, up to 20 times (10 seconds); on timeout
    // the caller decides what failure means (direct -> offscreen).
    function startUciRetry(onTimeout) {
        clearInterval(uciRetryTimer);
        let uciRetries = 0;
        uciRetryTimer = setInterval(() => {
            if (T.engineReady) { clearInterval(uciRetryTimer); uciRetryTimer = null; return; }
            if (uciRetries > 20) {
                clearInterval(uciRetryTimer); uciRetryTimer = null;
                console.error('[TitanChess] engine failed to respond after 20 retries');
                onTimeout();
                return;
            }
            engineTransport.postMessage('uci');
            uciRetries++;
        }, 500);
    }

    function fallbackToOffscreen(reason) {
        if (offscreenStarted) { notifyEngineFailed('ENGINE: FAILED TO START'); return; }
        offscreenStarted = true;
        console.warn('[TitanChess] direct engine unavailable (' + reason + '), falling back to offscreen engine');
        clearInterval(uciRetryTimer); uciRetryTimer = null;
        try { if (engineTransport.worker) engineTransport.worker.terminate(); } catch (e) {}
        engineTransport.mode = 'offscreen';
        engineTransport.worker = null;
        T.engineReady = false;
        chrome.runtime.onMessage.addListener((msg) => {
            if (msg && msg.type === 'TITAN_ENGINE_LINE' && typeof msg.line === 'string') {
                handleEngineLine(msg.line);
            }
        });
        try {
            const p = chrome.runtime.sendMessage({ type: 'TITAN_ENGINE_ENSURE' });
            if (p && p.catch) p.catch(() => {});
        } catch (e) {}
        startUciRetry(() => notifyEngineFailed('ENGINE: FAILED TO START'));
    }

    function handleEngineError(err) {
        console.error('[TitanChess] engine error', err);
        T.analyzing = false;
        setAnalyzingUi(false);
        clearAnalyzeWatchdog();
        if (engineTransport && engineTransport.mode === 'offscreen') {
            // the offscreen host recreates its per-tab worker itself
            T.engineReady = false;
            return;
        }
        if (!T.engineReady) { fallbackToOffscreen('worker error during startup'); return; }
        notifyEngineFailed(null);
        // attempt auto-restart after worker crash
        try { if (engineTransport.worker) engineTransport.worker.terminate(); } catch (e) {}
        engineTransport.worker = null;
        T.stockfishWorker = null;
        T.engineReady = false;
        console.warn('[TitanChess] attempting engine restart in 2s...');
        setTimeout(() => initEngine(), 2000);
    }

    // boot up stockfish. fetches the JS and WASM files from the
    // extension bundle, wraps them in a Blob Worker, and waits
    // for 'uciok'. if the page refuses the direct worker, falls
    // back to the offscreen engine automatically (see above).
    function initEngine() {
        if (T.stockfishWorker) return;
        try {
            if (!engineTransport) {
                engineTransport = {
                    mode: 'direct',
                    worker: null,
                    postMessage(data, transfer) {
                        try {
                            if (this.mode === 'direct') {
                                if (this.worker) this.worker.postMessage(data, transfer);
                            } else {
                                const p = chrome.runtime.sendMessage({ type: 'TITAN_ENGINE_UCI', data: String(data) });
                                if (p && p.catch) p.catch(() => {});
                            }
                        } catch (e) { console.error('[TitanChess] engine send failed', e); }
                    }
                };
            }
            T.stockfishWorker = engineTransport;

            const wasmUrl = chrome.runtime.getURL('engine/stockfish.wasm');
            const jsUrl = chrome.runtime.getURL('engine/stockfish.js');

            Promise.all([
                fetch(jsUrl).then(r => r.text()),
                fetch(wasmUrl).then(r => r.arrayBuffer())
            ]).then(([jsCode, wasmBuffer]) => {
                // this blob trick is required because content scripts
                // can't create Workers from chrome-extension:// URLs.
                // we inline the stockfish JS and intercept WASM fetches.
                const workerCode = `
                    let wasmBinary = null;
                    let stockfishReady = false;
                    const initListener = function(e) {
                        if (e.data && e.data.type === 'WASM_BUFFER') {
                            wasmBinary = new Uint8Array(e.data.buffer);
                            self.removeEventListener('message', initListener);
                            initStockfish();
                        }
                    };
                    self.addEventListener('message', initListener);
                    function initStockfish() {
                        WebAssembly.instantiateStreaming = function(source, importObject) {
                            return WebAssembly.instantiate(wasmBinary, importObject);
                        };
                        self.locateFile = function(path) { return 'stockfish.wasm'; };
                        const originalFetch = self.fetch;
                        self.fetch = function(url, options) {
                            if (typeof url === 'string' && url.includes('.wasm')) {
                                return Promise.resolve(new Response(wasmBinary, {
                                    status: 200, headers: { 'Content-Type': 'application/wasm' }
                                }));
                            }
                            return originalFetch(url, options);
                        };
                        ${jsCode}
                    }
                `;
                const blob = new Blob([workerCode], { type: 'application/javascript' });
                let worker;
                try {
                    worker = new Worker(URL.createObjectURL(blob));
                } catch (e) {
                    // page CSP refused worker creation — offscreen path
                    console.error('[TitanChess] direct Worker creation refused', e);
                    fallbackToOffscreen('worker creation refused');
                    return;
                }
                engineTransport.mode = 'direct';
                engineTransport.worker = worker;
                worker.onmessage = (e) => {
                    if (typeof e.data === 'string') handleEngineLine(e.data);
                };
                worker.onerror = (err) => handleEngineError(err);

                // send the WASM binary to the worker (transferable for speed)
                worker.postMessage({ type: 'WASM_BUFFER', buffer: wasmBuffer }, [wasmBuffer]);

                startUciRetry(() => fallbackToOffscreen('no uciok from direct worker'));
            }).catch(err => {
                console.error('[TitanChess] failed to fetch engine files', err);
                fallbackToOffscreen('engine file load failed');
            });
        } catch (err) {
            console.error('[TitanChess] engine init failed', err);
            fallbackToOffscreen('init error');
        }
    }

    // ---- eval bar -------------------------------------------------------
    // Stockfish streams `info depth N ... score cp/mate X` lines while
    // searching. The score is from the side-to-move's point of view, so
    // we flip the sign on Black-to-move positions to store White-relative
    // values in T.evalScore. DOM updates are throttled (~12/s) — the CSS
    // transition on the bar smooths out the steps in between.
    let lastEvalPush = 0;

    function handleInfoLine(line) {
        const scoreMatch = line.match(/\bscore (cp|mate) (-?\d+)/);
        if (!scoreMatch) return;
        const depthMatch = line.match(/\bdepth (\d+)/);
        let value = parseInt(scoreMatch[2], 10);

        // MultiPV candidate capture: `info depth N multipv K ... pv e2e4 ...`
        // stored by rank (White-relative value, same flip as eval below).
        // runs on every info line — the 80ms throttle below only gates
        // the DOM pushes, not the data.
        const pvMatch = line.match(/\bpv ([a-h][1-8][a-h][1-8][qrbn]?)/);
        if (pvMatch && T.multiPvEnabled) {
            const mpMatch = line.match(/\bmultipv (\d+)/);
            const rank = mpMatch ? parseInt(mpMatch[1], 10) - 1 : 0;
            let candValue = value;
            if ((T.currentFen || '').split(' ')[1] === 'b') candValue = -candValue;
            T.candidates[rank] = {
                move: pvMatch[1],
                kind: scoreMatch[1],
                value: candValue,
                depth: depthMatch ? parseInt(depthMatch[1], 10) : 0
            };
        }
        // evalScore must be the BEST line's score, not whichever
        // MultiPV line arrived last (Stockfish emits multipv 1..3
        // per depth — taking every line would leave the 3rd-best
        // candidate's eval in the badge and the eval bar)
        const topMatch = line.match(/\bmultipv (\d+)/);
        if (topMatch && topMatch[1] !== '1') return;
        const turn = (T.currentFen || '').split(' ')[1];
        if (turn === 'b') value = -value;
        T.evalScore = {
            kind: scoreMatch[1],
            value, // White-relative: cp, or mate-in-N for White if signed +
            depth: depthMatch ? parseInt(depthMatch[1], 10) : 0
        };
        const now = Date.now();
        if (now - lastEvalPush < 80) return;
        lastEvalPush = now;
        if (window.TitanWidget && window.TitanWidget.updateEvalDisplay) window.TitanWidget.updateEvalDisplay();
        if (window.TitanDraw && window.TitanDraw.updateEvalBar) window.TitanDraw.updateEvalBar();
    }

    // ---- play styles ----------------------------------------------------
    // balanced leaves Contempt to the ELO config (50 at level 3000, engine
    // default 0 elsewhere); aggressive/defensive override it. Called at
    // the end of setElo()/applyCombatConfig() so the style always wins.
    function applyStyleContempt() {
        if (!T.engineReady || !T.stockfishWorker) return;
        const style = PLAY_STYLES[T.playStyle];
        if (!style || style.contempt === null) return;
        T.stockfishWorker.postMessage(`setoption name Contempt value ${style.contempt}`);
    }

    function setPlayStyle(style) {
        if (!PLAY_STYLES[style]) return;
        T.playStyle = style;
        if (style === 'balanced') {
            // re-apply the ELO config so its Contempt (50 at 3000) is restored
            if (T.combatMode) applyCombatConfig(); else setElo(T.currentElo);
            return;
        }
        applyStyleContempt();
    }

    // apply elo settings to the running engine.
    // called when user changes elo in the widget, or on startup.
    //
    // for levels 1000-2800: UCI_LimitStrength = true, UCI_Elo = target.
    //   this makes stockfish play at a capped rating.
    // for level 3000 (unlimited): UCI_LimitStrength = false.
    //   no artificial cap — full stockfish strength.
    //   hash bumped to 32MB, Contempt 50 (anti-draw).
    function setElo(elo) {
        T.currentElo = elo;
        const configTable = T.combatMode ? COMBAT_CONFIG : ELO_CONFIG;
        const cfg = configTable[elo] || configTable['1000'];
        if (T.engineReady && T.stockfishWorker) {
            if (cfg.unlimited) {
                // mode 3000: disable strength limiter for full stockfish power.
                // UCI_LimitStrength false = no artificial cap on engine strength.
                // also bump hash to 32MB for deeper search caching.
                // Contempt 50 = engine avoids draws aggressively.
                T.stockfishWorker.postMessage('setoption name UCI_LimitStrength value false');
                T.stockfishWorker.postMessage('setoption name Hash value 32');
                T.stockfishWorker.postMessage('setoption name Contempt value 50');
            } else {
                T.stockfishWorker.postMessage('setoption name UCI_LimitStrength value true');
                T.stockfishWorker.postMessage('setoption name Hash value 16');
                T.stockfishWorker.postMessage(`setoption name UCI_Elo value ${cfg.uciElo}`);
            }
            T.stockfishWorker.postMessage(`setoption name Skill Level value ${cfg.skillLevel}`);
            applyStyleContempt();
        }
    }

    // MultiPV: 3 candidate moves for the "top moves" display, or 1
    // (single best move, faster) when the user turned it off.
    // must be set before each `go` — it's a search parameter.
    function applyMultiPv() {
        if (!T.stockfishWorker) return;
        T.stockfishWorker.postMessage(`setoption name MultiPV value ${T.multiPvEnabled ? 3 : 1}`);
    }

    // send a position to stockfish for analysis.
    // picks config from COMBAT_CONFIG or ELO_CONFIG based on mode.
    // if already analyzing, send 'stop' first to abort the previous
    // search — this prevents the "stuck analysis" issue where a
    // new position never gets analyzed because analyzing=true.
    function analyze(fen) {
        if (!T.engineReady || !T.stockfishWorker) return;
        if (T.analyzing) {
            T.stockfishWorker.postMessage('stop');
            ignoreNextBestmove++;
            T.pendingArrows = [];
            T.arrows = [];
        }
        T.analyzing = true;
        setAnalyzingUi(true);
        startAnalyzeWatchdog();
        const configTable = T.combatMode ? COMBAT_CONFIG : ELO_CONFIG;
        const cfg = configTable[T.currentElo] || configTable['1000'];
        // don't send 'ucinewgame' here — it resets the hash table
        // and kills all cached positions. only sent on actual new games.
        T.candidates = [];
        applyMultiPv();
        T.stockfishWorker.postMessage(`position fen ${fen}`);
        // use movetime as a cap if configured — stockfish searches
        // up to the depth limit but stops early if time runs out.
        // this gives best-of-both: deep search when fast, time cap when slow.
        // Maia mode: shallow, human-depth search — the candidate
        // re-ranking in buildMoveList() does the humanizing.
        let goCmd;
        if (T.maiaMode) {
            const eloNum = parseInt(T.currentElo, 10) || 1500;
            const maiaDepth = eloNum >= 2500 ? 11 : eloNum >= 1900 ? 9 : eloNum >= 1400 ? 8 : 7;
            goCmd = `go depth ${maiaDepth}`;
        } else if (cfg.movetime) {
            goCmd = `go depth ${cfg.depth} movetime ${cfg.movetime}`;
        } else {
            goCmd = `go depth ${cfg.depth}`;
        }
        T.stockfishWorker.postMessage(goCmd);
    }

    // player-relative score (candidate values are stored White-relative).
    // playerWhite may be passed explicitly (review classification
    // grades moves by the MOVER, who is not always "the player").
    function resolvePlayerWhite() {
        return (T.myTurnColor || (T.currentFen || '').split(' ')[1] || 'w') === 'w';
    }

    function playerScoreOf(kind, whiteValue, playerWhite) {
        const pw = playerWhite === undefined ? resolvePlayerWhite() : playerWhite;
        return pw ? whiteValue : -whiteValue;
    }

    // expected points (0..1) for a White-relative score from the
    // point of view of `povWhite` — the chess.com Classification V2
    // logistic curve
    function epOfScore(kind, whiteValue, povWhite) {
        const v = povWhite ? whiteValue : -whiteValue;
        if (kind === 'mate') {
            const n = Math.min(Math.abs(v), 25);
            return v > 0
                ? Math.max(0.9, 1 - 0.004 * n)
                : Math.min(0.09, Math.max(0.01, 0.004 * n));
        }
        const cp = Math.max(-1500, Math.min(1500, v));
        return 1 / (1 + Math.exp(-0.00368208 * cp));
    }

    // centipawns for the percentage-share softmax. Deliberately NOT
    // hard-clamped like a raw eval: mate scores convert to
    // 1600 - 25*plies-to-mate so mate-in-2 still outranks mate-in-5,
    // and cp is clamped at +-900 so a crush (-15.0) doesn't flatten
    // every candidate to an identical share (the old 33/33/33 bug).
    function candidateShareCp(cand, povWhite) {
        const v = playerScoreOf(cand.kind, cand.value, povWhite);
        if (cand.kind === 'mate') {
            const plies = Math.min(Math.abs(v), 24);
            return (v > 0 ? 1 : -1) * (1600 - 25 * plies);
        }
        return Math.max(-900, Math.min(900, v));
    }

    // material values for sacrifice detection
    const PIECE_VALUES = { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 100 };

    // pieces of the attacking side that pseudo-legally attack a
    // square (pos array, a8 first). sliders stop at the first
    // piece along each ray. defenders are ignored — this whole
    // check is a heuristic, not a full SEE.
    function attackersOf(destIdx, attackerIsWhite) {
        const pos = T.lastPos;
        const df = destIdx % 8, dr = (destIdx / 8) | 0; // dr = row from top
        const at = (f, r) => (f < 0 || f > 7 || r < 0 || r > 7) ? null : pos[r * 8 + f];
        const isAtk = pc => !!pc && (attackerIsWhite ? pc === pc.toUpperCase() : pc === pc.toLowerCase());
        const vals = [];
        const pushIf = (pc, types) => { if (isAtk(pc) && types.includes(pc.toUpperCase())) vals.push(PIECE_VALUES[pc.toUpperCase()]); };

        // pawns: white attackers sit one rank below the target
        // (rowFromTop + 1), black attackers one rank above (- 1)
        const pawnRow = attackerIsWhite ? dr + 1 : dr - 1;
        [-1, 1].forEach(fOff => pushIf(at(df + fOff, pawnRow), 'P'));
        // knights + king
        [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]].forEach(([a, b]) => pushIf(at(df + a, dr + b), 'N'));
        [-1, 0, 1].forEach(a => [-1, 0, 1].forEach(b => { if (a || b) pushIf(at(df + a, dr + b), 'K'); }));
        // sliders
        const ray = (a, b, types) => {
            let f = df + a, r = dr + b;
            while (f >= 0 && f < 8 && r >= 0 && r < 8) {
                const pc = at(f, r);
                if (pc) { pushIf(pc, types); return; }
                f += a; r += b;
            }
        };
        ray(1, 1, 'BQ'); ray(1, -1, 'BQ'); ray(-1, 1, 'BQ'); ray(-1, -1, 'BQ');
        ray(1, 0, 'RQ'); ray(-1, 0, 'RQ'); ray(0, 1, 'RQ'); ray(0, -1, 'RQ');
        return vals;
    }

    // material given up by a move: a sacrifice only counts when
    // the moved piece lands en prise to a cheaper attacker —
    // a pawn push or a safe capture gives nothing up. returns
    // { net, offered }: net = movedValue - capturedValue,
    // offered = the value of the piece being risked (0 if safe).
    function sacrificeInfo(move, posArg) {
        const none = { net: 0, offered: 0 };
        const pos = posArg || T.lastPos;
        if (!pos || !move || move.length < 4) return none;
        const idxOf = sq => (7 - (parseInt(sq[1]) - 1)) * 8 + 'abcdefgh'.indexOf(sq[0]);
        const moving = pos[idxOf(move.substring(0, 2))];
        if (!moving) return none;
        const movedIsWhite = moving === moving.toUpperCase();
        const movedVal = PIECE_VALUES[moving.toUpperCase()] || 0;
        if (!movedVal || movedVal >= 100) return none;
        const attackers = attackersOf(idxOf(move.substring(2, 4)), !movedIsWhite, pos);
        if (!attackers.length) return none;
        if (movedVal <= Math.min(...attackers)) return none;
        const captured = pos[idxOf(move.substring(2, 4))];
        return {
            net: movedVal - (captured ? (PIECE_VALUES[captured.toUpperCase()] || 0) : 0),
            offered: movedVal
        };
    }

    // eval gap between the best and second candidate (share-cp
    // units). a big gap means this was the only good move.
    function evalGapCp(cands, povWhite) {
        const c = cands || T.candidates;
        if (!c || !c[0] || !c[1]) return 0;
        return candidateShareCp(c[0], povWhite) - candidateShareCp(c[1], povWhite);
    }

    // expected-points (win probability, 0..1) for a candidate's
    // score from the player's point of view — the same logistic
    // curve chess.com's Classification V2 uses to grade moves.
    function playerEP(kind, whiteValue) {
        return epOfScore(kind, whiteValue, resolvePlayerWhite());
    }

    // destination badge, following chess.com Classification V2:
    //   !! brilliant — the best move is a sound PIECE sacrifice
    //      (a minor piece or better offered, net >= 2 pawns; pawn
    //      offers never count), you're not worse after it, and
    //      you weren't already completely winning without it
    //      (runner-up EP < 0.85). Pawn-only "only good moves" are
    //      Great on chess.com, never Brilliant.
    //   !  great — the best move was critical: the only good move
    //      (EP gap >= 0.10 to the runner-up) in a undecided
    //      position, or a mating move
    //   ★  best — the engine's top choice (EP loss 0). THE STAR:
    //      shown for the best move in ANY position, even level or
    //      lost — chess.com stars the best move, not "moves that
    //      keep an edge"
    //   ✓ excellent/good, ?! inaccuracy, ? mistake, ?? blunder —
    //      for shown moves that are NOT the engine best (Maia
    //      human picks), by expected points lost vs the best line:
    //      <=0.02 / <=0.05 / <=0.10 / <=0.20 / above (chess.com V2)
    // lossEP: expected points lost by the shown move vs the best
    // line (0 for the engine best move itself).
    // ctx (optional): { evalScore, candidates, playerWhite, pos } —
    // supplies a SNAPSHOT position instead of the live globals so
    // the live-review classifier can grade moves from earlier
    // positions with the exact same chess.com V2 rules. playerWhite
    // is the colour the badge is graded FOR (the mover).
    function buildDestBadge(move, lossEP, ctx) {
        const s = (ctx && ctx.evalScore !== undefined) ? ctx.evalScore : T.evalScore;
        if (!s) return null;
        const cands = (ctx && ctx.candidates !== undefined) ? ctx.candidates : T.candidates;
        const povWhite = (ctx && ctx.playerWhite !== undefined) ? ctx.playerWhite : undefined;
        const v = playerScoreOf(s.kind, s.value, povWhite); // POV: cp or mate-in
        const isMateFor = s.kind === 'mate' && v > 0;
        const text = s.kind === 'mate'
            ? (v > 0 ? 'M' + Math.abs(v) : '-M' + Math.abs(v))
            : ((v >= 0 ? '+' : '') + (v / 100).toFixed(1));
        const loss = (lossEP === null || lossEP === undefined) ? 0 : lossEP;
        const isBest = loss < 0.005;
        const epBest = povWhite === undefined ? playerEP(s.kind, s.value) : epOfScore(s.kind, s.value, povWhite);
        const second = (cands && cands[1]) ? cands[1] : null;
        const epSecond = second
            ? (povWhite === undefined ? playerEP(second.kind, second.value) : epOfScore(second.kind, second.value, povWhite))
            : null;
        const epGap = epSecond !== null ? epBest - epSecond : 0;
        const gap = evalGapCp(cands, povWhite);
        const sac = sacrificeInfo(move, ctx ? ctx.pos : undefined);

        if (isBest && sac.offered >= 3 && sac.net >= 2 && epBest >= 0.45 &&
            (epSecond === null || epSecond < 0.85)) {
            return { icon: '!!', tier: 'brilliant', text };
        }
        if (isBest && epBest >= 0.20 && epBest <= 0.92 && (epGap >= 0.10 || gap >= 250)) {
            return { icon: '!', tier: 'great', text };
        }
        if (isBest && isMateFor) return { icon: '!', tier: 'great', text };
        if (isBest) return { icon: '★', tier: 'best', text };
        if (loss <= 0.02) return { icon: '✓', tier: 'excellent', text };
        if (loss <= 0.05) return { icon: '✓', tier: 'good', text };
        if (loss <= 0.10) return { icon: '?!', tier: 'inaccuracy', text };
        if (loss <= 0.20) return { icon: '?', tier: 'mistake', text };
        return { icon: '??', tier: 'blunder', text };
    }

    // --- SAN notation ---------------------------------------------------
    // the widget + live review show real SAN (Nf3, exd5, O-O, e8=Q+)
    // instead of raw coordinates. disambiguation and check/mate
    // suffixes come from MaiaLib's legal-move generator; falls back
    // to raw UCI when MaiaLib is unavailable (test environments).
    function sqIdxOf(nm) { return 'abcdefgh'.indexOf(nm[0]) + 8 * (parseInt(nm[1], 10) - 1); }

    function applyUciToBoard(board, uci, whiteToMove) {
        const b = board.slice();
        const from = sqIdxOf(uci.slice(0, 2));
        const to = sqIdxOf(uci.slice(2, 4));
        const piece = b[from];
        if (!piece) return b;
        const pawnEp = piece.toUpperCase() === 'P' && !board[to] && (from % 8) !== (to % 8);
        b[to] = uci.length > 4 ? (whiteToMove ? uci[4].toUpperCase() : uci[4]) : piece;
        b[from] = null;
        if (pawnEp) b[to + (whiteToMove ? -8 : 8)] = null;
        if (piece.toUpperCase() === 'K') {
            if (to === 6) { b[5] = b[7]; b[7] = null; }
            else if (to === 2) { b[3] = b[0]; b[0] = null; }
            else if (to === 62) { b[61] = b[63]; b[63] = null; }
            else if (to === 58) { b[59] = b[56]; b[56] = null; }
        }
        return b;
    }

    function fenFromBoard(board, whiteToMove) {
        const rows = [];
        for (let r = 7; r >= 0; r--) {
            let row = '', empty = 0;
            for (let f = 0; f < 8; f++) {
                const pc = board[f + 8 * r];
                if (pc) { if (empty) { row += empty; empty = 0; } row += pc; }
                else empty++;
            }
            if (empty) row += empty;
            rows.push(row);
        }
        return rows.join('/') + (whiteToMove ? ' w' : ' b') + ' - - 0 1';
    }

    function toSan(uci, fen) {
        const M = window.MaiaLib;
        if (!M || !uci || uci.length < 4 || !fen) return uci || '';
        try {
            const parsed = M.parseFen(fen);
            const board = parsed.board, whiteToMove = parsed.whiteToMove;
            const from = sqIdxOf(uci.slice(0, 2));
            const to = sqIdxOf(uci.slice(2, 4));
            const piece = board[from];
            if (!piece) return uci;
            const type = piece.toUpperCase();
            const dest = uci.slice(2, 4);
            const isEp = type === 'P' && !board[to] && (from % 8) !== (to % 8);
            const capture = !!board[to] || isEp;
            let san;
            if (type === 'K' && Math.abs((to % 8) - (from % 8)) === 2) {
                san = (to % 8) > (from % 8) ? 'O-O' : 'O-O-O';
            } else if (type === 'P') {
                san = (capture ? 'abcdefgh'[from % 8] + 'x' : '') + dest +
                    (uci.length > 4 ? '=' + uci[4].toUpperCase() : '');
            } else {
                san = type;
                const others = M.legalMoves(fen).filter(m =>
                    m.slice(2, 4) === dest && m.slice(0, 2) !== uci.slice(0, 2) &&
                    ((board[sqIdxOf(m.slice(0, 2))] || '').toUpperCase() === type));
                if (others.length) {
                    const sameFile = others.some(m => m[0] === uci[0]);
                    const sameRank = others.some(m => m[1] === uci[1]);
                    if (!sameFile) san += uci[0];
                    else if (!sameRank) san += uci[1];
                    else san += uci.slice(0, 2);
                }
                if (capture) san += 'x';
                san += dest;
            }
            const after = applyUciToBoard(board, uci, whiteToMove);
            const kingCh = whiteToMove ? 'k' : 'K';
            let ks = -1;
            for (let i = 0; i < 64; i++) if (after[i] === kingCh) { ks = i; break; }
            if (ks >= 0 && M.isAttacked(after, ks, whiteToMove)) {
                san += M.legalMoves(fenFromBoard(after, !whiteToMove)).length ? '+' : '#';
            }
            return san;
        } catch (e) { return uci; }
    }

    // --- analysis snapshots + real-time review classification ---------
    // every finished analysis is snapshotted keyed by position, so
    // when a move lands we can grade it instantly from the lines we
    // already computed for the position it was played in — the same
    // data chess.com's review uses, with zero extra searches in the
    // common case. a played move that falls outside the cached
    // top-3 resolves once the RESULTING position's analysis lands:
    // EP before = best line; EP after = 1 - opponent EP in the new
    // position.
    const analysisCache = new Map();
    const pendingReviews = [];
    let reviewHandler = null;

    function fenKeyOf(fen) { return String(fen || '').split(' ').slice(0, 4).join(' '); }

    function snapshotAnalysis() {
        const fen = T.currentFen;
        if (!fen || !T.evalScore) return;
        const key = fenKeyOf(fen);
        analysisCache.set(key, {
            fen,
            candidates: (T.candidates || []).filter(Boolean).map(c => ({ ...c })),
            evalScore: { ...T.evalScore },
            pos: T.lastPos ? T.lastPos.slice() : null
        });
        while (analysisCache.size > 60) analysisCache.delete(analysisCache.keys().next().value);
        resolvePendingReviews(key);
    }

    function classifyFromSnapshots(snapPrev, uci, snapAfter) {
        const cands = snapPrev.candidates;
        if (!cands.length) return null;
        const moverWhite = (snapPrev.fen.split(' ')[1] || 'w') === 'w';
        const epBest = epOfScore(cands[0].kind, cands[0].value, moverWhite);
        const played = cands.find(c => c.move.substring(0, 4) === uci.substring(0, 4));
        let lossEP;
        if (played) {
            lossEP = Math.max(0, epBest - epOfScore(played.kind, played.value, moverWhite));
        } else if (snapAfter && snapAfter.evalScore) {
            const epOppAfter = epOfScore(snapAfter.evalScore.kind, snapAfter.evalScore.value, !moverWhite);
            lossEP = Math.max(0, epBest - (1 - epOppAfter));
        } else {
            return 'pending';
        }
        const badge = buildDestBadge(uci, lossEP, {
            evalScore: snapPrev.evalScore, candidates: cands,
            playerWhite: moverWhite, pos: snapPrev.pos
        });
        if (!badge) return null;
        // accuracy: Lichess-style curve on win-percentage points lost
        // 100 = perfect move, decaying as the position slips away
        const winLoss = Math.max(0, lossEP * 100);
        const acc = Math.max(0, Math.min(100, Math.round(
            103.1668 * Math.exp(-0.04354 * winLoss) - 3.1668)));
        return {
            uci, dest: uci.substring(2, 4), badge,
            san: toSan(uci, snapPrev.fen),
            moverWhite, acc, winLoss: Math.round(winLoss * 10) / 10,
            num: parseInt((snapPrev.fen.split(' ')[5] || '1'), 10) || 1
        };
    }

    function resolvePendingReviews(newFenKey) {
        for (let i = pendingReviews.length - 1; i >= 0; i--) {
            const p = pendingReviews[i];
            if (p.afterKey !== newFenKey) continue;
            pendingReviews.splice(i, 1);
            const snapPrev = analysisCache.get(p.prevKey);
            const snapAfter = analysisCache.get(newFenKey);
            if (!snapPrev) continue;
            const res = classifyFromSnapshots(snapPrev, p.uci, snapAfter);
            if (res && res !== 'pending' && reviewHandler) reviewHandler(res);
        }
    }

    // grade a just-played move. returns the classification right
    // away when the played move is in the cached top-3 lines of the
    // origin position; 'pending' when it must wait for the resulting
    // position's analysis (the review handler fires then); null
    // when the origin position was never analyzed.
    function classifyPlayedMove(prevFen, uci, newFen) {
        if (!prevFen || !uci || uci.length < 4) return null;
        const snapPrev = analysisCache.get(fenKeyOf(prevFen));
        if (!snapPrev) return null;
        const snapAfter = newFen ? analysisCache.get(fenKeyOf(newFen)) : null;
        const res = classifyFromSnapshots(snapPrev, uci, snapAfter);
        if (res === 'pending') {
            pendingReviews.push({ prevKey: fenKeyOf(prevFen), afterKey: fenKeyOf(newFen), uci });
            while (pendingReviews.length > 8) pendingReviews.shift();
            return 'pending';
        }
        return res;
    }

    function setReviewHandler(fn) { reviewHandler = fn; }

    // --- real Maia-2 neural model client ------------------------------
    // the network itself runs in the offscreen document (ONNX
    // Runtime Web — see maia/maia-worker.js + offscreen host)
    // because content scripts can't reliably spin up WASM workers
    // under page CSP. this is the thin client: trigger the one-time
    // model download, then ask for the human move distribution.
    // Models are BUNDLED in the extension (maia/models/, ~42MB each):
    // Maia works fully offline, zero download on first use. The
    // remote URLs remain only as mirrors if a bundled file is absent.
    function bundledModelUrl(file) {
        try {
            if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
                return chrome.runtime.getURL('maia/models/' + file);
            }
        } catch (e) {}
        return 'maia/models/' + file;
    }
    const MAIA_MODEL_URL = {
        rapid: bundledModelUrl('maia2-rapid.onnx'),
        blitz: bundledModelUrl('maia2-blitz.onnx')
    };
    const MAIA_REMOTE_URL = {
        rapid: 'https://raw.githubusercontent.com/NabilK97/ChessApp/main/public/maia/maia2-rapid.onnx',
        blitz: 'https://dxg7.github.io/maia-chess-models/maia2_blitz.fp16.onnx'
    };
    const MAIA_MODEL_URLS = [MAIA_MODEL_URL.rapid, MAIA_MODEL_URL.blitz];

    // --- human-move neural profiles -----------------------------------
    // Four named Maia-2 personalities — 0% Stockfish in picking the
    // suggested move (Stockfish still grades/badges and can fill
    // secondary arrows). Each profile chooses a model export
    // (rapid/blitz), a rating-bucket policy, and a sampling shape:
    //   bucket: 'elo' = follow the ELO slider, number = fixed bucket
    //   sharp:  sampling exponent (higher = closer to argmax);
    //           >= 3 plays the model's top choice ("master instinct")
    //   epsilon: chaos factor — chance to sample from the wider tail
    //   topN:   candidate pool the weighted draw picks from
    const HUMAN_PROFILES = {
        augushtera: {
            label: 'AUGUSHTERA V5', tag: 'Master instinct',
            model: 'rapid', bucket: 'elo', sharp: 3, epsilon: 0, topN: 3
        },
        aeterna: {
            label: 'AETERNA V4', tag: 'Club classic',
            model: 'blitz', bucket: 'elo', sharp: 1.5, epsilon: 0.05, topN: 5
        },
        masruri: {
            label: 'MASRURI', tag: 'Relaxed casual',
            model: 'rapid', bucket: 4, sharp: 0.7, epsilon: 0.12, topN: 6
        },
        witty: {
            label: 'WITTY ALIEN', tag: 'Alien unpredictability',
            model: 'blitz', bucket: 2, sharp: 0.5, epsilon: 0.3, topN: 8
        }
    };

    function activeProfile() {
        return HUMAN_PROFILES[T.maiaProfile] || HUMAN_PROFILES.augushtera;
    }

    function profileBucket() {
        const p = activeProfile();
        if (typeof p.bucket === 'number') return p.bucket;
        const M = window.MaiaLib;
        return M ? M.eloCategory(T.currentElo) : 5;
    }

    const maiaReadyModels = {}; // 'rapid'|'blitz' -> bool (per-model session loaded)
    if (T.maiaModelState === 'ready') maiaReadyModels.rapid = true;
    let maiaReady = !!maiaReadyModels[activeProfile().model];
    const maiaLoadPromises = {};

    function maiaStorageSet(obj) {
        try {
            if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
                chrome.storage.local.set(obj);
            }
        } catch (e) {}
    }

    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((msg) => {
            if (!msg || typeof msg.type !== 'string') return;
            if (msg.type === 'TITAN_MAIA_PROGRESS') {
                T.maiaModelPct = msg.pct || 0;
                if (window.TitanWidget && window.TitanWidget.syncMaiaStatus) window.TitanWidget.syncMaiaStatus();
            }
        });
    }

    function setMaiaState(state) {
        T.maiaModelState = state;
        if (state !== 'downloading') T.maiaModelPct = state === 'ready' ? 100 : 0;
        maiaStorageSet({ maiaModelState: state });
        if (window.TitanWidget && window.TitanWidget.syncMaiaStatus) window.TitanWidget.syncMaiaStatus();
    }

    // download (once — Cache-API cached inside the offscreen
    // worker) and load one Maia-2 model export ('rapid'|'blitz',
    // default: the active profile's). safe to call repeatedly;
    // resolves true when that session can suggest moves.
    function ensureMaiaModel(modelKey) {
        const key = MAIA_MODEL_URL[modelKey] ? modelKey : activeProfile().model;
        if (maiaReadyModels[key]) {
            if (key === activeProfile().model) maiaReady = true;
            return Promise.resolve(true);
        }
        if (maiaLoadPromises[key]) return maiaLoadPromises[key];
        if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
            return Promise.resolve(false);
        }
        if (key === activeProfile().model) setMaiaState('downloading');
        maiaLoadPromises[key] = chrome.runtime.sendMessage({ type: 'TITAN_MAIA_LOAD', urls: [MAIA_MODEL_URL[key], MAIA_REMOTE_URL[key]] })
            .then(res => {
                const ok = !!(res && res.ok);
                maiaReadyModels[key] = ok;
                if (key === activeProfile().model) {
                    maiaReady = ok;
                    setMaiaState(ok ? 'ready' : 'error');
                }
                return ok;
            })
            .catch(() => {
                maiaReadyModels[key] = false;
                if (key === activeProfile().model) setMaiaState('error');
                return false;
            })
            .finally(() => { maiaLoadPromises[key] = null; });
        return maiaLoadPromises[key];
    }

    // human move distribution for a position from the neural model:
    // { moves: [{uci, p}], value, mirrored } — or null on timeout /
    // failure (callers fall back to the heuristic humanizer below).
    function maiaSuggest(fen, opts) {
        const o = opts || {};
        const key = MAIA_MODEL_URL[o.model] ? o.model : activeProfile().model;
        if (!fen || !maiaReadyModels[key]) return Promise.resolve(null);
        const M = window.MaiaLib;
        const bucket = (typeof o.eloSelf === 'number') ? o.eloSelf
            : (M ? M.eloCategory(T.currentElo) : 5);
        let timer = null;
        const timeout = new Promise(resolve => {
            timer = setTimeout(() => resolve(null), 8000);
        });
        let request;
        try {
            request = chrome.runtime.sendMessage({
                type: 'TITAN_MAIA_INFER', fen, modelUrl: MAIA_MODEL_URL[key],
                lastUci: T.lastMoveUci || '',
                eloSelf: bucket, eloOppo: (typeof o.eloOppo === 'number') ? o.eloOppo : bucket
            }).then(res => {
                clearTimeout(timer);
                return (res && res.moves && res.moves.length) ? res : null;
            }).catch(() => { clearTimeout(timer); return null; });
        } catch (e) {
            clearTimeout(timer);
            return Promise.resolve(null);
        }
        return Promise.race([request, timeout]);
    }

    // Titan Vision prediction: the neural model's most likely human
    // move for the side to move (usually the opponent) — the dashed
    // violet "what will they play" arrow. Argmax read, not sampled.
    function predictMove(fen) {
        const p = activeProfile();
        ensureMaiaModel(p.model); // background kick; null until ready
        if (!fen || !maiaReadyModels[p.model]) return Promise.resolve(null);
        const b = profileBucket();
        return maiaSuggest(fen, { model: p.model, eloSelf: b, eloOppo: b })
            .then(res => {
                if (!res || !res.moves || !res.moves.length) return null;
                const top = res.moves[0];
                return { uci: top.uci.substring(0, 4), p: top.p, san: toSan(top.uci, fen) };
            });
    }

    // sample one human move from the Maia distribution through the
    // active profile's personality: sharp profiles take the model's
    // top choice, loose ones roll the weighted dice, and every
    // profile has its chaos epsilon for alien/casual surprises.
    // without an explicit profile argument the ACTIVE profile (or
    // the ELO slider for legacy calls) shapes the draw.
    function sampleMaiaMove(moves, profile) {
        if (!moves || !moves.length) return null;
        let p = profile;
        if (!p) {
            p = activeProfile();
            // legacy slider behaviour when the plain Maia toggle is
            // used without an explicit profile pick yet
            if (!T.maiaProfileExplicit) {
                const elo = parseInt(T.currentElo, 10) || 1500;
                if (elo >= 2200) return moves[0];
                p = { sharp: elo >= 1900 ? 2 : 1, epsilon: 0, topN: 5 };
            }
        }
        if (p.sharp >= 3) return moves[0]; // master instinct: argmax
        const top = moves.slice(0, p.topN || 5);
        if (!top.length) return moves[0];
        if (p.epsilon && Math.random() < p.epsilon) {
            const pool = moves.slice(0, Math.min(10, moves.length));
            return pool[(Math.random() * pool.length) | 0];
        }
        const weights = top.map(m => Math.pow(Math.max(0.0001, m.p), p.sharp || 1));
        const sum = weights.reduce((a, b) => a + b, 0) || 1;
        let r = Math.random() * sum;
        for (let i = 0; i < top.length; i++) {
            r -= weights[i];
            if (r <= 0) return top[i];
        }
        return top[0];
    }

    // --- heuristic Maia fallback --------------------------------------
    // Until the real Maia-2 model has downloaded (or if inference
    // fails), approximate its human feel with what's here:
    // candidates from a shallow Stockfish search (see analyze())
    // re-ranked by human priors — captures, developing minors,
    // castling and center pushes feel human; hanging a piece for
    // nothing does not. The ELO slider doubles as the human's
    // rating: at low ratings the priors dominate, at high ratings
    // the engine's own ranking takes over. refreshMaiaArrows()
    // swaps in the neural pick automatically once it's ready.
    function humanPrior(move) {
        if (!T.lastPos || !move || move.length < 4) return 0;
        const idxOf = sq => (7 - (parseInt(sq[1]) - 1)) * 8 + 'abcdefgh'.indexOf(sq[0]);
        const fromIdx = idxOf(move.substring(0, 2));
        const toIdx = idxOf(move.substring(2, 4));
        const moving = T.lastPos[fromIdx];
        if (!moving) return 0;
        const name = moving.toUpperCase();
        const movedVal = PIECE_VALUES[name] || 0;
        const moverWhite = moving === name;
        const captured = T.lastPos[toIdx];
        let s = 0;
        if (captured) s += 3 * (PIECE_VALUES[captured.toUpperCase()] || 0);
        if (move.length > 4) s += 14; // promotion — humans always take it
        if (name === 'N' || name === 'B') {
            const backRow = moverWhite ? 7 : 0; // rowFromTop of rank 1 / 8
            if (((fromIdx / 8) | 0) === backRow) s += 8; // developing a minor piece
        }
        if (name === 'N') {
            // the natural human knight squares (f3/c3/f6/c6)
            const nat = moverWhite ? ['f3', 'c3'] : ['f6', 'c6'];
            if (nat.includes(move.substring(2, 4))) s += 6;
        }
        if (name === 'K' && Math.abs((toIdx % 8) - (fromIdx % 8)) === 2) s += 11; // castling
        if (name === 'P') {
            const toFile = toIdx % 8;
            if (toFile >= 2 && toFile <= 5) s += 4; // center pawn push
            const startRow = moverWhite ? 6 : 1;
            if (((fromIdx / 8) | 0) === startRow && Math.abs(toIdx - fromIdx) === 16) s += 3; // double push
            if (['e4', 'd4', 'e5', 'd5'].includes(move.substring(2, 4))) s += 5; // claiming the center
        }
        // hanging the moved piece: a cheaper enemy attacker sits on
        // the destination (same en-prise heuristic as sacrifices).
        // fleeing a square where the piece was attacked to a safer
        // one feels human too (retreats, exchanging up).
        if (movedVal > 0 && movedVal < 100) {
            const enemy = attackersOf(toIdx, !moverWhite);
            const cheapest = enemy.length ? Math.min(...enemy) : Infinity;
            if (cheapest < movedVal) {
                s -= Math.min(30, 8 + 5 * (movedVal - cheapest));
            } else {
                const fromAttackers = attackersOf(fromIdx, !moverWhite);
                if (fromAttackers.length && Math.min(...fromAttackers) <= movedVal) s += 5;
            }
        }
        return s;
    }

    function humanMoveScore(cand) {
        const elo = parseInt(T.currentElo, 10) || 1500;
        const t = Math.max(0, Math.min(1, (elo - 1000) / 2000));
        const engineW = 0.35 + 0.75 * t;
        const priorW = 1.6 - 0.9 * t;
        return engineW * candidateShareCp(cand) / 8 + priorW * humanPrior(cand.move);
    }

    // build the arrow list for a bestmove: top-3 candidates use the
    // fixed reference palette — cyan best, gold second, red third.
    // single-move mode keeps the user's chosen arrow color.
    // percentages are softmax shares over their evals (temp 90cp).
    function buildMoveList(bestMove) {
        if (T.maiaMode) {
            const palette = ['#29b6f6', '#f7b500', '#e03131'];
            // real Maia-2 pick for THIS position (set by
            // refreshMaiaArrows): primary arrow = the neural human
            // move with its model probability; Stockfish candidates
            // fill the remaining slots. the pick is graded with the
            // engine line when we have one (chess.com V2 EP loss);
            // without a line there is no badge yet — the live review
            // grades the played move when it actually happens.
            const picked = (T._maiaPick && T._maiaPick.fenKey === fenKeyOf(T.currentFen)) ? T._maiaPick : null;
            if (picked && picked.uci) {
                const list = [{ move: picked.uci, color: palette[0] }];
                if (picked.pct !== null && picked.pct !== undefined && Math.round(picked.pct * 100) >= 2) {
                    list[0].pct = Math.round(picked.pct * 100);
                }
                const byKey = {};
                (T.candidates || []).forEach(c => { if (c && c.move) byKey[c.move.substring(0, 4)] = c; });
                for (const cu of Object.keys(byKey)) {
                    if (list.length >= 3) break;
                    if (cu === picked.uci.substring(0, 4)) continue;
                    list.push({ move: byKey[cu].move, color: palette[list.length] });
                }
                if (list.length === 1) delete list[0].color;
                const cand = byKey[picked.uci.substring(0, 4)];
                if (cand && T.evalScore) {
                    const loss = Math.max(0, playerEP(T.evalScore.kind, T.evalScore.value) -
                        playerEP(cand.kind, cand.value));
                    const badge = buildDestBadge(picked.uci, loss);
                    if (badge) list[0].destBadge = badge;
                }
                return list;
            }
            let entries = [];
            if (T.multiPvEnabled && T.candidates.length) {
                entries = T.candidates
                    .filter(c => c && c.move)
                    .map(c => ({ move: c.move.substring(0, 4), score: humanMoveScore(c), cand: c }))
                    .sort((a, b) => b.score - a.score)
                    .slice(0, 3);
            }
            if (!entries.length) entries = [{ move: bestMove, score: 0 }];
            const exps = entries.map(e => Math.exp(e.score / 14));
            const sum = exps.reduce((a, b) => a + b, 0) || 1;
            const list = entries.map((e, i) => {
                const a = { move: e.move, color: palette[i] };
                if (entries.length > 1) {
                    const pct = Math.round(100 * exps[i] / sum);
                    if (pct >= 2) a.pct = pct;
                }
                return a;
            });
            if (list.length === 1) delete list[0].color;
            // grade the human pick exactly like chess.com grades a
            // played move: by expected points lost vs the best line
            const pickLoss = (entries[0].cand && T.evalScore)
                ? Math.max(0, playerEP(T.evalScore.kind, T.evalScore.value) -
                    playerEP(entries[0].cand.kind, entries[0].cand.value))
                : 0;
            const badge = buildDestBadge(entries[0].move, pickLoss);
            if (badge) list[0].destBadge = badge;
            return list;
        }
        const list = [{ move: bestMove, color: '#29b6f6' }];
        if (T.multiPvEnabled && T.candidates.length) {
            const byKey = {};
            T.candidates.forEach(c => { if (c && c.move) byKey[c.move.substring(0, 4)] = c; });
            T.candidates
                .filter(c => c && c.move && c.move.substring(0, 4) !== bestMove.substring(0, 4))
                .forEach(c => list.push({
                    move: c.move,
                    color: list.length === 1 ? '#f7b500' : '#e03131',
                    cand: c
                }));
            list.length = Math.min(list.length, 3);

            const cps = list.map(a => {
                const c = a.cand || byKey[a.move.substring(0, 4)];
                return c ? candidateShareCp(c) : null;
            });
            const known = cps.filter(v => v !== null);
            if (known.length) {
                const fallback = known.reduce((s, v) => s + v, 0) / known.length;
                const exps = cps.map(v => Math.exp((v === null ? fallback : v) / 90));
                const sum = exps.reduce((s, v) => s + v, 0) || 1;
                list.forEach((a, i) => {
                    const pct = Math.round(100 * exps[i] / sum);
                    if (pct >= 2) a.pct = pct;
                });
            }
        }
        if (list.length === 1) delete list[0].color;
        const badge = buildDestBadge(bestMove);
        if (badge) list[0].destBadge = badge;
        return list;
    }

    // called when stockfish returns a bestmove.
    // arrow shows immediately if it's our turn, otherwise stored
    // in pendingArrows so it appears the instant our turn arrives.
    function showMove(move) {
        // queue mode: store the move for later
        if (T.queueMode) {
            T.moveQueue.push(move);
            if (window.TitanWidget) window.TitanWidget.updateQueueDisplay();
        }

        // snapshot this analysis for the live-review classifier
        snapshotAnalysis();

        // always store the result — monitor() will decide
        // whether to display it based on whose turn it is.
        const list = buildMoveList(move);
        list.forEach(a => { a.san = a.san || toSan(a.move, T.currentFen); });
        T.pendingArrows = [...list];
        T.arrows = list;
        T.forceRedraw = true;
        D.draw(true);
        if (window.TitanWidget && window.TitanWidget.updateMoveDisplay) window.TitanWidget.updateMoveDisplay();
        refreshMaiaArrows();
    }

    // Maia mode + neural model ready: replace the primary arrow
    // with the model's human pick as soon as inference returns
    // (Stockfish arrows show in the meantime; the heuristic
    // humanizer covers the download window). stale results for a
    // position that has already changed are dropped.
    function refreshMaiaArrows() {
        if (!T.maiaMode) return;
        const fenAtCall = T.currentFen;
        if (!fenAtCall) return;
        const profile = activeProfile();
        ensureMaiaModel(profile.model); // background download kick (no-op once ready)
        if (!maiaReadyModels[profile.model]) return;
        maiaSuggest(fenAtCall, { model: profile.model, eloSelf: profileBucket(), eloOppo: profileBucket() }).then(res => {
            if (!res || !res.moves || !res.moves.length) return;
            if (!T.maiaMode) return;
            if (fenKeyOf(T.currentFen) !== fenKeyOf(fenAtCall)) return;
            const pick = sampleMaiaMove(res.moves, profile);
            if (!pick) return;
            T._maiaPick = {
                uci: pick.uci.substring(0, 4), pct: pick.p,
                fenKey: fenKeyOf(fenAtCall), profile: profile.label
            };
            const list = buildMoveList(pick.uci);
            list.forEach(a => { a.san = a.san || toSan(a.move, T.currentFen); });
            T.pendingArrows = [...list];
            T.arrows = list;
            T.forceRedraw = true;
            D.draw(true);
            if (window.TitanWidget && window.TitanWidget.updateMoveDisplay) window.TitanWidget.updateMoveDisplay();
        });
    }

    // switch to combat-level config on the running engine
    function applyCombatConfig() {
        const cfg = COMBAT_CONFIG[T.currentElo] || COMBAT_CONFIG['1000'];
        if (T.engineReady && T.stockfishWorker) {
            if (cfg.unlimited) {
                T.stockfishWorker.postMessage('setoption name UCI_LimitStrength value false');
                T.stockfishWorker.postMessage('setoption name Hash value 32');
                T.stockfishWorker.postMessage('setoption name Contempt value 50');
            } else {
                T.stockfishWorker.postMessage('setoption name UCI_LimitStrength value true');
                T.stockfishWorker.postMessage('setoption name Hash value 16');
                T.stockfishWorker.postMessage(`setoption name UCI_Elo value ${cfg.uciElo}`);
            }
            T.stockfishWorker.postMessage(`setoption name Skill Level value ${cfg.skillLevel}`);
            applyStyleContempt();
        }
    }

    // queue mode: analyze during opponent's turn at reduced depth.
    // this gives us a head start so the arrow appears faster
    // when it becomes our turn.
    function preAnalyze(fen) {
        if (!T.engineReady || !T.stockfishWorker) return;
        if (T.analyzing) {
            T.stockfishWorker.postMessage('stop');
            ignoreNextBestmove++;
            T.pendingArrows = [];
            T.arrows = [];
        }
        T.analyzing = true;
        setAnalyzingUi(true);
        startAnalyzeWatchdog();
        const configTable = T.combatMode ? COMBAT_CONFIG : ELO_CONFIG;
        const cfg = configTable[T.currentElo] || configTable['1000'];
        T.candidates = [];
        applyMultiPv();
        T.stockfishWorker.postMessage(`position fen ${fen}`);
        // pre-analyze at reduced depth, capped at 3 seconds
        const preDepth = Math.max(6, cfg.depth - 4);
        T.stockfishWorker.postMessage(`go depth ${preDepth} movetime 3000`);
    }

    window.TitanEngine = {
        ELO_LEVELS, ELO_LABELS, ELO_CONFIG, COMBAT_CONFIG, PLAY_STYLES,
        initEngine, setElo, analyze, showMove, applyCombatConfig, preAnalyze, setPlayStyle,
        classifyPlayedMove, setReviewHandler, ensureMaiaModel, maiaSuggest,
        sampleMaiaMove, toSan, MAIA_MODEL_URLS,
        HUMAN_PROFILES, activeProfile, profileBucket, predictMove,
        get maiaReady() { return maiaReady; }
    };
})();
