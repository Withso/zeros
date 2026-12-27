import SwiftUI
import ZerosCore

/// The chat's messages, scrolled. It opens where you left it, else at its end, and follows its end while you are there.
struct SessionTimelineScroll: View {
    let model: SessionModel
    @State private var position: ScrollPosition
    /// What you left at the top when the chat was last open, while the chat still has it.
    @State private var openedAt: String?
    /// How far below the top it began then.
    @State private var openedTop: CGFloat?
    /// The rows of a long chat are scroll targets only while it stands at one of them: where you left it, or a message it
    /// jumped to. Turning them on makes the lazy stack guess all heights anew, and under a finger it then showed no row at
    /// all. While they are on, a jump to the end as the keyboard comes goes too far by the keyboard's height, and shows
    /// none either. So they are off at the end.
    @State private var targetsOn: Bool
    /// A long chat builds only the rows in sight. A lazy stack guesses the height of the others, and in a chat about one
    /// screen high its guess and the scroll chased each other until the app froze, so a short chat builds all its rows.
    @State private var isLazy: Bool
    @State private var placed = false
    /// A chat that opens where you left it is clear until it stands there, for a quarter of a second at most. iOS 27 often
    /// showed the end of a long one first, as the row it opens at wasn't laid out yet.
    @State private var isShown: Bool
    @State private var track = SessionScrollTrack()
    /// Something came while you read further up.
    @State private var unseen = false
    /// The chat is longer than its screen, or was. Only then its top says when it began: a chat that fits begins with
    /// your words. Nil until it was laid out once.
    @State private var isLong: Bool?
    @State private var width: CGFloat = 0
    @State private var extras = SessionTimelineExtras()
    @State private var news = News.hidden
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// The loader at the end of a chat whose saved copy shows while the news are read. Only the first read after opening
    /// has one: later ones bring what the chat shows by itself.
    private enum News { case hidden, loading, over }

    private struct Grown: Equatable {
        let count: Int
        let isWorking: Bool
    }

    init(model: SessionModel) {
        self.model = model
        let items = model.chat.page?.items ?? []
        let place = model.store.place.flatMap { place in items.contains { $0.id == place } ? place : nil }
        _position = State(initialValue: place.map { ScrollPosition(id: $0, anchor: .top) } ?? ScrollPosition(idType: String.self))
        _openedAt = State(initialValue: place)
        _openedTop = State(initialValue: place == nil ? nil : model.store.placeTop)
        _targetsOn = State(initialValue: place != nil)
        _isShown = State(initialValue: place == nil)
        let isLazy = items.count > 40 || model.store.transcript.value?.read.nextRangeRequest != nil
        _isLazy = State(initialValue: isLazy)
        _isLong = State(initialValue: isLazy ? true : nil)
    }

    private var store: ChatStore { model.store }
    private var page: SessionPage { model.chat.page ?? SessionPage() }
    private var hasEarlier: Bool { store.transcript.value?.read.nextRangeRequest != nil }
    private var isLoadingEarlier: Bool { store.transcript.loading && store.requestedOlder }
    private var editing: String? {
        if case .sent(let id) = model.editing?.message { id } else { nil }
    }

    var body: some View {
        let outgoing = SessionOutgoing.messages(model), page = page
        let rows = SessionTimelineRow.all(page.items, turns: page.turns, changes: model.turnChanges, outgoing: outgoing,
                                          files: extras.files, stopped: extras.stopped, above: model.backgroundRows.helpers)
        let ids = outgoing.map(\.id)
        measured(chat(page, rows), rows)
            .onAppear(perform: appear)
            .onDisappear(perform: leave)
            .onChange(of: store.transcript.ended) { if !store.transcript.loading { read() } }
            .onChange(of: rows.last) { old, new in changed(from: old, to: new) }
            .onChange(of: Grown(count: rows.count, isWorking: page.live != nil)) { _, grown in self.grown(grown) }
            .onChange(of: ids) { old, new in
                // Your own new message brings the chat to its end. One that leaves the list, because the chat has it,
                // doesn't.
                if new.contains(where: { !old.contains($0) }) { jumpToLatest() }
            }
            .modifier(SessionTimelineReads(model: model, extras: extras, outgoing: ids))
            // Before the button comes over it: one name for both would take the button's own away.
            .accessibilityIdentifier("session-timeline")
            .overlay(alignment: .bottom) { jumpButton }
    }

    private func chat(_ page: SessionPage, _ rows: [SessionTimelineRow]) -> some View {
        ScrollView {
            stack(page) {
                ForEach(rows) { row in
                    SessionItemView(row: row, model: model).equatable()
                        .modifier(SessionRowPlace(id: row.id, gap: gap, isFirst: row.id == rows.first?.id,
                                                  isOpened: row.id == openedAt, track: track, opened: liftAgain))
                }
                if let live = page.live { SessionLiveLine(live: live, model: model) }
                if news == .loading {
                    SessionChatLoader(label: "Loading new messages").frame(height: 24).accessibilityIdentifier("news-loader")
                }
            }
            .opacity(!isShown ? 0 : editing == nil ? 1 : 0.35)
            .animation(.easeOut(duration: 0.2), value: editing)
        }
        .environment(\.sessionChatWidth, width)
        .contentMargins(.horizontal, SessionMetrics.margin, for: .scrollContent)
        .contentMargins(.top, SessionChatMetrics.top, for: .scrollContent)
        .contentMargins(.bottom, SessionChatMetrics.bottom, for: .scrollContent)
        // The end would otherwise win over the place you left, and with the chat already laid out nothing else moves it.
        .defaultScrollAnchor(openedAt == nil ? UnitPoint.bottom : nil, for: .initialOffset)
        .defaultScrollAnchor(.topLeading, for: .alignment)
        // The end goes up in one movement with the message field and the keyboard. `follow` alone gets there in one step,
        // before them. A lazy chat has only `follow`: with its guessed heights iOS 27 jumps first, or stops short of the end.
        .defaultScrollAnchor(model.atEnd && !isLazy ? UnitPoint.bottom : nil, for: .sizeChanges)
        .scrollPosition($position, anchor: .top)
        // `scrolled` closes the field. Left to the scroll view, the field drops to the bottom in one step, with the
        // keyboard still sliding down over it, and closes only after that.
        .scrollDismissesKeyboard(.never)
    }

    /// What the chat learns from where it is scrolled to, and what moves it.
    private func measured(_ chat: some View, _ rows: [SessionTimelineRow]) -> some View {
        chat
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.01) { visible in
                let shown = Set(visible)
                // A screen that is being taken away can report nothing in sight, which is no place.
                if let first = rows.first(where: { shown.contains($0.id) }) { track.top = first.id }
            }
            .onScrollGeometryChange(for: SessionTimelineEnd?.self) { SessionTimelineEnd($0) } action: { old, new in
                if let new { moved(from: old, to: new) }
            }
            .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top < 800 } action: { _, near in
                track.nearTop = near
                loadEarlier()
            }
            .onScrollGeometryChange(for: SessionScrollPlace.self) { SessionScrollPlace($0) } action: { stands(at: $1, from: $0) }
            .onScrollPhaseChange { _, phase in scrolled(phase) }
            .onChange(of: typeSize) { resized() }
            .onChange(of: editing) { _, id in if let id { go(to: id) } }
            .onChange(of: model.jumpTarget, initial: true) { seek() }
            .onChange(of: page.items.first?.id) { seek() }
            .task(id: store.transcript.loading && !store.requestedOlder) { await waitForNews() }
    }

    private var jumpButton: some View {
        let shown = placed && !model.atEnd
        return ZStack {
            if shown { SessionJumpButton(isNews: unseen, jump: jumpToLatest).transition(.opacity) }
        }
        .animation(.easeOut(duration: 0.2), value: shown)
    }

    @ViewBuilder private func stack<Content: View>(_ page: SessionPage, @ViewBuilder _ content: () -> Content) -> some View {
        // Each stack is itself the scroll target layout, so its rows' ids are what the chat scrolls to.
        if isLazy {
            LazyVStack(alignment: .leading, spacing: gap) {
                top(page)
                content()
            }
            .scrollTargetLayout(isEnabled: targetsOn)
        } else {
            SessionStartLayout(gap: gap, isLong: hasEarlier ? true : isLong) {
                VStack(spacing: 0) { top(page) }
                Color.clear.frame(width: 0).containerRelativeFrame(.vertical).allowsHitTesting(false).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: gap, content: content).scrollTargetLayout()
            }
        }
    }

    /// When the chat began, or the place where earlier messages come in. It keeps its height, so nothing jumps under it.
    @ViewBuilder private func top(_ page: SessionPage) -> some View {
        if hasEarlier {
            SessionChatLoader(label: "Loading earlier messages")
                .opacity(isLoadingEarlier ? 1 : 0)
                .accessibilityHidden(!isLoadingEarlier)
                .frame(maxWidth: .infinity)
                .padding(.top, 6).padding(.bottom, 8)
        } else if page.startsHere, isLong != false {
            SessionChatStart(model: model, page: page)
        }
    }

    private var gap: CGFloat { typeSize.isAccessibilitySize ? SessionChatMetrics.gapLarge : SessionChatMetrics.gap }

    // MARK: Where the chat opens

    private func appear() {
        // Back from another page the chat stands where it was.
        if placed { judge() } else { model.atEnd = openedAt == nil }
        if model.jumpTarget != nil {
            placed = true
            isShown = true
        } else if let place = openedAt, !placed {
            placed = true
            settle(at: place, asLeft: true)
            Task {
                try? await Task.sleep(for: .milliseconds(250))
                isShown = true
            }
        } else if !store.transcript.loading {
            place()
        }
    }

    /// The end waits for the first read: a saved copy can be shorter than the screen, and opening it at its end would
    /// leave the whole chat at its top.
    private func place() {
        guard !placed else { return }
        placed = true
        if !track.byHand { settle(at: nil) }
    }

    private func read() {
        if !placed { place() }
        if store.transcript.failed, store.requestedOlder {
            sayEarlierFailed()
        } else {
            loadEarlier()
        }
        seek()
    }

    /// Goes to a row, or to the end for nil. Rows are laid out with guessed heights, so the first jump can stop short. It
    /// is repeated while they settle, until you scroll. `asLeft`: the row's first lines go above the top as they were.
    private func settle(at place: String?, asLeft: Bool = false) {
        // Scrolling to a row by its id needs the rows as targets. Turned on only now, a later try finds them.
        if place != nil, !targetsOn { targetsOn = true }
        track.byHand = false
        track.stopFollowing()
        track.stopStepping()
        track.steps = 0
        track.isOpening = asLeft && openedTop != nil
        track.isSettling = true
        track.isToRow = place != nil
        if track.isOpening, track.opened != nil, track.offset != nil { lift() } else { bring(to: place) }
        track.settling?.cancel()
        track.settling = Task {
            // The row it opens at can be missing from the first layout, and nothing says so. It looks again at once.
            for pause in track.isOpening ? [20, 20, 40, 70, 150, 150] : [150, 150, 150] {
                try? await Task.sleep(for: .milliseconds(pause))
                guard !Task.isCancelled, !track.byHand else { return }
                if track.isOpening, track.opened != nil { lift() } else { bring(to: place) }
                showInPlace()
            }
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled else { return }
            track.isSettling = false
            if !track.isScrolling { rest() }
        }
    }

    private func bring(to place: String?) {
        if let place { position.scrollTo(id: place, anchor: .top) } else { position.scrollTo(edge: .bottom) }
    }

    /// The row the chat opens at stands at the top now, and its first lines go above it again as far as they were. Whether
    /// they do is measured, not worked out, so a second step takes away what the first one missed.
    ///
    /// A chat that is held at a number takes that number once more with every new layout, without the bar over it, and stands
    /// too low by the bar's height for a moment or for good. So a step lets go of its number as soon as the chat stands there,
    /// and what the chat reports until the step is over leads to no other one.
    private func lift() {
        guard track.isOpening, !track.byHand, !track.isStepping, track.steps < SessionScrollTrack.mostSteps, hasBar, let missed,
              let from = track.offset else { return }
        track.steps += 1
        track.isStepping = true
        let isInSight = isOpenedInSight
        if isInSight {
            track.aim = from + missed
            position.scrollTo(y: from + missed)
        } else {
            bring(to: openedAt)
        }
        track.stepping = Task {
            try? await Task.sleep(for: .milliseconds(40))
            guard !Task.isCancelled else { return }
            if track.aim != nil { release() }
            try? await Task.sleep(for: .milliseconds(40))
            guard !Task.isCancelled else { return }
            track.isStepping = false
            lift()
        }
    }

    private func release() {
        track.aim = nil
        position = ScrollPosition(idType: String.self)
        showInPlace()
    }

    /// On the way in the bar over the chat takes no room at first, and then moves the chat by as much. A step before that
    /// is lost, and a row that stands right doesn't stay there.
    private var hasBar: Bool { isShown || track.bar > SessionChatMetrics.top + 40 }

    /// How far the row it opens at stands from where it was, if that is more than a point.
    private var missed: CGFloat? {
        guard let openedTop, let top = track.opened, abs(top - openedTop) > 1 else { return nil }
        return top - openedTop
    }

    /// The row it opens at stands at the top, or where it was, or less than a screen from there. Just after the app started it
    /// can say for a moment that it stands far below. A step by that much took the chat to its end and the row out of the
    /// layout, so that nothing corrected it. The chat goes back to the row by its name then.
    private var isOpenedInSight: Bool {
        guard let openedTop, let top = track.opened, let room = track.end?.room else { return true }
        return top < room && top > openedTop - room
    }

    /// The row it opens at was laid out somewhere else. It is held where you left it until something else moves the chat:
    /// the bar over the chat can take its room more than a second after it came in, and the chat went up by as much.
    private func liftAgain() {
        showInPlace()
        guard track.isOpening, !track.byHand, !track.isStepping, missed != nil else { return }
        guard !track.isSettling else { return lift() }
        Task {
            // A tap on the status bar moves it too, and lets go of it in the same moment.
            try? await Task.sleep(for: .milliseconds(20))
            guard track.isOpening, !track.byHand, !track.isSettling, missed != nil, track.late < 5 else { return }
            track.late += 1
            settle(at: openedAt, asLeft: true)
        }
    }

    private func showInPlace() {
        if !isShown, hasBar, track.opened != nil, missed == nil, track.aim == nil { isShown = true }
    }

    /// Leaving keeps the place you last stopped at for the next time. A chat you only looked at keeps the one it opened at.
    private func leave() {
        track.settling?.cancel()
        track.stopStepping()
        track.stopFollowing()
        if track.isScrolling, !track.isHeld { keepPlace() }
        track.isSettling = false
        guard track.moved else { return }
        store.place = track.place
        store.placeTop = track.placeTop
    }

    private func keepPlace() {
        let isAtEnd = model.atEnd || track.toLatest, edge = isAtEnd ? nil : track.edge
        track.place = isAtEnd ? nil : edge?.id ?? track.top ?? track.first?.id ?? position.viewID(type: String.self)
        // At the very top nothing reaches over it: the first row begins below the lines that say when the chat began.
        track.placeTop = edge?.top ?? (isAtEnd || track.first?.id != track.place ? nil : track.first?.top)
        track.toLatest = false
        track.moved = true
    }

    // MARK: Scrolling

    private func scrolled(_ phase: ScrollPhase) {
        track.phase = phase
        // A finger that only rests on the chat moves nothing.
        if phase == .interacting || (phase != .idle && phase != .tracking && !track.isSettling) { track.letGo() }
        if phase == .interacting {
            track.byHand = true
            track.isSettling = false
            track.toLatest = false
            track.stopFollowing()
            track.earlierFailed = false
            model.jumpTarget = nil
            if model.fieldFocused { model.fieldFocused = false }
            loadEarlier()
        }
        // Read where it stops, not as the screen is taken away: by then it can report nothing in sight. A jump to the end
        // that stopped short of it still goes on. iOS 27 also says so before the chat appeared, when it stands nowhere yet.
        if phase == .idle, placed || track.byHand, !track.toLatest || track.end?.isNear != false {
            rest()
            // What brings the chat to a row is no scroll of yours. Its place in between once took the place you had left.
            if !track.isHeld { keepPlace() }
        }
    }

    private func stands(at new: SessionScrollPlace, from old: SessionScrollPlace) {
        track.offset = new.offset
        track.bar = new.bar
        if let aim = track.aim, abs(new.offset - aim) < 1 { release() }
        if track.isOpening, !track.isSettling, !track.isStepping, new.isOnlyScrolled(from: old) { track.letGo() }
        if new.offset < 1, old.offset >= 1 { reachedTop() }
    }

    /// A tap on the status bar takes the chat to its top and reports no scroll, so nothing else keeps that place.
    private func reachedTop() {
        guard placed, !track.isScrolling, !track.isSettling, !track.isStepping else { return }
        track.letGo()
        Task {
            // The rows say where they are a moment later.
            try? await Task.sleep(for: .milliseconds(150))
            if !track.isScrolling, !track.isHeld, let offset = track.offset, offset < 1 { keepPlace() }
        }
    }

    /// The chat has come to rest. At its end it goes to no row any more, unless that is still to come.
    private func rest() {
        judge()
        guard isLazy, targetsOn, model.atEnd, !track.isSettling else { return }
        track.letGo()
        untarget()
        position.scrollTo(edge: .bottom)
    }

    private func untarget() {
        targetsOn = false
        // Nothing reports what is first on screen now. Your place is read from the rows themselves.
        track.top = nil
    }

    private func moved(from old: SessionTimelineEnd?, to new: SessionTimelineEnd) {
        // While a field as tall as its room opens, the chat has no room for a moment and says nothing.
        let old = old ?? track.end
        track.end = new
        track.tallest = max(track.tallest, new.room)
        if isLong == nil {
            isLong = new.needsScroll
        } else if isLong == false, new.content > track.tallest, model.atEnd {
            // It comes in out of sight, as the chat goes along with its end.
            isLong = true
        }
        guard placed || track.byHand, !track.isComing else { return }
        // Words that are written at the end, and a message field that grows, keep the chat at its end.
        // On its way to the end it counts as there.
        switch new.step(from: old, wasAtEnd: model.atEnd || track.toLatest, isHeld: editing == nil && !track.isLeaving) {
        case .follow: if !track.toLatest || track.phase != .animating { follow(isLayout: true) }
        case .at(let isAtEnd): if isAtEnd || !(track.toLatest || track.isFollowing) { stand(isAtEnd) }
        }
    }

    private func stand(_ isAtEnd: Bool) {
        if model.atEnd != isAtEnd { model.atEnd = isAtEnd }
        if isAtEnd, unseen { unseen = false }
    }

    /// The chat stands still, so its newest place says whether that is its end.
    private func judge() {
        if let end = track.end, placed || track.byHand, !track.isComing { stand(end.isNear) }
    }

    /// Goes along with its end. A jump can get lost while something else moves the chat, and then nothing reports a new
    /// place, so it looks once more. `isLayout`: the rows are being laid out.
    private func follow(isLayout: Bool = false) {
        track.letGo()
        if !isLayout || track.limit.allows() { position.scrollTo(edge: .bottom) }
        track.following?.cancel()
        track.isFollowing = true
        track.following = Task {
            for again in [true, true, false] {
                try? await Task.sleep(for: .milliseconds(300))
                guard !Task.isCancelled else { return }
                guard again, !track.isScrolling, model.atEnd, editing == nil, let end = track.end, !end.isWhole else { break }
                position.scrollTo(edge: .bottom)
            }
            track.isFollowing = false
            if !track.isScrolling { rest() }
        }
    }

    private func changed(from old: SessionTimelineRow?, to new: SessionTimelineRow?) {
        guard placed, let old, let new else { return }
        if !model.atEnd, !track.toLatest {
            // What you sent yourself is no news, neither on its way nor when it arrives.
            if !new.isOnItsWay, !(old.id == new.id && old.isOnItsWay) { unseen = true }
        } else if old.id != new.id, editing == nil, !track.isLeaving {
            follow()
        }
    }

    /// A new text size lays the whole chat out again.
    private func resized() {
        track.letGo()
        if model.atEnd { settle(at: nil) }
    }

    /// A chat that grew long goes on as a lazy one, at a moment when that moves nothing under your eyes.
    private func grown(_ chat: Grown) {
        guard !isLazy, chat.count > 40, !track.isScrolling, chat.count > 120 || (!chat.isWorking && model.atEnd) else { return }
        isLazy = true
        settle(at: model.atEnd ? nil : track.edge?.id ?? track.top)
    }

    private func jumpToLatest() {
        // A jump that still brings the chat to where it opened would pull it back.
        track.settling?.cancel()
        track.isSettling = false
        track.letGo()
        track.byHand = false
        track.place = nil
        track.placeTop = nil
        track.moved = true
        track.toLatest = true
        stand(true)
        if isLazy { untarget() }
        withAnimation(reduceMotion ? nil : .snappy) { position.scrollTo(edge: .bottom) }
        track.settling = Task {
            // A long way down goes over rows whose heights were only guessed, and can stop short. It can also get lost while
            // the keyboard goes away or the message field gets lower.
            for pause in [600, 300, 300] {
                try? await Task.sleep(for: .milliseconds(pause))
                guard !Task.isCancelled, !track.byHand else { return }
                if track.end?.isWhole != false { break }
                position.scrollTo(edge: .bottom)
            }
            judge()
            keepPlace()
        }
    }

    private func go(to id: String) {
        if !targetsOn { targetsOn = true }
        track.settling?.cancel()
        track.stopFollowing()
        track.letGo()
        track.toLatest = false
        // The chat stands where you asked for, so opening it doesn't take it to its end any more.
        placed = true
        track.isSettling = true
        track.isToRow = false
        track.place = id
        track.placeTop = 0
        track.moved = true
        withAnimation(reduceMotion ? nil : .snappy) { position.scrollTo(id: id, anchor: .top) }
        track.settling = Task {
            for pause in [450, 200] {
                try? await Task.sleep(for: .milliseconds(pause))
                guard !Task.isCancelled else { return }
                if track.isByHandNow { break }
                position.scrollTo(id: id, anchor: .top)
            }
            try? await Task.sleep(for: .milliseconds(100))
            guard !Task.isCancelled else { return }
            track.isSettling = false
            if !track.isScrolling {
                rest()
                keepPlace()
            }
        }
    }

    /// Goes to the message that was asked for. One further up is loaded first, as far back as the chat goes.
    private func seek() {
        guard let target = model.jumpTarget else { return }
        if page.items.contains(where: { $0.id == target }) {
            model.jumpTarget = nil
            go(to: target)
        } else if page.startsHere || track.earlierFailed || !store.sender.pathOnline {
            model.jumpTarget = nil
        } else {
            loadEarlier()
        }
    }

    // MARK: Earlier messages

    private func loadEarlier() {
        guard track.nearTop || model.jumpTarget != nil, placed, hasEarlier, !store.transcript.loading, !track.earlierFailed,
              store.sender.pathOnline else { return }
        let store = store
        Task { await store.open(older: true) }
    }

    /// Scrolling up again tries once more, too.
    private func sayEarlierFailed() {
        track.earlierFailed = true
        let store = store
        model.say(SessionNotice(
            id: "earlier-failed", words: String(localized: "Couldn’t load more"),
            action: .init(title: String(localized: "Try again")) { [track, model] in
                track.earlierFailed = false
                model.dismissSaid()
                Task { await store.open(older: true) }
            }))
    }

    private func waitForNews() async {
        guard news != .over else { return }
        guard store.transcript.loading else {
            withAnimation(.easeOut(duration: 0.2)) { news = .over }
            return
        }
        // A fast read shows none.
        try? await Task.sleep(for: .milliseconds(400))
        if !Task.isCancelled { news = .loading }
    }
}
