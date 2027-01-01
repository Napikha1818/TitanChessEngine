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
    function playerScoreOf(kind, whiteValue) {
        const playerWhite = (T.myTurnColor || (T.currentFen || '').split(' ')[1] || 'w') === 'w';
        return playerWhite ? whiteValue : -whiteValue;
    }

    // centipawns for the percentage-share softmax. Deliberately NOT
    // hard-clamped like a raw eval: mate scores convert to
    // 1600 - 25*plies-to-mate so mate-in-2 still outranks mate-in-5,
    // and cp is clamped at +-900 so a crush (-15.0) doesn't flatten
    // every candidate to an identical share (the old 33/33/33 bug).
    function candidateShareCp(cand) {
        const v = playerScoreOf(cand.kind, cand.value);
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
    function sacrificeInfo(move) {
        const none = { net: 0, offered: 0 };
        if (!T.lastPos || !move || move.length < 4) return none;
        const idxOf = sq => (7 - (parseInt(sq[1]) - 1)) * 8 + 'abcdefgh'.indexOf(sq[0]);
        const moving = T.lastPos[idxOf(move.substring(0, 2))];
        if (!moving) return none;
        const movedIsWhite = moving === moving.toUpperCase();
        const movedVal = PIECE_VALUES[moving.toUpperCase()] || 0;
        if (!movedVal || movedVal >= 100) return none;
        const attackers = attackersOf(idxOf(move.substring(2, 4)), !movedIsWhite);
        if (!attackers.length) return none;
        if (movedVal <= Math.min(...attackers)) return none;
        const captured = T.lastPos[idxOf(move.substring(2, 4))];
        return {
            net: movedVal - (captured ? (PIECE_VALUES[captured.toUpperCase()] || 0) : 0),
            offered: movedVal
        };
    }

    // eval gap between the best and second candidate (share-cp
    // units). a big gap means this was the only good move.
    function evalGapCp() {
        const c = T.candidates;
        if (!c || !c[0] || !c[1]) return 0;
        return candidateShareCp(c[0]) - candidateShareCp(c[1]);
    }

    // expected-points (win probability, 0..1) for a candidate's
    // score from the player's point of view — the same logistic
    // curve chess.com's Classification V2 uses to grade moves.
    function playerEP(kind, whiteValue) {
        const v = playerScoreOf(kind, whiteValue); // player POV: cp or mate-in-N
        if (kind === 'mate') {
            const n = Math.min(Math.abs(v), 25);
            return v > 0
                ? Math.max(0.9, 1 - 0.004 * n)
                : Math.min(0.09, Math.max(0.01, 0.004 * n));
        }
        const cp = Math.max(-1500, Math.min(1500, v));
        return 1 / (1 + Math.exp(-0.00368208 * cp));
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
    function buildDestBadge(move, lossEP) {
        const s = T.evalScore;
        if (!s) return null;
        const v = playerScoreOf(s.kind, s.value); // player POV: cp or mate-in
        const isMateFor = s.kind === 'mate' && v > 0;
        const text = s.kind === 'mate'
            ? (v > 0 ? 'M' + Math.abs(v) : '-M' + Math.abs(v))
            : ((v >= 0 ? '+' : '') + (v / 100).toFixed(1));
        const loss = (lossEP === null || lossEP === undefined) ? 0 : lossEP;
        const isBest = loss < 0.005;
        const epBest = playerEP(s.kind, s.value);
        const second = (T.candidates && T.candidates[1]) ? T.candidates[1] : null;
        const epSecond = second ? playerEP(second.kind, second.value) : null;
        const epGap = epSecond !== null ? epBest - epSecond : 0;
        const gap = evalGapCp();
        const sac = sacrificeInfo(move);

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

    // --- Maia-style human moves -------------------------------------
    // The real Maia neural network predicts the move a human at a
    // given rating would play. We approximate that natural feel
    // with what is already here: candidates come from a shallow
    // Stockfish search (see analyze()), then are re-ranked by
    // human priors — captures, developing minors, castling and
    // center pushes feel human; hanging a piece for nothing does
    // not. The ELO slider doubles as the human's rating: at low
    // ratings the priors dominate, at high ratings the engine's
    // own ranking takes over.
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

        // always store the result — monitor() will decide
        // whether to display it based on whose turn it is.
        const list = buildMoveList(move);
        T.pendingArrows = [...list];
        T.arrows = list;
        T.forceRedraw = true;
        D.draw(true);
        if (window.TitanWidget && window.TitanWidget.updateMoveDisplay) window.TitanWidget.updateMoveDisplay();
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
        initEngine, setElo, analyze, showMove, applyCombatConfig, preAnalyze, setPlayStyle
    };
})();
