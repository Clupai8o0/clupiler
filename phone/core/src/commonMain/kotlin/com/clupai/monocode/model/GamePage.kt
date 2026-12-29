package com.clupai.monocode.model

// Keep the page's origin for saves. No script URL is allowed, even on that origin.
val GAME_HEADERS = mapOf(
    "Content-Security-Policy" to
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "img-src data: blob:; font-src data: blob:; worker-src blob: data:; connect-src 'none'; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; webrtc 'block'",
    "Permissions-Policy" to "camera=(), microphone=(), geolocation=(), display-capture=()",
    "Cache-Control" to "no-store",
    "X-DNS-Prefetch-Control" to "off",
    "Referrer-Policy" to "no-referrer",
)

// A renderer can restart behind a prompt. Set visibility before the game's own script runs.
fun gamePageStart(covered: Boolean): String = "<!doctype html><script>$GAME_SETUP\nwindow.setGameCovered($covered)</script>"

// A native sheet can cover a page without the browser noticing. Leave real visibility changes intact.
private const val GAME_SETUP = """
for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebSocket"]) {
    Object.defineProperty(window, key, {value: undefined});
}
Object.defineProperty(navigator, "serviceWorker", {value: undefined});
window.setGameCovered = covered => {
    if (covered === Object.prototype.hasOwnProperty.call(document, "hidden")) {
        return;
    }
    if (covered) {
        Object.defineProperties(document, {
            hidden: {value: true, configurable: true},
            visibilityState: {value: "hidden", configurable: true}
        });
    } else {
        delete document.hidden;
        delete document.visibilityState;
    }
    document.dispatchEvent(new Event("visibilitychange", {bubbles: true}));
};
window.setGameInset = bottom => {
    const hash = location.hash.split("&")[0] + "&bottom=" + bottom;
    if (hash !== location.hash) {
        history.replaceState(null, "", hash);
        window.dispatchEvent(new Event("hashchange"));
    }
};
"""
