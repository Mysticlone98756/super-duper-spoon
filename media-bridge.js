// media-bridge.js
// Talks to the Python backend (clock.py, /ws on port 5002):
//   - receives position_update (from Windows media controls)
//   - receives track_meta (cover URL + ISRC + track identity, relayed from the
//     Spicetify extension time-transferrer.js; null when Spotify goes away)
//   - sends playback commands back, optionally with a value
//     (e.g. 'MediaAction.Seek' with a target position in milliseconds)
//
// Spotify's view of the current track lives in window.__mediaState.spotify:
//   { uri, title, artist, album, durationMs, isrc }   (isrc is null while the
//   lookup is still pending; spotify itself is null when there is no data)
// Whenever it changes, a 'track-meta' event is dispatched with the same shape
// in event.detail so lyrics.js can react (e.g. when the ISRC arrives late).
(function() {
    'use strict';

    // Shared with wallapaper_engine.js. Merge instead of overwrite so whichever
    // script loads second doesn't wipe the other's values.
    window.__mediaState = Object.assign({
        title: '',
        artist: '',
        album: '',
        position: 0,
        duration: 0,
        is_playing: false,
        spotify: null,
        _lastArt: null
    }, window.__mediaState || {});

    // Where the backend (clock.py) is, depending on how this page was opened:
    //  * https page      -> the ngrok tunnel that forwards to clock.py's port.
    //                       Browsers block plain ws:// from an https page, so
    //                       this has to be wss:// (ngrok terminates the TLS).
    //  * plain http page -> the machine that served it, on clock.py's port
    //                       (start clock.py with --host 0.0.0.0 for that).
    //  * file://         -> Wallpaper Engine, so it's this machine.
    const TUNNEL_HOST = 'rubdown-makeshift-fraternal.ngrok-free.dev';

    function resolveWsUrl() {
        if (location.protocol === 'https:') return 'wss://' + TUNNEL_HOST + '/ws';
        if (location.protocol === 'http:' && location.hostname) {
            return 'ws://' + location.hostname + ':5002/ws';
        }
        return 'ws://127.0.0.1:5002/ws';
    }

    const WS_URL = resolveWsUrl();
    const RETRY_MS = 2000;

    // Only Wallpaper Engine provides an OS media session (title/artist). In a
    // plain browser nothing else names the track, so Spotify's text is used.
    const HAS_OS_MEDIA_SESSION = typeof window.wallpaperRegisterMediaPropertiesListener === 'function';
    let textFromSpotify = false;

    let socket = null;
    let lastAppliedCoverUrl = '';

    function notifyUpdate() {
        window.dispatchEvent(new CustomEvent('media-update', {
            detail: { ...window.__mediaState }
        }));
    }

    function notifyTrackMeta() {
        const sp = window.__mediaState.spotify;
        window.dispatchEvent(new CustomEvent('track-meta', {
            detail: sp ? { ...sp } : null
        }));
    }

    // Returns true when title/artist/album were changed.
    function syncTextFromSpotify() {
        if (HAS_OS_MEDIA_SESSION) return false;
        const s = window.__mediaState;
        const sp = s.spotify;
        if (sp) {
            s.title = sp.title;
            s.artist = sp.artist;
            s.album = sp.album;
            textFromSpotify = true;
            return true;
        }
        if (textFromSpotify) {
            s.title = s.artist = s.album = '';
            textFromSpotify = false;
            return true;
        }
        return false;
    }

    function handleCoverUpdate(cover) {
        const url = cover || '';

        if (url) {
            // The extension sends each track twice (once immediately, once
            // when the ISRC is known). Applying the same cover twice would
            // restart the background transition, so skip repeats.
            if (url !== lastAppliedCoverUrl) {
                lastAppliedCoverUrl = url;
                if (typeof window.wallpaperApplyCoverUrl === 'function') {
                    window.wallpaperApplyCoverUrl(url);
                } else {
                    console.warn('[Bridge WS] wallpaperApplyCoverUrl missing (is cover-changer.js loaded?)');
                }
            }
        } else {
            // Spotify went away: let Wallpaper Engine's own art take over again
            lastAppliedCoverUrl = '';
            window.__mediaState._lastArt = null;
        }
    }

    // data = { cover, isrc, track: { uri, title, artist, album, durationMs } }
    // or null when Spotify/Spicetify disconnected.
    function handleTrackMeta(data) {
        if (!data) {
            window.__mediaState.spotify = null;
            if (syncTextFromSpotify()) notifyUpdate();
            handleCoverUpdate('');
            notifyTrackMeta();
            return;
        }

        const t = data.track || {};
        window.__mediaState.spotify = {
            uri: t.uri || null,
            title: t.title || '',
            artist: t.artist || '',
            album: t.album || '',
            durationMs: Number(t.durationMs) || 0,
            isrc: data.isrc || null
        };
        console.log('[Bridge WS] track_meta:', window.__mediaState.spotify);

        // Title first: cover-changer.js keys the incoming cover to the current title.
        if (syncTextFromSpotify()) notifyUpdate();
        handleCoverUpdate(data.cover);
        notifyTrackMeta();
    }

    function initWebSocket() {
        socket = new WebSocket(WS_URL);

        socket.onopen = function() {
            console.log('[Bridge WS] Connected to Python backend');
        };

        socket.onmessage = function(event) {
            try {
                const msg = JSON.parse(event.data);

                if (msg.type === 'position_update' && msg.data) {
                    window.__mediaState.position = msg.data.position_ms / 1000;
                    window.__mediaState.duration = msg.data.duration_ms / 1000;
                    if (typeof msg.data.is_playing === 'boolean') {
                        window.__mediaState.is_playing = msg.data.is_playing;
                    }
                    notifyUpdate();
                } else if (msg.type === 'track_meta') {
                    handleTrackMeta(msg.data); // data may be null (Spotify gone)
                }
            } catch (err) {
                console.error('[Bridge WS] Parse error:', err);
            }
        };

        socket.onclose = function() {
            console.warn('[Bridge WS] Disconnected. Retrying in ' + RETRY_MS / 1000 + ' seconds...');
            setTimeout(initWebSocket, RETRY_MS);
        };

        socket.onerror = function(err) {
            console.error('[Bridge WS] Error:', err);
        };
    }

    // Send a command (play/pause/next/seek...) to the backend. `value` is
    // optional and only included when given: lyrics.js uses it for
    // ('MediaAction.Seek', positionMs). ui_controller.js passes just a command.
    window.wallpaperSendMediaCommand = function(command, value) {
        if (socket && socket.readyState === WebSocket.OPEN) {
            const msg = { command: command };
            if (value !== undefined) msg.value = value;
            socket.send(JSON.stringify(msg));
        } else {
            console.warn('[Bridge WS] Cannot send command, WebSocket is not open.');
        }
    };

    initWebSocket();

    // NOTE: wallpaperRegisterMediaPropertiesListener is intentionally NOT
    // registered here. Wallpaper Engine only keeps one active callback per
    // listener type, so registering it again would silently replace the one in
    // wallapaper_engine.js. That script already dispatches 'media-update' with
    // title/artist.
})();
