// ============================================================
// titan-chess :: Maia-2 position encoding, legal move
// generation, and policy decoding (pure JS, no dependencies)
// ============================================================
//
// Maia-2 (CSSLab, University of Toronto) is a neural network
// trained on millions of human games to predict the move a human
// at a given rating would play. This module implements the exact
// input encoding of the reference Python implementation
// (maia2/utils.py): 18 planes of 8x8 — 12 piece planes relative
// to the side to move (Black positions are mirrored so the mover
// is always "White"), the side-to-move plane, 4 castling planes,
// and the en-passant plane — plus a small fully-legal move
// generator (needed to mask the 1880-move policy output) and the
// masked-softmax decoder over the canonical move list
// (maia/moves.json).
//
// Square indexing matches chessops: a1 = 0 ... h8 = 63
// (file + 8 * rankIndex, rankIndex 0 = rank 1).
// ============================================================

(function () {
    'use strict';

    const FILES = 'abcdefgh';
    const ROLE_CH = { p: 0, n: 1, b: 2, r: 3, q: 4, k: 5 };

    function parseFen(fen) {
        const parts = String(fen || '').trim().split(/\s+/);
        const board = new Array(64).fill(null);
        const rows = (parts[0] || '').split('/');
        for (let r = 0; r < 8 && r < rows.length; r++) {
            const rankIdx = 7 - r; // FEN rows run rank8..rank1
            let f = 0;
            for (const ch of rows[r]) {
                if (ch >= '1' && ch <= '8') f += parseInt(ch, 10);
                else if (f < 8) { board[f + 8 * rankIdx] = ch; f++; }
            }
        }
        return {
            board,
            whiteToMove: parts[1] !== 'b',
            castling: parts[2] || '-',
            ep: parts[3] || '-'
        };
    }

    const fr = sq => sq % 8;
    const rk = sq => (sq / 8) | 0;
    const sqName = sq => FILES[fr(sq)] + (rk(sq) + 1);
    const nameSq = nm => FILES.indexOf(nm[0]) + 8 * (parseInt(nm[1], 10) - 1);
    const isWhitePc = pc => !!pc && pc >= 'A' && pc <= 'Z';

    function isAttacked(board, sq, byWhite) {
        const f = fr(sq), r = rk(sq);
        const at = (ff, rr) => (ff < 0 || ff > 7 || rr < 0 || rr > 7) ? null : board[ff + 8 * rr];
        const pawnRank = byWhite ? r - 1 : r + 1;
        const pawnCh = byWhite ? 'P' : 'p';
        if (at(f - 1, pawnRank) === pawnCh || at(f + 1, pawnRank) === pawnCh) return true;
        const knightCh = byWhite ? 'N' : 'n';
        for (const [a, b] of [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]]) {
            if (at(f + a, r + b) === knightCh) return true;
        }
        const kingCh = byWhite ? 'K' : 'k';
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
            if ((a || b) && at(f + a, r + b) === kingCh) return true;
        }
        const ray = (a, b, types) => {
            let ff = f + a, rr = r + b;
            while (ff >= 0 && ff < 8 && rr >= 0 && rr < 8) {
                const pc = board[ff + 8 * rr];
                if (pc) {
                    if (isWhitePc(pc) === byWhite && types.includes(pc.toUpperCase())) return true;
                    return false;
                }
                ff += a; rr += b;
            }
            return false;
        };
        return ray(1, 1, 'BQ') || ray(1, -1, 'BQ') || ray(-1, 1, 'BQ') || ray(-1, -1, 'BQ') ||
               ray(1, 0, 'RQ') || ray(-1, 0, 'RQ') || ray(0, 1, 'RQ') || ray(0, -1, 'RQ');
    }

    function kingSquare(board, white) {
        const k = white ? 'K' : 'k';
        for (let i = 0; i < 64; i++) if (board[i] === k) return i;
        return -1;
    }

    // all fully-legal UCI moves for the side to move in a FEN
    // (promotions expanded q/r/b/n, castling and en passant included)
    function legalMoves(fen) {
        const { board, whiteToMove, castling, ep } = parseFen(fen);
        const moves = [];
        const epSq = (ep && ep !== '-') ? nameSq(ep) : -1;
        const dir = whiteToMove ? 1 : -1;
        const startRank = whiteToMove ? 1 : 6;
        const promoRank = whiteToMove ? 7 : 0;

        function legalAfter(from, to, promo, isEp, isCastle) {
            const b = board.slice();
            const piece = b[from];
            b[to] = promo ? (whiteToMove ? promo.toUpperCase() : promo) : piece;
            b[from] = null;
            if (isEp) b[to - dir * 8] = null;
            if (isCastle) {
                if (to === 6) { b[5] = b[7]; b[7] = null; }
                else if (to === 2) { b[3] = b[0]; b[0] = null; }
                else if (to === 62) { b[61] = b[63]; b[63] = null; }
                else if (to === 58) { b[59] = b[56]; b[56] = null; }
            }
            const ks = kingSquare(b, whiteToMove);
            return ks >= 0 && !isAttacked(b, ks, !whiteToMove);
        }

        for (let from = 0; from < 64; from++) {
            const pc = board[from];
            if (!pc || isWhitePc(pc) !== whiteToMove) continue;
            const type = pc.toUpperCase();
            const f = fr(from), r = rk(from);
            const tryMove = (to, promo, isEp, isCastle) => {
                if (legalAfter(from, to, promo, isEp, isCastle)) {
                    moves.push(sqName(from) + sqName(to) + (promo || ''));
                }
            };

            if (type === 'P') {
                const oneR = r + dir;
                if (oneR >= 0 && oneR < 8 && !board[f + 8 * oneR]) {
                    if (oneR === promoRank) ['q', 'r', 'b', 'n'].forEach(pr => tryMove(f + 8 * oneR, pr, false, false));
                    else tryMove(f + 8 * oneR, '', false, false);
                    const twoR = r + 2 * dir;
                    if (r === startRank && !board[f + 8 * twoR]) tryMove(f + 8 * twoR, '', false, false);
                }
                for (const df of [-1, 1]) {
                    const tf = f + df, tr = r + dir;
                    if (tf < 0 || tf > 7 || tr < 0 || tr > 7) continue;
                    const to = tf + 8 * tr;
                    const target = board[to];
                    if ((target && isWhitePc(target) !== whiteToMove) || to === epSq) {
                        if (tr === promoRank) ['q', 'r', 'b', 'n'].forEach(pr => tryMove(to, pr, to === epSq, false));
                        else tryMove(to, '', to === epSq, false);
                    }
                }
            } else if (type === 'N' || type === 'K') {
                const offs = type === 'N'
                    ? [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]]
                    : [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
                for (const [a, b] of offs) {
                    const tf = f + a, tr = r + b;
                    if (tf < 0 || tf > 7 || tr < 0 || tr > 7) continue;
                    const q = board[tf + 8 * tr];
                    if (q && isWhitePc(q) === whiteToMove) continue;
                    tryMove(tf + 8 * tr, '', false, false);
                }
                if (type === 'K') {
                    const home = whiteToMove ? 0 : 56;
                    if (from === home + 4) {
                        const safe = sq => !isAttacked(board, sq, !whiteToMove);
                        const rookCh = whiteToMove ? 'R' : 'r';
                        const kRight = whiteToMove ? castling.includes('K') : castling.includes('k');
                        const qRight = whiteToMove ? castling.includes('Q') : castling.includes('q');
                        if (kRight && !board[home + 5] && !board[home + 6] && board[home + 7] === rookCh &&
                            safe(home + 4) && safe(home + 5) && safe(home + 6)) {
                            tryMove(home + 6, '', false, true);
                        }
                        if (qRight && !board[home + 3] && !board[home + 2] && !board[home + 1] && board[home] === rookCh &&
                            safe(home + 4) && safe(home + 3) && safe(home + 2)) {
                            tryMove(home + 2, '', false, true);
                        }
                    }
                }
            } else {
                const dirs = [];
                if (type === 'B' || type === 'Q') dirs.push([1, 1], [1, -1], [-1, 1], [-1, -1]);
                if (type === 'R' || type === 'Q') dirs.push([1, 0], [-1, 0], [0, 1], [0, -1]);
                for (const [a, b] of dirs) {
                    let tf = f + a, tr = r + b;
                    while (tf >= 0 && tf < 8 && tr >= 0 && tr < 8) {
                        const q = board[tf + 8 * tr];
                        if (!q) {
                            tryMove(tf + 8 * tr, '', false, false);
                        } else {
                            if (isWhitePc(q) !== whiteToMove) tryMove(tf + 8 * tr, '', false, false);
                            break;
                        }
                        tf += a; tr += b;
                    }
                }
            }
        }
        return moves;
    }

    // Maia-2 rating buckets: 0 = under 1100, 1..9 = 1100..1999, 10 = 2000+
    function eloCategory(elo) {
        elo = parseInt(elo, 10) || 1500;
        if (elo < 1100) return 0;
        if (elo >= 2000) return 10;
        return Math.floor((elo - 1100) / 100) + 1;
    }

    // 18x8x8 planes. Black to move is mirrored (rank flip, colors
    // swapped) so the network always sees the mover as White.
    // lastUci lets us set the en-passant plane after a double pawn
    // push even though our scanned FENs never carry the ep square.
    function encode(fen, lastUci) {
        const { board, whiteToMove, castling, ep } = parseFen(fen);
        const mirrored = !whiteToMove;
        const t = new Float32Array(18 * 64);
        for (let sq = 0; sq < 64; sq++) {
            const pc = board[sq];
            if (!pc) continue;
            const relWhite = isWhitePc(pc) !== mirrored;
            const s = mirrored ? (sq ^ 56) : sq;
            t[(ROLE_CH[pc.toLowerCase()] + (relWhite ? 0 : 6)) * 64 + s] = 1;
        }
        const fill = ch => t.fill(1, ch * 64, ch * 64 + 64);
        fill(12); // side to move (White after mirroring)
        const rights = mirrored ? ['k', 'q', 'K', 'Q'] : ['K', 'Q', 'k', 'q'];
        rights.forEach((r, i) => { if (castling.includes(r)) fill(13 + i); });
        let epSq = -1;
        if (ep && ep !== '-') epSq = nameSq(ep);
        else if (lastUci && lastUci.length >= 4) {
            const from = nameSq(lastUci.slice(0, 2));
            const to = nameSq(lastUci.slice(2, 4));
            const pawn = board[to];
            if (pawn && pawn.toUpperCase() === 'P' && Math.abs(to - from) === 16) {
                epSq = ((from + to) / 2) | 0;
            }
        }
        if (epSq >= 0) t[17 * 64 + (mirrored ? (epSq ^ 56) : epSq)] = 1;
        return { planes: t, mirrored };
    }

    function flipUci(u) {
        return u[0] + (9 - parseInt(u[1], 10)) + u[2] + (9 - parseInt(u[3], 10)) + u.slice(4);
    }

    // masked softmax over legal moves -> top-n humanlike moves
    function decodeTop(logits, legal, mirrored, moveIndex, n) {
        const cand = [];
        for (const uci of legal) {
            const idx = moveIndex.get(mirrored ? flipUci(uci) : uci);
            if (idx !== undefined) cand.push({ uci, logit: logits[idx] });
        }
        if (!cand.length) return [];
        let max = -Infinity;
        for (const c of cand) if (c.logit > max) max = c.logit;
        let sum = 0;
        const exps = cand.map(c => { const e = Math.exp(c.logit - max); sum += e; return e; });
        return cand
            .map((c, i) => ({ uci: c.uci, p: exps[i] / sum }))
            .sort((a, b) => b.p - a.p)
            .slice(0, n || 5);
    }

    const api = { parseFen, legalMoves, encode, decodeTop, eloCategory, flipUci, isAttacked };
    if (typeof window !== 'undefined') window.MaiaLib = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
