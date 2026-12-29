import SwiftUI

extension View {
    /// Apple's pull to refresh, its distance and its haptic, with the Mac's loader in place of the wheel. `refresh`
    /// answers whether the list is up to date; without a network there is nothing to wait for, so the list closes at once.
    /// `closed`: the list is back in its place after it. `below`: an empty line of the list under the loader's room, which
    /// the loader has too.
    func streamRefreshable(online: Bool = true, enabled: Bool? = nil, below: CGFloat = 0, topMargin: CGFloat = 0,
                           _ refresh: @escaping @MainActor () async -> Bool,
                           closed: @escaping @MainActor () -> Void = {}) -> some View {
        modifier(StreamRefreshable(online: online, enabled: enabled, below: below, topMargin: topMargin, refresh: refresh, closed: closed))
    }
}

private struct StreamRefreshable: ViewModifier {
    let online: Bool
    let enabled: Bool?
    let below: CGFloat
    let topMargin: CGFloat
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
        let active = enabled != false || loading != nil
        listening(content, active: active)
            .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.top } action: { bar = $0 }
            .onScrollGeometryChange(for: CGFloat.self) { [bar, topMargin] in
                guard active else { return 0 }
                // The list can come to rest a fraction of a point off.
                let room = -$0.contentOffset.y - bar - topMargin
                return room < 1 ? 0 : room
            } action: { _, now in
                room = now
                if now == 0, closing { close() }
            }
            .overlay(alignment: .top) {
                if active, room > 0 {
                    RunStream(phase: loading?.phase ?? pulled, since: loading?.since, side: Self.side)
                        // It comes out from under the bar with the list, then keeps to the middle.
                        .offset(y: min(room - Self.height / 2, room / 2) + below / 2 - Self.side / 2 + .homeListTop)
                        .opacity(min(1, room / Self.height))
                        .allowsHitTesting(false)
                }
            }
    }

    /// The kind of view never changes. Home uses a List. The chat keeps the same ScrollView even when
    /// the notice comes and goes, with a refresh control attached only while it can retry.
    @ViewBuilder private func listening(_ content: Content, active: Bool) -> some View {
        if enabled == nil {
            content.refreshable { await update() }
                .background { HiddenRefreshWheel(pulling: room > 0) }
        } else {
            content.environment(\.streamRetry, active ? update : nil)
        }
    }

    private func update() async {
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

private nonisolated struct StreamRetry: EnvironmentKey {
    static let defaultValue: (@MainActor () async -> Void)? = nil
}

private extension EnvironmentValues {
    var streamRetry: (@MainActor () async -> Void)? {
        get { self[StreamRetry.self] }
        set { self[StreamRetry.self] = newValue }
    }
}

/// Inside the scrolling content so only its own scroll view gets the gesture, even in a short chat.
struct StreamRefreshControl: UIViewRepresentable {
    @Environment(\.streamRetry) private var retry

    func makeUIView(context: Context) -> Anchor { Anchor() }
    func updateUIView(_ view: Anchor, context: Context) {
        view.retry = retry
        view.attach()
    }

    final class Anchor: UIView {
        var retry: (@MainActor () async -> Void)?
        private lazy var wheel: UIRefreshControl = {
            let control = UIRefreshControl()
            control.tintColor = .clear
            control.addTarget(self, action: #selector(pulled), for: .valueChanged)
            return control
        }()

        override func didMoveToWindow() {
            super.didMoveToWindow()
            isUserInteractionEnabled = false
            attach()
        }

        func attach() {
            var parent = superview
            while let place = parent {
                if let scroll = place as? UIScrollView {
                    if retry != nil, window != nil {
                        if scroll.refreshControl == nil { scroll.refreshControl = wheel }
                    } else if let current = scroll.refreshControl, current === wheel {
                        scroll.refreshControl = nil
                    }
                    return
                }
                parent = place.superview
            }
        }

        @objc private func pulled() {
            Task {
                await retry?()
                wheel.endRefreshing()
            }
        }
    }
}
