// ============================================================
// Titan Chess (Android/web app) — play against Maia-2 human
// neural profiles. 0% Stockfish: the opponent's moves AND the
// live grading come from the neural human-move distribution.
// The same maia/ libraries power the browser extension.
// ============================================================
(function () {
    'use strict';
    const M = window.MaiaLib;
    const $ = id => document.getElementById(id);

    const PROFILES = {
        augushtera: { label: 'AUGUSHTERA V5', model: 'rapid', bucket: 10, sharp: 3, epsilon: 0, topN: 3 },
        aeterna:    { label: 'AETERNA V4',    model: 'blitz', bucket: 7,  sharp: 1.5, epsilon: 0.05, topN: 5 },
        masruri:    { label: 'MASRURI',       model: 'rapid', bucket: 4,  sharp: 0.7, epsilon: 0.12, topN: 6 },
        witty:      { label: 'WITTY ALIEN',   model: 'blitz', bucket: 2,  sharp: 0.5, epsilon: 0.3, topN: 8 }
    };
    // models ship bundled next to the shared maia/ folder — zero
    // download when the app is served with the repo. Remote mirrors
    // are only a fallback if the app is deployed standalone.
    const MODEL_URL = {
        rapid: '../maia/models/maia2-rapid.onnx',
        blitz: '../maia/models/maia2-blitz.onnx'
    };
    const MODEL_REMOTE_URL = {
        rapid: 'https://raw.githubusercontent.com/NabilK97/ChessApp/main/public/maia/maia2-rapid.onnx',
        blitz: 'https://dxg7.github.io/maia-chess-models/maia2_blitz.fp16.onnx'
    };
    const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
    const FILES = 'abcdefgh';

    const state = {
        fen: START_FEN,
        playerWhite: true,
        selected: null,
        legal: [],
        busy: false,
        over: false,
        profileId: localStorage.getItem('titan-profile') || 'augushtera',
        history: [],
        scores: [],
        worker: null,
        readyModels: {},
        loadingModels: {},
        moveIndex: null,
        lastEval: null,
        hint: null
    };
    if (!PROFILES[state.profileId]) state.profileId = 'augushtera';

    const sqIdx = nm => FILES.indexOf(nm[0]) + 8 * (parseInt(nm[1], 10) - 1);
    const sqName = sq => FILES[sq % 8] + (((sq / 8) | 0) + 1);
    const profile = () => PROFILES[state.profileId];

    // ---------- FEN helpers ----------
    function applyUciToFen(fen, uci) {
        const parts = fen.split(' ');
        const parsed = M.parseFen(fen);
        const board = parsed.board.slice();
        const from = sqIdx(uci.slice(0, 2)), to = sqIdx(uci.slice(2, 4));
        const piece = board[from];
        const type = piece.toUpperCase();
        const white = piece === type;
        const captured = board[to];
        const isEp = type === 'P' && !captured && (from % 8) !== (to % 8);
        board[to] = uci.length > 4 ? (white ? uci[4].toUpperCase() : uci[4]) : piece;
        board[from] = null;
        if (isEp) board[to + (white ? -8 : 8)] = null;
        if (type === 'K') {
            if (to === 6) { board[5] = board[7]; board[7] = null; }
            else if (to === 2) { board[3] = board[0]; board[0] = null; }
            else if (to === 62) { board[61] = board[63]; board[63] = null; }
            else if (to === 58) { board[59] = board[56]; board[56] = null; }
        }
        let rights = (parts[2] || '-').split('');
        const drop = ch => { rights = rights.filter(r => r !== ch); };
        if (type === 'K') { if (white) { drop('K'); drop('Q'); } else { drop('k'); drop('q'); } }
        if (from === 0) drop('Q'); if (from === 7) drop('K');
        if (from === 56) drop('q'); if (from === 63) drop('k');
        if (to === 0) drop('Q'); if (to === 7) drop('K');
        if (to === 56) drop('q'); if (to === 63) drop('k');
        const castling = rights.length ? rights.join('') : '-';
        const ep = (type === 'P' && Math.abs(to - from) === 16) ? sqName((from + to) / 2) : '-';
        const half = (type === 'P' || captured || isEp) ? 0 : (parseInt(parts[4], 10) || 0) + 1;
        const full = (parseInt(parts[5], 10) || 1) + (white ? 0 : 1);
        return fenFromBoard(board, !white) + ' ' + castling + ' ' + ep + ' ' + half + ' ' + full;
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
        return rows.join('/') + (whiteToMove ? ' w' : ' b');
    }

    function toSan(uci, fen) {
        const parsed = M.parseFen(fen);
        const board = parsed.board, whiteToMove = parsed.whiteToMove;
        const from = sqIdx(uci.slice(0, 2)), to = sqIdx(uci.slice(2, 4));
        const piece = board[from];
        if (!piece) return uci;
        const type = piece.toUpperCase();
        const isEp = type === 'P' && !board[to] && (from % 8) !== (to % 8);
        const capture = !!board[to] || isEp;
        let san;
        if (type === 'K' && Math.abs((to % 8) - (from % 8)) === 2) {
            san = (to % 8) > (from % 8) ? 'O-O' : 'O-O-O';
        } else if (type === 'P') {
            san = (capture ? FILES[from % 8] + 'x' : '') + uci.slice(2, 4) +
                (uci.length > 4 ? '=' + uci[4].toUpperCase() : '');
        } else {
            san = type;
            const others = M.legalMoves(fen).filter(m =>
                m.slice(2, 4) === uci.slice(2, 4) && m.slice(0, 2) !== uci.slice(0, 2) &&
                ((board[sqIdx(m.slice(0, 2))] || '').toUpperCase() === type));
            if (others.length) {
                if (!others.some(m => m[0] === uci[0])) san += uci[0];
                else if (!others.some(m => m[1] === uci[1])) san += uci[1];
                else san += uci.slice(0, 2);
            }
            if (capture) san += 'x';
            san += uci.slice(2, 4);
        }
        const afterFen = applyUciToFen(fen, uci);
        const after = M.parseFen(afterFen);
        const kingCh = whiteToMove ? 'k' : 'K';
        let ks = -1;
        for (let i = 0; i < 64; i++) if (after.board[i] === kingCh) { ks = i; break; }
        if (ks >= 0 && M.isAttacked(after.board, ks, whiteToMove)) {
            san += M.legalMoves(afterFen).length ? '+' : '#';
        }
        return san;
    }

    // ---------- neural model (same worker as the extension) ----------
    const pending = new Map();
    let seq = 0;

    function ensureWorker() {
        if (state.worker) return state.worker;
        const wk = new Worker('../maia/maia-worker.js');
        wk.onmessage = e => {
            const m = e.data;
            if (!m) return;
            if (m.type === 'progress') {
                const pct = Math.min(100, Math.round(100 * (m.loaded || 0) / (m.total || 1)));
                setModelStatus('Loading Maia-2 (bundled)… ' + pct + '%');
            } else if (m.type === 'ready') {
                for (const k of Object.keys(MODEL_URL)) {
                    if (MODEL_URL[k] === m.url || MODEL_REMOTE_URL[k] === m.url) state.readyModels[k] = true;
                }
                setModelStatus('Maia-2 ready · ' + profile().label + ' brain active (0% Stockfish)');
                $('downloadBtn').disabled = true;
                $('downloadBtn').textContent = 'MAIA-2 READY';
                maybeOpponentMove(true);
            } else if (m.type === 'error' && m.url) {
                // bundled model not reachable in this deployment -> remote mirror, once
                const key = Object.keys(MODEL_URL).find(k => MODEL_URL[k] === m.url);
                if (key) {
                    state._remoteTried = state._remoteTried || {};
                    if (!state._remoteTried[key]) {
                        state._remoteTried[key] = true;
                        setModelStatus('Built-in model not found here — downloading mirror (42 MB, once)…');
                        $('downloadBtn').textContent = 'DOWNLOADING…';
                        ensureWorker().postMessage({ type: 'load', url: MODEL_REMOTE_URL[key] });
                    } else {
                        state.loadingModels[key] = false;
                        setModelStatus('Model load failed — check connection and tap LOAD again.');
                    }
                }
            } else if (m.type === 'result' || (m.type === 'error' && m.id !== undefined)) {
                const p = pending.get(m.id);
                if (p) { pending.delete(m.id); p(m); }
            }
        };
        wk.onerror = () => setModelStatus('Model worker error — demo bot stays active.');
        state.worker = wk;
        return wk;
    }

    function ensureMoveIndex() {
        if (state.moveIndex) return Promise.resolve(state.moveIndex);
        return fetch('../maia/moves.json')
            .then(r => r.json())
            .then(list => {
                state.moveIndex = new Map(list.map((m, i) => [m, i]));
                return state.moveIndex;
            });
    }

    function loadModel(key) {
        if (state.readyModels[key] || state.loadingModels[key]) return;
        state.loadingModels[key] = true;
        setModelStatus('Loading bundled ' + (key === 'rapid' ? 'rapid' : 'blitz') + ' model from device storage…');
        const wk = ensureWorker();
        wk.postMessage({ type: 'load', url: MODEL_URL[key] });
    }

    function suggest(fen, lastUci) {
        const p = profile();
        if (!state.readyModels[p.model]) return Promise.resolve(null);
        return ensureMoveIndex().then(moveIndex => {
            const enc = M.encode(fen, lastUci || '');
            const legal = M.legalMoves(fen);
            const id = ++seq;
            return new Promise(resolve => {
                pending.set(id, out => {
                    if (!out || out.type !== 'result') return resolve(null);
                    const moves = M.decodeTop(out.logits, legal, enc.mirrored, moveIndex, 12);
                    resolve({ moves, value: out.value, mirrored: enc.mirrored });
                });
                setTimeout(() => { if (pending.delete(id)) resolve(null); }, 20000);
                ensureWorker().postMessage({
                    type: 'infer', id, board: enc.planes, modelUrl: MODEL_URL[p.model],
                    eloSelf: p.bucket, eloOppo: p.bucket
                });
            });
        });
    }

    function sampleMove(moves) {
        const p = profile();
        if (!moves || !moves.length) return null;
        if (p.sharp >= 3) return moves[0];
        if (p.epsilon && Math.random() < p.epsilon) {
            const pool = moves.slice(0, Math.min(10, moves.length));
            return pool[(Math.random() * pool.length) | 0];
        }
        const top = moves.slice(0, p.topN);
        const weights = top.map(m => Math.pow(Math.max(0.0001, m.p), p.sharp));
        const sum = weights.reduce((a, b) => a + b, 0) || 1;
        let r = Math.random() * sum;
        for (let i = 0; i < top.length; i++) {
            r -= weights[i];
            if (r <= 0) return top[i];
        }
        return top[0];
    }

    // fallback demo bot (only until the model is downloaded):
    // captures first, then random legal — clearly labelled in UI
    function demoBotMove(fen) {
        const legal = M.legalMoves(fen);
        if (!legal.length) return null;
        const { board } = M.parseFen(fen);
        const captures = legal.filter(u => board[sqIdx(u.slice(2, 4))]);
        const pool = captures.length && Math.random() < 0.7 ? captures : legal;
        return { uci: pool[(Math.random() * pool.length) | 0], p: 0 };
    }

    // ---------- grading ----------
    function gradePlayed(dist, uci) {
        // rank + probability of the played move inside the human distribution
        if (!dist || !dist.length) return { tier: 'good', icon: '✓', score: null };
        const played4 = uci.substring(0, 4);
        const rank = dist.findIndex(m => m.uci.substring(0, 4) === played4);
        const p = rank >= 0 ? dist[rank].p : 0;
        let tier, icon;
        if (rank === 0) { tier = 'best'; icon = '★'; }
        else if (rank >= 0 && rank <= 2) { tier = 'excellent'; icon = '✓'; }
        else if (p >= 0.12) { tier = 'good'; icon = '✓'; }
        else if (p >= 0.04) { tier = 'inaccuracy'; icon = '?!'; }
        else if (p >= 0.012) { tier = 'mistake'; icon = '?'; }
        else { tier = 'blunder'; icon = '??'; }
        const score = rank < 0 ? 5 : Math.max(5, Math.min(100, Math.round(100 * Math.pow(Math.max(p, 0.001), 0.32))));
        return { tier, icon, score };
    }

    // ---------- rendering ----------
    const boardEl = $('board');
    function renderBoard() {
        const { board, whiteToMove } = M.parseFen(state.fen);
        boardEl.textContent = '';
        const ranks = state.playerWhite ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
        const files = state.playerWhite ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
        const last = state.history[state.history.length - 1];
        const targets = state.selected
            ? state.legal.filter(u => u.slice(0, 2) === state.selected)
            : [];
        for (const r of ranks) {
            for (const f of files) {
                const sq = f + 8 * r;
                const cell = document.createElement('div');
                const isLight = (f + r) % 2 === 1;
                cell.className = 'sq ' + (isLight ? 'light' : 'dark');
                cell.dataset.sq = sqName(sq);
                if (state.selected === sqName(sq)) cell.classList.add('sel');
                const tgt = targets.find(u => u.slice(2, 4) === sqName(sq));
                if (tgt) cell.classList.add(board[sq] ? 'capture' : 'target');
                if (last && (sqName(sq) === last.uci.slice(0, 2) || sqName(sq) === last.uci.slice(2, 4))) {
                    cell.classList.add('lastmove');
                }
                if (state.hint) {
                    if (sqName(sq) === state.hint.slice(0, 2)) cell.classList.add('hint-from');
                    if (sqName(sq) === state.hint.slice(2, 4)) cell.classList.add('hint-to');
                }
                const pc = board[sq];
                if (pc) {
                    const span = document.createElement('span');
                    const whitePc = pc === pc.toUpperCase();
                    span.className = 'pc ' + (whitePc ? 'w' : 'b');
                    span.textContent = GLYPH[pc.toLowerCase()];
                    cell.appendChild(span);
                }
                if (f === files[0]) {
                    const c = document.createElement('span');
                    c.className = 'coord-r';
                    c.textContent = String(r + 1);
                    cell.appendChild(c);
                }
                if (r === ranks[7]) {
                    const c = document.createElement('span');
                    c.className = 'coord-f';
                    c.textContent = FILES[f];
                    cell.appendChild(c);
                }
                cell.addEventListener('click', () => onSquare(sqName(sq)));
                boardEl.appendChild(cell);
            }
        }
        updateEval();
        $('playerName').textContent = 'YOU · ' + profile().label;
        $('opponentName').textContent = (state.readyModels[profile().model] ? profile().label : 'DEMO BOT (model offline)');
    }

    function updateEval() {
        const fill = $('evalFill');
        if (state.lastEval === null || state.lastEval === undefined) {
            $('evalText').textContent = 'eval —';
            fill.style.height = '50%';
            return;
        }
        let whiteWin = (state.lastEval + 1) / 2; // model value is side-to-move POV
        const turnWhite = state.fen.split(' ')[1] === 'w';
        if (!turnWhite) whiteWin = 1 - whiteWin;
        const pct = Math.round(Math.max(0, Math.min(1, whiteWin)) * 100);
        fill.style.height = pct + '%';
        $('evalText').textContent = 'White ' + pct + '%';
    }

    function addMoveRow(entry) {
        const list = $('moveList');
        const empty = list.querySelector('.move-empty');
        if (empty) empty.remove();
        const row = document.createElement('div');
        row.className = 'move-row' + (entry.mine ? '' : ' opp');
        const num = document.createElement('span');
        num.className = 'move-num';
        num.textContent = entry.num + (entry.moverWhite ? '.' : '…');
        const san = document.createElement('span');
        san.className = 'move-san';
        san.textContent = entry.san;
        const sc = document.createElement('span');
        sc.className = 'move-score-val';
        sc.textContent = entry.score !== null && entry.score !== undefined ? entry.score : '';
        const badge = document.createElement('span');
        badge.className = 'move-badge bd-' + entry.tier;
        badge.textContent = entry.icon;
        row.appendChild(num); row.appendChild(san); row.appendChild(sc); row.appendChild(badge);
        list.appendChild(row);
        list.scrollTop = list.scrollHeight;
        if (entry.mine) {
            state.scores.push(entry.score);
            const mine = state.scores.filter(s => typeof s === 'number');
            if (mine.length) {
                const avg = Math.round(mine.reduce((a, b) => a + b, 0) / mine.length);
                $('moveScore').textContent = 'SCORE ' + avg + '%';
            }
            const lg = $('lastGrade');
            lg.textContent = entry.san + ' ' + entry.icon;
        }
    }

    function setModelStatus(text) { $('modelStatus').textContent = text; }

    // ---------- gameplay ----------
    function refreshLegal() {
        state.legal = M.legalMoves(state.fen);
        if (!state.legal.length) {
            state.over = true;
            const parsed = M.parseFen(state.fen);
            const turnWhite = parsed.whiteToMove;
            let ks = -1;
            const kingCh = turnWhite ? 'K' : 'k';
            for (let i = 0; i < 64; i++) if (parsed.board[i] === kingCh) { ks = i; break; }
            const inCheck = ks >= 0 && M.isAttacked(parsed.board, ks, !turnWhite);
            const mine = turnWhite === state.playerWhite;
            const banner = $('endBanner');
            banner.hidden = false;
            banner.textContent = inCheck
                ? (mine ? 'CHECKMATE — MODEL WINS' : 'CHECKMATE — YOU WIN!')
                : 'STALEMATE — DRAW';
        }
    }

    function doMove(uci, distForGrade) {
        const fenBefore = state.fen;
        const moverWhite = fenBefore.split(' ')[1] === 'w';
        const san = toSan(uci, fenBefore);
        const grade = gradePlayed(distForGrade, uci);
        state.fen = applyUciToFen(fenBefore, uci);
        state.history.push({ uci, san });
        state.selected = null;
        state.hint = null;
        addMoveRow({
            num: parseInt(fenBefore.split(' ')[5], 10) || 1,
            san, tier: grade.tier, icon: grade.icon, score: grade.score,
            moverWhite, mine: moverWhite === state.playerWhite
        });
        refreshLegal();
        renderBoard();
    }

    function maybeOpponentMove(justLoaded) {
        const turnWhite = state.fen.split(' ')[1] === 'w';
        if (state.over || turnWhite === state.playerWhite) return;
        if (state.busy) return;
        state.busy = true;
        const fenAtCall = state.fen;
        const lastUci = state.history.length ? state.history[state.history.length - 1].uci : '';
        const act = res => {
            if (state.fen !== fenAtCall) { state.busy = false; return; }
            let move = null;
            if (res && res.moves && res.moves.length) {
                state.lastEval = res.value;
                move = sampleMove(res.moves);
                // pre-grade opponent move by its own distribution (dimmed row)
                state.busy = false;
                if (move) doMove(move.uci, res.moves);
                return;
            }
            state.busy = false;
            const demo = demoBotMove(fenAtCall);
            if (demo) doMove(demo.uci, null);
        };
        if (state.readyModels[profile().model]) {
            suggest(fenAtCall, lastUci).then(act);
        } else {
            setTimeout(() => act(null), justLoaded ? 50 : 550);
        }
    }

    function onSquare(sq) {
        if (state.over || state.busy) return;
        const turnWhite = state.fen.split(' ')[1] === 'w';
        if (turnWhite !== state.playerWhite) return;
        const { board } = M.parseFen(state.fen);
        if (state.selected) {
            const cand = state.legal.filter(u =>
                u.slice(0, 2) === state.selected && u.slice(2, 4) === sq);
            if (cand.length) {
                let uci = cand[0];
                if (cand.length > 1) {
                    const promo = cand.find(u => u[4] === 'q');
                    if (promo) uci = promo;
                }
                const fenBefore = state.fen;
                const lastUci = state.history.length ? state.history[state.history.length - 1].uci : '';
                state.busy = true;
                suggest(fenBefore, lastUci).then(res => {
                    state.busy = false;
                    if (res) state.lastEval = res.value;
                    doMove(uci, res ? res.moves : null);
                    maybeOpponentMove(false);
                });
                return;
            }
        }
        const pc = board[sqIdx(sq)];
        const mine = pc && ((pc === pc.toUpperCase()) === state.playerWhite);
        state.selected = mine ? sq : null;
        state.hint = null;
        renderBoard();
    }

    // ---------- controls ----------
    $('profileSel').value = state.profileId;
    $('profileSel').addEventListener('change', e => {
        state.profileId = e.target.value;
        localStorage.setItem('titan-profile', state.profileId);
        state.lastEval = null;
        renderBoard();
        if (state.readyModels[profile().model]) {
            setModelStatus('Maia-2 ready · ' + profile().label + ' brain active (0% Stockfish)');
            $('downloadBtn').disabled = true;
            $('downloadBtn').textContent = 'MAIA-2 READY';
        } else {
            $('downloadBtn').disabled = false;
            $('downloadBtn').textContent = 'LOAD MAIA-2 · BUILT-IN';
            setModelStatus(profile().label + ' uses the bundled ' + profile().model + ' model — tap LOAD MAIA-2.');
        }
        maybeOpponentMove(true);
    });

    $('downloadBtn').addEventListener('click', () => {
        loadModel(profile().model);
    });

    $('newBtn').addEventListener('click', () => {
        state.fen = START_FEN;
        state.history = [];
        state.scores = [];
        state.over = false;
        state.selected = null;
        state.hint = null;
        state.lastEval = null;
        const list = $('moveList');
        list.replaceChildren();
        const empty = document.createElement('div');
        empty.className = 'move-empty';
        empty.textContent = 'Play a move — the model grades its human-likeness instantly.';
        list.appendChild(empty);
        $('moveScore').textContent = 'SCORE —';
        $('lastGrade').textContent = '';
        $('endBanner').hidden = true;
        refreshLegal();
        renderBoard();
        maybeOpponentMove(true);
    });

    $('flipBtn').addEventListener('click', () => {
        state.playerWhite = !state.playerWhite;
        state.selected = null;
        renderBoard();
        maybeOpponentMove(true);
    });

    $('streamBtn').addEventListener('click', () => {
        document.body.classList.toggle('streaming');
    });

    $('hintBtn').addEventListener('click', () => {
        if (state.over || state.busy) return;
        const turnWhite = state.fen.split(' ')[1] === 'w';
        if (turnWhite !== state.playerWhite) return;
        const lastUci = state.history.length ? state.history[state.history.length - 1].uci : '';
        suggest(state.fen, lastUci).then(res => {
            if (res && res.moves && res.moves.length) {
                state.hint = res.moves[0].uci.substring(0, 4);
                state.lastEval = res.value;
                renderBoard();
            } else {
                setModelStatus('Hint needs the neural model — tap LOAD MAIA-2 first.');
            }
        });
    });

    // boot: model downloads only on explicit tap (mobile data courtesy);
    // until then the labeled demo bot keeps the board playable
    refreshLegal();
    renderBoard();
    maybeOpponentMove(true);
})();
