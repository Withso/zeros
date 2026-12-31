#if DEBUG
import SwiftUI
import ZerosCore

/// The cards above the message field on a page of their own, so that each can be seen and used before the Session screen
/// draws them. `-asks-lab 45` opens Session 45 of the board and `-asks-lab composer-82` Composer 82.
struct SessionAsksLab: View {
    /// The word behind the launch argument, nil without it.
    static let name: String? = {
        let words = ProcessInfo.processInfo.arguments
        guard let flag = words.firstIndex(of: "-asks-lab"), words.indices.contains(flag + 1) else { return nil }
        return words[flag + 1]
    }()

    @State private var room = Self.name.flatMap { name in
        name == "waiting-timer"
            ? SessionAsksSample(workspace: .starting, start: .send(String(localized: "Check the notes")))
            : SessionAsksSample.named(name)
    }.map { SessionAsksRoom($0) }

    var body: some View {
        NavigationStack {
            if let room {
                SessionLabPage(room: room)
            } else {
                Text(verbatim: "No sample for \(Self.name ?? "")").boardFont(17, relativeTo: .body)
            }
        }
    }
}

private struct SessionLabPage: View {
    let room: SessionAsksRoom

    var body: some View {
        ScrollView {
            SessionLabChat(room: room).padding(.horizontal, 20).padding(.vertical, 12)
        }
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
        .scrollDismissesKeyboard(.interactively)
        .background(ZerosColor.canvas)
        .safeAreaInset(edge: .bottom, spacing: 0) { SessionLabBar(room: room) }
        .overlay(alignment: .top) { SessionLabPill(room: room) }
        .navigationTitle(Text(verbatim: room.sample.title))
        .navigationBarTitleDisplayMode(.inline)
        // The page is a DEBUG one: a sample that can't be made leaves it empty, and its test fails.
        .task { try? await room.begin() }
    }
}

// MARK: - The chat

/// The chat behind the cards, in short.
private struct SessionLabChat: View {
    let room: SessionAsksRoom

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ForEach(Array(room.lines.enumerated()), id: \.offset) { _, line in
                SessionLabLine(line: line, opened: room.opened, isStopping: room.isStopping)
            }
            ForEach(room.desk.outgoing) { message in
                // A picture without words shows its name.
                SessionLabBubble(text: message.text.isEmpty ? SessionAsksRoom.picture.name : message.text)
                    .opacity(message.sending ? 0.8 : 1)
                    .animation(.easeOut(duration: 0.2), value: message.sending)
                    .accessibilityIdentifier("lab-outgoing")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct SessionLabLine: View {
    let line: SessionAsksSample.Line
    let opened: Date
    let isStopping: Bool

    var body: some View {
        switch line {
        case .yours(let text), .theirs(let text): SessionLabBubble(text: text)
        case .step(let text): quiet(text)
        case .agent(let text):
            Text(verbatim: text).boardFont(17, relativeTo: .body).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
        case let .working(text, seconds): working(text, since: opened.addingTimeInterval(-seconds))
        case let .plan(markdown, approved): SessionPlanRecord(plan: SessionPlan(markdown: markdown), approved: approved)
        case .answered(let items): SessionAnsweredQuestions(items: items)
        case .stopped(let words): quiet(words.text).accessibilityIdentifier("lab-stopped")
        }
    }

    private func quiet(_ text: String) -> some View {
        Text(verbatim: text).boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.secondary)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func working(_ text: String, since: Date) -> some View {
        HStack(spacing: 10) {
            RunStream(phase: 0, since: since, side: 16)
            quiet(isStopping ? "Stopping…" : text)
            if !isStopping {
                Text(since, style: .timer).boardFont(13, design: .monospaced, relativeTo: .footnote)
                    .foregroundStyle(ZerosColor.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct SessionLabBubble: View {
    let text: String

    var body: some View {
        Text(verbatim: text).boardFont(17, relativeTo: .body).foregroundStyle(ZerosColor.ink)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(ZerosColor.surface, in: .rect(cornerRadius: 20))
            .padding(.leading, 48)
            .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

/// What the desk says for a moment, or what the real screen says for as long as it lasts.
private struct SessionLabPill: View {
    let room: SessionAsksRoom

    var body: some View {
        Group {
            if let notice = room.notice {
                pill(notice.text).id(notice.id).accessibilityIdentifier("lab-notice")
            } else if let text = room.sample.pill {
                pill(text).accessibilityIdentifier("lab-pill")
            }
        }
        .padding(.horizontal, 20).padding(.top, 4)
        .animation(.snappy, value: room.notice)
    }

    private func pill(_ text: String) -> some View {
        Text(verbatim: text).boardFont(15).foregroundStyle(ZerosColor.ink)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 16).padding(.vertical, 8)
            .glassEffect(.regular, in: .rect(cornerRadius: 18))
            .transition(.opacity)
    }
}

// MARK: - The bottom

/// The cards, and under them a stand-in for the message field, at the places where the frames have them.
private struct SessionLabBar: View {
    let room: SessionAsksRoom
    /// Any field's keyboard, a card's own field included.
    @State private var hasKeyboard = false

    var body: some View {
        VStack(spacing: 8) {
            if room.sample.isSettingUp { settingUp }
            SessionLabCards(room: room)
            if !room.sample.isClosed { SessionLabField(room: room) }
        }
        .padding(.horizontal, room.isWriting ? 10 : 14)
        // The field stands 24 points above the screen's edge, lower than the safe area lets it.
        .padding(.bottom, hasKeyboard ? 8 : -10)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            hasKeyboard = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            hasKeyboard = false
        }
    }

    private var settingUp: some View {
        SessionStatusLine(text: Text("Setting up the workspace…"), since: room.opened.addingTimeInterval(-42)) {
            room.say(String(localized: "Setting up the workspace…"))
        }
    }
}

/// The cards as the Session screen's dock orders them, over the lab's desk.
private struct SessionLabCards: View {
    let room: SessionAsksRoom
    @Environment(\.scenePhase) private var scene
    @State private var timerOpened = false

    var body: some View {
        let desk = room.desk, plan = desk.plan(writing: room.isWriting)
        VStack(spacing: 8) {
            ForEach(plan.items) { item in
                Group {
                    switch item.slot {
                    case .ask: SessionAskCards(desk: desk)
                    case .error: SessionErrorCard(desk: desk)
                    case .queue where SessionAsksLab.name == "waiting-timer":
                        if timerOpened {
                            SessionQueueCard(desk: desk, onFold: { timerOpened = false })
                        } else {
                            SessionWaitingCard(messages: desk.messages.map(\.words), reason: String(localized: "Waiting for the workspace"),
                                               moving: true, since: room.opened.addingTimeInterval(-4), open: { timerOpened = true })
                        }
                    default: SessionQueueCard(desk: desk)
                    }
                }
                .environment(\.sessionCardForm, item.form)
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
        }
        .animation(.snappy, value: plan)
        .task(id: scene == .background ? nil : desk.listening) {
            if scene != .background, let agent = desk.listening { await desk.asks.run(desk.store.key, agentId: agent) }
        }
    }
}

extension SessionDesk {
    /// The dock's plan with only the desk's own cards.
    func plan(writing: Bool) -> SessionDockPlan { SessionDockPlan(shown: shown, writing: writing, desk: self) }
}

private struct SessionLabField: View {
    @Bindable var room: SessionAsksRoom
    @FocusState private var isFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if room.isEditing { SessionLabEditing { room.stopEditing() } }
            ForEach(room.files) { file in
                Label { Text(verbatim: file.name) } icon: { Image(systemName: "photo").accessibilityHidden(true) }
                    .boardFont(15).foregroundStyle(ZerosColor.ink)
                    .padding(.horizontal, 18).padding(.top, 14)
            }
            HStack(alignment: .bottom, spacing: 6) {
                field
                SessionStopButton(desk: room.desk)
                // Only one of the two stands there while there is nothing to send and something to stop.
                if room.hasContent || !room.desk.showsStop { send }
            }
            .padding(.leading, 18).padding(.trailing, 8).padding(.vertical, 8)
        }
        .glassEffect(.regular, in: .rect(cornerRadius: 30))
        .onChange(of: isFocused) { _, now in if room.isFocused != now { room.isFocused = now } }
        .onChange(of: room.isFocused) { _, now in if isFocused != now { isFocused = now } }
    }

    private var field: some View {
        TextField(text: $room.text, prompt: prompt.foregroundStyle(ZerosColor.secondary), axis: .vertical) { prompt }
            .boardFont(17, relativeTo: .body).foregroundStyle(ZerosColor.ink)
            .lineLimit(1...5)
            .focused($isFocused)
            .frame(maxWidth: .infinity, minHeight: 44)
            .accessibilityIdentifier("lab-field")
    }

    private var prompt: Text {
        room.desk.placeholder(writing: room.isWriting).map { Text(verbatim: $0) } ?? Text("Send follow up")
    }

    private var send: some View {
        Button { room.send() } label: {
            if room.isEditing {
                Image("lucide-check").font(.body.weight(.semibold)).foregroundStyle(ZerosColor.canvas)
                    .frame(width: 38, height: 38).background(ZerosColor.ink, in: .circle)
                    .frame(width: 44, height: 44).contentShape(.circle)
            } else {
                ComposerAction(kind: .send, side: 38)
            }
        }
        .buttonStyle(.plain)
        .disabled(!room.canSend)
        .accessibilityLabel(room.isEditing ? Text("Save") : Text("Send"))
        .accessibilityIdentifier("lab-send")
    }
}

/// Over the field while a waiting message is changed in it.
private struct SessionLabEditing: View {
    let leave: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Text("Editing queued message").boardFont(14).foregroundStyle(ZerosColor.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: leave) {
                Image("lucide-x").font(.subheadline.weight(.medium)).foregroundStyle(ZerosColor.ink)
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Cancel")
            .accessibilityIdentifier("lab-cancel-edit")
        }
        .padding(.leading, 18).padding(.trailing, 6).padding(.top, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("lab-editing")
    }
}
#endif
