// ============================================================
// titan-chess :: board detection & FEN parser (multi-site)
// ============================================================
//
// site adapters, dispatched automatically by what's in the DOM:
//   1. chess.com  — pieces like .piece.wk.square-51
//   2. lichess    — chessground board (.cg-board-wrap, .piece
//                   with white/black + pawn/king/... + square)
//   3. generic    — chessground forks & chessboard.js style
//                   boards (pieces with data-square / square
//                   classes, or positioned by transform/left/top)
//
// shared public API (used by every other module):
//   findBoard(), getPlayerColor(), getBoardRect(), getFen(), sq2px
//
// drawing.js doesn't care which site we're on: it injects an
// overlay that fills the board element and uses percentage
// coordinates, which works the same everywhere.
//
// === ADDING A NEW SITE ===
// 1. add its domain to manifest.json content_scripts matches
// 2. make findBoard() recognize its board element
// 3. if pieces don't match adapters 2/3, add a parseXxxPieces()
//    that fills the same `pos` array (64 entries, a8 first) and
//    returns a piece count — buildFen() does the rest, including
//    castling-rights tracking.
//
// if a site changes its DOM structure (they all do sometimes),
// you'll probably need to update findBoard() or the parsers.
// ============================================================

(function () {
    const T = window.TitanState;

    // ---------------- board lookup ----------------

    function bestSized(list, predicate) {
        let best = null, maxSize = 0;
        list.forEach(b => {
            const r = b.getBoundingClientRect();
            const size = r.width * r.height;
            if (size > maxSize && r.width > 100 && r.height > 100 && (!predicate || predicate(b))) {
                maxSize = size; best = b;
            }
        });
        return best;
    }

    function findBoard() {
        if (T.boardElement && document.contains(T.boardElement)) return T.boardElement;

        // chess.com preferred: custom elements (most live games)
        let best = bestSized(document.querySelectorAll('chess-board, wc-chess-board'));
        if (best) return T.boardElement = best;

        // lichess / chessground: the wrap is the square board box,
        // pieces live in the inner <cg-board> TAG element (it has no
        // cg-board *class*). prefer the wrap — drawing.js hosts its
        // overlay there, since chessground owns <cg-board>'s children.
        best = bestSized(document.querySelectorAll('.cg-board-wrap'));
        if (best) return T.boardElement = best;
        best = bestSized(document.querySelectorAll('cg-board, .cg-board'));
        if (best) return T.boardElement = best;

        // generic fallback: .board variants (analysis pages, clones)
        best = bestSized(document.querySelectorAll('#board-layout-chessboard, .board, #board'));
        return T.boardElement = best;
    }

    function isLichessBoard(board) {
        return board.tagName === 'CG-BOARD' ||
            !!board.querySelector('cg-board, .cg-board') ||
            board.classList.contains('cg-board-wrap') ||
            board.classList.contains('cg-board') ||
            !!board.closest('.cg-wrap');
    }

    // lichess orientation probes, most explicit first:
    // lichess puts orientation-white / orientation-black (or a
    // data-orientation attribute) on the .cg-wrap ANCESTOR of the
    // <cg-board> element — so walk up from the board before giving
    // up and scraping the coordinate strips (top runs a->h for
    // white POV, h->a for black; left runs 8->1 / 1->8).
    function lichessOrientation(board) {
        const scopes = [];
        let el = board;
        for (let i = 0; el && i < 5; i++) { scopes.push(el); el = el.parentElement; }
        const wrap = board.closest ? board.closest('.cg-wrap') : null;
        if (wrap && !scopes.includes(wrap)) scopes.push(wrap);
        for (const c of scopes) {
            const o = (((c.dataset && c.dataset.orientation) || (c.getAttribute && c.getAttribute('data-orientation'))) || '').toLowerCase();
            if (o === 'white' || o === 'w') return 'w';
            if (o === 'black' || o === 'b') return 'b';
            if (c.classList && (c.classList.contains('flipped') || c.classList.contains('orientation-black'))) return 'b';
            if (c.classList && c.classList.contains('orientation-white')) return 'w';
        }
        const coordScopes = [board, board.parentElement, wrap].filter(Boolean);
        for (const scope of coordScopes) {
            if (!scope.querySelectorAll) continue;
            const nodes = scope.querySelectorAll('.coordinates .top, .coordinates .left, coords, [class*="coord"]');
            for (const n of nodes) {
                const txt = n.textContent || '';
                const letters = txt.replace(/[^a-h]/g, '');
                if (letters === 'abcdefgh') return 'w';
                if (letters === 'hgfedcba') return 'b';
                const digits = txt.replace(/[^1-8]/g, '');
                if (digits === '87654321') return 'w';
                if (digits === '12345678') return 'b';
            }
        }
        const docWrap = document.querySelector('.cg-wrap.orientation-black, .cg-wrap.orientation-white');
        if (docWrap) return docWrap.classList.contains('orientation-black') ? 'b' : 'w';
        return null;
    }

    // figure out if we're playing white or black.
    function getPlayerColor() {
        const board = findBoard();
        if (!board) return T.playerColor || 'w';

        // lichess / chessground boards
        if (isLichessBoard(board)) {
            const o = lichessOrientation(board);
            if (o) return T.playerColor = o;
            return T.playerColor || 'w';
        }

        // chess.com: 'flipped' class, then coordinate labels
        // ('1' at the bottom = white). proven across their variants.
        if (board.classList.contains('flipped')) return T.playerColor = 'b';

        const coords = board.querySelectorAll('.coordinate, .coords, [class*="coordinate"]');
        for (let c of coords) {
            if (c.textContent.trim() === '1') {
                const rect = c.getBoundingClientRect(), boardRect = board.getBoundingClientRect();
                return T.playerColor = (rect.bottom > boardRect.top + 0.75 * boardRect.height) ? 'w' : 'b';
            }
        }
        for (let c of coords) {
            if (c.textContent.trim() === '8') {
                const rect = c.getBoundingClientRect(), boardRect = board.getBoundingClientRect();
                return T.playerColor = (rect.bottom > boardRect.top + 0.75 * boardRect.height) ? 'b' : 'w';
            }
        }

        // generic: explicit orientation attributes
        const scope = board.closest('[data-orientation]') || board;
        const o = ((scope.dataset && scope.dataset.orientation) || '').toLowerCase();
        if (o.startsWith('w')) return T.playerColor = 'w';
        if (o.startsWith('b')) return T.playerColor = 'b';

        return T.playerColor || 'w';
    }

    // cached bounding rect — used by the monitor loop.
    function getBoardRect(force) {
        const board = findBoard();
        if (!board) return T.boardCache = null;
        if (!force && T.boardCache && T.boardCache.board === board) return T.boardCache.rect;
        const r = board.getBoundingClientRect();
        const rect = { x: r.left, y: r.top, width: r.width, height: r.height, orientation: getPlayerColor() === 'w' ? 'white' : 'black' };
        return (T.boardCache = { board, rect }).rect;
    }

    // ---------------- shared FEN building ----------------
    // `pos` is always 64 entries, a8 first (index 0) to h1 (63),
    // FEN piece letters ('P' white pawn ... 'k' black king).

    function buildPlacement(pos) {
        let fen = '';
        for (let r = 0; r < 8; r++) {
            let empty = 0;
            for (let f = 0; f < 8; f++) {
                if (pos[r * 8 + f]) { if (empty) { fen += empty; empty = 0; } fen += pos[r * 8 + f]; } else empty++;
            }
            if (empty) fen += empty;
            if (r < 7) fen += '/';
        }
        return fen;
    }

    function buildFen(pos, turn) {
        const placement = buildPlacement(pos);

        // castling rights: once a king/rook leaves its starting
        // square it's gone for good (flags reset on new game in
        // content.js). same logic on every site.
        if (pos[60] !== 'K') T.castleWhiteKingMoved = true;
        if (pos[4] !== 'k') T.castleBlackKingMoved = true;
        if (pos[56] !== 'R') T.castleWhiteRookAMoved = true;
        if (pos[63] !== 'R') T.castleWhiteRookHMoved = true;
        if (pos[0] !== 'r') T.castleBlackRookAMoved = true;
        if (pos[7] !== 'r') T.castleBlackRookHMoved = true;

        let castling = '';
        if (pos[60] === 'K' && pos[63] === 'R' && !T.castleWhiteKingMoved && !T.castleWhiteRookHMoved) castling += 'K';
        if (pos[60] === 'K' && pos[56] === 'R' && !T.castleWhiteKingMoved && !T.castleWhiteRookAMoved) castling += 'Q';
        if (pos[4] === 'k' && pos[7] === 'r' && !T.castleBlackKingMoved && !T.castleBlackRookHMoved) castling += 'k';
        if (pos[4] === 'k' && pos[0] === 'r' && !T.castleBlackRookAMoved && !T.castleBlackRookHMoved) castling += 'q';
        if (!castling) castling = '-';

        return `${placement} ${turn} ${castling} - 0 1`;
    }

    // ---------------- chess.com adapter ----------------

    // pieces look like .piece.wk.square-51 (white king on e1);
    // square-XY encodes file X, rank Y, both 1-indexed.
    function parseChessComPieces(board, pos) {
        let count = 0;
        board.querySelectorAll('.piece').forEach(p => {
            if (p.closest('.titan-overlay')) return;
            const cls = Array.from(p.classList);
            let color = cls.some(c => c.startsWith('w') && c.length === 2) ? 'w' : 'b';
            if (cls.includes('white')) color = 'w';
            if (cls.includes('black')) color = 'b';

            let type = 'p';
            if (cls.some(c => c.includes('knight') || c.includes('bn') || c.includes('wn'))) type = 'n';
            else if (cls.some(c => c.includes('bishop') || c.includes('bb') || c.includes('wb'))) type = 'b';
            else if (cls.some(c => c.includes('rook') || c.includes('br') || c.includes('wr'))) type = 'r';
            else if (cls.some(c => c.includes('queen') || c.includes('bq') || c.includes('wq'))) type = 'q';
            else if (cls.some(c => c.includes('king') || c.includes('bk') || c.includes('wk'))) type = 'k';

            const sq = cls.find(c => c.match(/square-\d+/));
            if (sq) {
                const m = sq.match(/\d+/);
                if (m && m[0].length >= 2) {
                    const file = parseInt(m[0][0]) - 1, rank = 8 - parseInt(m[0][1]);
                    const idx = rank * 8 + file;
                    if (idx >= 0 && idx < 64) { pos[idx] = color === 'w' ? type.toUpperCase() : type; count++; }
                }
            }
        });
        return count;
    }

    // side to move from the last-move highlight squares:
    // a white piece on a highlighted square = white just moved.
    function chessComTurn(pos, placement) {
        let turn = 'w';
        if (placement !== 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR') {
            const hl = document.querySelectorAll('.highlight');
            let hasHL = false, isWhite = false;
            hl.forEach(h => {
                const sq = Array.from(h.classList).find(c => c.match(/square-\d+/));
                if (sq) {
                    const m = sq.match(/\d+/);
                    if (m && m[0].length >= 2) {
                        const file = parseInt(m[0][0]) - 1, rank = 8 - parseInt(m[0][1]);
                        const pc = pos[rank * 8 + file];
                        if (pc) { hasHL = true; if (pc === pc.toUpperCase()) isWhite = true; }
                    }
                }
            });
            if (hasHL) turn = isWhite ? 'b' : 'w';
        }
        return turn;
    }

    // ---------------- generic (lichess + forks) adapter ----------------

    function normType(s) {
        const map = { pawn: 'p', knight: 'n', bishop: 'b', rook: 'r', queen: 'q', king: 'k', p: 'p', n: 'n', b: 'b', r: 'r', q: 'q', k: 'k' };
        return map[String(s || '').toLowerCase()] || null;
    }

    // piece letter for an element, from whatever convention the
    // site uses: classes (white pawn / wk / wp), data attributes
    // (data-color, data-role, data-piece="wP"), img file classes.
    function readPiece(el) {
        const cls = el.classList ? Array.from(el.classList) : [];
        const ds = el.dataset || {};
        let color = null, type = null;

        if (ds.piece && /^[wb][pnbrqk]$/i.test(ds.piece.trim())) {
            color = ds.piece.trim()[0].toLowerCase();
            type = normType(ds.piece.trim()[1]);
        }
        type = type || normType(ds.role) || normType(ds.type) || normType(ds.pieceType);
        if (!color && ds.color) {
            const dc = String(ds.color).toLowerCase();
            if (dc.startsWith('w')) color = 'w'; else if (dc.startsWith('b')) color = 'b';
        }
        if (!color && cls.includes('white')) color = 'w';
        if (!color && cls.includes('black')) color = 'b';
        if (!type) {
            for (const c of cls) {
                if (c.length > 2) { const t = normType(c); if (t) { type = t; break; } }
            }
        }
        if (!color || !type) {
            for (const tok of cls) {
                const t = tok.toLowerCase();
                if (/^[wb][pnbrqk]$/.test(t)) { color = t[0]; type = t[1]; break; }
                if (t === 'w' || t === 'white') color = 'w';
                else if (t === 'b' || t === 'black') color = 'b';
            }
        }
        if (!color || !type) return null;
        return color === 'w' ? type.toUpperCase() : type;
    }

    // board-relative (col,row from top-left) -> pos index, using
    // the board orientation to map back to algebraic squares.
    function idxFromBoardXY(col, row, orientation) {
        col = Math.max(0, Math.min(7, col));
        row = Math.max(0, Math.min(7, row));
        let file, rankIdx; // rankIdx 0 = rank 1
        if (orientation === 'b') { file = 7 - col; rankIdx = row; }
        else { file = col; rankIdx = 7 - row; }
        return (7 - rankIdx) * 8 + file;
    }

    // screen offset (px or %) an element is translated to, from
    // its inline style or, failing that, its computed matrix.
    // real chessground sets style="transform: translate(98.6px, 493.3px)".
    function translateXY(el) {
        const whole = (el.getAttribute && el.getAttribute('style')) || (el.style && el.style.transform) || '';
        const tm = whole.match(/translate\(\s*(-?[\d.]+)(%|px)?\s*(?:,\s*(-?[\d.]+)(%|px)?)?\s*\)/);
        if (tm) return { x: parseFloat(tm[1]), y: tm[3] !== undefined ? parseFloat(tm[3]) : 0, ux: tm[2] || 'px', uy: tm[4] || tm[2] || 'px' };
        const txm = whole.match(/translateX\(\s*(-?[\d.]+)(%|px)?\s*\)/);
        const tym = whole.match(/translateY\(\s*(-?[\d.]+)(%|px)?\s*\)/);
        if (txm || tym) return { x: txm ? parseFloat(txm[1]) : 0, y: tym ? parseFloat(tym[1]) : 0, ux: txm ? (txm[2] || 'px') : 'px', uy: tym ? (tym[2] || 'px') : 'px' };
        try {
            const cs = window.getComputedStyle(el).transform || '';
            const mm = cs.match(/matrix\(([^)]+)\)/);
            if (mm) {
                const parts = mm[1].split(',').map(v => parseFloat(v));
                if (parts.length >= 6 && isFinite(parts[4]) && isFinite(parts[5])) {
                    return { x: parts[4], y: parts[5], ux: 'px', uy: 'px' };
                }
            }
        } catch (e) { /* non-browser envs — ignore */ }
        return null;
    }

    // board-relative (col,row from top-left) for an element, or null:
    // transform (px/%), left/top %, then the element's rendered rect.
    function boardXYForEl(el, sqRect) {
        const unitX = sqRect && sqRect.width > 0 ? sqRect.width / 8 : 0;
        const unitY = sqRect && sqRect.height > 0 ? sqRect.height / 8 : 0;
        const tr = translateXY(el);
        if (tr) {
            const col = tr.ux === '%' ? Math.round(tr.x / 100) : (unitX ? Math.round(tr.x / unitX) : null);
            const row = tr.uy === '%' ? Math.round(tr.y / 100) : (unitY ? Math.round(tr.y / unitY) : null);
            if (col !== null && row !== null) return { col, row };
        }
        const left = el.style && el.style.left, top = el.style && el.style.top;
        if (left && top && left.includes('%') && top.includes('%')) {
            return { col: Math.round(parseFloat(left) / 12.5), row: Math.round(parseFloat(top) / 12.5) };
        }
        if (sqRect && sqRect.width > 0 && el.getBoundingClientRect) {
            const r = el.getBoundingClientRect();
            if (r.width > 0) {
                const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                const col = Math.floor((cx - sqRect.left) / (sqRect.width / 8));
                const row = Math.floor((cy - sqRect.top) / (sqRect.height / 8));
                if (col >= 0 && col < 8 && row >= 0 && row < 8) return { col, row };
            }
        }
        return null;
    }

    // which square is this piece element on? tries, in order:
    // data-square, an algebraic class token (e2), then positioning
    // (transform / left-top / rendered rect) via boardXYForEl.
    function squareIndexForEl(el, sqRect, orientation) {
        const ds = el.dataset || {};
        if (ds.square && /^[a-h][1-8]$/.test(ds.square)) {
            const f = 'abcdefgh'.indexOf(ds.square[0]), r = parseInt(ds.square[1]) - 1;
            return (7 - r) * 8 + f;
        }
        if (el.classList) {
            for (const c of el.classList) {
                if (/^[a-h][1-8]$/.test(c)) {
                    const f = 'abcdefgh'.indexOf(c[0]), r = parseInt(c[1]) - 1;
                    return (7 - r) * 8 + f;
                }
            }
        }
        const xy = boardXYForEl(el, sqRect);
        return xy ? idxFromBoardXY(xy.col, xy.row, orientation) : null;
    }

    function parseGenericPieces(board, pos) {
        const orientation = getPlayerColor();
        const inner = board.querySelector('cg-board, .cg-board');
        const sqRect = (inner || board).getBoundingClientRect();
        let count = 0;

        const consider = (el) => {
            if (el.closest && el.closest('.titan-overlay')) return;
            // chessground drag clones and fading ghosts sit at the
            // cursor, not on their square — never read them
            if (el.classList && (el.classList.contains('dragging') || el.classList.contains('ghost'))) return;
            // skip containers that merely wrap real piece elements
            if (!el.classList.contains('piece') && el.tagName !== 'PIECE' &&
                el.querySelector && el.querySelector('piece, .piece')) return;
            const pc = readPiece(el);
            if (!pc) return;
            const idx = squareIndexForEl(el, sqRect, orientation);
            if (idx === null || idx < 0 || idx > 63) return;
            pos[idx] = pc;
            count++;
        };

        // IMPORTANT (real lichess/chessground DOM): pieces are
        // <piece class="white pawn"> TAG elements — there is no
        // "piece" *class* on them. selecting only '.piece' reads
        // zero pieces on lichess, getFen() returns null forever and
        // the engine never runs. always include the tag selector.
        board.querySelectorAll('piece, .piece, [data-square], [data-piece]').forEach(consider);
        if (count === 0) {
            // chessboard.js images carry classes like "piece-4177 white king"
            board.querySelectorAll('img').forEach(img => {
                const c = typeof img.className === 'string' ? img.className : '';
                if (c.includes('piece')) consider(img);
            });
        }
        return count;
    }

    // --- side-to-move for lichess/generic boards ---
    // probes, most explicit first:
    //   1. FEN textbox (analysis pages)
    //   2. chessground last-move squares (<square class="last-move">):
    //      the piece standing on a highlighted square just moved, so
    //      the turn flips — captures included (the old poll-to-poll
    //      tracker missed captures, which land on occupied squares)
    //   3. FENs embedded in the page JSON (lichess embeds the whole
    //      game/analysis tree): matched by exact placement
    //   4. the running clock (.rclock.active on live game pages)
    // fallback: diff of successive scans — pieces that newly stand
    // on changed squares all belong to the side that just moved.
    let lastGoodFen = null; // last successfully scanned FEN (drag freeze)
    let prevPosKey = null;
    let prevPosArrRef = new Array(64).fill(null);
    let trackedTurn = 'w';

    function probeFenTurn() {
        const inputs = document.querySelectorAll(
            'input[data-testid="fen"], input[name="fen"], .fen-input input, [class*="fen"] input');
        for (const inp of inputs) {
            const m = (inp.value || '').trim().match(/^([rnbqp1-8\/RNBQKP]+)\s+([wb])\s/);
            if (m) return m[2];
        }
        return null;
    }

    function probeLastMoveTurn(pos) {
        try {
            const board = findBoard();
            if (!board) return null;
            const inner = board.querySelector('cg-board, .cg-board') || board;
            const sqRect = inner.getBoundingClientRect();
            const orientation = getPlayerColor();
            let mover = null;
            inner.querySelectorAll('square.last-move, .last-move').forEach(sqEl => {
                const xy = boardXYForEl(sqEl, sqRect);
                if (!xy) return;
                const pc = pos[idxFromBoardXY(xy.col, xy.row, orientation)];
                if (pc) mover = pc === pc.toUpperCase() ? 'w' : 'b';
            });
            return mover ? (mover === 'w' ? 'b' : 'w') : null;
        } catch (e) { return null; }
    }

    function validPlacement(pl) {
        const ranks = pl.split('/');
        if (ranks.length !== 8) return false;
        return ranks.every(r => {
            let n = 0;
            for (const ch of r) {
                if (ch >= '1' && ch <= '8') n += parseInt(ch, 10);
                else if ('pnbrqkPNBRQK'.indexOf(ch) >= 0) n++;
                else return false;
            }
            return n === 8;
        });
    }

    // lichess ships the full game/analysis tree as FEN strings in
    // embedded JSON <script>s. cache placement -> turn per URL and
    // look the current placement up — this nails the side to move
    // even when lichess loads mid-game with no move history seen.
    let fenCacheKey = null;
    let fenTurnByPlacement = null;

    function probeEmbeddedFenTurn(placement) {
        try {
            const key = location.pathname + location.search;
            if (fenCacheKey !== key) {
                fenCacheKey = key;
                fenTurnByPlacement = new Map();
                const re = /([rnbqkpRNBQKP1-8]+\/[rnbqkpRNBQKP1-8\/]+ [wb] (?:-|[KQkq]{1,4}) (?:-|[a-h][36]) \d+ \d+)/g;
                document.querySelectorAll('script').forEach(sc => {
                    const txt = sc.textContent || '';
                    if (txt.length < 20 || txt.length > 4000000) return;
                    let m;
                    while ((m = re.exec(txt)) !== null) {
                        const fen = m[1];
                        const sp = fen.indexOf(' ');
                        const pl = fen.substring(0, sp);
                        if (!fenTurnByPlacement.has(pl) && validPlacement(pl)) {
                            fenTurnByPlacement.set(pl, fen.charAt(sp + 1));
                        }
                    }
                });
            }
            return fenTurnByPlacement.get(placement) || null;
        } catch (e) { return null; }
    }

    function probeClockTurn() {
        const el = document.querySelector('.rclock.active, .clock.active');
        if (!el) return null;
        const scopes = [el, el.closest && el.closest('[data-color]'), el.parentElement].filter(Boolean);
        for (const s of scopes) {
            const dc = s.dataset && s.dataset.color ? String(s.dataset.color).toLowerCase() : '';
            if (dc.startsWith('w')) return 'w';
            if (dc.startsWith('b')) return 'b';
            if (s.classList) {
                if (s.classList.contains('white')) return 'w';
                if (s.classList.contains('black')) return 'b';
            }
        }
        return null;
    }

    function genericTurn(pos) {
        const key = pos.map(p => p || '.').join('');
        if (prevPosKey === null) {
            trackedTurn = buildPlacement(pos) === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR' ? 'w' : (trackedTurn || 'w');
        } else if (key !== prevPosKey) {
            // every piece that newly stands on a changed square
            // (was empty, or held the captured piece) is the mover's
            const movers = {};
            for (let i = 0; i < 64; i++) {
                if (pos[i] && pos[i] !== prevPosArrRef[i]) {
                    movers[pos[i] === pos[i].toUpperCase() ? 'w' : 'b'] = true;
                }
            }
            const keys = Object.keys(movers);
            if (keys.length === 1) trackedTurn = keys[0] === 'w' ? 'b' : 'w';
        }
        prevPosKey = key;
        prevPosArrRef = pos.slice();

        const probe = probeFenTurn() || probeLastMoveTurn(pos) ||
            probeEmbeddedFenTurn(buildPlacement(pos)) || probeClockTurn();
        if (probe) trackedTurn = probe;
        return trackedTurn;
    }

    // ---------------- getFen (dispatch) ----------------

    function getFen() {
        try {
            const board = findBoard();
            if (!board) return null;
            const pos = new Array(64).fill(null);

            // chess.com first — its pieces also match .piece, and
            // the square-N encoding is unambiguous when present.
            const ccCount = parseChessComPieces(board, pos);
            if (ccCount > 0) {
                T.lastPieceCount = ccCount;
                T.lastPos = pos.slice();
                return buildFen(pos, chessComTurn(pos, buildPlacement(pos)));
            }

            // mid-drag on chessground the dragged piece (and its
            // ghost) follow the cursor, so a scan right now would
            // read the cursor square and flicker a bogus position.
            // freeze the last good FEN until the drop settles.
            if (lastGoodFen && board.querySelector('.dragging, .ghost')) {
                return lastGoodFen;
            }

            const count = parseGenericPieces(board, pos);
            T.lastPieceCount = count;
            if (count === 0) return null;
            T.lastPos = pos.slice();
            const fen = buildFen(pos, genericTurn(pos));
            lastGoodFen = fen;
            return fen;
        } catch (err) {
            console.error('[TitanChess] getFen error', err);
            return null;
        }
    }

    // convert algebraic notation (e.g. 'e4') to screen pixel coords.
    // returns {x, y, w, h} where x,y is top-left of the square.
    // accounts for board orientation (white/black at bottom).
    function sq2px(sq, rect) {
        if (!sq || sq.length < 2 || !rect) return null;
        const file = 'abcdefgh'.indexOf(sq[0]), rank = parseInt(sq[1]) - 1;
        if (file < 0 || rank < 0 || file > 7 || rank > 7) return null;
        const w = rect.width / 8, h = rect.height / 8;
        let x, y;
        if (rect.orientation === 'white') { x = rect.x + file * w; y = rect.y + (7 - rank) * h; }
        else { x = rect.x + (7 - file) * w; y = rect.y + rank * h; }
        return { x, y, w, h };
    }

    // analysis-like pages (lichess /analysis, studies, broadcasts;
    // chess.com analysis/editor): there is no "my turn" there — the
    // side to move in the FEN is always the side to analyze, even
    // when the board is flipped to the other color. content.js uses
    // this to bypass the live-game turn gating that would otherwise
    // hide every arrow on lichess analysis.
    function isAnalysisContext() {
        try {
            const host = location.hostname || '';
            const p = location.pathname || '';
            if (/(^|\.)lichess1?\.org$/.test(host)) {
                return /^\/(analysis|study|broadcast|editor|practice|tv)([-/_]|$)/.test(p);
            }
            return /\/(analysis|editor)(\/|$)/.test(p);
        } catch (e) { return false; }
    }

    // puzzle pages (lichess /training + puzzle-of-the-day,
    // chess.com /puzzle): like a live game, the arrows belong to
    // the side at the bottom of the board. they appear exactly on
    // your turn — the same moment lichess/chess.com show their own
    // hint — and clear while the puzzle opponent is "thinking",
    // instead of flickering the opponent's reply arrow.
    function isPuzzleContext() {
        try {
            const host = location.hostname || '';
            const p = location.pathname || '';
            if (/(^|\.)lichess1?\.org$/.test(host)) {
                return /^\/(training|puzzle)([-/_]|$)/.test(p);
            }
            return /\/(puzzles?)(\/|$)/.test(p);
        } catch (e) { return false; }
    }

    window.TitanBoard = { findBoard, getPlayerColor, getBoardRect, getFen, sq2px, isAnalysisContext, isPuzzleContext };
})();
