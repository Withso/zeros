import SwiftUI

extension View {
    /// Apple's pull to refresh, its distance and its haptic, with the Mac's loader in place of the wheel. `refresh`
    /// answers whether the list is up to date; without a network there is nothing to wait for, so the list closes at once.
    /// `closed`: the list is back in its place after it. `below`: an empty line of the list under the loader's room, which
    /// the loader has too.
    func streamRefreshable(online: Bool, below: CGFloat = 0, _ refresh: @escaping @MainActor () async -> Bool,
                           closed: @escaping @MainActor () -> Void = {}) -> some View {
        modifier(StreamRefreshable(online: online, below: below, refresh: refresh, closed: closed))
    }
}

private struct StreamRefreshable: ViewModifier {
    let online: Bool
    let below: CGFloat
    let refresh: @MainActor () async -> Bool
    let closed: @MainActor () -> Void
    /// The room the list leaves under the bar: as far as you pull, then where Apple rests the list while it loads.
    @State private var room: CGFloat = 0
    /// The bar's height, unknown until the first layout: no room is measured before.
    @State private var bar: CGFloat = .infinity
    /// Since when it loads, and how far the pull had moved the tiles. It keeps running while the list closes.
    @State private var loading: (since: Date, phase: Double)?
    @State private var closing = false

    /// The room the loader stands in the middle of.
    private static let height: CGFloat = 56
    private static let side: CGFloat = 20

    /// The next row moves one tile for every tile's width you pull.
    private var pulled: Double { room / (Self.side / 4) * RunStreamMotion.beat }

    func body(content: Content) -> some View {
        content
            .refreshable {
                guard online else { return }
                loading = (.now, pulled)
                closing = false
                defer { if room > 0 { closing = true } else { close() } }
                // Shorter, the loader would only flash.
                async let least: Void? = try? await Task.sleep(for: .milliseconds(500))
                AccessibilityNotification.Announcement(String(localized: "Updating")).post()
                let current = await refresh()
                _ = await least
                AccessibilityNotification.Announcement(current ? String(localized: "Up to date")
                    : String(localized: "Not up to date")).post()
            }
            .background { HiddenRefreshWheel(pulling: room > 0) }
            .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.top } action: { bar = $0 }
            .onScrollGeometryChange(for: CGFloat.self) { [bar] in
                // The list can come to rest a fraction of a point off.
                let room = -$0.contentOffset.y - bar
                return room < 1 ? 0 : room
            } action: { _, now in
                room = now
                if now == 0, closing { close() }
            }
            .overlay(alignment: .top) {
                if room > 0 {
                    RunStream(phase: loading?.phase ?? pulled, since: loading?.since, side: Self.side)
                        // It comes out from under the bar with the list, then keeps to the middle.
                        .offset(y: min(room - Self.height / 2, room / 2) + below / 2 - Self.side / 2 + .homeListTop)
                        .opacity(min(1, room / Self.height))
                        .allowsHitTesting(false)
                }
            }
    }

    private func close() {
        (loading, closing) = (nil, false)
        closed()
    }
}

/// SwiftUI can't change what `refreshable` draws, so this clears the wheel of the list it stands behind.
private struct HiddenRefreshWheel: UIViewRepresentable {
    /// The list makes its wheel after its first layout: each pull looks again.
    let pulling: Bool

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        var parent = view.superview
        while let place = parent {
            if let wheel = Self.wheel(in: place) {
                wheel.tintColor = .clear
                return
            }
            parent = place.superview
        }
    }

    private static func wheel(in view: UIView) -> UIRefreshControl? {
        if let list = view as? UIScrollView, let wheel = list.refreshControl { return wheel }
        for child in view.subviews { if let wheel = wheel(in: child) { return wheel } }
        return nil
    }
}
