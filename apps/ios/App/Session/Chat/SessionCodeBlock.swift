import SwiftUI
import UIKit

/// Code in the chat: its language and a button that copies it, over lines that scroll sideways and never wrap.
struct SessionCodeBlock: View {
    let code: String
    let language: String?

    @State private var isCopied = false
    @State private var coloured: Coloured?
    @State private var edges = SessionSidewaysEdges()
    @ScaledMetric(relativeTo: .footnote) private var hundred: CGFloat = 100
    @Environment(\.dynamicTypeSize) private var typeSize

    private struct Coloured {
        let code: String
        let text: AttributedString
    }

    /// Short code is coloured at once, so it never shows plain first.
    private var isShort: Bool { code.utf8.count < 2_000 }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            head
            line
            SessionSidewaysScroll(edges: $edges) { words }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: code))
        }
        .background(Color("bg3"), in: .rect(cornerRadius: 14, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(ZerosColor.ink.opacity(0.08), lineWidth: 0.5) }
        .task(id: code) { await colour() }
        .task(id: isCopied) {
            guard isCopied, (try? await Task.sleep(for: SessionNotice.duration(.seconds(2)))) != nil else { return }
            isCopied = false
        }
    }

    private var head: some View {
        HStack(spacing: 0) {
            Text(verbatim: language ?? "code").font(ZerosType.codeLabel).foregroundStyle(ZerosColor.quiet).lineLimit(1)
                .accessibilityHidden(true)
            Spacer(minLength: 8)
            Button {
                UIPasteboard.general.setItems([["public.utf8-plain-text": code]], options: [.localOnly: true])
                isCopied = true
            } label: {
                Image(isCopied ? "lucide-check" : "lucide-copy").font(.footnote).foregroundStyle(ZerosColor.quiet)
                    .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isCopied ? Text("Copied") : Text("Copy code"))
            #if DEBUG
            .accessibilityIdentifier("copy-code")
            #endif
            // The button reaches over the head, which is lower than a finger needs.
            .padding(.vertical, -4)
        }
        // At the largest sizes the mark fills its button, which then needs the words' margin.
        .padding(.leading, 14).padding(.trailing, typeSize.isAccessibilitySize ? 14 : 0)
        .frame(minHeight: 36)
    }

    private var line: some View { ZerosColor.ink.opacity(0.08).frame(height: 0.5).accessibilityHidden(true) }

    private var words: some View {
        // Geist Mono's own line is 1.3 of its size; the frames' is 20.
        let gap = 3.1 * hundred / 100
        return Text(shown).font(ZerosType.code).foregroundStyle(ZerosColor.ink).lineSpacing(gap)
            .contentTransition(.identity)
            .fixedSize()
            .padding(.vertical, gap / 2)
            .padding(EdgeInsets(top: 10, leading: 14, bottom: 12, trailing: 14))
    }

    private var shown: AttributedString {
        if isShort { return SessionCodeColors.color(code, language: language) }
        guard let coloured, code.hasPrefix(coloured.code) else { return AttributedString(code) }
        // While it is written its new end stays plain until the colours are there.
        return coloured.text + AttributedString(code.dropFirst(coloured.code.count))
    }

    private func colour() async {
        guard !isShort, coloured?.code != code else { return }
        let text = await Self.coloured(code, language)
        if !Task.isCancelled { coloured = Coloured(code: code, text: text) }
    }

    @concurrent private nonisolated static func coloured(_ code: String, _ language: String?) async -> AttributedString {
        SessionCodeColors.color(code, language: language)
    }
}

/// Whether something that scrolls sideways is wider than its box, and whether it is scrolled to its end.
nonisolated struct SessionSidewaysEdges: Equatable, Sendable {
    var overflows = false
    var atEnd = false
}

/// Scrolls sideways inside its box, never the page, and fades at the edge it goes on past.
struct SessionSidewaysScroll<Content: View>: View {
    @Binding var edges: SessionSidewaysEdges
    var fades = true
    @ViewBuilder let content: () -> Content

    var body: some View {
        ScrollView(.horizontal) { content() }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .onScrollGeometryChange(for: SessionSidewaysEdges.self) { geometry in
                let more = geometry.contentSize.width - geometry.containerSize.width
                return SessionSidewaysEdges(overflows: more > 1, atEnd: geometry.contentOffset.x >= more - 1)
            } action: { _, now in
                edges = now
            }
            .mask {
                HStack(spacing: 0) {
                    Rectangle()
                    LinearGradient(colors: [.black, fades && edges.overflows && !edges.atEnd ? .clear : .black],
                                   startPoint: .leading, endPoint: .trailing)
                        .frame(width: 32)
                }
            }
    }
}
