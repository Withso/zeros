import Foundation

public enum CloudPromptValidationError: Error {
    case chatId, userMessageId, planReviewID, promptCount, annotationPriority, startedAt
    /// Over the server's request limit (413) or over the 100 attachments a bubble may list.
    case tooLarge
}

/// Persist this value with the pending operation. Never rebuild a retry from the composer.
public struct CloudPendingSend: Codable, Sendable {
    public let body: Data

    public init(_ prompt: CloudPromptRequest) throws {
        try prompt.validateForSend()
        body = try JSONEncoder().encode(prompt)
        guard body.count <= PromptAttachment.maxRequestBytes,
              (prompt.bubble?.attachments?.count ?? 0) <= PromptAttachment.maxCount else { throw CloudPromptValidationError.tooLarge }
    }

    public func request(to endpoint: URL) -> URLRequest {
        Self.request(to: endpoint, body: body)
    }

    public static func request(to endpoint: URL, body: Data) -> URLRequest {
        var request = URLRequest(url: endpoint)
        request.setValue("prompt-speed-v1", forHTTPHeaderField: "X-Zeros-Client-Features")
        CloudWorkspaceAPI.setCapabilities(on: &request)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        return request
    }
}

private extension CloudPromptRequest {
    func validateForSend() throws {
        func validID(_ id: String) -> Bool {
            (1...256).contains(id.utf16.count) && !id.utf8.starts(with: "cloud:".utf8) && id.utf8.allSatisfy { $0 >= 32 }
        }

        guard validID(chatId) else { throw CloudPromptValidationError.chatId }
        guard validID(userMessageId) else { throw CloudPromptValidationError.userMessageId }
        if let id = planReview?.id, id.utf8.count != 36 || UUID(uuidString: id) == nil {
            throw CloudPromptValidationError.planReviewID
        }
        guard (1...256).contains(prompt.count) else { throw CloudPromptValidationError.promptCount }
        guard (0...9_007_199_254_740_991).contains(startedAt) else { throw CloudPromptValidationError.startedAt }
        for content in prompt {
            let annotations: CloudPromptAnnotations?
            switch content {
            case .text(_, let value), .audio(_, _, let value), .image(_, _, _, let value),
                 .resourceLink(_, _, _, _, _, _, let value), .resource(_, let value):
                annotations = value
            }
            if let priority = annotations?.priority, !(0...1).contains(priority) { throw CloudPromptValidationError.annotationPriority }
        }
    }
}
