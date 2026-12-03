import AuthenticationServices
import SwiftUI
import ZerosCore

@MainActor
final class NativeAuthBrowser {
    private final class Presenter: NSObject, ASWebAuthenticationPresentationContextProviding {
        let window: UIWindow
        init(_ window: UIWindow) { self.window = window }
        func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window }
    }
    weak var window: UIWindow?
    private var presenter: Presenter?
    private var session: ASWebAuthenticationSession?
    private var result: CheckedContinuation<URL, any Error>?
    private var timer: Task<Void, Never>?
    private var attempt: UUID?

    func open(_ url: URL, config: NativeAuthConfig) async throws -> URL {
        guard let window, result == nil else { throw AuthFailure.unavailable }
        let id = UUID()
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                result = continuation
                attempt = id
                let web = ASWebAuthenticationSession(url: url, callback: .customScheme(config.scheme)) { callback, error in
                    Task { @MainActor in
                        guard self.attempt == id else { return }
                        if let callback { self.finish(.success(callback)) }
                        else if let error = error as? ASWebAuthenticationSessionError {
                            self.finish(.failure(error.code == .canceledLogin ? CancellationError() : AuthFailure.unavailable))
                        } else { self.finish(.failure(AuthFailure.missingCallback)) }
                    }
                }
                presenter = Presenter(window)
                web.presentationContextProvider = presenter
                web.prefersEphemeralWebBrowserSession = false
                web.additionalHeaderFields = ["X-Zeros-Client": config.header]
                session = web
                guard web.start() else { finish(.failure(AuthFailure.unavailable)); return }
                timer = Task {
                    do { try await Task.sleep(for: .seconds(600)) } catch { return }
                    guard attempt == id else { return }
                    finish(.failure(AuthFailure.missingCallback))
                }
            }
        } onCancel: {
            Task { @MainActor in
                if self.attempt == id { self.finish(.failure(CancellationError())) }
            }
        }
    }

    private func finish(_ outcome: Result<URL, any Error>) {
        attempt = nil
        timer?.cancel()
        timer = nil
        session?.cancel()
        session = nil
        presenter = nil
        result?.resume(with: outcome)
        result = nil
    }
}

struct AuthPresentationAnchor: UIViewRepresentable {
    let browser: NativeAuthBrowser
    final class Anchor: UIView {
        weak var browser: NativeAuthBrowser?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            browser?.window = window
        }
    }
    func makeUIView(context: Context) -> Anchor {
        let view = Anchor()
        view.browser = browser
        return view
    }
    func updateUIView(_ uiView: Anchor, context: Context) {}
}
