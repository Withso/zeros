import SwiftUI
import UIKit
import UniformTypeIdentifiers
import ZerosCore

/// "Zeros" in another app's share sheet: a small sheet over that app, where you pick a chat and write a few words.
struct ComposerShareSheet: View {
    static let height: CGFloat = 552

    @Bindable var share: ComposerShare
    /// The small pictures of what you brought, by item.
    let pictures: [ComposerItem.ID: UIImage]
    let remove: (ComposerItem.ID) -> Void
    let close: () -> Void
    let send: () -> Void
    var addFiles: (([URL]) -> Void)?
    @State private var search = ""
    @State private var messageHeight: CGFloat?
    @State private var importing = false
    @FocusState private var writing: Bool
    @State private var keyboard = false
    @Environment(\.dynamicTypeSize) private var typeSize

    private var title: LocalizedStringKey { share.newSession ? "New session" : "Add to a chat" }

    private var compactWriting: Bool { typeSize.isAccessibilitySize && writing && keyboard }

    var body: some View {
        NavigationStack {
            Group {
                if share.unavailable || (share.chats.isEmpty && share.options == nil) {
                    Text("Open Zeros to share.").foregroundStyle(ZerosColor.secondary)
                } else if share.newSession {
                    ScrollView { field }
                        .defaultScrollAnchor(.bottom, for: .alignment)
                        .accessibilityIdentifier("share-editor")
                        .composerSheetGround()
                } else {
                    picker
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button(role: .close, action: close) }
                if compactWriting {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Done", systemImage: "keyboard.chevron.compact.down") { writing = false }
                            .labelStyle(.iconOnly)
                            .accessibilityIdentifier("share-dismiss-keyboard")
                    }
                }
            }
        }
        .disabled(share.sending)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboard = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboard = false }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
            if let urls = try? result.get() { addFiles?(urls) }
        }
    }

    private var picker: some View {
        // A list can draw rows under a safe-area inset when the keyboard shortens the sheet.
        VStack(spacing: ComposerSize.cardGap) {
            recipients
                .frame(minHeight: ComposerSize.touch)
                .clipped()
            if !share.chats.isEmpty { field.layoutPriority(1) }
        }
        .composerSheetGround()
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search chats")
    }

    private var recipients: some View {
        let found = share.found(search)
        return List {
            if share.options != nil && search.isEmpty {
                Button {
                    share.newSession = true
                    share.enterSession?()
                } label: {
                    Label("New session", systemImage: "square.and.pencil")
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
                }
                .foregroundStyle(ZerosColor.ink)
                .accessibilityIdentifier("share-new-session")
            }
            ForEach(found) { chat in row(chat) }
        }
        .contentMargins(.top, 10, for: .scrollContent)
        .overlay { if found.isEmpty, !share.chats.isEmpty { ContentUnavailableView.search(text: search) } }
    }

    private var field: some View {
        VStack(spacing: 8) {
            Group {
                if share.newSession, share.options?.models.sharedChoice(share.choice) == nil {
                    Text("Choose an available model or setting.").foregroundStyle(ZerosColor.deletionText)
                } else if share.failed {
                    Text("Couldn’t save. Try again.").foregroundStyle(ZerosColor.deletionText)
                } else if !compactWriting {
                    Text("Sends when you open Zeros.").foregroundStyle(ZerosColor.secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, ComposerSize.fieldMargin)
            if share.newSession {
                message
            } else {
                ScrollView {
                    message.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { messageHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .defaultScrollAnchor(.bottom)
                .frame(maxHeight: messageHeight)
                .accessibilityIdentifier("share-editor")
            }
        }
        .font(.subheadline)
        .multilineTextAlignment(.center)
    }

    // MARK: Chats

    private func row(_ chat: SharedChat) -> some View {
        let isChosen = share.chosen == chat.id
        return Button { share.chosen = chat.id } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: chat.title).font(.body).foregroundStyle(ZerosColor.ink)
                    Text(verbatim: Self.detail(chat)).boardFont(14).foregroundStyle(ZerosColor.quiet)
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                mark(isChosen)
            }
            .padding(.vertical, 8)
            .frame(minHeight: 58)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
        .alignmentGuide(.listRowSeparatorTrailing) { $0.width + 16 }
        .accessibilityAddTraits(isChosen ? .isSelected : [])
        .accessibilityIdentifier("share-chat")
    }

    private func mark(_ on: Bool) -> some View {
        ZStack {
            if on {
                Circle().fill(ZerosColor.ink)
                Image("lucide-check").font(.system(size: 13, weight: .bold)).foregroundStyle(ZerosColor.canvas)
            } else {
                Circle().strokeBorder(ZerosColor.quiet, lineWidth: 1.5)
            }
        }
        .frame(width: 24, height: 24)
    }

    /// The repository and the workspace. A workspace named like its chat would say nothing new, so then it is when you
    /// last used the chat.
    private static func detail(_ chat: SharedChat) -> String {
        let used = Date.RelativeFormatStyle(presentation: .named, unitsStyle: .wide,
                                            capitalizationContext: .beginningOfSentence)
        return chat.repository + " · " + (chat.workspace == chat.title ? chat.usedAt.formatted(used) : chat.workspace)
    }

    // MARK: Your message

    private var message: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !share.items.isEmpty {
                ScrollView(.horizontal) {
                    HStack(spacing: ComposerSize.tileGap) { ForEach(share.items) { tile($0) } }
                }
                .scrollIndicators(.hidden)
            }
            if share.newSession {
                words
                HStack(spacing: 0) {
                    Button { importing = true } label: { ComposerPlus() }
                        .buttonStyle(.plain).accessibilityLabel("Add photos or files")
                    options
                    Spacer(minLength: 6)
                    sendButton
                }
            } else {
                HStack(alignment: .bottom, spacing: 10) {
                    words
                    sendButton
                }
            }
        }
        .multilineTextAlignment(.leading)
        .padding(12)
        .modifier(ShareFieldSurface(session: share.newSession))
        .padding(.horizontal, 16).padding(.bottom, 8)
    }

    private struct ShareFieldSurface: ViewModifier {
        let session: Bool
        @Environment(\.accessibilityReduceTransparency) private var opaque

        func body(content: Content) -> some View {
            if session && !opaque {
                content.composerCard(corner: 32)
            } else {
                content.background(Color(uiColor: .secondarySystemGroupedBackground),
                                   in: .rect(cornerRadius: session ? 32 : ComposerSize.cardCorner, style: .continuous))
            }
        }
    }

    private var words: some View {
        TextField("Add a message", text: $share.text,
                  prompt: Text("Add a message").foregroundStyle(ZerosColor.secondary), axis: .vertical)
            .focused($writing)
            .font(.body).foregroundStyle(ZerosColor.ink)
            // At the largest sizes let the text scroll inside its field before it pushes the picture out.
            .lineLimit(1...(compactWriting && !share.items.isEmpty ? 1 : ComposerSize.lines))
            .padding(.leading, 4)
            .frame(minHeight: ComposerSize.touch)
            .accessibilityIdentifier("share-words")
    }

    private var word: String {
        guard let project = share.project else { return String(localized: "Choose project") }
        guard project.sources.count == 1, let source = project.sources.first,
              let suffix = share.start(source).suffix(defaultBranch: source.defaultBranch) else { return project.name }
        return project.name + " · " + suffix
    }

    private var options: some View {
        Menu {
            Menu("Project") {
                ForEach(share.options?.projects ?? []) { project in
                    Toggle(isOn: Binding(get: { share.projectID == project.id }, set: { _ in share.projectID = project.id })) {
                        Text(verbatim: project.name)
                        if project.sources.count > 1 { Text("\(project.sources.count) repositories") }
                    }
                }
            }
            if let project = share.project {
                Menu("Start from") {
                    ForEach(project.sources) { source in
                        if project.sources.count > 1 {
                            Menu { branches(source) } label: {
                                Text(verbatim: source.id.repository)
                                Text(verbatim: share.start(source).branch ?? "")
                            }
                        } else { branches(source) }
                    }
                }
            }
            if let menu = share.models { modelMenu(menu) }
        } label: {
            HStack(spacing: 11) {
                Image("lucide-sliders-horizontal").rotationEffect(.degrees(90)).accessibilityHidden(true)
                Text(verbatim: word).lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            }
            .font(.body).foregroundStyle(share.project == nil ? ZerosColor.ink : ZerosColor.secondary)
            .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
        }
        .accessibilityLabel("Session options")
        .accessibilityValue(word)
        .accessibilityIdentifier("share-options")
    }

    private func branches(_ source: SharedSessionOptions.Source) -> some View {
        let names = [source.defaultBranch].compactMap { $0 } + source.branches.filter { $0 != source.defaultBranch }
        return Group {
            ForEach(names, id: \.self) { name in
                Toggle(isOn: Binding(get: { share.start(source).branch == name }, set: { _ in
                    share.starts[source.id] = share.start(source).choosing(name)
                })) {
                    Text(verbatim: name)
                    if source.defaultBranch == name { Text("Default") }
                }
            }
            if names.count > 1 {
                Menu("Merge into") {
                    ForEach(names, id: \.self) { name in
                        Toggle(name, isOn: Binding(get: {
                            share.start(source).target(defaultBranch: source.defaultBranch) == name
                        }, set: { _ in share.starts[source.id] = share.start(source).merging(into: name) }))
                    }
                }
            }
        }
    }

    private func modelMenu(_ menu: ComposerAgentMenu) -> some View {
        Menu("Model") {
            Section {
                ForEach(menu.models, id: \.id) { model in
                    Toggle(model.name, isOn: Binding(get: { menu.now.model == model.id }, set: { _ in share.pick(.model(model.id)) }))
                }
            } header: { Text(verbatim: menu.agentName) }
            if !menu.otherAgents.isEmpty {
                Menu("Other agents") {
                    ForEach(menu.otherAgents, id: \.id) { agent in
                        Button(agent.name) { share.pick(.agent(agent.id)) }
                    }
                }
            }
            if !menu.efforts.isEmpty {
                Menu("Effort") {
                    ForEach(menu.efforts, id: \.id) { effort in
                        Toggle(effort.name, isOn: Binding(get: { menu.now.effort == effort.id }, set: { _ in share.pick(.effort(effort.id)) }))
                    }
                }
            }
            if let fast = menu.fast {
                Toggle("Fast", isOn: Binding(get: { fast }, set: { share.pick(.fast($0)) }))
            }
        }
    }

    private var sendButton: some View {
        let enabled = share.canSend
        let side = share.newSession ? ComposerSize.workingButton : ComposerSize.button
        return Button(action: send) {
            Image("lucide-arrow-up").font(.system(size: 16, weight: .semibold))
                .foregroundStyle(enabled ? ZerosColor.canvas : ZerosColor.quiet)
                .frame(width: side, height: side)
                .background(ZerosColor.ink.opacity(enabled ? 1 : 0.10), in: .circle)
                .frame(width: ComposerSize.touch, height: ComposerSize.touch)
                .contentShape(.circle)
                .padding(share.newSession ? 0 : (ComposerSize.button - ComposerSize.touch) / 2)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel("Send")
        .accessibilityIdentifier("share-send")
    }

    // MARK: Tiles

    @ViewBuilder private func tile(_ item: ComposerItem) -> some View {
        if let picture = pictures[item.id], !item.staysBehind {
            Image(uiImage: picture).resizable().scaledToFill()
                .frame(width: ComposerSize.tile, height: ComposerSize.tile)
                .modifier(Tile(item: item))
                .overlay(alignment: .topTrailing) { removeButton(item, over: true) }
        } else {
            HStack(spacing: 10) {
                Group {
                    if item.state == .preparing {
                        RunStream(phase: 0, since: .distantPast, side: 16)
                    } else {
                        Image(Self.symbol(item)).font(.system(size: 18)).foregroundStyle(ZerosColor.secondary)
                    }
                }
                .frame(width: 40, height: 40)
                .background(ZerosColor.ink.opacity(0.08), in: .rect(cornerRadius: 11))
                VStack(alignment: .leading, spacing: 0) {
                    Text(verbatim: item.kind == .pastedText ? String(localized: "Pasted text") : item.name)
                        .boardFont(15).foregroundStyle(ZerosColor.ink)
                    Text(verbatim: Self.detail(item)).boardFont(13, relativeTo: .footnote)
                        .foregroundStyle(item.staysBehind ? ZerosColor.deletionText : ZerosColor.quiet)
                }
                .lineLimit(1)
                removeButton(item, over: false)
            }
            .padding(.leading, 12)
            .frame(minHeight: ComposerSize.tile)
            .frame(maxWidth: 238)
            .modifier(Tile(item: item))
        }
    }

    private struct Tile: ViewModifier {
        let item: ComposerItem

        func body(content: Content) -> some View {
            let shape = RoundedRectangle(cornerRadius: ComposerSize.tileCorner, style: .continuous)
            content
                .background(ZerosColor.ink.opacity(0.07))
                .clipShape(shape)
                .overlay { shape.strokeBorder(ZerosColor.ink.opacity(0.18), lineWidth: 0.5).allowsHitTesting(false) }
                .accessibilityElement(children: .contain)
                .accessibilityLabel(item.name)
                .accessibilityIdentifier("share-tile")
        }
    }

    private func removeButton(_ item: ComposerItem, over: Bool) -> some View {
        Button { remove(item.id) } label: {
            Image("lucide-x").font(.system(size: 11, weight: .semibold))
                .foregroundStyle(over ? .white : ZerosColor.secondary)
                .frame(width: 22, height: 22)
                .background(over ? Color(white: 0.08, opacity: 0.78) : ZerosColor.ink.opacity(0.10), in: .circle)
                .padding(over ? 5 : 10)
                .frame(width: ComposerSize.touch, height: ComposerSize.touch, alignment: over ? .topTrailing : .center)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Remove \(item.name)")
    }

    private static func symbol(_ item: ComposerItem) -> String {
        switch item.kind {
        case .photo: "lucide-image"
        case .video: "lucide-film"
        case .pastedText: "lucide-text-quote"
        case .file, .chat, .quote, .comment: "lucide-file-text"
        }
    }

    private static func detail(_ item: ComposerItem) -> String {
        switch item.state {
        case .tooLarge: String(localized: "Too large")
        case .notAllowed: String(localized: "Not allowed")
        case .notFound: String(localized: "Not found")
        case .preparing, .waiting, .uploading, .uploaded, .failed: item.detail
        }
    }
}
