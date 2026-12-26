import SwiftUI

/// Where the chat is scrolled to and what is moving it there. It is kept outside the view's state, so that scrolling
/// doesn't draw the chat again.
@MainActor final class SessionScrollTrack {
    /// The first thing on screen.
    var top: String?
    /// Where the last scroll stopped: what was first on screen then, or nil at the end.
    var place: String?
    /// A scroll stopped on this visit. Until one does, a chat you only looked at keeps the place it opened at.
    var moved = false
    /// You moved the chat yourself, so opening it no longer pulls it to where it opens.
    var byHand = false
    var phase = ScrollPhase.idle
    /// The last scroll was a jump to the latest, until you scroll yourself.
    var toLatest = false
    /// The first loaded message is near, so earlier ones are read.
    var nearTop = false
    /// The last try to read earlier ones failed. Your next scroll tries again.
    var earlierFailed = false
    /// The repeated jumps that bring the chat to where it opens, while rows settle. A jump you ask for ends them.
    var settling: Task<Void, Never>?

    var isScrolling: Bool { phase != .idle }
    /// A finger moves the chat, or it still runs from one.
    var isByHandNow: Bool { phase == .tracking || phase == .interacting || phase == .decelerating }
    /// Something other than a jump to the latest moves it, so it isn't held at its end.
    var isLeaving: Bool { isScrolling && !toLatest }
}

/// How far the end of the chat is, with what changes it besides scrolling.
nonisolated struct SessionTimelineEnd: Equatable {
    let isNear: Bool
    let content: CGFloat
    /// The height between the bars, above the message field and the keyboard.
    let room: CGFloat

    /// Nil while a screen that is being taken away reports no size, which says nothing about where the chat is.
    init?(_ geometry: ScrollGeometry) {
        guard geometry.contentSize.height > 0, geometry.containerSize.height > 0 else { return nil }
        self.init(offset: geometry.contentOffset.y, content: geometry.contentSize.height, container: geometry.containerSize.height,
                  top: geometry.contentInsets.top, bottom: geometry.contentInsets.bottom)
    }

    init(offset: CGFloat, content: CGFloat, container: CGFloat, top: CGFloat, bottom: CGFloat) {
        isNear = offset + container - bottom >= content - 16
        self.content = content
        room = container - top - bottom
    }

    /// Words were added at the end, or the message field took more room. Whether it was near before says nothing: an
    /// agent can write faster than the chat follows.
    func wasPushedAway(from old: SessionTimelineEnd) -> Bool { !isNear && (content > old.content || room < old.room) }

    var needsScroll: Bool { content > room }
}
