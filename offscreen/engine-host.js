// ============================================================
// titan-chess :: offscreen Stockfish host (MV3 offscreen doc)
// ============================================================
//
// Why this exists: the content script normally runs Stockfish in
// a blob Worker it creates itself (see content/engine.js). Some
// pages — lichess above all — have a strict Content-Security-
// Policy that can refuse worker creation / WASM execution from
// that page-adjacent context, leaving the engine dead and the
// arrows permanently off even though the board reads fine.
//
// This offscreen document runs the *identical* worker code in
// pure extension context, where page CSP does not apply. One
// Stockfish worker is kept per game tab; UCI commands arrive
// from the background service worker (relayed from the tab's
// content script) and engine lines are sent back the same way:
//
//   content script --TITAN_ENGINE_UCI--> background
//   background --{kind:'uci', tabId}--> this document
//   this document --TITAN_ENGINE_LINE--> background --> tab
//
// The background re-ensures this document before forwarding, so
// it may be recreated on demand if Chrome ever closes it.
// ============================================================

const tabWorkers = new Map(); // tabId -> { worker: Worker|null, failed: bool }
let engineFilesPromise = null;
let workerBlobUrl = null;

function loadEngineFiles() {
    if (!engineFilesPromise) {
        engineFilesPromise = Promise.all([
            fetch(chrome.runtime.getURL('engine/stockfish.js')).then(r => r.text()),
            fetch(chrome.runtime.getURL('engine/stockfish.wasm')).then(r => r.arrayBuffer())
        ]).then(([jsCode, wasmBuffer]) => ({ jsCode, wasm: new Uint8Array(wasmBuffer) }));
    }
    return engineFilesPromise;
}

// identical wrapper to the one in content/engine.js initEngine():
// stockfish.js expects to fetch its .wasm; we intercept that fetch
// and feed it the binary sent via the WASM_BUFFER handshake.
function buildWorkerCode(jsCode) {
    return [
        'let wasmBinary = null;',
        'const initListener = function(e) {',
        "    if (e.data && e.data.type === 'WASM_BUFFER') {",
        '        wasmBinary = new Uint8Array(e.data.buffer);',
        "        self.removeEventListener('message', initListener);",
        '        initStockfish();',
        '    }',
        '};',
        "self.addEventListener('message', initListener);",
        'function initStockfish() {',
        '    WebAssembly.instantiateStreaming = function(source, importObject) {',
        '        return WebAssembly.instantiate(wasmBinary, importObject);',
        '    };',
        "    self.locateFile = function(path) { return 'stockfish.wasm'; };",
        '    const originalFetch = self.fetch;',
        '    self.fetch = function(url, options) {',
        "        if (typeof url === 'string' && url.includes('.wasm')) {",
        "            return Promise.resolve(new Response(wasmBinary, {",
        "                status: 200, headers: { 'Content-Type': 'application/wasm' }",
        '            }));',
        '        }',
        '        return originalFetch(url, options);',
        '    };',
        jsCode,
        '}'
    ].join('\n');
}

async function ensureTabWorker(tabId) {
    let rec = tabWorkers.get(tabId);
    if (rec) return rec;
    rec = { worker: null, failed: false };
    tabWorkers.set(tabId, rec);
    try {
        const files = await loadEngineFiles();
        if (tabWorkers.get(tabId) !== rec) return rec; // disposed while loading
        if (!workerBlobUrl) {
            workerBlobUrl = URL.createObjectURL(
                new Blob([buildWorkerCode(files.jsCode)], { type: 'application/javascript' }));
        }
        const worker = new Worker(workerBlobUrl);
        rec.worker = worker;
        worker.onmessage = (e) => {
            if (typeof e.data !== 'string') return;
            chrome.runtime.sendMessage({ type: 'TITAN_ENGINE_LINE', tabId, line: e.data })
                .catch(() => {});
        };
        worker.onerror = (err) => {
            console.error('[TitanChess] offscreen engine worker error', err);
            try { worker.terminate(); } catch (e) {}
            if (tabWorkers.get(tabId) === rec) {
                tabWorkers.delete(tabId);
                // recreate + re-handshake so the content script
                // re-applies its elo/style options on 'uciok'
                setTimeout(() => {
                    ensureTabWorker(tabId)
                        .then(r => { if (r.worker) r.worker.postMessage('uci'); })
                        .catch(() => {});
                }, 1000);
            }
        };
        // each worker needs its own copy of the binary (transfer neuters it)
        const buf = files.wasm.slice().buffer;
        worker.postMessage({ type: 'WASM_BUFFER', buffer: buf }, [buf]);
        // proactive handshake: lets the content script re-apply
        // elo/style/hash options even after a document restart
        worker.postMessage('uci');
    } catch (err) {
        console.error('[TitanChess] offscreen engine init failed', err);
        if (tabWorkers.get(tabId) === rec) tabWorkers.delete(tabId);
        rec.failed = true;
    }
    return rec;
}

// ---- Maia-2 neural model host ----
// The ONNX session runs in a dedicated worker (maia/maia-worker.js,
// ONNX Runtime Web) inside this offscreen document — pure extension
// context, so neither page CSP nor content-script worker limits
// apply. This host does the board encoding + policy decoding with
// maia-lib.js and relays download progress to the requesting tab
// via the background service worker.
const maia = {
    worker: null,
    ready: false,
    moveIndex: null,
    seq: 0,
    pending: new Map(),
    loadWaiters: [],
    loadUrls: null,
    loadIdx: 0,
    loadTabId: null,
    loadTimer: null
};

function ensureMoveIndex() {
    if (maia.moveIndex) return Promise.resolve(maia.moveIndex);
    return fetch(chrome.runtime.getURL('maia/moves.json'))
        .then(r => r.json())
        .then(list => {
            maia.moveIndex = new Map(list.map((m, i) => [m, i]));
            return maia.moveIndex;
        });
}

function settleMaiaLoad(res) {
    if (maia.loadTimer) { clearTimeout(maia.loadTimer); maia.loadTimer = null; }
    const waiters = maia.loadWaiters.splice(0);
    waiters.forEach(w => w.resolve(res));
}

function tryLoadNextUrl(worker, idx) {
    maia.loadIdx = idx;
    if (idx >= (maia.loadUrls || []).length) { settleMaiaLoad({ ok: false }); return; }
    worker.postMessage({ type: 'load', url: maia.loadUrls[idx] });
}

function ensureMaiaWorker() {
    if (maia.worker) return maia.worker;
    const w = new Worker(chrome.runtime.getURL('maia/maia-worker.js'));
    maia.worker = w;
    w.onmessage = (e) => {
        const m = e.data;
        if (!m) return;
        if (m.type === 'progress') {
            const pct = Math.min(100, Math.round(100 * (m.loaded || 0) / (m.total || 1)));
            chrome.runtime.sendMessage({ type: 'TITAN_MAIA_PROGRESS', tabId: maia.loadTabId, pct }).catch(() => {});
        } else if (m.type === 'ready') {
            maia.ready = true;
            settleMaiaLoad({ ok: true });
        } else if (m.type === 'result') {
            const p = maia.pending.get(m.id);
            if (p) {
                maia.pending.delete(m.id);
                m._ctx = p.ctx;
                p.resolve(m);
            }
        } else if (m.type === 'error') {
            if (m.id !== undefined && maia.pending.has(m.id)) {
                const p = maia.pending.get(m.id);
                maia.pending.delete(m.id);
                p.resolve({ type: 'error', message: m.message, _ctx: p.ctx });
            } else if (maia.loadWaiters.length) {
                // try the next mirror URL, else give up
                tryLoadNextUrl(w, maia.loadIdx + 1);
            }
        }
    };
    w.onerror = () => {
        try { w.terminate(); } catch (e) {}
        if (maia.worker === w) { maia.worker = null; maia.ready = false; }
        if (maia.loadWaiters.length) settleMaiaLoad({ ok: false });
        maia.pending.forEach(p => p.resolve({ type: 'error', message: 'Maia worker crashed' }));
        maia.pending.clear();
    };
    return w;
}

function maiaWorkerLoad(urls, tabId) {
    if (maia.ready) return Promise.resolve({ ok: true });
    const worker = ensureMaiaWorker();
    if (Number.isInteger(tabId)) maia.loadTabId = tabId;
    return new Promise(resolve => {
        maia.loadWaiters.push({ resolve });
        if (maia.loadWaiters.length === 1) {
            maia.loadUrls = (urls && urls.length) ? urls : maia.loadUrls;
            if (!maia.loadTimer) {
                maia.loadTimer = setTimeout(() => settleMaiaLoad({ ok: false }), 300000);
            }
            tryLoadNextUrl(worker, 0);
        }
    });
}

function maiaInfer(msg) {
    return ensureMoveIndex().then(moveIndex => {
        const M = window.MaiaLib;
        if (!M) throw new Error('MaiaLib unavailable in offscreen host');
        const enc = M.encode(msg.fen, msg.lastUci || '');
        const legal = M.legalMoves(msg.fen);
        const id = ++maia.seq;
        const worker = ensureMaiaWorker();
        return new Promise(resolve => {
            maia.pending.set(id, { resolve, ctx: { legal, mirrored: enc.mirrored, moveIndex } });
            setTimeout(() => {
                if (maia.pending.delete(id)) resolve({ type: 'error', message: 'Maia inference timeout' });
            }, 30000);
            worker.postMessage({
                type: 'infer', id, board: enc.planes, modelUrl: msg.modelUrl || '',
                eloSelf: Number.isInteger(msg.eloSelf) ? msg.eloSelf : 5,
                eloOppo: Number.isInteger(msg.eloOppo) ? msg.eloOppo : 5
            });
        }).then(out => {
            if (!out || out.type !== 'result') {
                return { error: (out && out.message) || 'Maia inference failed' };
            }
            const ctx = out._ctx || {};
            const moves = M.decodeTop(out.logits, ctx.legal || legal, !!ctx.mirrored, ctx.moveIndex || moveIndex, 8);
            return { moves, value: out.value, mirrored: !!ctx.mirrored };
        });
    });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.target !== 'titan-offscreen-engine') return;
    if (msg.kind === 'dispose') {
        const rec = tabWorkers.get(msg.tabId);
        if (rec && rec.worker) { try { rec.worker.terminate(); } catch (e) {} }
        tabWorkers.delete(msg.tabId);
        return;
    }
    if (msg.kind === 'maia-load') {
        maiaWorkerLoad(msg.urls || [], msg.tabId)
            .then(res => sendResponse(res))
            .catch(() => sendResponse({ ok: false }));
        return true;
    }
    if (msg.kind === 'maia-infer') {
        maiaInfer(msg)
            .then(res => sendResponse(res))
            .catch(err => sendResponse({ error: String((err && err.message) || err) }));
        return true;
    }
    if (msg.kind !== 'uci') return;
    const tabId = Number.isInteger(msg.tabId) ? msg.tabId : (sender.tab && sender.tab.id);
    if (!Number.isInteger(tabId)) return;
    const data = String(msg.data || '');
    const rec = tabWorkers.get(tabId);
    if (rec && rec.worker) {
        rec.worker.postMessage(data);
        return;
    }
    ensureTabWorker(tabId).then(r => {
        if (r.worker && tabWorkers.get(tabId) === r) r.worker.postMessage(data);
    }).catch(() => {});
});
