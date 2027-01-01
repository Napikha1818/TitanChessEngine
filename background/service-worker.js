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
    }
    
    return true;
});
