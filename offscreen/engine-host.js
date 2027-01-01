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

chrome.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || msg.target !== 'titan-offscreen-engine') return;
    if (msg.kind === 'dispose') {
        const rec = tabWorkers.get(msg.tabId);
        if (rec && rec.worker) { try { rec.worker.terminate(); } catch (e) {} }
        tabWorkers.delete(msg.tabId);
        return;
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
