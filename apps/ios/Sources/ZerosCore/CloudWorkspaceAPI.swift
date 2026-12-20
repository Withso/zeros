import Foundation

/// The v1 mobile client reads shared workspaces, but opts into neither team ownership nor chat-cache mode.
public enum CloudWorkspaceAPI {
    public static func request(to url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        setCapabilities(on: &request)
        return request
    }

    static func setCapabilities(on request: inout URLRequest) {
        request.setValue("1", forHTTPHeaderField: "X-Zeros-Team-Sharing")
        // Every request names this feature; one that names more (connecting to a workspace) keeps its own list.
        var features = (request.value(forHTTPHeaderField: "X-Zeros-Client-Features") ?? "")
            .split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        if !features.contains(titleFeature) { features.insert(titleFeature, at: 0) }
        request.setValue(features.joined(separator: ", "), forHTTPHeaderField: "X-Zeros-Client-Features")
    }

    static let titleFeature = "workspace-title-code-points"

    static func get(_ endpoint: URL, queryItems: [URLQueryItem]) throws -> URLRequest {
        guard var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: true) else { throw URLError(.badURL) }
        parts.queryItems = queryItems
        // The server's form-style query parser treats an unescaped "+" as a space.
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = parts.url else { throw URLError(.badURL) }
        return request(to: url)
    }
}

public enum CloudErrorCode: String, Codable, Sendable {
    case promptConflict = "prompt_conflict"
    case promptOutboxFull = "prompt_outbox_full"
    case conversationDeleted = "conversation_deleted"
    case queueChanged = "queue_changed"
    case promptEpochChanged = "prompt_epoch_changed"
    case workspaceUnavailable = "workspace_unavailable"
    case teamOwnershipRequired = "team_ownership_required"
    case idempotencyConflict = "idempotency_conflict"
    case sessionBusy = "session_busy"
    case workerUpdateRequired = "worker_update_required"
    case payloadTooLarge = "payload_too_large"
}

public struct CloudErrorResponse: Codable, Sendable {
    public struct Detail: Codable, Sendable {
        public let code: CloudResponseValue<CloudErrorCode>
        public let message: String?
    }

    public let error: Detail

    public func workspaceAccess(status: Int) -> CloudWorkspaceAccess? {
        status == 409 && error.code == .known(.teamOwnershipRequired) ? .unavailableInThisVersion : nil
    }

    public func stopOutcome(status: Int) -> CloudPromptStopOutcome? {
        status == 409 && error.code == .known(.promptEpochChanged) ? .readEpochAndOfferStop : nil
    }
}

public enum CloudMutationResult: Sendable {
    case accepted, replay, unchanged

    public init?(promptSendStatus: Int) {
        switch promptSendStatus {
        case 200: self = .replay
        case 201: self = .accepted
        default: return nil
        }
    }

    public init?(workspaceLifecycleStatus: Int) {
        switch workspaceLifecycleStatus {
        case 200: self = .unchanged
        case 202: self = .accepted
        default: return nil
        }
    }
}
