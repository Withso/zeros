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
        .task { _ = await SessionWebRules.ready() }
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
    @State private var isDrawn = false
    @State private var starts = 0
    @State private var tries = 0
    @State private var since = Date()

    var body: some View {
        // A page scrolls in its own frame and begins right under the title, often in white.
        SessionSheet(title: page.title, detents: [.large], endsItself: true) {
            shown.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .task(id: SessionPictureAsk(key: page.id, tries: tries, runs: model.isRunning)) { await load() }
    }

    @ViewBuilder private var shown: some View {
        if isBroken {
            QuietScreen(line: "This page can’t be shown")
        } else if let failure {
            SessionFileTrouble(failure: failure, words: failure.words, model: model) { tries += 1 }
        } else {
            ZStack {
                if let html, let guards {
                    SessionWebPage(html: html, guards: guards, drawn: { isDrawn = true }, ended: startAgain)
                        .ignoresSafeArea(edges: .bottom)
                        .accessibilityIdentifier("session-page-web")
                        .id(starts)
                        .opacity(isDrawn ? 1 : 0)
                }
                // A web view is white until it has drawn something, which takes seconds for the first page after a start.
                if !isDrawn {
                    RunStream(phase: 0, since: since).accessibilityElement(children: .ignore).accessibilityLabel("Loading")
                }
            }
        }
    }

    /// iOS ends the process of a page to get its memory, often while the app is in the background. One that ends again and
    /// again can't be shown.
    private func startAgain() {
        starts += 1
        isDrawn = false
        isBroken = starts > 2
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
        guards = await SessionWebRules.ready()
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

/// WebKit's own form of the guards. Making it takes a while, so a page in the chat asks for it before you open it, and it is
/// kept as long as the app runs.
@MainActor private enum SessionWebRules {
    private static var made: WKContentRuleList?

    static func ready() async -> WKContentRuleList? {
        if let made { return made }
        let rules = try? await WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "session-page", encodedContentRuleList: SessionWebGuards.blocked)
        made = made ?? rules
        return made
    }
}

private struct SessionWebPage: UIViewRepresentable {
    let html: String
    let guards: WKContentRuleList
    /// It can be seen now.
    let drawn: () -> Void
    /// Its process is gone, and the page with it.
    let ended: () -> Void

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

    func makeCoordinator() -> Once { Once(drawn: drawn, ended: ended) }

    /// The page itself is all that loads: a link or a script that leads somewhere else does nothing.
    final class Once: NSObject, WKNavigationDelegate {
        private let drawn: () -> Void
        private let ended: () -> Void
        private var hasLoaded = false
        private var hasEnded = false

        init(drawn: @escaping () -> Void, ended: @escaping () -> Void) {
            self.drawn = drawn
            self.ended = ended
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard !hasLoaded, action.navigationType == .other, action.targetFrame?.isMainFrame == true else { return .cancel }
            hasLoaded = true
            return .allow
        }

        /// Its first picture comes a moment after it has loaded.
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            Task {
                _ = try? await webView.callAsyncJavaScript(SessionWebGuards.picture, contentWorld: .defaultClient)
                if !hasEnded { drawn() }
            }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            hasEnded = true
            ended()
        }
    }
}
