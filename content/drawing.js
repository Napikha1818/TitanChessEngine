// ============================================================
// titan-chess :: move visualization (DOM injection)
// ============================================================
//
// renders move suggestions directly inside the chess.com board
// element using injected DOM elements. this approach is far more
// reliable than canvas overlay because:
//   - elements inherit the board's coordinate system automatically
//   - no pixel math, no DPR scaling, no viewport quirks
//   - works identically on desktop and mobile
//
// chess.com positions pieces using percentage-based CSS transforms:
//   .piece.square-34 → transform: translate(200%, 400%)
// where file (3) = (file-1)*100% from left, rank (4) = (8-rank)*100% from top.
//
// we use the same system for our highlight/arrow overlays.
//
// draw modes:
//   - highlight: colored div overlays on from/to squares
//   - arrow: SVG arrow injected into the board
//
// draw() renders whatever is in T.arrows[]. turn-based visibility
// is handled by monitor() in content.js — draw() just renders.
// ============================================================

(function () {
    const T = window.TitanState;
    const B = window.TitanBoard;

    // container for our injected elements, lives inside the board
    let overlayContainer = null;

    // signature of the last rendered arrow set — redraws with the
    // same signature are skipped so arrows never blink/replay
    // their draw-in animation on identical re-analysis results
    let lastDrawSig = null;

    // eval bar elements (created lazily inside the overlay so they
    // track the board with zero pixel math)
    let evalBarEl = null;
    let evalFillEl = null;

    // win probability (0-100) for White from a White-relative score.
    // logistic curve (same shape Lichess uses); mate scores saturate.
    function whiteWinPercent(score) {
        if (!score) return 50;
        if (score.kind === 'mate') return score.value > 0 ? 100 : 0;
        const cp = Math.max(-1500, Math.min(1500, score.value));
        return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
    }

    // convert algebraic square (e.g. 'e4') to chess.com's
    // percentage-based coordinates for CSS transform.
    // returns {xPct, yPct} where each is a multiple of 100%.
    function sqToTransform(sq, orientation) {
        const file = 'abcdefgh'.indexOf(sq[0]); // 0-7
        const rank = parseInt(sq[1]) - 1;        // 0-7
        if (file < 0 || rank < 0 || file > 7 || rank > 7) return null;
        let xPct, yPct;
        if (orientation === 'white') {
            xPct = file * 100;       // a=0%, b=100%, ... h=700%
            yPct = (7 - rank) * 100; // 1=700%, 2=600%, ... 8=0%
        } else {
            xPct = (7 - file) * 100; // h=0%, g=100%, ... a=700%
            yPct = rank * 100;        // 8=700%, 7=600%, ... 1=0%
        }
        return { xPct, yPct };
    }

    // ensure the overlay container exists inside the board element.
    // creates it if missing. the container is position:absolute,
    // fills the board, and has pointer-events:none so clicks pass through.
    function ensureOverlay() {
        const board = B.findBoard();
        if (!board) return null;
        // lichess/chessground may hand us the <cg-board> element
        // itself — chessground owns that element's children and
        // re-renders them on every move, so host the overlay in its
        // parent (.cg-board-wrap, the same box) instead of inside it.
        let host = board;
        if (board.tagName === 'CG-BOARD' && board.parentElement) host = board.parentElement;
        if (overlayContainer && host.contains(overlayContainer)) return overlayContainer;
        // lichess-hosted overlays get the eval bar placed outside
        // the board's left edge (see .on-lichess in widget.css) so
        // it never covers lichess's coordinate numbers
        const onLichess = board.tagName === 'CG-BOARD' ||
            board.classList.contains('cg-board-wrap') || board.classList.contains('cg-board') ||
            (board.querySelector && !!board.querySelector('cg-board')) ||
            (board.closest && !!board.closest('.cg-wrap'));
        overlayContainer = document.createElement('div');
        overlayContainer.className = 'titan-overlay' + (onLichess ? ' on-lichess' : '');
        overlayContainer.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:100;';
        host.style.position = host.style.position || 'relative';
        host.appendChild(overlayContainer);
        return overlayContainer;
    }

    // create a highlight div on a single square
    function createHighlightEl(sq, orientation, color, opacity) {
        const pos = sqToTransform(sq, orientation);
        if (!pos) return null;
        const el = document.createElement('div');
        el.className = 'titan-highlight';
        el.style.cssText = `position:absolute;width:12.5%;height:12.5%;border-radius:14%;` +
            `box-shadow:inset 0 0 0 2px rgba(255,255,255,0.22);` +
            `background:${color};opacity:${opacity};pointer-events:none;` +
            `transform:translate(${pos.xPct}%,${pos.yPct}%);`;
        return el;
    }

    // create an SVG arrow between two squares
    function createArrowSvg(from, to, orientation, color) {
        const f = sqToTransform(from, orientation);
        const t = sqToTransform(to, orientation);
        if (!f || !t) return null;

        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'titan-arrow');
        svg.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;overflow:visible;';
        svg.setAttribute('viewBox', '0 0 800 800');

        // center of each square in the 800x800 viewBox (each square = 100 units)
        const fx = f.xPct + 50, fy = f.yPct + 50;
        const tx = t.xPct + 50, ty = t.yPct + 50;

        // arrow styles (ARROW tab), geometry in the 800x800 viewBox
        // (square = 100 units). marker uses absolute userSpaceOnUse
        // sizing so the head never balloons with stroke width.
        const STYLES = {
            classic: { inset: 34, lineW: 8.5, mw: 34, mh: 26, refX: 27, hollow: false },
            center:  { inset: 6,  lineW: 8.5, mw: 38, mh: 28, refX: 31, hollow: false },
            spear:   { inset: 58, lineW: 7,   mw: 54, mh: 20, refX: 46, hollow: false },
            rail:    { inset: 34, lineW: 6,   mw: 34, mh: 26, refX: 27, hollow: true }
        };
        const st = STYLES[T.arrowStyle] || STYLES.classic;

        const dx = tx - fx, dy = ty - fy;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len, uy = dy / len;
        const inset = Math.min(st.inset, len * 0.4);
        const ex = tx - ux * inset, ey = ty - uy * inset;

        const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
        const marker = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
        const markerId = 'titan-head-' + Date.now();
        marker.setAttribute('id', markerId);
        marker.setAttribute('markerUnits', 'userSpaceOnUse');
        marker.setAttribute('markerWidth', String(st.mw));
        marker.setAttribute('markerHeight', String(st.mh));
        marker.setAttribute('refX', String(st.refX));
        marker.setAttribute('refY', String(st.mh / 2));
        marker.setAttribute('orient', 'auto');
        const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
        polygon.setAttribute('points', `0,0 ${st.mw},${st.mh / 2} 0,${st.mh}`);
        if (st.hollow) {
            polygon.setAttribute('fill', 'none');
            polygon.setAttribute('stroke', color);
            polygon.setAttribute('stroke-width', '3.5');
        } else {
            polygon.setAttribute('fill', color);
        }
        marker.appendChild(polygon);
        defs.appendChild(marker);
        svg.appendChild(defs);

        const drawnLen = Math.round(Math.hypot(ex - fx, ey - fy));

        // ONE solid, full-strength line in the arrow's own color.
        // (the old translucent glow underlay blended with the board
        // squares, so the third arrow especially looked muddy and
        // "mixed" instead of one clean color.) a same-color drop
        // shadow gives the lift without diluting the hue.
        svg.style.filter = `drop-shadow(0 0 4px ${color})`;

        // solid line
        const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        line.setAttribute('x1', fx); line.setAttribute('y1', fy);
        line.setAttribute('x2', ex); line.setAttribute('y2', ey);
        line.setAttribute('stroke', color);
        line.setAttribute('stroke-width', String(st.lineW));
        line.setAttribute('stroke-opacity', '1');
        line.setAttribute('stroke-linecap', 'round');
        line.setAttribute('marker-end', `url(#${markerId})`);
        line.style.strokeDasharray = drawnLen;
        line.style.setProperty('--titan-len', drawnLen);
        // constant draw speed in board units/sec: long diagonal
        // arrows sweep at the same pace as short pawn pushes
        // instead of the fixed CSS duration whipping them across
        const drawDur = Math.max(0.22, Math.min(0.65, drawnLen / 1100));
        line.style.animationDuration = drawDur.toFixed(3) + 's';
        polygon.style.animationDelay = (drawDur * 0.55).toFixed(3) + 's';
        svg.appendChild(line);

        return svg;
    }

    // percentage badge pinned to the bottom of the from-square,
    // chess.com-review style. rank 1 uses the user's arrow color.
    function createMoveBadge(a, orientation, rank, baseColor) {
        if (a.pct === null || a.pct === undefined) return null;
        const pos = sqToTransform(a.move.substring(0, 2), orientation);
        if (!pos) return null;
        const el = document.createElement('div');
        el.className = 'titan-move-badge rank-' + rank;
        const justify = pos.xPct === 0 ? 'flex-start' : pos.xPct === 700 ? 'flex-end' : 'center';
        el.style.cssText = 'position:absolute;width:12.5%;height:12.5%;display:flex;align-items:flex-end;' +
            `justify-content:${justify};padding:0 2% 3%;pointer-events:none;` +
            `transform:translate(${pos.xPct}%,${pos.yPct}%);`;
        const span = document.createElement('span');
        span.textContent = a.pct + '%';
        span.style.background = a.color || baseColor;
        el.appendChild(span);
        return el;
    }

    // eval/Brilliant-style badge pinned to the top of the to-square.
    // built with createElement so it survives Trusted Types (lichess).
    function createDestBadge(a, orientation) {
        if (!a.destBadge) return null;
        const pos = sqToTransform(a.move.substring(2, 4), orientation);
        if (!pos) return null;
        const el = document.createElement('div');
        el.className = 'titan-eval-badge';
        el.style.cssText = 'position:absolute;width:12.5%;height:12.5%;display:flex;align-items:flex-start;' +
            `justify-content:center;padding-top:3%;pointer-events:none;` +
            `transform:translate(${pos.xPct}%,${pos.yPct}%);`;
        const icon = document.createElement('span');
        icon.className = 'titan-eval-badge-icon bd-' + a.destBadge.tier;
        icon.textContent = a.destBadge.icon;
        const txt = document.createElement('span');
        txt.className = 'titan-eval-badge-text';
        txt.textContent = a.destBadge.text;
        el.appendChild(icon);
        el.appendChild(txt);
        return el;
    }

    // live-review chip pinned to the top-right corner of the square
    // the just-played move landed on — tier colors match the widget
    // classification badge so the board reads at a glance
    function createReviewBadgeEl(orientation) {
        const rb = T.reviewBadge;
        if (!rb || !rb.dest) return null;
        const pos = sqToTransform(rb.dest, orientation);
        if (!pos) return null;
        const el = document.createElement('div');
        el.className = 'titan-review-badge';
        el.style.cssText = 'position:absolute;width:12.5%;height:12.5%;display:flex;justify-content:flex-end;align-items:flex-start;' +
            'padding:2% 3% 0 0;pointer-events:none;' +
            `transform:translate(${pos.xPct}%,${pos.yPct}%);`;
        const span = document.createElement('span');
        span.className = 'bd-' + (rb.tier || 'neutral');
        span.textContent = rb.icon || '';
        el.appendChild(span);
        return el;
    }

    // Titan Vision prediction arrow: dashed violet — the neural
    // model's most likely opponent move. Reuses the standard arrow
    // geometry, then re-styles the line as a dashed ghost.
    function createPredictionSvg(from, to, orientation) {
        const svg = createArrowSvg(from, to, orientation, '#a78bfa');
        if (!svg) return null;
        const line = svg.querySelector('line');
        if (line) {
            line.style.strokeDasharray = '14 10';
            line.style.animation = 'none';
            line.setAttribute('stroke-dasharray', '14 10');
        }
        const marker = svg.querySelector('marker polygon');
        if (marker) marker.style.animation = 'none';
        svg.style.filter = 'drop-shadow(0 0 3px rgba(167,139,250,0.8))';
        svg.setAttribute('class', 'titan-arrow titan-prediction');
        return svg;
    }

    // squares the opponent attacks — Titan Vision threat shading.
    // computed from the last scanned position (a1-indexed for
    // MaiaLib via conversion from T.lastPos a8-first layout).
    let threatCacheKey = null;
    let threatCacheList = null;
    function computeThreats() {
        const M = window.MaiaLib;
        if (!M || !T.lastPos) return [];
        const playerWhite = B.getPlayerColor() === 'w';
        const key = (T.currentFen || '') + '|' + playerWhite;
        if (threatCacheKey === key) return threatCacheList;
        const board = new Array(64).fill(null);
        for (let i = 0; i < 64; i++) {
            const f = i % 8, rowFromTop = (i / 8) | 0, rankIdx = 7 - rowFromTop;
            board[f + 8 * rankIdx] = T.lastPos[i];
        }
        const enemyWhite = !playerWhite;
        const list = [];
        for (let sq = 0; sq < 64; sq++) {
            if (M.isAttacked(board, sq, enemyWhite)) list.push(sq);
        }
        threatCacheKey = key;
        threatCacheList = list;
        return list;
    }

    function createThreatEl(sqIdx, orientation) {
        const FILES = 'abcdefgh';
        const sqNameStr = FILES[sqIdx % 8] + (((sqIdx / 8) | 0) + 1);
        const pos = sqToTransform(sqNameStr, orientation);
        if (!pos) return null;
        const el = document.createElement('div');
        el.className = 'titan-threat';
        el.style.cssText = 'position:absolute;width:12.5%;height:12.5%;pointer-events:none;' +
            'background:radial-gradient(circle at 50% 50%, rgba(224,49,49,0.34) 0%, rgba(224,49,49,0.10) 55%, rgba(224,49,49,0) 78%);' +
            `transform:translate(${pos.xPct}%,${pos.yPct}%);`;
        return el;
    }

    // puzzle hint ring (level 1: from-square; level 2: destination)
    function createHintEl(sq, orientation) {
        if (!sq) return null;
        const pos = sqToTransform(sq, orientation);
        if (!pos) return null;
        const el = document.createElement('div');
        el.className = 'titan-hint';
        el.style.cssText = 'position:absolute;width:12.5%;height:12.5%;pointer-events:none;display:flex;align-items:center;justify-content:center;' +
            `transform:translate(${pos.xPct}%,${pos.yPct}%);`;
        const ring = document.createElement('span');
        ring.className = 'titan-hint-ring';
        el.appendChild(ring);
        return el;
    }

    // main render function — clears previous overlays and draws
    // whatever is in T.arrows[]. called from monitor loop.
    function draw(force) {
        try {
            const container = ensureOverlay();
            if (!container) return;

            // skip identical redraws (same moves/colors/badges/mode):
            // re-analysis of the same position must not blink the arrows
            const sig = JSON.stringify([
                (T.arrows || []).map(a => [a.move, a.color || '', a.pct || '', a.destBadge ? a.destBadge.icon + a.destBadge.tier + a.destBadge.text : '']),
                T.arrowMode, T.arrowColor, T.arrowStyle, B.getPlayerColor(),
                !!T.streamMode, T.reviewBadge ? T.reviewBadge.dest + T.reviewBadge.tier + T.reviewBadge.icon : '',
                T.prediction ? T.prediction.uci : '', !!T.visionMode, T.hintSquare || '',
                T.visionMode ? (T.currentFen || '') : ''
            ]);
            if (sig === lastDrawSig && container.querySelector('.titan-arrow, .titan-highlight, .titan-review-badge')) {
                T.forceRedraw = false;
                updateEvalBar();
                return;
            }

            // clear previous arrows/highlights only — the eval bar
            // lives in the same container and must survive redraws
            container.querySelectorAll('.titan-arrow, .titan-highlight, .titan-move-badge, .titan-eval-badge, .titan-review-badge, .titan-threat, .titan-hint').forEach(el => el.remove());

            // stream mode: one clean best-move arrow, no clutter
            const arrowsToDraw = T.streamMode ? (T.arrows || []).slice(0, 1) : (T.arrows || []);

            const orientation = B.getPlayerColor() === 'w' ? 'white' : 'black';
            const color = T.arrowColor || '#00f2ff';

            T.forceRedraw = false;

            if (!arrowsToDraw.length && !T.reviewBadge && !T.prediction &&
                !T.hintSquare && !T.visionMode) { lastDrawSig = sig; updateEvalBar(); return; }

            // Titan Vision threat shading under everything else
            if (T.visionMode) {
                computeThreats().forEach(sqIdx => {
                    const el = createThreatEl(sqIdx, orientation);
                    if (el) container.appendChild(el);
                });
            }

            arrowsToDraw.forEach((a, idx) => {
                if (!a || !a.move || a.move.length < 4) return;
                const from = a.move.substring(0, 2), to = a.move.substring(2, 4);
                const arrowColor = a.color || color;

                if (T.arrowMode === 'highlight') {
                    const fromEl = createHighlightEl(from, orientation, arrowColor, 0.35);
                    const toEl = createHighlightEl(to, orientation, arrowColor, 0.5);
                    if (fromEl) container.appendChild(fromEl);
                    if (toEl) container.appendChild(toEl);
                } else {
                    // arrow mode (SVG)
                    const arrowEl = createArrowSvg(from, to, orientation, arrowColor);
                    if (arrowEl) container.appendChild(arrowEl);
                }

                if (!T.streamMode) {
                    const pctBadge = createMoveBadge(a, orientation, idx + 1, color);
                    if (pctBadge) container.appendChild(pctBadge);
                }
                const destBadge = createDestBadge(a, orientation);
                if (destBadge) container.appendChild(destBadge);
            });

            const reviewEl = createReviewBadgeEl(orientation);
            if (reviewEl) container.appendChild(reviewEl);

            if (T.prediction && T.prediction.uci && T.prediction.uci.length >= 4) {
                const predSvg = createPredictionSvg(
                    T.prediction.uci.substring(0, 2), T.prediction.uci.substring(2, 4), orientation);
                if (predSvg) container.appendChild(predSvg);
            }

            if (T.hintSquare) {
                const hintEl = createHintEl(T.hintSquare, orientation);
                if (hintEl) container.appendChild(hintEl);
            }

            lastDrawSig = sig;
            updateEvalBar();
        } catch (err) {
            console.error('[TitanChess] draw error', err);
        }
    }

    function clearArrows() {
        T.arrows = [];
        lastDrawSig = null;
        if (overlayContainer) {
            overlayContainer.querySelectorAll('.titan-arrow, .titan-highlight, .titan-move-badge, .titan-eval-badge').forEach(el => el.remove());
        }
    }

    // live-review badge lifecycle: shown on the destination square
    // of the move that was just played, replaced by the next one,
    // cleared on new games
    function setReviewBadge(dest, tier, icon) {
        T.reviewBadge = dest ? { dest, tier, icon } : null;
        lastDrawSig = null;
        draw(true);
    }

    function clearReviewBadge() {
        T.reviewBadge = null;
        lastDrawSig = null;
        if (overlayContainer) {
            overlayContainer.querySelectorAll('.titan-review-badge').forEach(el => el.remove());
        }
    }

    // Titan Vision prediction + puzzle hint lifecycle
    function setPrediction(pred) {
        T.prediction = pred && pred.uci ? pred : null;
        lastDrawSig = null;
        draw(true);
    }

    function setHintSquare(sq) {
        T.hintSquare = sq || null;
        lastDrawSig = null;
        draw(true);
    }

    // slim vertical eval bar pinned to the board's left edge.
    // the fill rises from the bottom by the player's win percent, so
    // "your color at the bottom" matches your pieces' side. height is
    // transitioned in CSS, which is what makes the bar feel smooth.
    // safe to call on every info line — it only touches styles.
    function updateEvalBar() {
        try {
            if (!T.evalBarEnabled) {
                if (evalBarEl) evalBarEl.style.display = 'none';
                return;
            }
            const container = ensureOverlay();
            if (!container) return;

            if (!evalBarEl || evalBarEl.parentNode !== container) {
                evalBarEl = document.createElement('div');
                evalBarEl.className = 'titan-evalbar';
                evalFillEl = document.createElement('div');
                evalFillEl.className = 'titan-evalbar-fill';
                evalBarEl.appendChild(evalFillEl);
                container.appendChild(evalBarEl);
            }
            evalBarEl.style.display = 'block';

            const playerIsWhite = B.getPlayerColor() === 'w';
            const whitePct = whiteWinPercent(T.evalScore);
            const playerPct = playerIsWhite ? whitePct : 100 - whitePct;

            // track shows the opponent's color, fill the player's.
            evalBarEl.style.background = playerIsWhite ? 'rgba(22,22,22,0.55)' : 'rgba(232,232,232,0.55)';
            evalFillEl.style.background = playerIsWhite ? '#f5f5f5' : '#161616';
            evalFillEl.style.height = playerPct.toFixed(1) + '%';
        } catch (err) {
            console.error('[TitanChess] eval bar error', err);
        }
    }

    // init is now a no-op — no canvas needed.
    // the overlay container is created lazily in ensureOverlay().
    function initCanvas() {
        // legacy name kept for API compatibility with content.js
        // actual init happens on first draw() call via ensureOverlay()
    }

    window.TitanDraw = { draw, clearArrows, initCanvas, updateEvalBar, setReviewBadge, clearReviewBadge, setPrediction, setHintSquare };
})();
