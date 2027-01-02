(() => {
    // Live control surface mirroring the in-page widget: ELO slider,
    // play style, eval-bar toggle. Every change is persisted to
    // chrome.storage AND broadcast via the background service worker
    // (SET_ELO / SET_PLAY_STYLE / SET_EVAL_BAR relays) so open game
    // tabs update immediately. Guarded so the popup markup also
    // renders in a plain browser preview without extension APIs.
    const ELO_LEVELS = [1000, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000, 2200, 2500, 2800, 3000];
    const ELO_LABELS = ['BRONZE', 'BRONZE+', 'SILVER', 'SILVER+', 'SILVER++', 'GOLD', 'GOLD+', 'GOLD++', 'EXPERT', 'MASTER', 'IM', 'GM', 'SUPER GM', 'STOCKFISH'];

    const eloEl = document.getElementById('currentElo');
    const rangeEl = document.getElementById('eloRange');
    const styleSeg = document.getElementById('styleSeg');
    const evalToggle = document.getElementById('evalToggle');
    const streamToggle = document.getElementById('streamToggle');
    const maiaStatusEl = document.getElementById('maiaStatus');
    const maiaDownloadBtn = document.getElementById('maiaDownloadBtn');
    const hasChrome = !!(window.chrome && chrome.storage && chrome.storage.local);

    function send(msg) {
        try {
            const p = chrome.runtime.sendMessage(msg);
            if (p && p.catch) p.catch(() => {});
        } catch (e) { /* preview / no receiver — storage still updated */ }
    }

    function paintRange(idx) {
        if (!rangeEl) return;
        const pct = (idx / (ELO_LEVELS.length - 1)) * 100;
        rangeEl.style.background =
            `linear-gradient(90deg, #e3b341 ${pct}%, rgba(255,255,255,0.14) ${pct}%)`;
    }

    function setEloDisplay(idx) {
        idx = Math.max(0, Math.min(ELO_LEVELS.length - 1, idx || 0));
        if (eloEl) eloEl.textContent = `${ELO_LEVELS[idx]} (${ELO_LABELS[idx]})`;
        if (rangeEl) rangeEl.value = String(idx);
        paintRange(idx);
    }

    function setStyleActive(style) {
        if (!styleSeg) return;
        styleSeg.querySelectorAll('button').forEach(b =>
            b.classList.toggle('active', b.dataset.style === style));
    }

    function setEvalDisplay(on) {
        if (!evalToggle) return;
        evalToggle.textContent = on ? 'ON' : 'OFF';
        evalToggle.classList.toggle('active', on);
        evalToggle.setAttribute('aria-pressed', String(on));
    }

    if (rangeEl) {
        rangeEl.addEventListener('input', () => {
            const idx = parseInt(rangeEl.value, 10) || 0;
            setEloDisplay(idx);
            if (hasChrome) {
                const elo = String(ELO_LEVELS[Math.max(0, Math.min(ELO_LEVELS.length - 1, idx))]);
                chrome.storage.local.set({ elo });
                send({ type: 'SET_ELO', elo });
            }
        });
    }

    if (styleSeg) {
        styleSeg.addEventListener('click', (e) => {
            const btn = e.target.closest && e.target.closest('button[data-style]');
            if (!btn) return;
            setStyleActive(btn.dataset.style);
            if (hasChrome) {
                chrome.storage.local.set({ playStyle: btn.dataset.style });
                send({ type: 'SET_PLAY_STYLE', style: btn.dataset.style });
            }
        });
    }

    if (evalToggle) {
        evalToggle.addEventListener('click', () => {
            const on = evalToggle.textContent !== 'ON';
            setEvalDisplay(on);
            if (hasChrome) {
                chrome.storage.local.set({ evalBarEnabled: on });
                send({ type: 'SET_EVAL_BAR', enabled: on });
            }
        });
    }

    function setStreamDisplay(on) {
        if (!streamToggle) return;
        streamToggle.textContent = on ? 'ON' : 'OFF';
        streamToggle.classList.toggle('active', on);
        streamToggle.setAttribute('aria-pressed', String(on));
    }

    // Maia-2 model state: 'idle' | 'downloading' | 'ready' | 'error'.
    // the download runs in the offscreen worker; the content script
    // persists state to storage, which the popup mirrors live.
    function setMaiaDisplay(state) {
        if (maiaStatusEl) {
            maiaStatusEl.textContent =
                state === 'ready' ? 'Maia-2 ready — human moves by the real neural model'
                : state === 'downloading' ? 'Loading Maia-2 bundled model…'
                : state === 'error' ? 'Load failed — tap again to retry'
                : 'Built into the extension · works offline, no download';
        }
        if (maiaDownloadBtn) {
            maiaDownloadBtn.textContent =
                state === 'ready' ? 'MAIA-2 READY'
                : state === 'downloading' ? 'LOADING…'
                : 'LOAD MAIA-2';
            maiaDownloadBtn.classList.toggle('active', state === 'ready');
            maiaDownloadBtn.disabled = state === 'downloading' || state === 'ready';
        }
    }

    if (streamToggle) {
        streamToggle.addEventListener('click', () => {
            const on = streamToggle.textContent !== 'ON';
            setStreamDisplay(on);
            if (hasChrome) {
                chrome.storage.local.set({ streamMode: on });
                send({ type: 'SET_STREAM_MODE', enabled: on });
            }
        });
    }

    if (maiaDownloadBtn) {
        maiaDownloadBtn.addEventListener('click', () => {
            setMaiaDisplay('downloading');
            if (hasChrome) {
                chrome.storage.local.set({ maiaModelState: 'downloading' });
                send({
                    type: 'TITAN_MAIA_LOAD',
                    urls: [
                        chrome.runtime.getURL('maia/models/maia2-rapid.onnx'),
                        'https://raw.githubusercontent.com/NabilK97/ChessApp/main/public/maia/maia2-rapid.onnx',
                        'https://dxg7.github.io/maia-chess-models/maia2_blitz.fp16.onnx'
                    ]
                });
            }
        });
    }

    if (hasChrome) {
        chrome.storage.local.get(['elo', 'playStyle', 'evalBarEnabled', 'streamMode', 'maiaModelState'], (result) => {
            setEloDisplay(ELO_LEVELS.indexOf(parseInt(result.elo, 10)));
            setStyleActive(result.playStyle || 'balanced');
            setEvalDisplay(result.evalBarEnabled !== false);
            setStreamDisplay(!!result.streamMode);
            setMaiaDisplay(result.maiaModelState || 'idle');
        });
        if (chrome.storage.onChanged) {
            chrome.storage.onChanged.addListener((changes, area) => {
                if (area !== 'local') return;
                if (changes.maiaModelState) setMaiaDisplay(changes.maiaModelState.newValue || 'idle');
                if (changes.streamMode) setStreamDisplay(!!changes.streamMode.newValue);
            });
        }
    } else {
        setEloDisplay(0);
        setStyleActive('balanced');
        setEvalDisplay(true);
        setStreamDisplay(false);
        setMaiaDisplay('idle');
    }
})();
