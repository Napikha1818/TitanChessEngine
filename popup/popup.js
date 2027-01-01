(() => {
    const ELO_LABELS = {
        '1000': 'BRONZE', '1200': 'BRONZE+', '1300': 'SILVER',
        '1400': 'SILVER+', '1500': 'SILVER++', '1600': 'GOLD',
        '1700': 'GOLD+', '1800': 'GOLD++', '1900': 'EXPERT',
        '2000': 'MASTER', '2200': 'IM', '2500': 'GM',
        '2800': 'SUPER GM', '3000': 'STOCKFISH'
    };

    // Load current ELO (guarded so the popup markup also renders in a
    // plain browser preview where the extension APIs don't exist).
    if (window.chrome && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(['elo'], (result) => {
            const eloEl = document.getElementById('currentElo');
            if (eloEl && result.elo) {
                const label = ELO_LABELS[result.elo] || 'CUSTOM';
                eloEl.textContent = `${result.elo} (${label})`;
            }
        });
    }
})();
