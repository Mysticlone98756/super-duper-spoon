// ui_controller.js – cover, title, artist, controls + animated (motion) covers
//
// Animated covers arrive from the lyrics-bridge relay (ws://<host>:8973) as
// Apple Music motion loops (data.animatedArt) or Spotify Canvas loops
// (data.canvasVideo). A loop is dropped when the relay announces a different
// track, when it explicitly says there is none, or when the song changes and
// the loop is older than VIDEO_RACE_GRACE_MS (so a loop that arrives just
// before the OS reports the new song survives).
(function() {
    'use strict';

    const coverImage = document.getElementById('cover-image');
    const coverVideo = document.getElementById('cover-video');
    const trackTitle = document.getElementById('track-title');
    const trackArtist = document.getElementById('track-artist');
    const playPauseBtn = document.getElementById('sfPlayFill');
    const seekBackBtn = document.getElementById('sfBackwardFill');
    const seekForwardBtn = document.getElementById('sfForwardFill');

    const titleText = document.getElementById('track-title-text');

    // Title marquee: how fast an over-long title scrolls, in font sizes per
    // second (so the big wallpaper title moves proportionally faster than the
    // small phone one: roughly 34px/s at 17px, 80px/s at 40px).
    const MARQUEE_SPEED_EM_S = 2;
    // Share of each leg the CSS keyframes spend moving (the rest is the pause).
    const MARQUEE_MOVE_FRACTION = 0.64;
    const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)');

    // Page served over http(s) (e.g. opened from a phone): talk to the machine
    // that served it. Inside Wallpaper Engine (file://) it's this machine.
    const BRIDGE_HOST = (/^https?:$/.test(location.protocol) && location.hostname) || 'localhost';

    const VIDEO_RACE_GRACE_MS = 5000;

    let isPaused = false;
    let shownPaused = null;      // what the play/pause icon currently shows
    let shownTitle = null;       // what the title element currently shows
    let lastTitle = '';

    // When wallpaperWriteFile isn't available, artwork is applied straight
    // from a data URL instead of being written to cover.png. While that's
    // true, disk polling must NOT reload a stale cover.png over it.
    let currentCoverDataUrl = null;

    let videoUrl = '';           // URL currently loaded into the <video> ('' = none)
    let videoReceivedAt = 0;     // performance.now() when that URL last arrived
    let lastTrackKey = null;     // identity of the last track the relay announced

    function sendMediaCommand(command) {
        if (typeof window.wallpaperSendMediaCommand === 'function') {
            window.wallpaperSendMediaCommand(command);
        }
    }

    // ── Title marquee ──
    // A title that fits stays still. One that doesn't gets .is-scrolling
    // (see style.css), with the distance and duration set from its real width.
    // With reduced motion on, it stays still and is cut off with an ellipsis.
    function updateMarquee() {
        trackTitle.classList.remove('is-scrolling');
        void trackTitle.offsetWidth; // restart the animation if it re-applies below
        if (REDUCED_MOTION.matches) return;

        const cs = getComputedStyle(trackTitle);
        const available = trackTitle.clientWidth
            - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        const overflow = titleText.getBoundingClientRect().width - available;
        if (!(overflow > 1)) return;

        const travelSeconds = overflow / (MARQUEE_SPEED_EM_S * parseFloat(cs.fontSize));
        trackTitle.style.setProperty('--marquee-shift', -Math.ceil(overflow) + 'px');
        trackTitle.style.setProperty('--marquee-duration',
            Math.max(4, travelSeconds / MARQUEE_MOVE_FRACTION).toFixed(2) + 's');
        trackTitle.classList.add('is-scrolling');
    }

    // Re-measure whenever the box changes (rotation, window resize, layout switch).
    if (typeof ResizeObserver === 'function') {
        new ResizeObserver(updateMarquee).observe(trackTitle);
    }
    REDUCED_MOTION.addEventListener('change', updateMarquee);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(updateMarquee);

    function updatePlayPauseButton(paused) {
    if (paused === shownPaused) return;
    shownPaused = paused;

    playPauseBtn.innerHTML = paused
        ? `<svg xmlns="http://www.w3.org/2000/svg"
               width="16.659" height="16.407"
               viewBox="0 0 16.659 16.407"
               fill="none">
             <path
               d="M2.08 14.974c0 .965.554 1.421 1.222 1.421.288 0 .6-.091.892-.25L15.57 9.5c.808-.477 1.088-.786 1.088-1.303s-.28-.825-1.088-1.302L4.194.251A1.9 1.9 0 0 0 3.302 0C2.634 0 2.08.456 2.08 1.42Z"
               fill="currentColor"
               fill-opacity="0.85"/>
           </svg>`
        : `<svg xmlns="http://www.w3.org/2000/svg"
               width="11.912" height="16.158"
               viewBox="0 0 11.912 16.158"
               fill="none">
             <path
               d="M1.305 16.146h2.22c.848 0 1.294-.446 1.294-1.305V1.305C4.819.405 4.373 0 3.524 0h-2.22C.447 0 0 .446 0 1.305V14.84c0 .859.446 1.305 1.305 1.305m7.093 0h2.22c.848 0 1.294-.446 1.294-1.305V1.305c0-.9-.446-1.305-1.294-1.305h-2.22C7.54 0 7.093.446 7.093 1.305V14.84c0 .859.446 1.305 1.305 1.305"
               fill="currentColor"
               fill-opacity="0.85"/>
           </svg>`;
}

    // Runs on every media-update (several per second), so only touch the DOM
    // when something actually changed.
    function updateUI(state) {
        if (!state) return;
        const title = state.title || 'No track playing';
        if (title !== shownTitle) {
            shownTitle = title;
            titleText.textContent = title;
            trackTitle.title = title; // full title on hover
            updateMarquee();
        }
        const artist = state.artist || 'Unknown Artist';
        if (trackArtist.textContent !== artist) trackArtist.textContent = artist;

        isPaused = state.is_playing === false;
        updatePlayPauseButton(isPaused);
        syncVideoPlayback();
    }

    // ── Retry-safe disk cover reload ──
    const COVER_RELOAD_MAX_ATTEMPTS = 5;
    const COVER_RELOAD_BASE_DELAY_MS = 150;
    let _coverReloadToken = 0;

    function refreshCoverFromDisk(force, attempt = 0, token = null) {
        if (!coverImage) return;
        if (!force && currentCoverDataUrl) return; // accurate art already applied in memory

        if (token === null) {
            token = ++_coverReloadToken;
        } else if (token !== _coverReloadToken) {
            return; // superseded by a newer refresh request
        }

        const timestamp = Date.now();
        const probe = new Image();
        probe.onload = () => {
            if (token !== _coverReloadToken) return;
            coverImage.src = `cover.png?cache=${timestamp}`;
        };
        probe.onerror = () => {
            if (token !== _coverReloadToken) return;
            if (attempt < COVER_RELOAD_MAX_ATTEMPTS) {
                setTimeout(() => refreshCoverFromDisk(force, attempt + 1, token),
                    COVER_RELOAD_BASE_DELAY_MS * (attempt + 1));
            } else {
                console.warn('[UI] Giving up reloading cover.png after retries');
            }
        };
        probe.src = `cover.png?cache=${timestamp}`;
    }

    // ── Animated (motion) cover ──

    // Synchronously tears the video down and frees the decoder.
    function clearVideo() {
        videoUrl = '';
        if (!coverVideo) return;
        coverVideo.onloadeddata = null;
        coverVideo.onerror = null;
        coverVideo.classList.remove('is-ready');
        coverVideo.pause();
        coverVideo.removeAttribute('src');
        coverVideo.load();
    }

    // Keeps the animated cover in step with the play/pause state.
    function syncVideoPlayback() {
        if (!videoUrl || !coverVideo.classList.contains('is-ready')) return; // 'loadeddata' will start it
        if (isPaused) {
            if (!coverVideo.paused) coverVideo.pause();
        } else if (coverVideo.paused) {
            coverVideo.play().catch(function () {});
        }
    }

    function loadAnimatedCover(url) {
        if (!coverVideo || !url) return;

        // The relay may re-send the same loop. Restarting it would stutter,
        // so just refresh its age.
        if (url === videoUrl) {
            videoReceivedAt = performance.now();
            return;
        }

        clearVideo();
        videoUrl = url;
        videoReceivedAt = performance.now();

        coverVideo.muted = true;
        coverVideo.loop = true;

        coverVideo.onloadeddata = function () {
            coverVideo.classList.add('is-ready'); // a frame is decodable: no black flash
            if (!isPaused) {
                coverVideo.play().catch(function (err) {
                    if (err && err.name !== 'AbortError') {
                        console.warn('[UI] animated cover play() was rejected:', err);
                    }
                });
            }
            console.log('[UI] Animated cover ready (' + coverVideo.videoWidth + 'x' + coverVideo.videoHeight + ')');
        };

        coverVideo.onerror = function () {
            const err = coverVideo.error;
            console.warn('[UI] Animated cover failed to load (media error code ' +
                (err ? err.code : '?') + '): ' + url);
            clearVideo();
        };

        coverVideo.src = url;
    }

    // Stable identity of the track the relay is talking about, or null when
    // the shape is unknown (in which case we never treat it as a track change).
    function trackKeyOf(track) {
        if (track === undefined || track === null) return null;
        if (typeof track === 'string') return track;
        if (typeof track === 'object') {
            const parts = [track.id, track.trackId, track.isrc, track.title, track.name, track.artist, track.album]
                .filter(function (v) { return typeof v === 'string' || typeof v === 'number'; });
            if (parts.length) return parts.join('|');
        }
        return null;
    }

    // Handy from the console: __coverVideoState()
    window.__coverVideoState = function () {
        return {
            videoUrl: videoUrl,
            ready: coverVideo ? coverVideo.classList.contains('is-ready') : null,
            paused: coverVideo ? coverVideo.paused : null,
            readyState: coverVideo ? coverVideo.readyState : null,
            networkState: coverVideo ? coverVideo.networkState : null,
            size: coverVideo ? coverVideo.videoWidth + 'x' + coverVideo.videoHeight : null,
            error: coverVideo && coverVideo.error ? coverVideo.error.code : null,
            ageMs: videoUrl ? Math.round(performance.now() - videoReceivedAt) : null
        };
    };

    // ── Button events ──
    // No optimistic play/pause flip: clock.py streams the real is_playing state.
    playPauseBtn.addEventListener('click', function () { sendMediaCommand('MediaAction.PlayPause'); });
    seekBackBtn.addEventListener('click', function () { sendMediaCommand('MediaAction.SkipPrevious'); });
    seekForwardBtn.addEventListener('click', function () { sendMediaCommand('MediaAction.SkipNext'); });

    document.addEventListener('keydown', function (e) {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
        switch (e.code) {
            case 'Space': e.preventDefault(); playPauseBtn.click(); break;
            case 'ArrowLeft': e.preventDefault(); seekBackBtn.click(); break;
            case 'ArrowRight': e.preventDefault(); seekForwardBtn.click(); break;
        }
    });

    // ── lyrics-bridge relay (animated artwork) ──
    function connectBridgeWebSocket() {
        const ws = new WebSocket('ws://' + BRIDGE_HOST + ':8973');

        ws.onopen = () => {
            console.log('[UI] Connected to lyrics-bridge relay for animated artwork.');
        };

        ws.onmessage = (event) => {
            let data;
            try {
                data = JSON.parse(event.data);
            } catch (_) {
                return;
            }
            if (!data || typeof data !== 'object') return;

            // The relay names a DIFFERENT track: drop the old loop.
            // Repeating the same track must not reset a video.
            const key = trackKeyOf(data.track);
            if (key !== null && key !== lastTrackKey) {
                lastTrackKey = key;
                clearVideo();
            }

            // Apple Music motion cover (per album)
            if (data.animatedArt && data.animatedArt.url) {
                console.log('[UI] Received AM motion video loop:', data.animatedArt.url);
                loadAnimatedCover(data.animatedArt.url);
            } else if ('animatedArt' in data && !data.animatedArt) {
                clearVideo(); // relay says: this track has none
            }

            // Spotify Canvas (per track)
            if (data.canvasVideo) {
                if (data.canvasVideo.url) {
                    console.log('[UI] Received Spotify canvas loop:', data.canvasVideo.url);
                    loadAnimatedCover(data.canvasVideo.url);
                } else {
                    clearVideo();
                }
            }
        };

        ws.onclose = () => { setTimeout(connectBridgeWebSocket, 5000); };
        ws.onerror = () => { ws.close(); };
    }

    // ── Song changes ──
    window.addEventListener('media-update', function (event) {
        const detail = event.detail;
        if (!detail) return;
        updateUI(detail);

        if (detail.title && detail.title !== lastTitle) {
            lastTitle = detail.title;
            console.log('[UI] Song changed, reloading cover...');
            currentCoverDataUrl = null;

            // A loop that is not fresh is assumed to belong to the old song.
            if (videoUrl && performance.now() - videoReceivedAt >= VIDEO_RACE_GRACE_MS) {
                clearVideo();
            }
            refreshCoverFromDisk(true);
        }
    });

    window.addEventListener('cover-updated', function (event) {
        const dataUrl = event.detail && event.detail.dataUrl;
        if (dataUrl) {
            currentCoverDataUrl = dataUrl;
            if (coverImage) coverImage.src = dataUrl;
        } else {
            currentCoverDataUrl = null;
            refreshCoverFromDisk(true);
        }
    });

    // Periodic safety net: pick up a cover.png written without an event.
    setInterval(() => refreshCoverFromDisk(false), 10000);

    // ── Initialise ──
    if (window.__mediaState) {
        updateUI(window.__mediaState);
        if (window.__mediaState.title) {
            lastTitle = window.__mediaState.title;
            refreshCoverFromDisk(false);
        }
    }

    connectBridgeWebSocket();
})();
