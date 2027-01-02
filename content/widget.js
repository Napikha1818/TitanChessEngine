// ============================================================
// titan-chess :: floating widget UI
// ============================================================
//
// this is the main dashboard that floats on top of chess.com.
// it handles everything the user interacts with:
//   - tab navigation (engine, info, style, arrow, eval)
//   - elo slider with level labels
//   - mode switching (account / combat / threat)
//   - arrow color and mode selection
//   - theme switching (dark, light, purple, green, orange)
//   - drag-to-move, minimize, hide
//   - settings persistence via chrome.storage
//
// the widget DOM is built with createElement (no innerHTML —
// lichess enforces Trusted Types and would reject it).
// host pages' CSS can be aggressive, so we load our own stylesheet
// and use !important liberally in widget.css to fight back.
//
// === ADDING A NEW TAB ===
//
// 1. add a .widget-tab div and .widget-icon div in the HTML
// 2. add a .tab-content div with matching data-content attribute
// 3. the tab/icon click handlers are generic — they'll pick it
//    up automatically via data-tab / data-icon attributes
//
// === SETTINGS PERSISTENCE ===
//
// all user preferences are saved to chrome.storage.local:
//   elo, arrowMode, arrowColor, theme, engineMode, queueMode
// loadWidgetSettings() restores them on page load.
// if you add a new setting, save it in the relevant handler
// and restore it in loadWidgetSettings().
//
// === WHAT NOT TO CHANGE ===
//
// - the widget ID ('titan-widget') — CSS and other modules
//   reference it by ID for theme application
// - the data-theme attribute on #titan-widget — that's how
//   CSS custom properties switch between themes
// - the .tab-content display toggling logic — we use both
//   classList AND inline style.display because chess.com's
//   CSS can override one but not both
// ============================================================

(function () {
    const T = window.TitanState;
    const B = window.TitanBoard;
    const D = window.TitanDraw;
    const Eng = window.TitanEngine;

    // tracks which elo level is selected in the slider.
    // index into Eng.ELO_LEVELS and Eng.ELO_LABELS arrays.
    let currentEloIndex = 0;

    // apply theme by setting data-theme on the widget root.
    // CSS custom properties in widget.css handle the rest.
    // don't apply to document.body — chess.com will override it.
    function applyTheme(theme) {
        const widget = document.getElementById('titan-widget');
        if (widget) widget.setAttribute('data-theme', theme || 'gold');
    }

    // reflect T.evalBarEnabled on every eval control (toggle cards,
    // toolbar icon, info tab) — used by the click handlers and by
    // loadWidgetSettings() so the UI never drifts from the state.
    function syncEvalUi(enabled) {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        widget.querySelectorAll('.eval-toggle-card').forEach(c => {
            c.classList.toggle('active', c.dataset.eval === String(enabled));
        });
        const toolIcon = widget.querySelector('.tool-icon[data-tool="eval"]');
        if (toolIcon) toolIcon.classList.toggle('active', enabled);
        const live = widget.querySelector('#eval-live');
        if (live) live.classList.toggle('disabled', !enabled);
        const evalChip = widget.querySelector('#engine-chip-eval-value');
        if (evalChip) evalChip.textContent = enabled ? 'ON' : 'OFF';
    }

    // reflect T.multiPvEnabled on the MultiPV toggle cards
    function syncMultiPvUi(enabled) {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        widget.querySelectorAll('.multi-toggle-card').forEach(c => {
            c.classList.toggle('active', c.dataset.multi === String(enabled));
        });
        const topChip = widget.querySelector('#engine-chip-top3-value');
        if (topChip) topChip.textContent = enabled ? 'ON' : 'OFF';
    }

    // single entry point for the top-moves (MultiPV) toggle.
    // turning it off collapses the board display to the best move;
    // either way the next analysis picks the new setting up.
    function setMultiPvEnabled(enabled) {
        T.multiPvEnabled = enabled;
        chrome.storage.local.set({ multiPvEnabled: enabled });
        syncMultiPvUi(enabled);
        T.candidates = [];
        if (!enabled && T.arrows.length > 1) {
            T.pendingArrows = [T.arrows[0]];
            T.arrows = [T.arrows[0]];
            if (D.draw) D.draw(true);
        }
        T.currentFen = ''; // force re-analysis with the new setting
        updateMoveDisplay();
    }

    // reflect T.maiaMode on the Maia toggle and the engine card
    function syncMaiaUi(enabled) {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const btn = widget.querySelector('#maia-toggle');
        if (btn) btn.classList.toggle('active', enabled);
        const st = widget.querySelector('#maia-toggle-state');
        if (st) st.textContent = enabled ? 'ON' : 'OFF';
        const title = widget.querySelector('.engine-local-title');
        if (title) title.textContent = enabled ? 'MAIA HUMAN' : 'STOCKFISH';
        const sub = widget.querySelector('.engine-local-sub');
        if (sub) sub.textContent = enabled ? 'HUMAN-LIKE MOVES' : 'LOCAL · WASM ENGINE';
        const pill = widget.querySelector('#engine-active-pill');
        if (pill && pill.textContent !== 'ENGINE OFFLINE' && !pill.classList.contains('thinking')) {
            pill.textContent = enabled ? 'MAIA ACTIVE' : 'STOCKFISH ACTIVE';
        }
        const topLabel = widget.querySelector('.top-moves .section-label');
        if (topLabel) topLabel.textContent = enabled ? 'HUMAN MOVES' : 'TOP MOVES';
    }

    // single entry point for the Maia human-moves mode: the real
    // Maia-2 neural model suggests the move (engine.js
    // refreshMaiaArrows); the heuristic humanizer only covers the
    // model-download window. enabling kicks off the download.
    function setMaiaEnabled(enabled) {
        T.maiaMode = enabled;
        chrome.storage.local.set({ maiaMode: enabled });
        syncMaiaUi(enabled);
        syncMaiaStatus();
        T.candidates = [];
        T.currentFen = ''; // force re-analysis in the new mode
        updateMoveDisplay();
        if (enabled) {
            if (Eng && Eng.ensureMaiaModel) Eng.ensureMaiaModel();
            showStatusNotification('MAIA-2: HUMAN MOVES ON');
        } else {
            showStatusNotification('MAIA: OFF');
        }
    }

    // Maia-2 model status line (download state + progress), called
    // by engine.js on state changes and progress ticks
    function syncMaiaStatus() {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const st = widget.querySelector('#maia-model-status');
        const btn = widget.querySelector('#maia-download-btn');
        const state = T.maiaModelState || 'idle';
        if (st) {
            st.textContent =
                state === 'ready' ? 'Maia-2 neural model ready · human moves by AI'
                : state === 'downloading' ? ('Loading Maia-2 (bundled)… ' + (T.maiaModelPct || 0) + '%')
                : state === 'error' ? 'Maia-2 failed to load — retry'
                : 'Maia-2 bundled in extension · no download needed';
        }
        if (btn) {
            btn.style.display = state === 'ready' ? 'none' : '';
            btn.textContent = state === 'downloading' ? 'LOADING…' : 'LOAD MODEL';
            btn.disabled = state === 'downloading';
        }
    }

    // stream mode: slim widget (CSS `.streaming` on the root) +
    // a single best-move arrow (drawing.js slices). one entry
    // point for the header toggle and boot restore.
    function setStreamEnabled(enabled) {
        T.streamMode = !!enabled;
        chrome.storage.local.set({ streamMode: T.streamMode });
        syncStreamUi(T.streamMode);
        if (D.draw) D.draw(true);
        updateMoveDisplay();
    }

    function syncStreamUi(enabled) {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        widget.classList.toggle('streaming', !!enabled);
        const btn = widget.querySelector('#stream-toggle');
        if (btn) btn.classList.toggle('active', !!enabled);
    }

    // live-review log row: "12. Nf3" + tier-colored grade icon.
    // textContent only (Trusted Types safe).
    function addReviewEntry(entry) {
        if (!entry) return;
        T.reviewEntries.push(entry);
        while (T.reviewEntries.length > 80) T.reviewEntries.shift();
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const list = widget.querySelector('#review-list');
        if (!list) return;
        const empty = list.querySelector('.review-empty');
        if (empty) empty.remove();
        const row = document.createElement('div');
        row.className = 'review-row' + (entry.mine ? '' : ' opp');
        const num = document.createElement('span');
        num.className = 'review-num';
        num.textContent = entry.num + (entry.moverWhite ? '.' : '…');
        const san = document.createElement('span');
        san.className = 'review-san';
        san.textContent = entry.san || '';
        const icon = document.createElement('span');
        icon.className = 'review-icon bd-' + (entry.tier || 'neutral');
        icon.textContent = entry.icon || '';
        row.appendChild(num);
        row.appendChild(san);
        if (typeof entry.acc === 'number') {
            const accEl = document.createElement('span');
            accEl.className = 'review-acc';
            accEl.textContent = entry.acc + '%';
            row.appendChild(accEl);
        }
        row.appendChild(icon);
        list.appendChild(row);
        list.scrollTop = list.scrollHeight;
        updateAccuracyDisplay();
    }

    function clearReview() {
        T.reviewEntries = [];
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const list = widget.querySelector('#review-list');
        if (!list) return;
        list.replaceChildren();
        const empty = document.createElement('div');
        empty.className = 'review-empty';
        empty.textContent = 'Play a move — its grade appears here instantly';
        list.appendChild(empty);
        updateAccuracyDisplay();
    }

    // --- human-move neural profiles (0% Stockfish picking) -------
    // selecting a profile enables Maia mode with that personality:
    // model export, rating bucket, and sampling shape all follow
    // the profile (see engine.js HUMAN_PROFILES).
    function profileList() {
        if (Eng && Eng.HUMAN_PROFILES) {
            return Object.keys(Eng.HUMAN_PROFILES).map(id => Object.assign({ id }, Eng.HUMAN_PROFILES[id]));
        }
        return [
            { id: 'augushtera', label: 'AUGUSHTERA V5', tag: 'Master instinct' },
            { id: 'aeterna', label: 'AETERNA V4', tag: 'Club classic' },
            { id: 'masruri', label: 'MASRURI', tag: 'Relaxed casual' },
            { id: 'witty', label: 'WITTY ALIEN', tag: 'Alien unpredictability' }
        ];
    }

    function setMaiaProfile(id) {
        const profiles = (Eng && Eng.HUMAN_PROFILES) || {};
        if (!profiles[id]) return;
        T.maiaProfile = id;
        T.maiaProfileExplicit = true;
        T.maiaMode = true;
        chrome.storage.local.set({ maiaProfile: id, maiaMode: true });
        syncMaiaUi(true);
        syncProfileUi();
        syncMaiaStatus();
        T.candidates = [];
        T.currentFen = ''; // force re-analysis under the new brain
        if (Eng.ensureMaiaModel) Eng.ensureMaiaModel(profiles[id].model);
        updateMoveDisplay();
        showStatusNotification(profiles[id].label + ' · PURE NEURAL');
    }

    function syncProfileUi() {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const profiles = (Eng && Eng.HUMAN_PROFILES) || {};
        widget.querySelectorAll('.profile-card').forEach(c => {
            c.classList.toggle('active', c.dataset.profile === T.maiaProfile);
        });
        const p = profiles[T.maiaProfile];
        if (p && T.maiaMode) {
            const title = widget.querySelector('.engine-local-title');
            if (title) title.textContent = 'MAIA HUMAN';
            const sub = widget.querySelector('.engine-local-sub');
            if (sub) sub.textContent = p.label + ' · 0% STOCKFISH';
        }
    }

    // Titan Vision: opponent threat shading + predicted reply
    function setVisionEnabled(enabled) {
        T.visionMode = !!enabled;
        chrome.storage.local.set({ visionMode: T.visionMode });
        syncVisionUi(T.visionMode);
        if (!T.visionMode && D.setPrediction) D.setPrediction(null);
        if (D.draw) D.draw(true);
    }

    function syncVisionUi(enabled) {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const btn = widget.querySelector('#vision-toggle');
        if (btn) {
            btn.classList.toggle('active', !!enabled);
            const st = btn.querySelector('.vision-toggle-state');
            if (st) st.textContent = enabled ? 'ON' : 'OFF';
        }
    }

    // puzzle hints cycle: 1 = piece square, 2 = destination square,
    // 3 = the arrow pulses (full hint), then back to nothing
    let hintLevel = 0;
    function cyclePuzzleHint() {
        const a = (T.arrows && T.arrows[0]) || (T.pendingArrows && T.pendingArrows[0]);
        hintLevel = (hintLevel + 1) % 4;
        if (!a || !a.move) {
            if (D.setHintSquare) D.setHintSquare(null);
            if (hintLevel) showStatusNotification('HINT: WAIT FOR ANALYSIS…');
            return;
        }
        if (hintLevel === 1) {
            if (D.setHintSquare) D.setHintSquare(a.move.substring(0, 2));
            showStatusNotification('HINT: PIECE SQUARE');
        } else if (hintLevel === 2) {
            if (D.setHintSquare) D.setHintSquare(a.move.substring(2, 4));
            showStatusNotification('HINT: DESTINATION');
        } else if (hintLevel === 3) {
            if (D.setHintSquare) D.setHintSquare(null);
            if (D.draw) D.draw(true);
            showStatusNotification('HINT: ' + (a.san || a.move));
        } else {
            if (D.setHintSquare) D.setHintSquare(null);
        }
    }

    function resetPuzzleHint() {
        hintLevel = 0;
        if (D.setHintSquare) D.setHintSquare(null);
    }

    // running accuracy readout over YOUR reviewed moves
    function updateAccuracyDisplay() {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const el = widget.querySelector('#review-accuracy');
        if (!el) return;
        const mine = (T.reviewEntries || []).filter(e => e.mine && typeof e.acc === 'number');
        if (!mine.length) { el.textContent = 'ACC —'; return; }
        const avg = Math.round(mine.reduce((s, e) => s + e.acc, 0) / mine.length);
        el.textContent = 'ACC ' + avg + '%';
        el.className = 'review-accuracy ' + (avg >= 85 ? 'acc-good' : avg >= 65 ? 'acc-mid' : 'acc-low');
    }

    // single entry point for toggling the eval bar: state, storage,
    // board bar, widget bar, and info tab all follow from here.
    function setEvalEnabled(enabled) {
        T.evalBarEnabled = enabled;
        chrome.storage.local.set({ evalBarEnabled: enabled });
        syncEvalUi(enabled);
        if (D.updateEvalBar) D.updateEvalBar();
        updateEvalDisplay();
        updateInfoDisplay();
    }

    // build and inject the entire widget into the page.
    // built node-by-node (buildWidgetDom) instead of an innerHTML
    // template so it also works on Trusted-Types-enforcing sites
    // like lichess.
    //
    // the structure:
    //   #titan-widget
    //     .widget-header (draggable, has minimize button)
    //     .widget-body
    //       .widget-tabs (text tabs) + .widget-icons (emoji tabs)
    //       .tab-content-container (one div per tab)
    //       .widget-toolbar (quick-access icons at bottom)
    //     #widget-advanced (overlay panel for theme/color settings)
    function createFloatingWidget() {
        if (document.getElementById('titan-widget')) return;

        // load our stylesheet — must be a separate file because
        // inline styles alone can't handle :hover, animations, etc.
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = chrome.runtime.getURL('content/widget.css');
        document.head.appendChild(link);

        const widget = document.createElement('div');
        widget.id = 'titan-widget';
        widget.setAttribute('aria-label', 'Titan Chess panel');
        widget.setAttribute('data-theme', 'gold'); // default; saved theme overrides on load
        widget.appendChild(buildWidgetDom());
        document.body.appendChild(widget);
        makeWidgetDraggable();
        setupWidgetEvents();
        enhanceKeyboardAccess(widget);
        loadWidgetSettings();
    }

    // keyboard access for the div-based controls: most widget
    // controls are clickable divs/cards rather than <button>s, so
    // give them button roles + tab stops and let Enter/Space
    // activate them exactly like a real button
    function enhanceKeyboardAccess(widget) {
        const selector = '.action-btn, .mode-btn, .engine-preset-card, .arrow-mode-card,' +
            ' .arrow-color-card, .arrow-style-card, .play-style-card,' +
            ' .eval-toggle-card, .multi-toggle-card, .theme-card,' +
            ' .color-box-advanced, .theme-option, .elo-step, .tool-icon,' +
            ' .widget-tab, .widget-icon';
        widget.querySelectorAll(selector).forEach(el => {
            el.setAttribute('role', 'button');
            el.setAttribute('tabindex', '0');
            const lbl = el.getAttribute('title') || (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 48);
            if (lbl) el.setAttribute('aria-label', lbl);
        });
        widget.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            const t = e.target && e.target.closest && e.target.closest(selector);
            if (!t || t.tagName === 'BUTTON') return;
            e.preventDefault();
            t.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        });
    }

    // DOM builder helpers.
    //
    // IMPORTANT: never use innerHTML (or DOMParser / insertAdjacentHTML)
    // in this extension. lichess enforces Trusted Types, which makes
    // those sinks throw — the widget then never gets created at all
    // (it worked on chess.com only because chess.com doesn't enforce
    // TT). createElement + textContent are always allowed.
    function h(tag, opts, children) {
        const el = document.createElement(tag);
        opts = opts || {};
        if (opts.cls) el.className = opts.cls;
        if (opts.id) el.id = opts.id;
        if (opts.text !== undefined) el.textContent = opts.text;
        if (opts.style) el.style.cssText = opts.style;
        if (opts.attrs) for (const k in opts.attrs) el.setAttribute(k, opts.attrs[k]);
        const appendChild = (c) => {
            if (c === null || c === undefined) return;
            if (Array.isArray(c)) { c.forEach(appendChild); return; }
            el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
        };
        (children || []).forEach(appendChild);
        return el;
    }

    const THEME_LIST = [
        ['dark', 'DARK', 'linear-gradient(135deg, #0a0f19 0%, #00f2ff 100%)'],
        ['light', 'LIGHT', 'linear-gradient(135deg, #f5f5f5 0%, #00f2ff 100%)'],
        ['purple', 'PURPLE', 'linear-gradient(135deg, #0a0f19 0%, #a855f7 100%)'],
        ['green', 'GREEN', 'linear-gradient(135deg, #0a0f19 0%, #10b981 100%)'],
        ['orange', 'ORANGE', 'linear-gradient(135deg, #0a0f19 0%, #f97316 100%)'],
        ['gold', 'GOLD', 'linear-gradient(135deg, #171208 0%, #e3b341 100%)']
    ];
    const COLOR_LIST = [
        ['#00f2ff', 'CYAN'], ['#00ff88', 'GREEN'], ['#ff00ff', 'MAGENTA'],
        ['#ffff00', 'YELLOW'], ['#ff8800', 'ORANGE']
    ];

    function card(iconCls, icon, titleCls, title, descCls, descParts, extraCls, attrs) {
        return h('div', { cls: extraCls, attrs }, [
            h('div', { cls: iconCls, text: icon }),
            h('div', { cls: titleCls, text: title }),
            h('div', { cls: descCls }, descParts)
        ]);
    }

    function infoSection(icon, title, rows) {
        return h('div', { cls: 'info-section' }, [
            h('div', { cls: 'info-section-header' }, [
                h('div', { cls: 'info-section-icon', text: icon }),
                h('div', { cls: 'info-section-title', text: title })
            ]),
            h('div', { cls: 'info-section-body' }, rows)
        ]);
    }

    function infoRow(label, valueChildren, valueId, highlight) {
        const value = h('div', {
            cls: 'info-value' + (highlight ? ' highlight' : ''),
            id: valueId || null
        }, Array.isArray(valueChildren) ? valueChildren : [valueChildren]);
        return h('div', { cls: 'info-row' }, [
            h('div', { cls: 'info-label', text: label }),
            value
        ]);
    }

    // build the whole widget tree with createElement (see note above).
    // structure is identical to the old innerHTML template — same ids,
    // classes, and data attributes, so CSS and event wiring are unchanged.
    function buildWidgetDom() {
        const TABS = [['engine', 'ENGINE', '♞'], ['info', 'INFO', 'ⓘ'], ['style', 'STYLE', '✎'], ['arrow', 'ARROW', '➜'], ['eval', 'EVAL', '⚖']];
        const TOOLS = [
            ['highlight', '◎', 'Highlight Mode', false], ['arrow', '➜', 'Arrow Mode', true],
            ['color', '◐', 'Arrow Color', false], ['eval', '⚖', 'Eval Bar', true],
            ['theme', '◑', 'Themes', false], ['settings', '⚙', 'Settings', false]
        ];

        const ENGINE_PRESETS = [
            [0, '♟', 'BRONZE', '1000 ELO · STARTER'],
            [5, '♞', 'GOLD', '1600 ELO · CLUB'],
            [10, '♜', 'IM', '2200 ELO · MASTER'],
            [13, '♛', 'STOCKFISH', '3000 ELO · MAX']
        ];

        const enginePanel = h('div', { cls: 'tab-content active', attrs: { 'data-content': 'engine' } }, [
            h('div', { cls: 'widget-modes' }, [
                h('div', { cls: 'mode-btn threat', text: 'THREAT' }),
                h('div', { cls: 'mode-btn account active', text: 'ACCOUNT' }),
                h('div', { cls: 'mode-btn combat', text: 'COMBAT' })
            ]),
            h('div', { cls: 'section-label', style: 'margin:8px 10px 0;', text: 'SELECT ENGINE PRESET' }),
            h('div', { cls: 'engine-presets' }, ENGINE_PRESETS.map(([idx, glyph, name, sub]) =>
                h('div', { cls: 'engine-preset-card' + (idx === 0 ? ' active' : ''), attrs: { 'data-elo-index': String(idx) } }, [
                    h('span', { cls: 'engine-preset-avatar', text: glyph }),
                    h('div', { cls: 'engine-preset-meta' }, [
                        h('div', { cls: 'engine-preset-name', text: name }),
                        h('div', { cls: 'engine-preset-sub', text: sub })
                    ])
                ])
            )),
            h('div', { cls: 'widget-elo' }, [
                h('div', { cls: 'section-label', style: 'margin-bottom:5px;', text: 'PLAY STRENGTH' }),
                h('div', { cls: 'elo-slider' }, [
                    h('div', { cls: 'elo-arrow elo-step', attrs: { 'data-action': 'prev' }, text: '‹' }),
                    h('div', { cls: 'elo-display' }, [
                        h('div', { cls: 'elo-value', id: 'elo-value', text: '1000' }),
                        h('div', { cls: 'elo-label', id: 'elo-label', text: 'BRONZE' })
                    ]),
                    h('div', { cls: 'elo-arrow elo-step', attrs: { 'data-action': 'next' }, text: '›' })
                ]),
                h('div', { cls: 'elo-range-bar', id: 'elo-range-bar', attrs: { title: 'Drag or click to set ELO' } }, [
                    h('div', { cls: 'elo-range-track' }),
                    h('div', { cls: 'elo-range-fill', id: 'elo-range-fill' }),
                    h('div', { cls: 'elo-range-knob', id: 'elo-range-knob' })
                ]),
                h('div', { cls: 'elo-range-labels' }, [
                    h('span', { text: '1000 ELO' }),
                    h('span', { text: '3000 ELO' })
                ]),
                h('div', { cls: 'elo-advanced' }, [
                    h('button', { cls: 'advanced-btn', id: 'advanced-btn', text: 'ADVANCED' })
                ])
            ]),
            h('div', { cls: 'section-label', style: 'margin:8px 10px 0;', text: 'HUMAN MODEL · 0% STOCKFISH' }),
            h('div', { cls: 'profile-grid' }, profileList().map(p =>
                h('button', { cls: 'profile-card' + (p.id === 'augushtera' ? ' active' : ''), id: 'profile-' + p.id, attrs: { type: 'button', 'data-profile': p.id, title: p.tag } }, [
                    h('span', { cls: 'profile-name', text: p.label }),
                    h('span', { cls: 'profile-tag', text: p.tag })
                ])
            )),
            h('button', { cls: 'maia-toggle', id: 'maia-toggle', attrs: { type: 'button', title: 'Suggest the move a human at your rating would play — powered by the real Maia-2 neural network, bundled in the extension (works offline; heuristic fallback until loaded)' } }, [
                h('span', { cls: 'maia-toggle-icon', text: '♞' }),
                h('span', { cls: 'maia-toggle-label', text: 'MAIA · HUMAN MOVES' }),
                h('span', { cls: 'maia-toggle-state', id: 'maia-toggle-state', text: 'OFF' })
            ]),
            h('div', { cls: 'maia-model-row' }, [
                h('span', { cls: 'maia-model-status', id: 'maia-model-status', text: 'Maia-2 bundled in extension · no download needed' }),
                h('button', { cls: 'maia-download-btn', id: 'maia-download-btn', attrs: { type: 'button' }, text: 'LOAD MODEL' })
            ]),
            h('button', { cls: 'vision-toggle', id: 'vision-toggle', attrs: { type: 'button', title: 'Titan Vision: shade the squares your opponent attacks and predict their most likely human move (dashed violet arrow), powered by the active neural profile' } }, [
                h('span', { cls: 'vision-toggle-icon', text: '◎' }),
                h('span', { cls: 'vision-toggle-label', text: 'TITAN VISION · PREDICT + THREATS' }),
                h('span', { cls: 'vision-toggle-state', text: 'OFF' })
            ]),
            h('div', { cls: 'widget-actions' }, [
                h('div', { cls: 'action-btn hide', id: 'hide-btn', text: 'HIDE' }),
                h('div', { cls: 'action-btn auto active', id: 'auto-btn', text: 'AUTO' }),
                h('div', { cls: 'action-btn queue', id: 'queue-btn', text: 'QUEUE' })
            ]),
            h('div', { cls: 'engine-local-card' }, [
                h('span', { cls: 'engine-local-avatar', text: '♛' }),
                h('div', { cls: 'engine-local-meta' }, [
                    h('div', { cls: 'engine-local-title', text: 'STOCKFISH' }),
                    h('div', { cls: 'engine-local-sub', text: 'LOCAL · WASM ENGINE' })
                ]),
                h('span', { cls: 'engine-local-badge', id: 'engine-mode-badge', text: 'ACCOUNT' })
            ]),
            h('div', { cls: 'move-class' }, [
                h('span', { cls: 'move-class-badge bd-neutral', id: 'move-class-icon', text: '—' }),
                h('span', { cls: 'move-class-text', id: 'move-class-text', text: 'No suggestion yet' }),
                h('button', { cls: 'puzzle-hint-btn', id: 'puzzle-hint-btn', attrs: { type: 'button', title: 'Puzzle hint: piece square → destination → full move' }, text: 'HINT' })
            ]),
            h('div', { cls: 'top-moves' }, [
                h('div', { cls: 'section-label', text: 'TOP MOVES' }),
                [1, 2, 3].map(rank => h('div', { cls: 'top-move-row empty' }, [
                    h('div', { cls: 'top-move-main' }, [
                        h('span', { cls: 'top-move-dot rank-' + rank }),
                        h('span', { cls: 'top-move-text', text: '—' }),
                        h('span', { cls: 'top-move-pct', text: '' })
                    ]),
                    h('div', { cls: 'top-move-bar' }, [
                        h('div', { cls: 'top-move-bar-fill rank-' + rank })
                    ])
                ]))
            ]),
            h('div', { cls: 'review-section' }, [
                h('div', { cls: 'review-head' }, [
                    h('div', { cls: 'section-label', text: 'LIVE REVIEW' }),
                    h('span', { cls: 'review-accuracy', id: 'review-accuracy', text: 'ACC —' })
                ]),
                h('div', { cls: 'review-list', id: 'review-list' }, [
                    h('div', { cls: 'review-empty', text: 'Play a move — its grade appears here instantly' })
                ])
            ]),
            h('div', { cls: 'engine-active-pill', id: 'engine-active-pill', text: 'STOCKFISH ACTIVE' }),
            h('div', { cls: 'engine-status-line', id: 'engine-status-line', text: 'Connected · live arrows' }),
            h('div', { cls: 'engine-chips' }, [
                h('div', { cls: 'engine-chip' }, [
                    h('span', { cls: 'engine-chip-label', text: 'ENGINE' }),
                    h('span', { cls: 'engine-chip-value', text: 'LOCAL' })
                ]),
                h('div', { cls: 'engine-chip' }, [
                    h('span', { cls: 'engine-chip-label', text: 'EVAL BAR' }),
                    h('span', { cls: 'engine-chip-value', id: 'engine-chip-eval-value', text: 'ON' })
                ]),
                h('div', { cls: 'engine-chip' }, [
                    h('span', { cls: 'engine-chip-label', text: 'TOP MOVES' }),
                    h('span', { cls: 'engine-chip-value', id: 'engine-chip-top3-value', text: 'ON' })
                ])
            ])
        ]);

        const infoPanel = h('div', { cls: 'tab-content', style: 'display:none;', attrs: { 'data-content': 'info' } }, [
            h('div', { cls: 'info-container' }, [
                infoSection('♛', 'Engine', [
                    infoRow('ENGINE', 'STOCKFISH (LOCAL)', null, true),
                    infoRow('STATUS', [
                        h('span', { cls: 'status-dot' }),
                        h('span', { cls: 'status-text', text: 'Starting…' })
                    ], 'info-status'),
                    infoRow('CURRENT ELO', '1000', 'info-elo', true),
                    infoRow('ELO RANGE', '1000 — 3000')
                ]),
                infoSection('◎', 'Display', [
                    infoRow('ARROW MODE', 'Arrow', 'info-arrow-mode'),
                    infoRow('ARROW COLOR', [
                        h('span', { cls: 'color-indicator', style: 'background:#00f2ff;' }),
                        h('span', { text: 'Cyan' })
                    ], 'info-arrow-color'),
                    infoRow('EVAL BAR', 'On', 'info-eval-bar'),
                    infoRow('PLAY STYLE', 'Balanced', 'info-play-style'),
                    infoRow('VERSION', [
                        h('span', { cls: 'info-version-badge' }, [
                            h('span', { cls: 'info-version-dot' }),
                            'v1.5.1'
                        ])
                    ])
                ]),
                h('div', { cls: 'info-section', style: 'background:transparent;border:none;' }, [
                    h('div', { cls: 'info-unlocked-card' }, [
                        h('div', { cls: 'info-unlocked-icon', text: '♞' }),
                        h('div', { cls: 'info-unlocked-title', text: 'ALL FEATURES UNLOCKED' }),
                        h('div', { cls: 'info-unlocked-desc' }, [
                            'ELO 1000–3000 · Eval Bar · Play Styles',
                            h('br'),
                            'Local Stockfish · No account needed'
                        ])
                    ])
                ])
            ])
        ]);

        const stylePanel = h('div', { cls: 'tab-content', style: 'display:none;', attrs: { 'data-content': 'style' } }, [
            h('div', { cls: 'arrow-section' }, [
                h('div', { cls: 'section-label', text: 'PLAY STYLE' }),
                h('div', { cls: 'play-style-grid' }, [
                    card('play-style-icon', '⚔', 'play-style-title', 'AGGRESSIVE', 'play-style-desc', ['Hunts wins,', h('br'), 'avoids draws'], 'play-style-card', { 'data-style': 'aggressive' }),
                    card('play-style-icon', '⚖', 'play-style-title', 'BALANCED', 'play-style-desc', ['Solid,', h('br'), 'engine default'], 'play-style-card active', { 'data-style': 'balanced' }),
                    card('play-style-icon', '⛨', 'play-style-title', 'DEFENSIVE', 'play-style-desc', ['Drawish,', h('br'), 'stays solid'], 'play-style-card', { 'data-style': 'defensive' })
                ]),
                h('div', { cls: 'style-note', text: 'Changes how the engine values draws vs. winning chances.' })
            ])
        ]);

        const arrowPanel = h('div', { cls: 'tab-content', style: 'display:none;', attrs: { 'data-content': 'arrow' } }, [
            h('div', { cls: 'arrow-section' }, [
                h('div', { cls: 'section-label', text: 'ARROW MODE' }),
                h('div', { cls: 'arrow-mode-grid' }, [
                    card('arrow-mode-icon', '☀', 'arrow-mode-title', 'HIGHLIGHT', 'arrow-mode-desc', ['Square highlights'], 'arrow-mode-card', { 'data-mode': 'highlight' }),
                    card('arrow-mode-icon', '➜', 'arrow-mode-title', 'ARROW', 'arrow-mode-desc', ['Directional arrows'], 'arrow-mode-card active', { 'data-mode': 'arrow' })
                ])
            ]),
            h('div', { cls: 'arrow-section' }, [
                h('div', { cls: 'section-label', text: 'SUGGESTED MOVES' }),
                h('div', { cls: 'arrow-mode-grid' }, [
                    card('eval-toggle-icon', '➜', 'eval-toggle-title', 'SINGLE', 'eval-toggle-desc', ['Best move only'], 'eval-toggle-card multi-toggle-card', { 'data-multi': 'false' }),
                    card('eval-toggle-icon', '▦', 'eval-toggle-title', 'TOP 3', 'eval-toggle-desc', ['3 moves + %'], 'eval-toggle-card multi-toggle-card active', { 'data-multi': 'true' })
                ]),
                h('div', { cls: 'style-note', text: '!! needs a sacrifice or the only good move; badges use Stockfish eval — a heuristic, not chess.com classification.' })
            ]),
            h('div', { cls: 'arrow-section' }, [
                h('div', { cls: 'section-label', text: 'ARROW STYLE' }),
                h('div', { cls: 'arrow-style-grid' }, [
                    ['classic', '➜', 'CLASSIC'], ['center', '⌖', 'CENTER TIP'],
                    ['spear', '➤', 'SPEAR'], ['rail', '▬', 'HOLLOW RAIL']
                ].map(([style, icon, label], i) =>
                    h('div', { cls: 'arrow-style-card' + (i === 0 ? ' active' : ''), attrs: { 'data-arrow-style': style } }, [
                        h('div', { cls: 'arrow-style-icon', text: icon }),
                        h('div', { cls: 'arrow-style-title', text: label })
                    ])
                ))
            ]),
            h('div', { cls: 'arrow-section' }, [
                h('div', { cls: 'section-label', text: 'ARROW COLOR' }),
                h('div', { cls: 'arrow-color-grid' }, COLOR_LIST.map(([color, name], i) =>
                    h('div', { cls: 'arrow-color-card' + (i === 0 ? ' selected' : ''), attrs: { 'data-color': color } }, [
                        h('div', { cls: 'arrow-color-preview', style: `background:${color};` }),
                        h('div', { cls: 'arrow-color-name', text: name })
                    ])
                ))
            ])
        ]);

        const evalPanel = h('div', { cls: 'tab-content', style: 'display:none;', attrs: { 'data-content': 'eval' } }, [
            h('div', { cls: 'eval-section' }, [
                h('div', { cls: 'section-label', text: 'EVALUATION BAR' }),
                h('div', { cls: 'eval-toggle-grid' }, [
                    card('eval-toggle-icon', '☾', 'eval-toggle-title', 'OFF', 'eval-toggle-desc', ['Hide board bar'], 'eval-toggle-card', { 'data-eval': 'false' }),
                    card('eval-toggle-icon', '▥', 'eval-toggle-title', 'ON', 'eval-toggle-desc', ['Show board bar'], 'eval-toggle-card active', { 'data-eval': 'true' })
                ]),
                h('div', { cls: 'eval-live', id: 'eval-live' }, [
                    h('div', { cls: 'eval-live-bar' }, [
                        h('div', { cls: 'eval-live-fill', id: 'eval-live-fill' })
                    ]),
                    h('div', { cls: 'eval-live-meta' }, [
                        h('span', { cls: 'eval-live-score', id: 'eval-score', text: '—' }),
                        h('span', { cls: 'eval-live-depth', id: 'eval-depth' })
                    ]),
                    h('div', { cls: 'eval-live-caption', text: "From your side · + means you're better" })
                ])
            ]),
            h('div', { cls: 'eval-section' }, [
                h('div', { cls: 'section-label', text: 'THEME' }),
                h('div', { cls: 'theme-grid-compact' }, THEME_LIST.map(([theme, name, gradient], i) =>
                    h('div', { cls: 'theme-card' + (i === 0 ? ' active' : ''), attrs: { 'data-theme': theme } }, [
                        h('div', { cls: 'theme-preview-compact', style: `background: ${gradient};` }),
                        h('div', { cls: 'theme-name-compact', text: name })
                    ])
                ))
            ])
        ]);

        const advancedPanel = h('div', { cls: 'widget-advanced', id: 'widget-advanced' }, [
            h('div', { cls: 'advanced-header' }, [
                h('div', { cls: 'advanced-title', text: 'ADVANCED SETTINGS' }),
                h('button', { cls: 'advanced-close', text: '×' })
            ]),
            h('div', { cls: 'advanced-body' }, [
                h('div', { cls: 'advanced-section' }, [
                    h('div', { cls: 'advanced-label', text: 'THEME' }),
                    h('div', { cls: 'theme-grid' }, THEME_LIST.map(([theme, name, gradient], i) =>
                        h('div', { cls: 'theme-option' + (i === 0 ? ' active' : ''), attrs: { 'data-theme': theme } }, [
                            h('div', { cls: 'theme-preview', style: `background: ${gradient};` }),
                            h('div', { cls: 'theme-name', text: name })
                        ])
                    ))
                ]),
                h('div', { cls: 'advanced-section' }, [
                    h('div', { cls: 'advanced-label', text: 'ARROW COLOR' }),
                    h('div', { cls: 'color-grid-advanced' }, COLOR_LIST.map(([color], i) =>
                        h('div', {
                            cls: 'color-box-advanced' + (i === 0 ? ' selected' : ''),
                            attrs: { 'data-color': color },
                            style: `background:${color};`
                        })
                    ))
                ])
            ])
        ]);

        const root = document.createElement('div');
        root.appendChild(h('div', { cls: 'widget-header' }, [
            h('div', { cls: 'widget-title', text: 'TITAN CHESS' }),
            h('span', { cls: 'header-status-pill starting', id: 'header-status-pill' }, [
                h('span', { cls: 'widget-status', id: 'widget-status-dot' }),
                h('span', { id: 'header-status-text', text: 'STARTING' })
            ]),
            h('button', { cls: 'widget-stream-btn', id: 'stream-toggle', attrs: { type: 'button', title: 'Stream Mode — minimal overlay for streaming (single arrow, slim panel)' }, text: '◉' }),
            h('button', { cls: 'widget-minimize', attrs: { title: 'Minimize' }, text: '−' })
        ]));
        root.appendChild(h('div', { cls: 'widget-body' }, [
            h('div', { cls: 'widget-tabs' }, TABS.map(([name, label, icon], i) =>
                h('div', { cls: 'widget-tab' + (i === 0 ? ' active' : ''), attrs: { 'data-tab': name, title: label } }, [
                    h('span', { cls: 'tab-icon', text: icon }),
                    label
                ])
            )),
            h('div', { cls: 'tab-content-container' }, [enginePanel, infoPanel, stylePanel, arrowPanel, evalPanel]),
            h('div', { cls: 'widget-toolbar' }, TOOLS.map(([tool, icon, title, active]) =>
                h('div', { cls: 'tool-icon' + (active ? ' active' : ''), attrs: { 'data-tool': tool, title }, text: icon })
            ))
        ]));
        root.appendChild(advancedPanel);
        return root;
    }

    // drag-to-move: mousedown on header starts tracking,
    // mousemove updates position, mouseup stops.
    // we set right:auto so the widget doesn't fight its
    // default CSS positioning during drag.
    function makeWidgetDraggable() {
            const widget = document.getElementById('titan-widget');
            const header = widget.querySelector('.widget-header');
            let isDragging = false, startX, startY, startLeft, startTop;
            let rafId = null, pendingX = 0, pendingY = 0;

            function onStart(x, y) {
                isDragging = true;
                widget.classList.add('dragging');
                const rect = widget.getBoundingClientRect();
                startX = x; startY = y;
                startLeft = rect.left; startTop = rect.top;
            }

            // position writes are batched into requestAnimationFrame so
            // mousemove bursts don't force layout more than once/frame —
            // this is what makes the drag feel glued to the cursor.
            function onMove(x, y) {
                if (!isDragging) return;
                pendingX = x; pendingY = y;
                if (rafId !== null) return;
                rafId = requestAnimationFrame(() => {
                    rafId = null;
                    if (!isDragging) return;
                    // clamp inside the viewport so the widget can
                    // never be dragged (and lost) off-screen
                    const maxLeft = Math.max(4, window.innerWidth - 90);
                    const maxTop = Math.max(4, window.innerHeight - 70);
                    const newLeft = Math.max(4, Math.min(startLeft + pendingX - startX, maxLeft));
                    const newTop = Math.max(4, Math.min(startTop + pendingY - startY, maxTop));
                    widget.style.left = newLeft + 'px';
                    widget.style.top = newTop + 'px';
                    widget.style.right = 'auto';
                });
            }

            function onEnd() {
                if (isDragging) {
                    isDragging = false;
                    widget.classList.remove('dragging');
                    if (rafId !== null) {
                        cancelAnimationFrame(rafId); rafId = null;
                        // flush the final position before persisting
                        const maxLeft = Math.max(4, window.innerWidth - 90);
                        const maxTop = Math.max(4, window.innerHeight - 70);
                        widget.style.left = Math.max(4, Math.min(startLeft + pendingX - startX, maxLeft)) + 'px';
                        widget.style.top = Math.max(4, Math.min(startTop + pendingY - startY, maxTop)) + 'px';
                        widget.style.right = 'auto';
                    }
                    // remember where the user parked the panel
                    const l = parseFloat(widget.style.left), tp = parseFloat(widget.style.top);
                    if (isFinite(l) && isFinite(tp)) {
                        try { chrome.storage.local.set({ widgetPos: { left: l, top: tp } }); } catch (e) {}
                    }
                }
            }

            // Mouse events
            header.addEventListener('mousedown', (e) => {
                if (e.target.classList.contains('widget-minimize')) return;
                onStart(e.clientX, e.clientY);
                e.preventDefault();
            });
            document.addEventListener('mousemove', (e) => onMove(e.clientX, e.clientY));
            document.addEventListener('mouseup', onEnd);

            // Touch events (mobile)
            header.addEventListener('touchstart', (e) => {
                if (e.target.classList.contains('widget-minimize')) return;
                const touch = e.touches[0];
                onStart(touch.clientX, touch.clientY);
                e.preventDefault();
            }, { passive: false });
            document.addEventListener('touchmove', (e) => {
                if (!isDragging) return;
                const touch = e.touches[0];
                onMove(touch.clientX, touch.clientY);
                e.preventDefault();
            }, { passive: false });
            document.addEventListener('touchend', onEnd);
        }




    // wire up all interactive elements in the widget.
    // this is a big function because there are a lot of controls.
    // each section is grouped by feature area.
    function setupWidgetEvents() {
        const widget = document.getElementById('titan-widget');

        // sync the elo display (number + label) with currentEloIndex,
        // push the new value to the engine, and persist it.
        // also clears arrows because the old suggestion is now invalid.
        function updateEloDisplay() {
            const eloValue = widget.querySelector('#elo-value');
            const eloLabel = widget.querySelector('#elo-label');
            if (eloValue) eloValue.textContent = Eng.ELO_LEVELS[currentEloIndex];
            if (eloLabel) eloLabel.textContent = Eng.ELO_LABELS[currentEloIndex];
            // replay the pop animation on every change (reflow restarts it)
            const eloDisplay = widget.querySelector('.elo-display');
            if (eloDisplay) { eloDisplay.classList.remove('pop'); void eloDisplay.offsetWidth; eloDisplay.classList.add('pop'); }
            const rangePct = (currentEloIndex / (Eng.ELO_LEVELS.length - 1)) * 100;
            const rangeFill = widget.querySelector('#elo-range-fill');
            if (rangeFill) rangeFill.style.width = rangePct + '%';
            const rangeKnob = widget.querySelector('#elo-range-knob');
            if (rangeKnob) rangeKnob.style.left = `calc(${rangePct}% - 8px)`;
            widget.querySelectorAll('.engine-preset-card').forEach(c => {
                c.classList.toggle('active', parseInt(c.dataset.eloIndex, 10) === currentEloIndex);
            });
            Eng.setElo(String(Eng.ELO_LEVELS[currentEloIndex]));
            chrome.storage.local.set({ elo: String(Eng.ELO_LEVELS[currentEloIndex]) });
            D.clearArrows();
            T.currentFen = '';  // force re-analysis on next poll
            updateInfoDisplay();
        }

        // elo slider: «/‹/›/» buttons navigate through levels.
        // first/last jump to min/max, prev/next step by one.
        widget.querySelectorAll('.elo-arrow').forEach(arrow => {
            arrow.addEventListener('click', function () {
                const action = this.dataset.action;
                if (action === 'first') currentEloIndex = 0;
                else if (action === 'prev') currentEloIndex = Math.max(0, currentEloIndex - 1);
                else if (action === 'next') currentEloIndex = Math.min(Eng.ELO_LEVELS.length - 1, currentEloIndex + 1);
                else if (action === 'last') currentEloIndex = Eng.ELO_LEVELS.length - 1;
                updateEloDisplay();
            });
        });

        // minimize: collapses the widget body, keeps header visible
        const minimizeBtn = widget.querySelector('.widget-minimize');
        if (minimizeBtn) minimizeBtn.addEventListener('click', function () {
            const minimized = widget.classList.toggle('minimized');
            this.textContent = minimized ? '+' : '−';
        });

        // hide: fade/scale out smoothly, then fully hide the widget
        // (user needs to reload page to get it back)
        const hideBtn = widget.querySelector('#hide-btn');
        if (hideBtn) hideBtn.addEventListener('click', () => {
            widget.classList.add('hiding');
            setTimeout(() => { widget.classList.remove('hiding'); widget.classList.add('hidden'); }, 260);
        });

        // auto mode toggle: when active, engine analyzes automatically
        const autoBtn = widget.querySelector('#auto-btn');
        if (autoBtn) autoBtn.addEventListener('click', function () {
            this.classList.toggle('active');
            showStatusNotification(this.classList.contains('active') ? 'AUTO: ON' : 'AUTO: OFF');
        });

        // Maia human-moves toggle
        const maiaBtn = widget.querySelector('#maia-toggle');
        if (maiaBtn) maiaBtn.addEventListener('click', () => setMaiaEnabled(!T.maiaMode));

        // mode switching: account / combat / threat
        // these are mutually exclusive — clicking one deactivates the others.
        // combat mode uses COMBAT_CONFIG (higher depth/skill).
        // threat mode currently behaves like account mode.
        // account mode is the default (normal elo-limited play).
        widget.querySelectorAll('.mode-btn').forEach(btn => {
            btn.addEventListener('click', function () {
                const mode = this.classList.contains('combat') ? 'combat' :
                             this.classList.contains('threat') ? 'threat' : 'account';
                widget.querySelectorAll('.mode-btn').forEach(b => b.classList.remove('active'));
                this.classList.add('active');
                T.currentMode = mode;
                T.combatMode = (mode === 'combat');
                if (T.combatMode) {
                    Eng.applyCombatConfig();
                    showStatusNotification('COMBAT MODE: ON');
                } else if (mode === 'threat') {
                    showStatusNotification('THREAT MODE');
                } else {
                    Eng.setElo(T.currentElo);
                    showStatusNotification('ACCOUNT MODE');
                }
                D.clearArrows();
                T.currentFen = '';
                chrome.storage.local.set({ engineMode: mode });
                updateInfoDisplay();
            });
        });

        // queue toggle: pre-analyze during opponent's turn.
        // stores moves in T.moveQueue for display.
        const queueBtn = widget.querySelector('#queue-btn');
        if (queueBtn) queueBtn.addEventListener('click', function () {
            T.queueMode = !T.queueMode;
            this.classList.toggle('active', T.queueMode);
            T.moveQueue = [];
            updateQueueDisplay();
            showStatusNotification(T.queueMode ? 'QUEUE: ON' : 'QUEUE: OFF');
            chrome.storage.local.set({ queueMode: T.queueMode });
        });

        // tab switching with an animated container height so the
        // panel glides between tabs instead of snapping (panels have
        // very different heights). we toggle both classList AND
        // style.display because host CSS can override one but not both.
        function switchTab(tabName) {
            const container = widget.querySelector('.tab-content-container');
            const fromH = container ? container.offsetHeight : 0;

            widget.querySelectorAll('.widget-tab').forEach(tb => tb.classList.toggle('active', tb.dataset.tab === tabName));
            widget.querySelectorAll('.widget-icon').forEach(i => i.classList.toggle('active', i.dataset.icon === tabName));
            widget.querySelectorAll('.tab-content').forEach(c => {
                const on = c.dataset.content === tabName;
                c.classList.toggle('active', on);
                c.style.display = on ? 'block' : 'none';
            });

            if (container && fromH > 0) {
                const panel = widget.querySelector(`.tab-content[data-content="${tabName}"]`);
                const toH = panel ? panel.offsetHeight : fromH;
                if (Math.abs(toH - fromH) > 2) {
                    container.style.height = fromH + 'px';
                    container.style.overflow = 'hidden';
                    requestAnimationFrame(() => {
                        container.style.transition = 'height 0.32s cubic-bezier(0.22, 1, 0.36, 1)';
                        container.style.height = toH + 'px';
                    });
                    setTimeout(() => {
                        container.style.height = '';
                        container.style.transition = '';
                        container.style.overflow = '';
                    }, 360);
                }
            }
        }

        widget.querySelectorAll('.widget-tab').forEach(tab => {
            tab.addEventListener('click', function () { switchTab(this.dataset.tab); });
        });

        // icon switching — delegates to switchTab
        widget.querySelectorAll('.widget-icon[data-icon]').forEach(icon => {
            icon.addEventListener('click', function () { switchTab(this.dataset.icon); });
        });

        // bottom toolbar: quick actions without switching tabs.
        // highlight/arrow toggle the draw mode.
        // color cycles through the 5 preset colors.
        // eval toggles the board eval bar.
        // theme/settings open the advanced panel.
        widget.querySelectorAll('.tool-icon[data-tool]').forEach(icon => {
            icon.addEventListener('click', function () {
                const tool = this.dataset.tool;
                if (tool === 'highlight' || tool === 'arrow') {
                    widget.querySelectorAll('.tool-icon[data-tool="highlight"], .tool-icon[data-tool="arrow"]').forEach(i => i.classList.remove('active'));
                    this.classList.add('active');
                    T.arrowMode = tool === 'arrow' ? 'arrow' : 'highlight';
                    chrome.storage.local.set({ arrowMode: T.arrowMode });
                    showStatusNotification(`ARROW MODE: ${T.arrowMode.toUpperCase()}`);
                    if (T.arrows.length) D.draw(true);
                    updateInfoDisplay();
                } else if (tool === 'eval') {
                    setEvalEnabled(!T.evalBarEnabled);
                    showStatusNotification(`EVAL BAR: ${T.evalBarEnabled ? 'ON' : 'OFF'}`);
                } else if (tool === 'color') {
                    // cycle through colors on each click
                    const colors = ['#00f2ff', '#00ff88', '#ff00ff', '#ffff00', '#ff8800'];
                    const names = ['CYAN', 'GREEN', 'MAGENTA', 'YELLOW', 'ORANGE'];
                    const idx = colors.indexOf(T.arrowColor);
                    const next = (idx + 1) % colors.length;
                    T.arrowColor = colors[next];
                    chrome.storage.local.set({ arrowColor: T.arrowColor });
                    showStatusNotification(`ARROW COLOR: ${names[next]}`);
                    if (T.arrows.length) D.draw(true);
                    updateInfoDisplay();
                } else if (tool === 'theme' || tool === 'settings') {
                    const panel = widget.querySelector('#widget-advanced');
                    if (panel) panel.classList.add('open');
                }
            });
        });

        // advanced panel open/close (class-based so CSS can transition it)
        const advPanel = widget.querySelector('#widget-advanced');
        const advClose = widget.querySelector('.advanced-close');
        if (advClose) advClose.addEventListener('click', () => advPanel && advPanel.classList.remove('open'));
        const advBtn = widget.querySelector('#advanced-btn');
        if (advBtn) advBtn.addEventListener('click', () => advPanel && advPanel.classList.add('open'));

        // theme selection from advanced panel.
        // syncs with the compact theme cards in the eval tab too.
        widget.querySelectorAll('.theme-option').forEach(opt => {
            opt.addEventListener('click', function () {
                widget.querySelectorAll('.theme-option').forEach(o => o.classList.remove('active'));
                this.classList.add('active');
                const theme = this.dataset.theme;
                chrome.storage.local.set({ theme });
                applyTheme(theme);
                // keep compact cards in sync
                widget.querySelectorAll('.theme-card').forEach(c => { c.classList.remove('active'); if (c.dataset.theme === theme) c.classList.add('active'); });
                showStatusNotification(`THEME: ${theme.toUpperCase()}`);
            });
        });

        // theme selection from compact cards (eval tab).
        // syncs with the advanced panel theme options.
        widget.querySelectorAll('.theme-card').forEach(card => {
            card.addEventListener('click', function () {
                const theme = this.dataset.theme;
                widget.querySelectorAll('.theme-card').forEach(c => c.classList.remove('active'));
                this.classList.add('active');
                widget.querySelectorAll('.theme-option').forEach(o => { o.classList.remove('active'); if (o.dataset.theme === theme) o.classList.add('active'); });
                chrome.storage.local.set({ theme });
                applyTheme(theme);
                showStatusNotification(`THEME: ${theme.toUpperCase()}`);
            });
        });

        // arrow color from advanced panel
        widget.querySelectorAll('.color-box-advanced').forEach(box => {
            box.addEventListener('click', function () {
                T.arrowColor = this.dataset.color;
                widget.querySelectorAll('.color-box-advanced').forEach(b => b.classList.remove('selected'));
                this.classList.add('selected');
                chrome.storage.local.set({ arrowColor: T.arrowColor });
                if (T.arrows.length) D.draw(true);
                updateInfoDisplay();
            });
        });

        // arrow mode cards (arrow tab)
        widget.querySelectorAll('.arrow-mode-card').forEach(card => {
            card.addEventListener('click', function () {
                T.arrowMode = this.dataset.mode;
                widget.querySelectorAll('.arrow-mode-card').forEach(c => c.classList.remove('active'));
                this.classList.add('active');
                // sync toolbar icons
                widget.querySelectorAll('.tool-icon[data-tool="highlight"], .tool-icon[data-tool="arrow"]').forEach(i => i.classList.remove('active'));
                const toolIcon = widget.querySelector(`.tool-icon[data-tool="${T.arrowMode}"]`);
                if (toolIcon) toolIcon.classList.add('active');
                chrome.storage.local.set({ arrowMode: T.arrowMode });
                showStatusNotification(`ARROW MODE: ${T.arrowMode.toUpperCase()}`);
                if (T.arrows.length) D.draw(true);
                updateInfoDisplay();
            });
        });

        // arrow color cards (arrow tab).
        // syncs with the advanced panel color boxes.
        widget.querySelectorAll('.arrow-color-card').forEach(card => {
            card.addEventListener('click', function () {
                T.arrowColor = this.dataset.color;
                widget.querySelectorAll('.arrow-color-card').forEach(c => c.classList.remove('selected'));
                this.classList.add('selected');
                // sync advanced panel
                widget.querySelectorAll('.color-box-advanced').forEach(b => b.classList.remove('selected'));
                const advBox = widget.querySelector(`.color-box-advanced[data-color="${T.arrowColor}"]`);
                if (advBox) advBox.classList.add('selected');
                chrome.storage.local.set({ arrowColor: T.arrowColor });
                const names = { '#00f2ff': 'CYAN', '#00ff88': 'GREEN', '#ff00ff': 'MAGENTA', '#ffff00': 'YELLOW', '#ff8800': 'ORANGE' };
                showStatusNotification(`ARROW COLOR: ${names[T.arrowColor] || 'CUSTOM'}`);
                if (T.arrows.length) D.draw(true);
                updateInfoDisplay();
            });
        });

        // eval toggle cards (EVAL tab)
        widget.querySelectorAll('.eval-toggle-card').forEach(card => {
            card.addEventListener('click', function () {
                const enabled = this.dataset.eval === 'true';
                setEvalEnabled(enabled);
                showStatusNotification(`EVAL BAR: ${enabled ? 'ON' : 'OFF'}`);
            });
        });

        // suggested-moves toggle cards (ARROW tab): single vs top-3 MultiPV
        widget.querySelectorAll('.multi-toggle-card').forEach(card => {
            card.addEventListener('click', function () {
                const enabled = this.dataset.multi === 'true';
                setMultiPvEnabled(enabled);
                showStatusNotification(enabled ? 'TOP MOVES: ON' : 'TOP MOVES: OFF');
            });
        });

        // engine preset cards (ENGINE tab): jump straight to an ELO level
        widget.querySelectorAll('.engine-preset-card').forEach(card => {
            card.addEventListener('click', function () {
                currentEloIndex = parseInt(this.dataset.eloIndex, 10);
                updateEloDisplay();
            });
        });

        // ELO range bar: click sets the level by position on the track
        const eloRangeBar = widget.querySelector('#elo-range-bar');
        if (eloRangeBar) eloRangeBar.addEventListener('click', function (e) {
            const r = this.getBoundingClientRect();
            if (!r.width) return;
            const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
            currentEloIndex = Math.round(ratio * (Eng.ELO_LEVELS.length - 1));
            updateEloDisplay();
        });

        // arrow style cards (ARROW tab)
        widget.querySelectorAll('.arrow-style-card').forEach(card => {
            card.addEventListener('click', function () {
                T.arrowStyle = this.dataset.arrowStyle;
                widget.querySelectorAll('.arrow-style-card').forEach(c => c.classList.remove('active'));
                this.classList.add('active');
                chrome.storage.local.set({ arrowStyle: T.arrowStyle });
                const names = { classic: 'CLASSIC', center: 'CENTER TIP', spear: 'SPEAR', rail: 'HOLLOW RAIL' };
                showStatusNotification(`ARROW STYLE: ${names[T.arrowStyle] || T.arrowStyle.toUpperCase()}`);
                if (T.arrows.length) D.draw(true);
            });
        });

        // Maia-2 model download button (ENGINE tab): one-time
        // bundled model read (maia/models/) in the offscreen worker
        const maiaDownloadBtn = widget.querySelector('#maia-download-btn');
        if (maiaDownloadBtn) maiaDownloadBtn.addEventListener('click', function () {
            if (Eng && Eng.ensureMaiaModel) Eng.ensureMaiaModel();
            syncMaiaStatus();
            showStatusNotification('MAIA-2: LOADING BUNDLED MODEL…');
        });

        // stream mode toggle (widget header): minimal overlay
        const streamBtn = widget.querySelector('#stream-toggle');
        if (streamBtn) streamBtn.addEventListener('click', function () {
            const on = !T.streamMode;
            setStreamEnabled(on);
            showStatusNotification(on ? 'STREAM MODE: ON' : 'STREAM MODE: OFF');
        });

        // human neural profile cards (ENGINE tab)
        widget.querySelectorAll('.profile-card').forEach(card => {
            card.addEventListener('click', function () {
                setMaiaProfile(this.dataset.profile);
            });
        });

        // Titan Vision toggle (ENGINE tab)
        const visionBtn = widget.querySelector('#vision-toggle');
        if (visionBtn) visionBtn.addEventListener('click', function () {
            const on = !T.visionMode;
            setVisionEnabled(on);
            showStatusNotification(on ? 'TITAN VISION: ON' : 'TITAN VISION: OFF');
        });

        // puzzle hint button (visible in puzzle context)
        const hintBtn = widget.querySelector('#puzzle-hint-btn');
        if (hintBtn) hintBtn.addEventListener('click', function () {
            cyclePuzzleHint();
        });

        // play style cards (STYLE tab) — applied to the engine as a
        // Contempt value via Eng.setPlayStyle(), persisted for next load.
        widget.querySelectorAll('.play-style-card').forEach(card => {
            card.addEventListener('click', function () {
                T.playStyle = this.dataset.style;
                widget.querySelectorAll('.play-style-card').forEach(c => c.classList.remove('active'));
                this.classList.add('active');
                Eng.setPlayStyle(T.playStyle);
                chrome.storage.local.set({ playStyle: T.playStyle });
                showStatusNotification(`PLAY STYLE: ${(Eng.PLAY_STYLES[T.playStyle] || {}).label || T.playStyle.toUpperCase()}`);
                updateInfoDisplay();
            });
        });
    }

    // restore saved preferences from chrome.storage.
    // runs once after widget creation. if you add a new
    // persisted setting, load it here and apply it to the UI.
    function loadWidgetSettings() {
        chrome.storage.local.get(['elo', 'arrowMode', 'arrowColor', 'theme', 'engineMode', 'queueMode', 'playStyle', 'evalBarEnabled', 'multiPvEnabled', 'arrowStyle', 'maiaMode', 'streamMode', 'maiaModelState', 'maiaProfile', 'visionMode', 'widgetPos'], (result) => {
            const widget = document.getElementById('titan-widget');
            if (!widget) return;

            // restore elo level
            if (result.elo) {
                const idx = Eng.ELO_LEVELS.indexOf(parseInt(result.elo));
                if (idx !== -1) {
                    currentEloIndex = idx;
                    const v = widget.querySelector('#elo-value'), l = widget.querySelector('#elo-label');
                    if (v) v.textContent = Eng.ELO_LEVELS[idx];
                    if (l) l.textContent = Eng.ELO_LABELS[idx];
                }
            }

            // restore arrow mode (arrow or highlight)
            if (result.arrowMode) {
                T.arrowMode = result.arrowMode;
                widget.querySelectorAll('.tool-icon[data-tool="highlight"], .tool-icon[data-tool="arrow"]').forEach(i => i.classList.remove('active'));
                const toolIcon = widget.querySelector(`.tool-icon[data-tool="${result.arrowMode}"]`);
                if (toolIcon) toolIcon.classList.add('active');
                const modeCard = widget.querySelector(`.arrow-mode-card[data-mode="${result.arrowMode}"]`);
                if (modeCard) { widget.querySelectorAll('.arrow-mode-card').forEach(c => c.classList.remove('active')); modeCard.classList.add('active'); }
            }

            // restore arrow color
            if (result.arrowColor) {
                T.arrowColor = result.arrowColor;
                const colorBox = widget.querySelector(`.color-box-advanced[data-color="${result.arrowColor}"]`);
                if (colorBox) { widget.querySelectorAll('.color-box-advanced').forEach(b => b.classList.remove('selected')); colorBox.classList.add('selected'); }
                const colorCard = widget.querySelector(`.arrow-color-card[data-color="${result.arrowColor}"]`);
                if (colorCard) { widget.querySelectorAll('.arrow-color-card').forEach(c => c.classList.remove('selected')); colorCard.classList.add('selected'); }
            }

            // restore engine mode (account / combat / threat)
            if (result.engineMode) {
                T.currentMode = result.engineMode;
                T.combatMode = (result.engineMode === 'combat');
                widget.querySelectorAll('.mode-btn').forEach(b => b.classList.remove('active'));
                const modeBtn = widget.querySelector(`.mode-btn.${result.engineMode}`);
                if (modeBtn) modeBtn.classList.add('active');
                if (T.combatMode && T.engineReady) Eng.applyCombatConfig();
            }

            // restore queue mode
            if (result.queueMode) {
                T.queueMode = result.queueMode;
                const qBtn = widget.querySelector('#queue-btn');
                if (qBtn) qBtn.classList.toggle('active', T.queueMode);
                updateQueueDisplay();
            }

            // restore play style (default: balanced). setPlayStyle()
            // stores it on T even before the engine is ready — setElo()
            // applies the Contempt value once Stockfish answers uciok.
            if (result.playStyle && Eng.PLAY_STYLES[result.playStyle]) {
                T.playStyle = result.playStyle;
                Eng.setPlayStyle(T.playStyle);
                widget.querySelectorAll('.play-style-card').forEach(c => c.classList.toggle('active', c.dataset.style === T.playStyle));
            }

            // restore top-moves mode (default: on)
            T.multiPvEnabled = result.multiPvEnabled !== false;
            syncMultiPvUi(T.multiPvEnabled);

            // restore dragged panel position (clamped to viewport)
            if (result.widgetPos && isFinite(result.widgetPos.left) && isFinite(result.widgetPos.top)) {
                const maxL = Math.max(4, window.innerWidth - 90);
                const maxT = Math.max(4, window.innerHeight - 70);
                widget.style.left = Math.max(4, Math.min(result.widgetPos.left, maxL)) + 'px';
                widget.style.top = Math.max(4, Math.min(result.widgetPos.top, maxT)) + 'px';
                widget.style.right = 'auto';
            }

            // restore Maia human-moves mode (default: off)
            T.maiaMode = !!result.maiaMode;
            syncMaiaUi(T.maiaMode);
            if (result.maiaModelState) T.maiaModelState = result.maiaModelState;
            syncMaiaStatus();
            if (result.maiaProfile) { T.maiaProfile = result.maiaProfile; T.maiaProfileExplicit = true; }
            syncProfileUi();
            if (result.visionMode !== undefined) T.visionMode = !!result.visionMode;
            syncVisionUi(T.visionMode);

            // restore stream mode (default: off)
            if (result.streamMode !== undefined) T.streamMode = !!result.streamMode;
            syncStreamUi(T.streamMode);

            // restore eval bar (default: on — it's unlocked for everyone)
            T.evalBarEnabled = result.evalBarEnabled !== false;
            syncEvalUi(T.evalBarEnabled);
            if (D.updateEvalBar) D.updateEvalBar();

            // restore arrow style
            if (result.arrowStyle) {
                T.arrowStyle = result.arrowStyle;
                widget.querySelectorAll('.arrow-style-card').forEach(c => c.classList.toggle('active', c.dataset.arrowStyle === T.arrowStyle));
            }

            // restore theme (default: gold)
            const theme = result.theme || 'gold';
            applyTheme(theme);
            const themeOpt = widget.querySelector(`.theme-option[data-theme="${theme}"]`);
            if (themeOpt) { widget.querySelectorAll('.theme-option').forEach(o => o.classList.remove('active')); themeOpt.classList.add('active'); }
            const themeCard = widget.querySelector(`.theme-card[data-theme="${theme}"]`);
            if (themeCard) { widget.querySelectorAll('.theme-card').forEach(c => c.classList.remove('active')); themeCard.classList.add('active'); }

            updateInfoDisplay();
            updateEvalDisplay();
        });
    }

    // pulsing "thinking" state on the engine pill while Stockfish
    // searches — restores the connected/offline label afterwards
    function setAnalyzing(active) {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const pill = widget.querySelector('#engine-active-pill');
        if (!pill) return;
        pill.classList.toggle('thinking', !!active);
        if (pill.classList.contains('offline')) {
            pill.textContent = 'ENGINE OFFLINE';
        } else if (active) {
            pill.textContent = T.maiaMode ? 'MAIA THINKING…' : 'ANALYZING…';
        } else {
            pill.textContent = T.maiaMode ? 'MAIA ACTIVE' : 'STOCKFISH ACTIVE';
        }
    }

    // update the status dot (green = connected, red = disconnected).
    // called by engine.js when stockfish sends 'uciok' or errors out.
    function updateStatus(connected) {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const dot = widget.querySelector('#widget-status-dot');
        if (dot) dot.classList.toggle('connected', connected);
        const statusDot = widget.querySelector('#info-status .status-dot');
        const statusText = widget.querySelector('#info-status .status-text');
        if (statusDot) statusDot.classList.toggle('connected', connected);
        if (statusText) statusText.textContent = connected ? 'Connected' : 'Disconnected';
        const headText = widget.querySelector('#header-status-text');
        if (headText) headText.textContent = connected ? 'LOCAL' : 'OFFLINE';
        const headPill = widget.querySelector('#header-status-pill');
        if (headPill) {
            headPill.classList.remove('starting');
            headPill.classList.toggle('offline', !connected);
        }
        const pill = widget.querySelector('#engine-active-pill');
        if (pill) {
            pill.textContent = connected ? (T.maiaMode ? 'MAIA ACTIVE' : 'STOCKFISH ACTIVE') : 'ENGINE OFFLINE';
            pill.classList.toggle('offline', !connected);
        }
        const statusLine = widget.querySelector('#engine-status-line');
        if (statusLine) statusLine.textContent = connected ? 'Connected · live arrows' : 'Engine not responding';
    }

    // toast notification pill at the bottom of the screen.
    // auto-removes after 2 seconds. only one visible at a time —
    // a new message cancels the old timer instead of stacking.
    let toastTimer = null;
    function showStatusNotification(text) {
        const existing = document.querySelector('.status-notification');
        if (existing) existing.remove();
        if (toastTimer) clearTimeout(toastTimer);
        const el = document.createElement('div');
        el.className = 'status-notification';
        const txt = document.createElement('div');
        txt.className = 'status-notification-text';
        txt.textContent = text;
        el.appendChild(txt);
        document.body.appendChild(el);
        toastTimer = setTimeout(() => el.remove(), 2000);
    }

    // refresh the INFO tab with current values.
    // called after any setting change so the info tab stays accurate.
    function updateInfoDisplay() {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const infoElo = widget.querySelector('#info-elo');
        if (infoElo) infoElo.textContent = Eng.ELO_LEVELS[currentEloIndex];
        const infoMode = widget.querySelector('#info-arrow-mode');
        if (infoMode) infoMode.textContent = T.arrowMode === 'arrow' ? 'Arrow' : 'Highlight';
        const infoColor = widget.querySelector('#info-arrow-color');
        if (infoColor) {
            const names = { '#00f2ff': 'Cyan', '#00ff88': 'Green', '#ff00ff': 'Magenta', '#ffff00': 'Yellow', '#ff8800': 'Orange' };
            infoColor.textContent = '';
            const dot = document.createElement('span');
            dot.className = 'color-indicator';
            dot.style.background = T.arrowColor;
            const nameEl = document.createElement('span');
            nameEl.textContent = names[T.arrowColor] || 'Custom';
            infoColor.appendChild(dot);
            infoColor.appendChild(nameEl);
        }
        const modeBadge = widget.querySelector('#engine-mode-badge');
        if (modeBadge) modeBadge.textContent = T.combatMode ? 'COMBAT' : T.currentMode === 'threat' ? 'THREAT' : 'ACCOUNT';
        widget.querySelectorAll('.engine-preset-card').forEach(c => {
            c.classList.toggle('active', parseInt(c.dataset.eloIndex, 10) === currentEloIndex);
        });
        const infoEval = widget.querySelector('#info-eval-bar');
        if (infoEval) infoEval.textContent = T.evalBarEnabled ? 'On' : 'Off';
        const infoStyle = widget.querySelector('#info-play-style');
        if (infoStyle) {
            const label = ((Eng.PLAY_STYLES || {})[T.playStyle] || {}).label || 'BALANCED';
            infoStyle.textContent = label.charAt(0) + label.slice(1).toLowerCase();
        }
    }

    // win probability (0-100) for White from a White-relative score —
    // same logistic curve as the board eval bar in drawing.js.
    function evalWhitePct(score) {
        if (!score) return 50;
        if (score.kind === 'mate') return score.value > 0 ? 100 : 0;
        const cp = Math.max(-1500, Math.min(1500, score.value));
        return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
    }

    // refresh the live eval readout in the EVAL tab. called (throttled)
    // by engine.js on every Stockfish info line. Player-relative: the
    // fill grows from the left in the player's color and the score is
    // signed from the player's point of view (+ = you're better).
    function updateEvalDisplay() {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const fill = widget.querySelector('#eval-live-fill');
        const bar = widget.querySelector('.eval-live-bar');
        const scoreEl = widget.querySelector('#eval-score');
        const depthEl = widget.querySelector('#eval-depth');
        const score = T.evalScore;
        const playerIsWhite = B.getPlayerColor() === 'w';
        const playerPct = playerIsWhite ? evalWhitePct(score) : 100 - evalWhitePct(score);

        if (bar) bar.style.background = playerIsWhite ? '#2b2b2b' : '#e8e8e8';
        if (fill) {
            fill.style.background = playerIsWhite ? '#f5f5f5' : '#161616';
            fill.style.width = playerPct.toFixed(1) + '%';
        }
        if (scoreEl) {
            if (!T.evalBarEnabled) {
                scoreEl.textContent = 'OFF';
            } else if (!score) {
                scoreEl.textContent = '—';
            } else {
                const v = playerIsWhite ? score.value : -score.value;
                scoreEl.textContent = score.kind === 'mate'
                    ? (v > 0 ? 'M' + v : v < 0 ? '-M' + Math.abs(v) : 'M0')
                    : ((v >= 0 ? '+' : '') + (v / 100).toFixed(2));
            }
        }
        if (depthEl) depthEl.textContent = (T.evalBarEnabled && score) ? 'depth ' + score.depth : '';
    }

    // update the queue button text to show move count
    function updateQueueDisplay() {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const queueBtn = widget.querySelector('#queue-btn');
        if (queueBtn) queueBtn.textContent = T.queueMode ? `QUEUE (${T.moveQueue.length})` : 'QUEUE';
    }

    // refresh the ENGINE tab move readout: classification badge,
    // top-moves list with percentages. called by engine.showMove().
    // built with textContent/classList only (Trusted Types safe).
    function updateMoveDisplay() {
        const widget = document.getElementById('titan-widget');
        if (!widget) return;
        const hintBtn = widget.querySelector('#puzzle-hint-btn');
        if (hintBtn) hintBtn.style.display = T.puzzleCtx ? '' : 'none';
        const rows = widget.querySelectorAll('.top-move-row');
        const arrows = T.arrows || [];
        rows.forEach((row, i) => {
            const a = arrows[i];
            const textEl = row.querySelector('.top-move-text');
            const pctEl = row.querySelector('.top-move-pct');
            row.classList.toggle('empty', !a);
            if (textEl) textEl.textContent = a ? (a.san || (a.move.substring(0, 2).toUpperCase() + ' → ' + a.move.substring(2, 4).toUpperCase())) : '—';
            if (pctEl) pctEl.textContent = a && a.pct !== null && a.pct !== undefined ? a.pct + '%' : '';
            const fillEl = row.querySelector('.top-move-bar-fill');
            if (fillEl) fillEl.style.width = (a && a.pct !== null && a.pct !== undefined) ? a.pct + '%' : '0%';
        });

        const badge = arrows[0] && arrows[0].destBadge;
        const iconEl = widget.querySelector('#move-class-icon');
        const textEl = widget.querySelector('#move-class-text');
        if (iconEl) {
            iconEl.textContent = badge ? badge.icon : '—';
            iconEl.className = 'move-class-badge bd-' + (badge ? badge.tier : 'neutral');
        }
        if (textEl) {
            if (!badge) textEl.textContent = 'No suggestion yet';
            else {
                const label = { brilliant: 'Brilliant', great: 'Great', best: 'Best', excellent: 'Excellent', good: 'Good', inaccuracy: 'Inaccuracy', mistake: 'Mistake', blunder: 'Blunder' }[badge.tier];
                textEl.textContent = label ? `${label} · ${badge.text}` : badge.text;
            }
        }
    }

    // public API — other modules call these to update the widget
    window.TitanWidget = {
        createFloatingWidget, updateStatus, showStatusNotification,
        updateInfoDisplay, updateQueueDisplay, updateEvalDisplay, syncEvalUi, updateMoveDisplay,
        syncMaiaUi, setMaiaEnabled, setAnalyzing,
        syncMaiaStatus, setStreamEnabled, syncStreamUi, addReviewEntry, clearReview,
        setMaiaProfile, syncProfileUi, setVisionEnabled, syncVisionUi,
        cyclePuzzleHint, resetPuzzleHint, updateAccuracyDisplay
    };
})();
