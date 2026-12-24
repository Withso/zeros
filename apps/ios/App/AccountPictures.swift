import Foundation

/// The pictures GitHub shows everybody for its accounts. The question names only the account, and goes without a cookie
/// or a key.
nonisolated enum AccountPictures {
    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 15
        return URLSession(configuration: configuration, delegate: PictureRedirects(), delegateQueue: nil)
    }()

    static func read(_ account: String) async throws -> RepositoryPicture? {
        #if DEBUG
        // A scripted sign-in asks nobody.
        if ProcessInfo.processInfo.arguments.contains("-scripted-sign-in") { return nil }
        #endif
        guard let url = URL(string: "https://github.com/\(account).png?size=120") else { return nil }
        let (data, response) = try await session.data(from: url)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200: return data.count <= 1_000_000 ? RepositoryPicture(data) : nil
        case 404: return nil
        default: throw CloudReadFailure.transient
        }
    }
}

/// GitHub answers with where the picture is: on its own servers, or the question is dropped.
nonisolated final class PictureRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(Self.allows(request.url) ? request : nil)
    }

    static func allows(_ url: URL?) -> Bool {
        guard let url, url.scheme == "https", let host = url.host()?.lowercased() else { return false }
        return host == "github.com" || host.hasSuffix(".githubusercontent.com")
    }
}
