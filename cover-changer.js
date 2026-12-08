// cover-changer.js – cover art from outside the OS media session:
//  * free/keyless iTunes Search API fallback (itunes.apple.com/search is a
//    public, unauthenticated endpoint) when nothing else supplied art;
//  * window.wallpaperApplyCoverUrl(), used by media-bridge.js for the Spotify
//    cover URL relayed from the Spicetify extension.
(function() {
    'use strict';

    let lastQuery = '';
    let wpeSuppliedArtFor = '';
    let pendingTimeout = null;
    // When an external cover (Spotify) last arrived. The Spotify message can land
    // BEFORE the new title is announced, so lastQuery may still be the previous
    // track; a recency check covers that ordering.
    let externalCoverAt = -Infinity;
    const EXTERNAL_COVER_FRESH_MS = 8000;

    // Same settle buffer as wallapaper_engine.js: gives wallpaperWriteFile()
    // a moment to flush before disk-reading listeners try to load cover.png.
    const DISK_WRITE_SETTLE_MS = 80;

    function makeQueryKey(title, artist) {
        return `${(title || '').trim().toLowerCase()}::${(artist || '').trim().toLowerCase()}`;
    }

    async function fetchCoverFromItunes(title, artist) {
        const term = encodeURIComponent(`${artist} ${title}`.trim());
        const url = `https://itunes.apple.com/search?term=${term}&media=music&entity=song&limit=1`;
        try {
            const res = await fetch(url);
            if (!res.ok) return null;
            const data = await res.json();
            if (data.results && data.results.length > 0 && data.results[0].artworkUrl100) {
                // Upgrade the default 100x100 thumbnail to a much larger image
                return data.results[0].artworkUrl100.replace('100x100bb', '1200x1200bb');
            }
        } catch (e) {
            console.warn('[CoverChanger] iTunes lookup failed:', e);
        }
        return null;
    }

    async function saveCoverFromUrl(url) {
        try {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            await new Promise((resolve, reject) => {
                img.onload = resolve;
                img.onerror = reject;
                img.src = url;
            });

            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            canvas.getContext('2d').drawImage(img, 0, 0);
            const dataUrl = canvas.toDataURL('image/png'); // encode once

            // Fast path: push the bitmap we already decoded straight to
            // Kawarp. Happens unconditionally so it works even if the disk
            // write below fails or wallpaperWriteFile isn't available.
            if (window.__kawarp && typeof window.__kawarp.loadImageElement === 'function') {
                window.__kawarp.loadImageElement(canvas);
            }

            if (typeof window.wallpaperWriteFile === 'function') {
                window.wallpaperWriteFile('cover.png', dataUrl.split(',')[1]);
                console.log('[CoverChanger] cover.png saved.');
                setTimeout(() => {
                    window.dispatchEvent(new CustomEvent('cover-updated', { detail: { canvas } }));
                }, DISK_WRITE_SETTLE_MS);
            } else {
                // cover.png was NOT written: listeners must use the data URL.
                window.dispatchEvent(new CustomEvent('cover-updated', { detail: { canvas, dataUrl } }));
            }
        } catch (e) {
            console.warn('[CoverChanger] Failed to save cover:', e);
        }
    }

    // Public entry point for covers that arrive from elsewhere (media-bridge.js
    // calls this with the Spotify cover URL). Marks the track as "art supplied"
    // so the iTunes fallback below doesn't also fire and overwrite it.
    window.wallpaperApplyCoverUrl = function(url) {
        if (!url) return;
        wpeSuppliedArtFor = lastQuery;
        externalCoverAt = performance.now();
        if (pendingTimeout) {
            clearTimeout(pendingTimeout);
            pendingTimeout = null;
        }
        return saveCoverFromUrl(url);
    };

    window.addEventListener('media-update', (event) => {
        const detail = event.detail;
        if (!detail || !detail.title) return;

        const queryKey = makeQueryKey(detail.title, detail.artist);
        if (queryKey === lastQuery) return; // same track, nothing to do
        lastQuery = queryKey;

        if (pendingTimeout) {
            clearTimeout(pendingTimeout);
            pendingTimeout = null;
        }

        // Give the embedded-art path (wallapaper_engine.js) first crack at
        // this track. Only hit iTunes if nothing showed up within a short grace window.
        pendingTimeout = setTimeout(async () => {
            if (wpeSuppliedArtFor === queryKey) return;
            if (performance.now() - externalCoverAt < EXTERNAL_COVER_FRESH_MS) return;
            const artUrl = await fetchCoverFromItunes(detail.title, detail.artist);
            if (artUrl) await saveCoverFromUrl(artUrl);
        }, 1500);
    });

    // wallapaper_engine.js dispatches this whenever it saves real embedded
    // artwork: use it to suppress the redundant iTunes call.
    window.addEventListener('cover-updated', () => {
        wpeSuppliedArtFor = lastQuery;
    });
})();
