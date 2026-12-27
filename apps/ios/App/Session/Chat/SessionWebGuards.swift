import Foundation

/// What keeps a page to itself: it may draw and run its own code, and reaches neither the network nor anything of the app.
nonisolated enum SessionWebGuards {
    /// The page's own words come after it, so nothing of them is read before the rule holds.
    static func document(_ html: String) -> String {
        let rule = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; "
            + "media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
        return "<!doctype html><meta charset=\"UTF-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"\(rule)\">"
            + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" + html
    }

    /// The same once more, from outside the page.
    static let blocked = """
    [{"trigger":{"url-filter":"^https?:"},"action":{"type":"block"}},{"trigger":{"url-filter":"^wss?:"},"action":{"type":"block"}},\
    {"trigger":{"url-filter":"^ftp:"},"action":{"type":"block"}},{"trigger":{"url-filter":"^file:"},"action":{"type":"block"}}]
    """

    /// Waits until the page has drawn a picture, a second at most.
    static let picture = """
    await new Promise(done => { requestAnimationFrame(() => requestAnimationFrame(done)); setTimeout(done, 1000) })
    """

    /// Calls from one device to another go past both rules.
    static let silent = """
    for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "WebTransport"]) {
      try { Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false }) } catch {}
    }
    """
}
