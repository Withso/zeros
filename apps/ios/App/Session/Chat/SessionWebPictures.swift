import Foundation

/// Pictures from the web that an agent put into its words. The Mac shows them, so the phone does too: only over https,
/// and the question carries no cookie and no key.
nonisolated enum SessionWebPictures {
    static let mostBytes = 10_000_000

    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 15
        configuration.timeoutIntervalForResource = 60
        return URLSession(configuration: configuration, delegate: SessionWebRedirects(), delegateQueue: nil)
    }()

    static func allows(_ url: URL?) -> Bool { url?.scheme?.lowercased() == "https" && url?.host()?.isEmpty == false }

    @concurrent static func read(_ url: URL) async throws -> Data {
        guard allows(url) else { throw SessionFileFailure.unknownKind }
        #if DEBUG
        // The example account asks nobody.
        if ProcessInfo.processInfo.arguments.contains("-fixture-account") { throw SessionFileFailure.noAnswer }
        #endif
        do {
            let (bytes, response) = try await session.bytes(for: URLRequest(url: url))
            switch (response as? HTTPURLResponse)?.statusCode {
            case 200: break
            case 404, 410: throw SessionFileFailure.missing
            default: throw SessionFileFailure.noAnswer
            }
            guard response.expectedContentLength <= Int64(mostBytes) else { throw SessionFileFailure.tooLarge }
            var data = Data()
            for try await byte in bytes {
                data.append(byte)
                guard data.count <= mostBytes else { throw SessionFileFailure.tooLarge }
            }
            return data
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch {
            throw error is CancellationError ? error : SessionFileFailure(error)
        }
    }
}

nonisolated final class SessionWebRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(SessionWebPictures.allows(request.url) ? request : nil)
    }
}
