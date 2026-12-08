// wallpaper_engine.js – Wallpaper Engine's media listeners (title / artist /
// album, embedded art, play state, timeline). Emits 'media-update'.
(function() {
    'use strict';

    window.__mediaState = Object.assign({
        title: '',
        artist: '',
        album: '',
        position: 0,
        duration: 0,
        is_playing: false,
        _lastArt: null
    }, window.__mediaState || {});

    // Small buffer between a wallpaperWriteFile() call and telling the rest
    // of the app "the new art is ready to read from disk".
    const DISK_WRITE_SETTLE_MS = 80;

    function notifyUpdate() {
        window.dispatchEvent(new CustomEvent('media-update', {
            detail: { ...window.__mediaState }
        }));
    }

    function saveCoverArtFromDataUrl(dataUrl) {
        if (!dataUrl) return;
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = function() {
            const canvas = document.createElement('canvas');
            canvas.width = img.width;
            canvas.height = img.height;
            canvas.getContext('2d').drawImage(img, 0, 0);
            const pngDataUrl = canvas.toDataURL('image/png'); // encode once

            // Fast path: hand the already-decoded bitmap straight to the renderer.
            if (window.__kawarp && typeof window.__kawarp.loadImageElement === 'function') {
                window.__kawarp.loadImageElement(canvas);
            }

            if (typeof window.wallpaperWriteFile === 'function') {
                window.wallpaperWriteFile('cover.png', pngDataUrl.split(',')[1]);
                console.log('[WPE] cover.png saved.');
                setTimeout(() => {
                    window.dispatchEvent(new CustomEvent('cover-updated', { detail: { canvas } }));
                }, DISK_WRITE_SETTLE_MS);
            } else {
                // wallpaperWriteFile unavailable: include dataUrl so listeners
                // apply the art directly instead of re-reading a stale file.
                window.dispatchEvent(new CustomEvent('cover-updated', { detail: { canvas, dataUrl: pngDataUrl } }));
            }
        };
        img.src = dataUrl;
    }

    // ── Media properties (title / artist / album + embedded art) ──
    if (typeof window.wallpaperRegisterMediaPropertiesListener === 'function') {
        window.wallpaperRegisterMediaPropertiesListener(function(event) {
            window.__mediaState.title = event.title || '';
            window.__mediaState.artist = event.artist || '';
            window.__mediaState.album = event.albumTitle || '';

            const possibleArtKeys = ['art', 'thumbnail', 'albumArt', 'artwork', 'coverArt', 'image', 'picture'];
            let activeArt = null;
            for (const key of possibleArtKeys) {
                if (event[key]) {
                    activeArt = event[key];
                    console.log(`[WPE] Found art under key: "${key}"`);
                    break;
                }
            }

            if (activeArt && activeArt !== window.__mediaState._lastArt) {
                window.__mediaState._lastArt = activeArt;
                saveCoverArtFromDataUrl(activeArt);
            }
            notifyUpdate();
        });
        console.log('[WPE] Media properties listener registered.');
    } else {
        console.warn('[WPE] Listener not available.');
    }

    // ── Play state ──
    if (typeof window.wallpaperRegisterMediaStatusListener === 'function') {
        window.wallpaperRegisterMediaStatusListener(function(event) {
            if (typeof event.progress === 'number') window.__mediaState.position = event.progress;
            if (typeof event.paused === 'boolean') window.__mediaState.is_playing = !event.paused;
            notifyUpdate();
        });
    }

    // ── Timeline ──
    if (typeof window.wallpaperRegisterMediaTimelineListener === 'function') {
        window.wallpaperRegisterMediaTimelineListener(function(event) {
            if (typeof event.duration === 'number') window.__mediaState.duration = event.duration;
            if (typeof event.position === 'number') window.__mediaState.position = event.position;
            notifyUpdate();
        });
    }
})();
