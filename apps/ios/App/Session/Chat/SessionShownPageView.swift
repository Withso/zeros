import SwiftUI
import WebKit
import ZerosCore

/// A page an agent made, as one row in the chat. A tap opens it.
struct SessionPageRow: View {
    let page: SessionShownPage
    let open: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Button(action: open) {
            HStack(spacing: 10) {
                Image("lucide-app-window").font(.body).foregroundStyle(ZerosColor.secondary)
                Text(verbatim: page.title).boardFont(15).foregroundStyle(ZerosColor.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                Spacer(minLength: 0)
                Image("lucide-chevron-right").font(.footnote).foregroundStyle(ZerosColor.quiet)
            }
            .padding(.horizontal, 14).padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
            .background(Color("bg3"), in: .rect(cornerRadius: 14, style: .continuous))
            .contentShape(.rect(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(page.title), page")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(.default, open)
        .accessibilityIdentifier("session-page")
    }
}

/// The page itself. One that is a file of the workspace is read first.
struct SessionShownPageSheet: View {
    let page: SessionShownPage
    let model: SessionModel
    @State private var html: String?
    @State private var guards: WKContentRuleList?
    @State private var failure: SessionFileFailure?
    @State private var isBroken = false
    @State private var tries = 0
    @State private var since = Date()

    var body: some View {
        SessionSheet(title: page.title, detents: [.large]) {
            shown.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .task(id: SessionPictureAsk(key: page.id, tries: tries, runs: model.isRunning)) { await load() }
    }

    @ViewBuilder private var shown: some View {
        if let html, let guards {
            SessionWebPage(html: html, guards: guards).ignoresSafeArea(edges: .bottom)
                .accessibilityIdentifier("session-page-web")
        } else if isBroken {
            SessionQuietWords("This page can’t be shown")
        } else if let failure {
            SessionFileTrouble(failure: failure, words: failure.words, model: model) { tries += 1 }
        } else {
            RunStream(phase: 0, since: since).accessibilityElement(children: .ignore).accessibilityLabel("Loading")
        }
    }

    private func load() async {
        guard html == nil || guards == nil else { return }
        failure = nil
        do {
            if html == nil {
                switch page.source {
                case .text(let text): html = text
                case .path(let path):
                    guard case .text(let text) = try await model.files.file(path) else { return isBroken = true }
                    html = text
                }
            }
        } catch {
            return failure = SessionFileFailure(error)
        }
        // Without its guards a page isn't shown at all.
        guards = await SessionWebGuards.rules()
        isBroken = guards == nil
    }
}

extension SessionModel {
    /// Opens a page an agent made.
    func open(page: SessionShownPage) {
        let page = SessionDestination(id: "page-\(page.id)") { AnyView(SessionShownPageSheet(page: page, model: self)) }
        if sheet == nil { sheet = page } else { over = page }
    }
}

extension SessionWebGuards {
    static func rules() async -> WKContentRuleList? {
        try? await WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "session-page", encodedContentRuleList: blocked)
    }
}

private struct SessionWebPage: UIViewRepresentable {
    let html: String
    let guards: WKContentRuleList

    func makeUIView(context: Context) -> WKWebView {
        let settings = WKWebViewConfiguration()
        // Nothing it writes down stays, and nothing of an earlier page is there.
        settings.websiteDataStore = .nonPersistent()
        settings.userContentController.add(guards)
        settings.userContentController.addUserScript(
            WKUserScript(source: SessionWebGuards.silent, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        let view = WKWebView(frame: .zero, configuration: settings)
        view.navigationDelegate = context.coordinator
        view.allowsLinkPreview = false
        view.loadHTMLString(SessionWebGuards.document(html), baseURL: nil)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    func makeCoordinator() -> Once { Once() }

    /// The page itself is all that loads: a link or a script that leads somewhere else does nothing.
    final class Once: NSObject, WKNavigationDelegate {
        private var hasLoaded = false

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard !hasLoaded, action.navigationType == .other, action.targetFrame?.isMainFrame == true else { return .cancel }
            hasLoaded = true
            return .allow
        }
    }
}
