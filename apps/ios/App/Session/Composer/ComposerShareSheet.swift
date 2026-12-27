import SwiftUI
import UIKit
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
    @State private var search = ""

    var body: some View {
        let found = share.found(search)
        NavigationStack {
            List(found) { chat in row(chat) }
                .contentMargins(.top, 10, for: .scrollContent)
                .modifier(Ground())
                .overlay { if found.isEmpty, !share.chats.isEmpty { ContentUnavailableView.search(text: search) } }
                .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always),
                            prompt: "Search chats")
                .safeAreaInset(edge: .bottom, spacing: ComposerSize.cardGap) { message }
                .navigationTitle("Add to a chat").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .topBarLeading) { Button(role: .close, action: close) } }
        }
    }

    /// iOS 26 makes a half-high sheet of glass, and draws no glass on it: the field and the button would have no ground.
    private struct Ground: ViewModifier {
        func body(content: Content) -> some View {
            if #available(iOS 27, *) {
                content
            } else {
                content.scrollContentBackground(.hidden)
                    .background { Color(uiColor: .systemGroupedBackground).ignoresSafeArea() }
                    .presentationBackground(Color(uiColor: .systemGroupedBackground))
            }
        }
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
            HStack(alignment: .bottom, spacing: 10) {
                TextField("Add a message", text: $share.text, axis: .vertical)
                    .font(.body).foregroundStyle(ZerosColor.ink)
                    .lineLimit(1...ComposerSize.lines)
                    .padding(.leading, 4)
                    .frame(minHeight: ComposerSize.button)
                    .accessibilityIdentifier("share-words")
                sendButton
            }
        }
        .padding(12)
        .background(Color(uiColor: .secondarySystemGroupedBackground),
                    in: .rect(cornerRadius: ComposerSize.cardCorner, style: .continuous))
        .padding(.horizontal, 16).padding(.bottom, 8)
    }

    private var sendButton: some View {
        Button(action: send) {
            Image("lucide-arrow-up").font(.system(size: 16, weight: .semibold))
                .foregroundStyle(share.canSend ? ZerosColor.canvas : ZerosColor.quiet)
                .frame(width: ComposerSize.button, height: ComposerSize.button)
                .background(ZerosColor.ink.opacity(share.canSend ? 1 : 0.10), in: .circle)
                .frame(width: ComposerSize.touch, height: ComposerSize.touch)
                .contentShape(.circle)
                .padding((ComposerSize.button - ComposerSize.touch) / 2)
        }
        .buttonStyle(.plain)
        .disabled(!share.canSend)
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
