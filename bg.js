import { Kawarp } from 'https://cdn.jsdelivr.net/npm/@kawarp/core/+esm';

const canvas = document.getElementById("bg");

// 🎛️ Base Kawarp settings
const kawarp = new Kawarp(canvas, {
    warpIntensity: 0.80,
    blurPasses: 8,
    animationSpeed: 1.7,
    transitionDuration: 3500,
    saturation: 2.75,
    tintIntensity: 0.0,
    dithering: 0.0,
    scale: 1.02
});

// Exposed so wallapaper_engine.js / cover-changer.js can hand already-decoded
// bitmaps straight to the renderer (loadImageElement) instead of always
// round-tripping through a cover.png disk write + re-read.
window.__kawarp = kawarp;

kawarp.start();

// When wallpaperWriteFile isn't available, artwork is applied straight from a
// data URL (see 'cover-updated' below) and cover.png on disk never changes.
// While that's true for the current track, loadCover() must NOT run: reloading
// the stale file would revert the background to old art.
let currentCoverDataUrl = null;
let lastCoverTitle = "";
let busy = false;

window.addEventListener("media-update", (event) => {
    const detail = event.detail;
    if (detail && detail.title && detail.title !== lastCoverTitle) {
        lastCoverTitle = detail.title;
        // New track: drop the stale in-memory art so a disk load can run again.
        currentCoverDataUrl = null;
    }
});

// Loads cover.png into Kawarp. Retries with backoff because wallpaperWriteFile()
// isn't guaranteed to have flushed by the time we read the file back.
// Note: Kawarp starts a crossfade on EVERY loadImage() call, even for an
// identical image, so this must only run when the art may really have changed
// (startup + 'cover-updated'), never on a timer.
const COVER_LOAD_MAX_ATTEMPTS = 5;
const COVER_LOAD_BASE_DELAY_MS = 150;

async function loadCover(attempt = 0) {
    if (busy) return;
    if (currentCoverDataUrl) return; // accurate art already applied via event
    busy = true;

    try {
        await kawarp.loadImage("./cover.png?cache=" + Date.now());
        busy = false;
    } catch (e) {
        busy = false;
        if (attempt < COVER_LOAD_MAX_ATTEMPTS) {
            setTimeout(() => loadCover(attempt + 1), COVER_LOAD_BASE_DELAY_MS * (attempt + 1));
        } else {
            console.warn("cover load failed after retries:", e);
        }
    }
}

loadCover();

window.addEventListener("cover-updated", (event) => {
    const dataUrl = event.detail && event.detail.dataUrl;
    if (dataUrl) {
        currentCoverDataUrl = dataUrl;
        kawarp.loadImage(dataUrl).catch((e) => {
            console.error("cover load failed (fallback):", e);
        });
    } else {
        // cover.png really was rewritten; the writer already waited for the
        // write to settle, and loadCover() retries on failure.
        currentCoverDataUrl = null;
        loadCover();
    }
});
