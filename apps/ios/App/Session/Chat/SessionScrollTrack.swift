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
    /// Where the row begins that the chat opens at, while it is brought there.
    var opened: CGFloat?
    var isOpening = false
    /// How far the chat is scrolled, and where the last step to the exact place went.
    var offset: CGFloat?
    var aim: CGFloat?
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
    /// Looks once more whether the chat followed its end.
    var following: Task<Void, Never>?
    /// The repeated jumps that bring the chat to where it opens, while rows settle. A jump you ask for ends them.
    var settling: Task<Void, Never>?

    var isScrolling: Bool { phase != .idle }
    /// A finger moves the chat, or it still runs from one.
    var isByHandNow: Bool { phase == .tracking || phase == .interacting || phase == .decelerating }
    /// Something other than a jump to the latest moves it, so it isn't held at its end.
    var isLeaving: Bool { isScrolling && !toLatest }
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

/// How far the end of the chat is, with what changes it besides scrolling.
nonisolated struct SessionTimelineEnd: Equatable {
    let isNear: Bool
    /// Nothing of it is under the message field or a card.
    let isWhole: Bool
    let content: CGFloat
    /// The height between the bars, above the message field and the keyboard. Apple's container is that already: what the
    /// insets take is not in it.
    let room: CGFloat

    /// Nil while a screen that is being taken away reports no size, which says nothing about where the chat is.
    init?(_ geometry: ScrollGeometry) {
        guard geometry.contentSize.height > 0, geometry.containerSize.height > 0 else { return nil }
        self.init(seen: geometry.visibleRect.maxY, content: geometry.contentSize.height, room: geometry.containerSize.height)
    }

    /// `seen`: how far down the content is in sight.
    init(seen: CGFloat, content: CGFloat, room: CGFloat) {
        // A chat shorter than its room has nothing below it, wherever you pull it.
        isNear = seen >= content - 16 || content <= room
        isWhole = seen >= content - 1 || content <= room
        self.content = content
        self.room = room
    }

    /// Words were added at the end, or the message field took more room. Whether it was near before says nothing: an
    /// agent can write faster than the chat follows. Under a card not even a part of the last line may stay, while a few
    /// points more of content come with every row whose height was only guessed.
    func wasPushedAway(from old: SessionTimelineEnd) -> Bool {
        room < old.room ? !isWhole : !isNear && content > old.content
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
