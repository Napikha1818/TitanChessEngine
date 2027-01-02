// game sites the content script runs on (keep in sync with manifest.json)
const GAME_URLS = ['*://chess.com/*', '*://*.chess.com/*', '*://lichess.org/*', '*://*.lichess.org/*', '*://lichess1.org/*', '*://*.lichess1.org/*'];

let currentElo = '1000';
let arrowMode = 'highlight';
let arrowColor = '#00f2ff';

// Load settings
chrome.storage.local.get(['elo', 'arrowMode', 'arrowColor'], (result) => {
    if (result.elo) {
        currentElo = result.elo;
    }
    if (result.arrowMode) {
        arrowMode = result.arrowMode;
    }
    if (result.arrowColor) {
        arrowColor = result.arrowColor;
    }
});

// ---- offscreen Stockfish relay ----
// content/engine.js normally runs Stockfish in a blob Worker it
// creates itself; on strict-CSP pages (lichess) that can be
// refused, so it falls back to an MV3 offscreen document
// (offscreen/engine-host.html) running the same worker in
// extension context. this service worker creates that document
// on demand and relays UCI commands / engine lines per tab.
const ENGINE_HOST_URL = chrome.runtime.getURL('offscreen/engine-host.html');
let engineDocCreating = null;

async function ensureEngineDocument() {
    if (!chrome.offscreen) throw new Error('offscreen API unavailable');
    const contexts = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
        documentUrls: [ENGINE_HOST_URL]
    });
    if (contexts.length) return;
    if (!engineDocCreating) {
        engineDocCreating = chrome.offscreen.createDocument({
            url: 'offscreen/engine-host.html',
            reasons: [chrome.offscreen.Reason.WORKERS],
            justification: 'Run the local Stockfish WASM worker in extension context so engine arrows work on pages whose CSP blocks workers from content scripts (lichess).'
        }).finally(() => { engineDocCreating = null; });
    }
    await engineDocCreating;
}

// free the per-tab engine worker when its game tab closes
chrome.tabs.onRemoved.addListener((tabId) => {
    chrome.runtime.sendMessage({ target: 'titan-offscreen-engine', kind: 'dispose', tabId }).catch(() => {});
});

// Message handler
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return true;
    if (msg.type === 'SET_ELO' && msg.elo) {
        currentElo = msg.elo;
        chrome.storage.local.set({ elo: msg.elo });
        chrome.tabs.query({ url: GAME_URLS }, (tabs) => {
            tabs.forEach(tab => {
                chrome.tabs.sendMessage(tab.id, {
                    type: 'SET_ELO',
                    elo: msg.elo
                }).catch(() => {});
            });
        });
        sendResponse({ success: true });
    } else if (msg.type === 'SET_ARROW_MODE') {
        arrowMode = msg.mode;
        chrome.storage.local.set({ arrowMode: msg.mode });
        sendResponse({ success: true });
    } else if (msg.type === 'SET_ARROW_COLOR') {
        arrowColor = msg.color;
        chrome.storage.local.set({ arrowColor: msg.color });
        sendResponse({ success: true });
    } else if (msg.type === 'SET_EVAL_BAR') {
        chrome.tabs.query({ url: GAME_URLS }, (tabs) => {
            tabs.forEach(tab => {
                chrome.tabs.sendMessage(tab.id, {
                    type: 'SET_EVAL_BAR',
                    enabled: msg.enabled
                }).catch(() => {});
            });
        });
        sendResponse({ success: true });
    } else if (msg.type === 'SET_PLAY_STYLE') {
        chrome.tabs.query({ url: GAME_URLS }, (tabs) => {
            tabs.forEach(tab => {
                chrome.tabs.sendMessage(tab.id, {
                    type: 'SET_PLAY_STYLE',
                    style: msg.style
                }).catch(() => {});
            });
        });
        sendResponse({ success: true });
    } else if (msg.type === 'GET_STATUS') {
        sendResponse({ ready: true, elo: currentElo });
    } else if (msg.type === 'TITAN_ENGINE_ENSURE') {
        ensureEngineDocument().catch(err => console.warn('[TitanChess] offscreen engine create failed', err));
        sendResponse({ success: true });
    } else if (msg.type === 'TITAN_ENGINE_UCI' && sender.tab) {
        // relay one UCI line from a content script to the offscreen
        // engine host, recreating the document first if Chrome
        // closed it — this is what keeps lichess arrows alive
        const tabId = sender.tab.id;
        const data = String(msg.data || '');
        ensureEngineDocument()
            .then(() => chrome.runtime.sendMessage({ target: 'titan-offscreen-engine', kind: 'uci', tabId, data }))
            .catch(() => {});
        sendResponse({ success: true });
    } else if (msg.type === 'TITAN_ENGINE_LINE' && Number.isInteger(msg.tabId) && sender.url === ENGINE_HOST_URL) {
        // engine output from the offscreen host back to its tab
        chrome.tabs.sendMessage(msg.tabId, { type: 'TITAN_ENGINE_LINE', line: String(msg.line || '') }).catch(() => {});
    } else if (msg.type === 'TITAN_MAIA_LOAD') {
        // start (or join) the one-time Maia-2 model download in the
        // offscreen worker; resolves when the session is ready.
        // the download itself can take a while — async sendResponse.
        ensureEngineDocument()
            .then(() => chrome.runtime.sendMessage({
                target: 'titan-offscreen-engine', kind: 'maia-load',
                tabId: sender.tab && sender.tab.id, urls: msg.urls || []
            }))
            .then(res => {
                const ok = !!(res && res.ok);
                chrome.storage.local.set({ maiaModelState: ok ? 'ready' : 'error' });
                sendResponse({ ok });
            })
            .catch(() => {
                chrome.storage.local.set({ maiaModelState: 'error' });
                sendResponse({ ok: false });
            });
        return true;
    } else if (msg.type === 'TITAN_MAIA_INFER') {
        // one Maia-2 inference in the offscreen document
        ensureEngineDocument()
            .then(() => chrome.runtime.sendMessage({
                target: 'titan-offscreen-engine', kind: 'maia-infer',
                tabId: sender.tab && sender.tab.id,
                fen: msg.fen, lastUci: msg.lastUci, modelUrl: msg.modelUrl || '',
                eloSelf: msg.eloSelf, eloOppo: msg.eloOppo
            }))
            .then(res => sendResponse(res || { error: 'Maia: no response' }))
            .catch(() => sendResponse({ error: 'Maia: offscreen unavailable' }));
        return true;
    } else if (msg.type === 'TITAN_MAIA_PROGRESS' && sender.url === ENGINE_HOST_URL) {
        // download progress from the offscreen Maia worker -> the
        // tab that requested the download
        if (Number.isInteger(msg.tabId)) {
            chrome.tabs.sendMessage(msg.tabId, { type: 'TITAN_MAIA_PROGRESS', pct: msg.pct }).catch(() => {});
        }
    } else if (msg.type === 'SET_STREAM_MODE') {
        chrome.tabs.query({ url: GAME_URLS }, (tabs) => {
            tabs.forEach(tab => {
                chrome.tabs.sendMessage(tab.id, {
                    type: 'SET_STREAM_MODE',
                    enabled: !!msg.enabled
                }).catch(() => {});
            });
        });
        sendResponse({ success: true });
    }
    
    return true;
});
