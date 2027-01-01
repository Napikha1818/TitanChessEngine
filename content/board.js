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
        // pieces live in the inner .cg-board
        best = bestSized(document.querySelectorAll('.cg-board-wrap, .cg-board'));
        if (best) return T.boardElement = best;

        // generic fallback: .board variants (analysis pages, clones)
        best = bestSized(document.querySelectorAll('#board-layout-chessboard, .board, #board'));
        return T.boardElement = best;
    }

    function isLichessBoard(board) {
        return !!board.querySelector('.cg-board') ||
            board.classList.contains('cg-board-wrap') ||
            board.classList.contains('cg-board') ||
            !!board.closest('.cg-wrap');
    }

    // lichess orientation probes, most explicit first:
    // data-orientation attributes, flipped classes, then the
    // coordinate strips (.top runs a->h for white, h->a for black;
    // .left runs 8->1 for white, 1->8 for black).
    function lichessOrientation(board) {
        const scopes = [board, board.closest('.cg-wrap'),
            document.querySelector('.cg-wrap')].filter(Boolean);
        for (const c of scopes) {
            const o = ((c.dataset && c.dataset.orientation) || '').toLowerCase();
            if (o === 'white' || o === 'w') return 'w';
            if (o === 'black' || o === 'b') return 'b';
            if (c.classList.contains('flipped') || c.classList.contains('orientation-black')) return 'b';
            if (c.classList.contains('orientation-white')) return 'w';
        }
        const top = board.querySelector('.coordinates .top') || document.querySelector('.coordinates .top');
        if (top) {
            const letters = (top.textContent || '').replace(/[^a-h]/g, '');
            if (letters.startsWith('a')) return 'w';
            if (letters.startsWith('h')) return 'b';
        }
        const left = board.querySelector('.coordinates .left') || document.querySelector('.coordinates .left');
        if (left) {
            const digits = (left.textContent || '').replace(/[^1-8]/g, '');
            if (digits.startsWith('8')) return 'w';
            if (digits.startsWith('1')) return 'b';
        }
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

    // which square is this piece element on? tries, in order:
    // data-square, an algebraic class token (e2), CSS transform
    // (translate %, px, translateX/Y), left/top %, and finally
    // the element's own bounding rect against the board rect.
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

        const styleStr = (el.style && (el.style.transform || el.style.left)) ? `${el.style.transform || ''}` : '';
        const whole = el.getAttribute ? (el.getAttribute('style') || '') : styleStr;
        const unit = sqRect && sqRect.width > 0 ? sqRect.width / 8 : 0;

        // transform: translate(x, y) / translateX(x) translateY(y)
        const tm = whole.match(/translate\(\s*(-?[\d.]+)(%|px)?\s*(?:,\s*(-?[\d.]+)(%|px)?)?\s*\)/);
        const txm = whole.match(/translateX\(\s*(-?[\d.]+)(%|px)?\s*\)/);
        const tym = whole.match(/translateY\(\s*(-?[\d.]+)(%|px)?\s*\)/);
        const toIdx = (v, u) => u === '%' ? Math.round(parseFloat(v) / 100) : (unit ? Math.round(parseFloat(v) / unit) : null);
        if (tm) {
            const col = toIdx(tm[1], tm[2]), row = tm[3] !== undefined ? toIdx(tm[3], tm[4]) : 0;
            if (col !== null && row !== null) return idxFromBoardXY(col, row, orientation);
        } else if (txm || tym) {
            const col = txm ? toIdx(txm[1], txm[2]) : 0;
            const row = tym ? toIdx(tym[1], tym[2]) : 0;
            if (col !== null && row !== null) return idxFromBoardXY(col, row, orientation);
        }

        // left/top percentages (chessboard.js style positioning)
        const left = el.style && el.style.left, top = el.style && el.style.top;
        if (left && top && left.includes('%') && top.includes('%')) {
            return idxFromBoardXY(Math.round(parseFloat(left) / 12.5), Math.round(parseFloat(top) / 12.5), orientation);
        }

        // last resort: where the element actually renders
        if (sqRect && sqRect.width > 0 && el.getBoundingClientRect) {
            const r = el.getBoundingClientRect();
            if (r.width > 0) {
                const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
                const col = Math.floor((cx - sqRect.left) / (sqRect.width / 8));
                const row = Math.floor((cy - sqRect.top) / (sqRect.height / 8));
                if (col >= 0 && col < 8 && row >= 0 && row < 8) return idxFromBoardXY(col, row, orientation);
            }
        }
        return null;
    }

    function parseGenericPieces(board, pos) {
        const orientation = getPlayerColor();
        const inner = board.querySelector('.cg-board');
        const sqRect = (inner || board).getBoundingClientRect();
        let count = 0;

        const consider = (el) => {
            if (el.closest && el.closest('.titan-overlay')) return;
            // skip containers that merely wrap real piece elements
            if (!el.classList.contains('piece') && el.querySelector && el.querySelector('.piece')) return;
            const pc = readPiece(el);
            if (!pc) return;
            const idx = squareIndexForEl(el, sqRect, orientation);
            if (idx === null || idx < 0 || idx > 63) return;
            pos[idx] = pc;
            count++;
        };

        board.querySelectorAll('.piece, [data-square]').forEach(consider);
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
    // primary: track position changes between polls — the piece
    // that just landed on a previously-empty square is the mover,
    // so the turn flips to the other side. this works during
    // games from any starting point after the first move you see.
    // probes (FEN textbox on analysis pages, the running clock
    // on game pages) override the tracker whenever present.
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
            // the mover is the color of any piece that landed on a
            // square that was empty in the previous scan
            let mover = null;
            for (let i = 0; i < 64; i++) {
                if (!prevPosArrRef[i] && pos[i]) mover = pos[i] === pos[i].toUpperCase() ? 'w' : 'b';
            }
            if (mover) trackedTurn = mover === 'w' ? 'b' : 'w';
        }
        prevPosKey = key;
        prevPosArrRef = pos.slice();

        const probe = probeFenTurn() || probeClockTurn();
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
                T.lastPos = pos.slice();
                return buildFen(pos, chessComTurn(pos, buildPlacement(pos)));
            }

            const count = parseGenericPieces(board, pos);
            if (count === 0) return null;
            T.lastPos = pos.slice();
            return buildFen(pos, genericTurn(pos));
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

    window.TitanBoard = { findBoard, getPlayerColor, getBoardRect, getFen, sq2px };
})();
