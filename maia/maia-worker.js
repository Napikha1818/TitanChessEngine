// ============================================================
// titan-chess :: Maia-2 inference worker (ONNX Runtime Web)
// ============================================================
// Runs inside the MV3 offscreen document (see
// offscreen/engine-host.js, which owns encoding/decoding via
// maia-lib.js). This worker only does neural inference:
//
//   {type:'load', url}    -> download (Cache API) + create session
//                            -> {type:'progress'|'ready'|'error'}
//   {type:'infer', id, board, eloSelf, eloOppo}
//                         -> {type:'result', id, logits, value}
//
// Single-threaded WASM: no cross-origin-isolation headers needed.
// Input/output tensor names are resolved flexibly from the
// session metadata so either the rapid or blitz export works.
// ============================================================

'use strict';

const BASE = new URL('./', self.location.href).href;
try {
    importScripts(BASE + 'ort.wasm.min.js');
} catch (e) {
    self.postMessage({ type: 'error', message: 'Maia runtime load failed: ' + (e && e.message || e) });
}
if (typeof ort !== 'undefined') {
    ort.env.wasm.wasmPaths = BASE;
    ort.env.wasm.numThreads = 1;
}

// one session per model URL: the four human profiles use two
// exports (rapid/blitz), both stay resident once downloaded
const sessions = {};
let lastSession = null;
const CACHE_NAME = 'titan-maia-v1';

async function readStreamed(res) {
    const total = parseInt(res.headers.get('content-length') || '0', 10) || 42510872;
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    let lastPct = -1;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        const pct = Math.floor((loaded / total) * 100);
        if (pct !== lastPct) {
            lastPct = pct;
            self.postMessage({ type: 'progress', loaded, total: Math.max(total, loaded) });
        }
    }
    const bytes = new Uint8Array(loaded);
    let off = 0;
    for (const c of chunks) { bytes.set(c, off); off += c.length; }
    return bytes;
}

async function fetchModel(url) {
    // bundled models ship INSIDE the extension/web app (maia/models/) —
    // local reads, no Cache API copy needed and no network at all.
    // only remote mirror URLs go through the Cache API download path.
    const bundled = url.startsWith('chrome-extension://') ||
        url.startsWith('./') || url.startsWith('../') || url.startsWith('/');
    if (bundled) {
        const res = await fetch(url);
        if (!res.ok || !res.body) throw new Error('Bundled Maia model read failed (' + res.status + ')');
        return readStreamed(res);
    }
    let cache = null;
    try {
        cache = await caches.open(CACHE_NAME);
        const hit = await cache.match(url);
        if (hit) return new Uint8Array(await hit.arrayBuffer());
    } catch (e) { cache = null; }
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error('Maia model download failed (' + res.status + ')');
    const bytes = await readStreamed(res);
    try {
        await cache.put(url, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }));
    } catch (e) { /* quota exceeded — HTTP cache will have to do */ }
    return bytes;
}

function pickName(names, re, fallbackIdx) {
    const i = names.findIndex(n => re.test(n));
    return i >= 0 ? names[i] : names[fallbackIdx];
}

self.onmessage = async (e) => {
    const msg = e.data;
    if (msg.type === 'load') {
        try {
            if (typeof ort === 'undefined') throw new Error('ONNX Runtime unavailable');
            if (sessions[msg.url]) {
                self.postMessage({ type: 'ready', url: msg.url });
                return;
            }
            const bytes = await fetchModel(msg.url);
            const session = await ort.InferenceSession.create(bytes, {
                executionProviders: ['wasm'],
                graphOptimizationLevel: 'all'
            });
            sessions[msg.url] = session;
            lastSession = session;
            self.postMessage({ type: 'ready', url: msg.url });
        } catch (err) {
            self.postMessage({ type: 'error', url: msg.url, message: String(err && err.message || err) });
        }
        return;
    }
    if (msg.type === 'infer') {
        try {
            const session = sessions[msg.modelUrl] || lastSession;
            if (!session) throw new Error('Maia model not loaded');
            const ins = session.inputNames, outs = session.outputNames;
            const boardsName = pickName(ins, /board/i, 0);
            const selfName = pickName(ins, /self/i, 1);
            const oppoName = pickName(ins, /oppo/i, 2);
            const feeds = {};
            feeds[boardsName] = new ort.Tensor('float32', msg.board, [1, 18, 8, 8]);
            feeds[selfName] = new ort.Tensor('int64', BigInt64Array.from([BigInt(msg.eloSelf)]), [1]);
            feeds[oppoName] = new ort.Tensor('int64', BigInt64Array.from([BigInt(msg.eloOppo)]), [1]);
            const out = await session.run(feeds);
            const polName = outs.find(n => /maia|polic/i.test(n)) ||
                outs.find(n => /logit/i.test(n) && !/value/i.test(n)) || outs[0];
            const valName = outs.find(n => /value/i.test(n)) || outs.find(n => n !== polName);
            const logits = new Float32Array(out[polName].data);
            const value = valName ? out[valName].data[0] : 0;
            self.postMessage({ type: 'result', id: msg.id, logits, value }, [logits.buffer]);
        } catch (err) {
            self.postMessage({ type: 'error', id: msg.id, message: String(err && err.message || err) });
        }
    }
};
