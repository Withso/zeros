import SwiftUI
import ZerosCore

/// The message field of a session: at rest one round line, and while you write or bring something a card with your
/// tiles, your words and two rows. What belongs to it stands right above it: a list, or one line of what went wrong.
struct SessionComposer: View {
    let model: SessionModel
    @State private var showsCamera = false
    @State private var showsFiles = false
    @State private var showsChats = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var composer: ComposerModel { model.composer }
    private var field: SessionField { model.field }
    private var voice: VoiceInput { field.voice }

    var body: some View {
        @Bindable var field = field
        VStack(alignment: .leading, spacing: ComposerSize.cardGap) {
            above.padding(.horizontal, model.fieldIsOpen ? 0 : ComposerSize.openMargin - ComposerSize.closedMargin)
                .transition(.opacity)
            main
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { field.frame = $0 }
                .padding(.horizontal, model.fieldIsOpen || voice.active ? 0 : ComposerSize.fieldMargin - SessionMetrics.dockMargin)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { if !field.isFull { field.small = $0 } }
        .modifier(Growing(grown: field.isFull ? 1 : 0, field: field))
        .animation(reduceMotion ? nil : .snappy(duration: 0.3), value: model.fieldIsOpen)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.35), value: composer.items.isEmpty)
        .animation(reduceMotion ? nil : .snappy(duration: 0.3), value: field.isFull)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: composer.note)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: field.picking?.isOpen)
        .offersPaste(.shared, in: model.store)
        .task(id: model.key) {
            composer.inserted = { [weak model] in model?.draftInserted() }
            composer.isAsleep = { [weak model] in model?.isAsleep == true }
            field.picking = model.makePicking()
            await composer.load()
            #if DEBUG
            await SessionSample.fill(model)
            #endif
        }
        #if DEBUG
        // Replacing the loading view with the first timeline can dismiss an already focused editor.
        .onChange(of: field.focusSampleWhenLoaded && SessionTimelineState.current(model) == .chat, initial: true) { _, ready in
            guard ready else { return }
            field.focusSampleWhenLoaded = false
            model.fieldFocused = true
        }
        #endif
        .task(id: model.key) { _ = await model.store.sender.readStopCount() }
        .task(id: model.shared?.title) { if let chat = model.shared { await model.scope.shared?.use(chat) } }
        .onChange(of: model.listsAsleep) { field.picking?.retry(workspaceChanged: true) }
        .onChange(of: model.liveCommands) { field.picking?.refreshCommands() }
        .onChange(of: composer.text) { changed() }
        .onChange(of: composer.selection) { follow() }
        .onChange(of: model.fieldFocused) { _, focused in
            if focused { field.closePhotosForKeyboard() } else {
                field.isFull = false
                field.picking?.close()
            }
        }
        .onChange(of: field.showsPhotos) { _, shows in if shows { model.fieldFocused = false } }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            field.hasKeyboard = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            field.hasKeyboard = false
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in
            if field.picking?.list == .commands { field.picking?.close() }
        }
        .onDisappear(perform: leave)
        .fullScreenCover(isPresented: $showsCamera) {
            ComposerCamera { composer.add(camera: $0) }.ignoresSafeArea()
        }
        .sheet(isPresented: $showsFiles) { ComposerFiles { composer.add($0) }.ignoresSafeArea() }
        .sheet(isPresented: $showsChats) { SessionChatsToAdd(model: model) }
        .composerViewer($field.viewing, items: composer.items, url: composer.url) { composer.drew($0, $1) }
    }

    /// SwiftUI moves where a view is but jumps to its new height, so the buttons would leave the screen and come back.
    private struct Growing: ViewModifier, Animatable {
        var grown: CGFloat
        let field: SessionField

        var animatableData: CGFloat {
            get { grown }
            set { grown = newValue }
        }

        func body(content: Content) -> some View {
            content.frame(height: field.height(grown: grown), alignment: .bottom)
        }
    }

    // MARK: Above the field

    @ViewBuilder private var above: some View {
        if voice.active {
            EmptyView()
        } else if let picking = field.picking, picking.isOpen {
            ComposerListCard(picking: picking, model: model) { choose($0) }
        } else if let problem = voice.problem {
            ComposerDictationLine(problem: problem) { speak() }
        } else if let note = composer.note {
            switch note {
            case .leftOut(let count): ComposerLine(ComposerLine.leftOut(count))
            case .cameraOff: ComposerCameraOffLine()
            case .words(let words): ComposerLine(words)
            }
        } else if ComposerPasteOffer.shared.isShown, composer.isEmpty {
            ComposerPasteButton(paste: paste).padding(.leading, 4)
        }
    }

    // MARK: The field

    @ViewBuilder private var main: some View {
        if voice.active {
            ComposerInlineDictation(voice: voice, text: composer.text, selection: composer.selection,
                                    tiles: composer.items.isEmpty ? nil : model.composerTiles,
                                    cancel: voice.cancel, finish: finishSpeaking)
                .padding(.horizontal, 16 - SessionMetrics.dockMargin)
        } else {
            // One glass that grows and shrinks with the keyboard; only what stands in it changes. With one for each, the old
            // one faded where it was while the new one moved through it.
            ZStack(alignment: .bottom) {
                Group {
                    if model.fieldIsOpen { open } else { closed }
                }
                .transition(.asymmetric(insertion: .opacity, removal: .opacity.animation(reduceMotion ? nil : .easeOut(duration: 0.1))))
            }
            .modifier(ComposerGlass(open: model.fieldIsOpen))
            // Without this iOS 27 takes the last round button's place for the whole field's, and a finger on the words
            // finds nothing with VoiceOver.
            .contentShape(.accessibility, .rect)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("composer")
        }
    }

    private var closed: some View {
        HStack(spacing: ComposerSize.buttonGap) {
            addMenu
            Button {
                model.useField()
                model.fieldFocused = true
            } label: {
                // At the largest text sizes the hint gets smaller rather than lose its end.
                closedWords.lineLimit(1).minimumScaleFactor(composer.text.isBlank ? 0.5 : 1)
                    .frame(maxWidth: .infinity, minHeight: ComposerSize.fieldHeight, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Message")
            .accessibilityValue(composer.text.isBlank ? placeholder : composer.text.spoken)
            .accessibilityIdentifier("composer-field")
            actions(open: false, working: SessionStopButton.isShown(model))
        }
        .composerClosedRow()
    }

    private var closedWords: Text {
        guard !composer.text.isBlank else {
            return Text(verbatim: placeholder).font(.body).foregroundStyle(ZerosColor.secondary)
        }
        // One line has no room for a second one, so its breaks are spaces.
        let words = composer.text.parts.map { part in
            switch part {
            case .words(let words): words
            case .pill(let pill): pill.label
            }
        }.joined().split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return Text(verbatim: words).font(.body).foregroundStyle(ZerosColor.ink)
    }

    private var open: some View {
        VStack(spacing: 0) {
            if model.editing != nil { head }
            if !composer.items.isEmpty {
                model.composerTiles.padding(.vertical, ComposerTiles.gap)
                    .padding(.trailing, field.isFull ? ComposerSize.touch : 0)
            }
            words
                .padding(.trailing, showsArrow && composer.items.isEmpty ? 34 : 0)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { place in
                    field.words = CGRect(x: place.minX, y: place.minY, width: field.frame.width, height: place.height)
                }
                .padding(.top, composer.items.isEmpty ? ComposerSize.wordsTop : 0)
            if model.changesSent { SessionFilesSwitch(model: model).padding(.top, ComposerSize.filesSwitchGap).padding(.horizontal, 16) }
            buttons
        }
        .overlay(alignment: .top) {
            if field.isFull {
                // Only the padding above the tiles or words. Their own pans and selection handles stay in UIKit.
                Color.clear.frame(height: ComposerTiles.gap).contentShape(.rect)
                    .gesture(DragGesture().onEnded { drag in
                        let move = drag.translation
                        if move.height > ComposerSize.touch && move.height > abs(move.width) { field.isFull = false }
                    })
                    .accessibilityHidden(true)
            }
        }
        .overlay(alignment: .topTrailing) {
            if showsArrow {
                ComposerRoundButton(image: field.isFull ? "lucide-minimize-2" : "lucide-maximize-2",
                                    label: field.isFull ? "Make the field smaller" : "Make the field larger", side: 32) {
                    field.isFull.toggle()
                }
                .accessibilityIdentifier("composer-size")
                .padding(10)
            }
        }
        .clipShape(.rect(cornerRadius: ComposerSize.fieldCorner, style: .continuous))
    }

    private var showsArrow: Bool { field.isFull || field.overflows }

    private var words: some View {
        @Bindable var composer = composer
        @Bindable var model = model
        return ComposerTextView(
            text: $composer.text, selection: $composer.selection, isEditing: $model.fieldFocused, placeholder: placeholder,
            fillsHeight: field.isFull, workspace: model.workspace.workspaceID, isListOpen: field.picking?.isOpen == true,
            pillMenu: pillMenu, key: press,
            pastes: paste, pastesLong: { composer.addPasted($0) }, overflows: { field.overflows = $0 },
            typed: { model.typed($0, $1) }, shouldBeginEditing: model.shouldBeginEditing)
            .id(model.key)
    }

    private var head: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                Text(model.changesSent ? "Editing your message" : "Editing queued message").boardFont(14).foregroundStyle(ZerosColor.secondary)
                Spacer(minLength: 0)
                ComposerRoundButton(image: "lucide-x", label: "Stop editing", side: 28) { model.stopEditing() }
                    .accessibilityIdentifier("composer-stop-editing")
            }
            .padding(.leading, 16).padding(.trailing, 8)
            .frame(height: SessionField.head)
            Rectangle().fill(.white.opacity(0.08)).frame(height: 1)
        }
    }

    private var placeholder: String {
        if let asked = SessionAnswering.placeholder(model) { return asked }
        if model.agentMenu?.isPlan == true { return String(localized: "What should the agent plan?") }
        let isNew = model.store.savedAgent == nil && SessionTimelineState.current(model) == .empty
        return isNew ? String(localized: "Plan, ask, build…") : String(localized: "Send follow up")
    }

    // MARK: The buttons

    private var buttons: some View {
        let working = SessionStopButton.isShown(model)
        return HStack(spacing: ComposerSize.buttonGap) {
            addMenu
            if let menu = model.agentMenu {
                ComposerModelMenu(menu: menu, openings: field.menuOpenings) { model.choose($0) }
                if menu.isPlan { ComposerPlanChip { model.choose(ComposerAgentMenu.planOff) } }
            }
            Spacer(minLength: 0)
            actions(open: true, working: working)
        }
        .composerButtonBar(working: working)
        // A button that fades after your tap would take its new place just as slowly, and leave the field for that long
        // when a sent message makes it lower.
        .geometryGroup()
    }

    private var savesTheChange: Bool { model.editing != nil && !model.changesSent }

    private func actions(open: Bool, working: Bool) -> some View {
        let hasDraft = composer.hasMessageContent || composer.isLeaving || savesTheChange
        let side = open && working && hasDraft ? ComposerSize.workingButton : ComposerSize.fieldButton
        // Reserve the full hit areas even when Stop and Send have smaller faces.
        return HStack(spacing: 0) {
            if !savesTheChange && !(working && hasDraft) {
                microphone(ComposerSize.fieldButton, filled: !open)
                    .frame(width: ComposerSize.touch)
            }
            if working { SessionStopButton(model: model, side: side) }
            if hasDraft || (open && !working) {
                sendButton(side).frame(width: ComposerSize.touch)
            }
        }
        .padding(.horizontal, (side - ComposerSize.touch) / 2)
    }

    private var addMenu: some View {
        ComposerAddMenu(photos: {
            #if DEBUG
            if FixtureTransport.pickedPhoto { return composer.pickLocalPhoto() }
            if FixtureTransport.fullPhoto { return composer.add(camera: Data([1, 2, 3, 4])) }
            if FixtureTransport.missingPhoto { return composer.pickMissingPhoto() }
            #endif
            field.showsPhotos = true
        }, camera: camera,
                        files: { showsFiles = true }, chat: { showsChats = true }, repositoryFile: { start(.files) },
                        pullRequest: { start(.pullRequests) }, commands: { start(.commands) })
    }

    private var camera: (() -> Void)? { ComposerCamera.isThere ? { takePhoto() } : nil }

    private func microphone(_ side: CGFloat, filled: Bool) -> some View {
        ComposerRoundButton(image: "lucide-mic", label: "Dictate", side: side, filled: filled) { speak() }
            .accessibilityIdentifier("composer-dictate")
    }

    private func sendButton(_ side: CGFloat) -> some View {
        ComposerSendButton(face: composer.isLeaving ? .leaving : savesTheChange ? .change : .send,
                           isOn: composer.isLeaving || model.canSendMessage, side: side) {
            if composer.isLeaving { composer.stopWaiting() } else { model.send() }
        }
    }

    private func takePhoto() {
        Task {
            if await ComposerCamera.mayOpen() { showsCamera = true } else { composer.note = .cameraOff }
        }
    }

    // MARK: Words and lists

    private func paste(_ pictures: [NSItemProvider]) {
        composer.add(pictures)
        ComposerPasteOffer.shared.close()
    }

    private func changed() {
        composer.note = nil
        voice.dismissProblem()
        ComposerPasteOffer.shared.close()
        follow()
    }

    private func follow() {
        guard model.fieldFocused, let picking = field.picking else { return }
        // A selection isn't a place to type at.
        guard composer.selection.length == 0 else { return picking.close() }
        picking.follow(composer.text, cursor: composer.selection.location)
    }

    /// The + menu's way into a list.
    private func start(_ list: ComposerText.Mention.List) {
        guard let picking = field.picking else { return }
        model.fieldFocused = true
        composer.apply(picking.start(list, in: composer.text, cursor: composer.selection.location))
    }

    private func choose(_ row: ComposerPicking.Row) {
        guard let choice = field.picking?.choose(row, in: composer.text) else { return }
        if let action = choice.action, !model.perform(action) {
            field.picking?.close()
            return
        }
        composer.apply(choice.edit)
    }

    /// Only a real keyboard's keys.
    private func press(_ key: ComposerKey) -> Bool {
        let list = field.picking.flatMap { $0.isOpen ? $0 : nil }
        switch key {
        case .send where list == nil: model.send()
        case .up: list?.move(-1)
        case .down: list?.move(1)
        // A list can open before SwiftUI updates the text view's copy of isListOpen.
        case .choose, .send:
            guard let list, let row = list.selected else { return false }
            choose(row)
        case .close:
            if let list { list.close() } else if model.editing != nil { model.stopEditing() } else { model.fieldFocused = false }
        }
        return key == .send || key == .close || list != nil
    }

    private func pillMenu(_ pill: ComposerPill, at place: Int) -> UIMenu? {
        var first: [UIMenuElement] = []
        if let open = model.opening(pill) {
            first.append(UIAction(title: String(localized: "Open"), image: UIImage(named: "lucide-eye")) { _ in open() })
        }
        let copies = pill.kind == .file || pill.kind == .folder ? String(localized: "Copy path") : String(localized: "Copy")
        first.append(UIAction(title: copies, image: UIImage(named: "lucide-copy")) { _ in
            UIPasteboard.general.string = pill.copied
        })
        let remove = UIAction(title: String(localized: "Remove"), image: UIImage(named: "lucide-trash-2"),
                              attributes: .destructive) { _ in
            composer.apply(composer.text.replacing(composer.text.rangeToRemove(pillAt: place), with: ComposerText()))
        }
        return UIMenu(children: first + [UIMenu(options: .displayInline, children: [remove])])
    }

    // MARK: Speaking

    private func speak() {
        model.useField()
        model.fieldFocused = false
        field.showsPhotos = false
        voice.dismissProblem()
        composer.note = nil
        Task { await voice.start() }
    }

    private func finishSpeaking() {
        Task {
            let words = await voice.finish()
            keep(words)
        }
    }

    private func keep(_ spoken: String) {
        guard !spoken.isEmpty else { return }
        model.draftInserted()
        composer.apply(ComposerSpeech(spoken, in: composer.text, at: composer.selection).edit)
    }

    private func leave() {
        if field.picking?.list == .commands { field.picking?.close() }
        field.showsPhotos = false
        guard let last = voice.leave() else { return }
        let composer = composer
        Task {
            let words = await last.value
            guard !words.isEmpty else { return }
            composer.apply(ComposerSpeech(words, in: composer.text, at: composer.selection).edit)
        }
    }
}

/// What Send shows: white when there is something to send, quiet when there is not.
struct ComposerSendFace: View {
    var image = "lucide-arrow-up"
    let isOn: Bool
    let side: CGFloat

    var body: some View {
        Image(image)
            .font(.system(size: side < 40 ? 17 : 18, weight: .semibold))
            .foregroundStyle(isOn ? ZerosColor.canvas : ZerosColor.quiet)
            .frame(width: side, height: side)
            .background(isOn ? ZerosColor.ink : ZerosColor.ink.opacity(0.10), in: .circle)
            .frame(width: ComposerSize.touch, height: ComposerSize.touch)
            .contentShape(.circle)
    }
}

/// Send. White when there is something to send, the loader while it waits for its files, a tick for a changed waiting message.
struct ComposerSendButton: View {
    enum Face { case send, change, leaving }

    let face: Face
    let isOn: Bool
    let side: CGFloat
    let action: () -> Void
    @State private var since = Date.now

    var body: some View {
        Button(action: action) {
            ZStack {
                switch face {
                case .leaving:
                    ZerosColor.ink.frame(width: 16, height: 16).mask { RunStream(phase: 0, since: since, side: 16) }
                case .send, .change:
                    ComposerSendFace(image: face == .send ? "lucide-arrow-up" : "lucide-check", isOn: isOn, side: side)
                }
            }
            .frame(width: side, height: side)
            .background(ZerosColor.ink.opacity(face == .leaving ? 0.10 : 0), in: .circle)
            .frame(width: ComposerSize.touch, height: ComposerSize.touch)
            .contentShape([.interaction, .accessibility], .circle)
        }
        .buttonStyle(.plain)
        .composerTouch(side)
        .disabled(!isOn)
        .onChange(of: face == .leaving) { _, leaves in if leaves { since = .now } }
        .accessibilityLabel(face == .leaving ? "Waiting for your files. Tap to stop." : face == .change ? "Save the change" : "Send")
        .accessibilityIdentifier("composer-send")
    }
}
