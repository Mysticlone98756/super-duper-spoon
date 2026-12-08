// bg-scrim.js – darkens the Kawarp background in proportion to how bright the
// cover is: a white cover gets a strong scrim, a dark one almost none, so
// lyrics stay readable without muddying dark covers.
//
// Listens for 'cover-updated', whose detail carries the decoded cover as
// `canvas` (wallapaper_engine.js and cover-changer.js both send it). The canvas
// is never cross-origin tainted: both writers already called toDataURL() on it.
(function () {
    'use strict';

    const MIN_SCRIM = 0.10;   // dark covers
    const MAX_SCRIM = 0.55;   // pure-white covers
    const RAMP_START = 0.35;  // luminance below this gets MIN_SCRIM
    const RAMP_RANGE = 0.55;  // luminance span over which it climbs to MAX_SCRIM
    const SAMPLE_SIZE = 32;   // downscale target; plenty for an average

    const probe = document.createElement('canvas');
    probe.width = probe.height = SAMPLE_SIZE;
    const ctx = probe.getContext('2d', { willReadFrequently: true });

    // Average Rec. 709 relative luminance of the cover, 0..1.
    function luminanceOf(source) {
        ctx.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        ctx.drawImage(source, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        const px = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
        let sum = 0;
        for (let i = 0; i < px.length; i += 4) {
            sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
        }
        return sum / (px.length / 4) / 255;
    }

    function applyScrim(lum) {
        const t = Math.min(1, Math.max(0, (lum - RAMP_START) / RAMP_RANGE));
        const scrim = MIN_SCRIM + t * (MAX_SCRIM - MIN_SCRIM);
        document.documentElement.style.setProperty('--scrim', scrim.toFixed(3));
        console.log('[Scrim] luminance ' + lum.toFixed(2) + ' -> scrim ' + scrim.toFixed(2));
    }

    window.addEventListener('cover-updated', function (event) {
        const canvas = event.detail && event.detail.canvas;
        if (!canvas || !canvas.width || !canvas.height) return;
        try {
            applyScrim(luminanceOf(canvas));
        } catch (e) {
            console.warn('[Scrim] could not measure cover:', e);
        }
    });
})();
