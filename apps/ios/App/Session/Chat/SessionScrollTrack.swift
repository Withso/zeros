import SwiftUI

/// Where the chat is scrolled to and what is moving it there. It is kept outside the view's state, so that scrolling
/// doesn't draw the chat again.
@MainActor final class SessionScrollTrack {
    /// The first thing on screen.
    var top: String?
    /// The row that reaches over the top of the screen, and how far below that top it begins: less than zero.
    var edge: (id: String, top: CGFloat)?
    /// Where the chat's first row begins, while it is laid out.
    var first: (id: String, top: CGFloat)?
    /// Where the row begins that the chat opens at.
    var opened: CGFloat?
    /// The chat is held there: from its opening until something else moves it.
    var isOpening = false
    /// It is being brought there step by step, and how often that began anew after it already stood there.
    var isSettling = false
    var late = 0
    /// What it is brought to by its opening, or as it grew long, is a row and not its end.
    var isToRow = false
    /// How far the chat is scrolled.
    var offset: CGFloat?
    /// The room that the bar over the chat takes. On the way in it is nothing at first.
    var bar: CGFloat = 0
    /// The step to the exact place that is being laid out, and how many it took so far.
    var stepping: Task<Void, Never>?
    var isStepping = false
    var steps = 0
    /// The number the chat is held at by that step, until it stands there.
    var aim: CGFloat?
    static let mostSteps = 20
    /// Where the last scroll stopped: what was first on screen then, or nil at the end.
    var place: String?
    var placeTop: CGFloat?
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
    /// The newest place of the chat's end. Whether the chat is there is always read from this one.
    var end: SessionTimelineEnd?
    /// The most room the chat had. The keyboard takes some for a while, which doesn't make a chat a long one.
    var tallest: CGFloat = 0
    let limit = SessionScrollLimit()
    /// Looks once more whether the chat followed its end.
    var following: Task<Void, Never>?
    /// It is on its way there, so a place in between says nothing about where it stands.
    var isFollowing = false
    /// The repeated jumps that bring the chat to where it opens, while rows settle. A jump you ask for ends them.
    var settling: Task<Void, Never>?

    /// Something else moves the chat now, so it isn't held where it opened.
    func letGo() {
        guard isOpening else { return }
        settling?.cancel()
        stopStepping()
        isOpening = false
        isSettling = false
    }

    func stopStepping() {
        stepping?.cancel()
        isStepping = false
        aim = nil
    }

    func stopFollowing() {
        following?.cancel()
        isFollowing = false
    }

    /// On its way to that row it can stand at its end for a moment, which says nothing.
    var isComing: Bool { isSettling && isToRow }
    /// Nobody scrolled: it is held where it opened, or still brought to a place.
    var isHeld: Bool { isOpening || isSettling }
    var isScrolling: Bool { phase != .idle }
    /// A finger moves the chat, or it still runs from one.
    var isByHandNow: Bool { phase == .tracking || phase == .interacting || phase == .decelerating }
    /// Something other than a jump to the latest moves it, so it isn't held at its end.
    var isLeaving: Bool { isScrolling && !toLatest }
}

/// How often a list may be scrolled from inside a layout. Such a scroll lays its rows out again, which reports a new place
/// in the same moment. While the guessed heights of a long list still change, one leads to the next without an end, and the
/// app freezes. What a few of them don't reach is left to a later moment.
@MainActor final class SessionScrollLimit {
    static let most = 4
    /// Since the app last had a moment for anything else.
    private var count = 0

    func allows() -> Bool {
        if count == 0 { Task { count = 0 } }
        count += 1
        return count <= Self.most
    }
}

/// Says where a row begins while it reaches over the top of the screen, or always for the chat's first row and the one it
/// opens at.
struct SessionRowPlace: ViewModifier {
    let id: String
    let gap: CGFloat
    let isFirst: Bool
    let isOpened: Bool
    let track: SessionScrollTrack
    /// The chat opens at this row, and it stands somewhere else now.
    let opened: () -> Void

    private nonisolated struct Top: Equatable {
        let y: CGFloat
        let isEdge: Bool
    }

    func body(content: Content) -> some View {
        content.onGeometryChange(for: Top?.self) { [gap, isFirst, isOpened] row in
            let frame = row.frame(in: .scrollView(axis: .vertical)), isEdge = frame.minY <= 0 && frame.maxY + gap > 0
            return isFirst || isOpened || isEdge ? Top(y: frame.minY, isEdge: isEdge) : nil
        } action: { top in
            if let top, top.isEdge { track.edge = (id, top.y) } else if track.edge?.id == id { track.edge = nil }
            if isFirst, let top { track.first = (id, top.y) }
            if isOpened, let top {
                track.opened = top.y
                opened()
            }
        }
    }
}

/// How far the chat is scrolled, with what else moves its rows.
nonisolated struct SessionScrollPlace: Equatable {
    let y: CGFloat
    let bar: CGFloat
    let content: CGFloat
    var offset: CGFloat { y + bar }

    init(y: CGFloat, bar: CGFloat, content: CGFloat) {
        self.y = y
        self.bar = bar
        self.content = content
    }

    init(_ geometry: ScrollGeometry) {
        self.init(y: geometry.contentOffset.y, bar: geometry.contentInsets.top, content: geometry.contentSize.height)
    }

    /// Neither its rows nor the bar over it changed, so something scrolled it: a tap on the status bar tells nothing else.
    func isOnlyScrolled(from old: SessionScrollPlace) -> Bool {
        abs(y - old.y) > 1 && bar == old.bar && content == old.content
    }
}

/// How far the end of the chat is, with what changes it besides scrolling.
nonisolated struct SessionTimelineEnd: Equatable {
    let isNear: Bool
    /// Nothing of it is under the message field or a card.
    let isWhole: Bool
    let content: CGFloat
    /// The height between the bars, above the message field and the keyboard.
    let room: CGFloat
    /// What the scroll view itself keeps free under its end. It learns of the keyboard or a card a moment after the room
    /// got lower, and only then it can go there.
    let below: CGFloat

    /// Nil while a screen that is being taken away reports no size, which says nothing about where the chat is.
    init?(_ geometry: ScrollGeometry) {
        guard geometry.contentSize.height > 0, geometry.containerSize.height > 0 else { return nil }
        self.init(seen: geometry.seen, content: geometry.contentSize.height, room: geometry.containerSize.height,
                  below: geometry.contentInsets.bottom)
    }

    /// `seen`: how far down the content is in sight.
    init(seen: CGFloat, content: CGFloat, room: CGFloat, below: CGFloat) {
        // A chat shorter than its room has nothing below it, wherever you pull it.
        isNear = seen >= content - 16 || content <= room
        isWhole = seen >= content - 1 || content <= room
        self.content = content
        self.room = room
        self.below = below
    }

    /// Words were added at the end, or the message field took more room. Whether it was near before says nothing: an
    /// agent can write faster than the chat follows. Under a card not even a part of the last line may stay, while a few
    /// points more of content come with every row whose height was only guessed.
    func wasPushedAway(from old: SessionTimelineEnd) -> Bool {
        room < old.room || below > old.below ? !isWhole : !isNear && content > old.content
    }

    var needsScroll: Bool { content > room }

    enum Step: Equatable { case follow, at(Bool) }

    /// What a chat does that comes from `old` to this: it follows its end, or it says whether it is there. `wasAtEnd`: it
    /// stood at its end. `isHeld`: nothing else decides where it stands, such as your finger or a message you change.
    func step(from old: SessionTimelineEnd?, wasAtEnd: Bool, isHeld: Bool) -> Step {
        if let old, wasAtEnd, isHeld, wasPushedAway(from: old) { return .follow }
        return .at(isNear)
    }
}

extension ScrollGeometry {
    /// How far down the content is in sight, above what covers its lower end. Apple's `visibleRect` is as high as the whole
    /// screen, also where the message field and the keyboard are, and its `containerSize` is only the room between them.
    nonisolated var seen: CGFloat { contentOffset.y + contentInsets.top + containerSize.height }
}
