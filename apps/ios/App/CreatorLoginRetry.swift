import Foundation
import ZerosCore

/// Only a refusal of this exact post, in this launch, can authorize one automatic retry.
@MainActor struct CreatorLoginRetry {
    let message: QueuedSend
    let stop: Int
    let rights: Rights

    struct Rights: Equatable {
        let creator: String
        let access: CloudWorkspaceAccess
        let role: CloudResponseValue<CloudViewerRole>?
        let teamWriting: Int?

        init?(_ document: CloudWorkspaceDocument?, in key: ChatCacheKey.Workspace) {
            guard let document, document.id == key.workspaceID, document.organizationId == key.organizationID,
                  let creator = document.creatorUserId, document.archivedAt == nil else { return nil }
            access = document.access(for: key.account.accountID)
            guard access.allowsExecution else { return nil }
            self.creator = creator
            role = document.viewerRole
            teamWriting = document.teamWriting
        }
    }

    func stillWaiting(_ sender: ChatSender) -> Bool {
        guard let entry = sender.queue.head else { return false }
        return sender.stopGeneration == stop && sender.loginRights == rights && entry.id == message.id &&
            entry.body == message.body && entry.reason == CloudSendOutcome.creatorLoginRequired && !sender.held
    }

    func watch(_ sender: ChatSender, transport: any ShellTransport) -> Task<Void, Never> {
        Task { [weak sender] in
            defer { if !Task.isCancelled { sender?.loginWatchEnded() } }
            guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: message.body) else { return }
            var delay = 2
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                guard let sender, stillWaiting(sender) else { return }
                delay = min(30, delay * 2)
                let key = sender.key.workspace
                guard let options = try? await transport.agentOptions(key), options.workspaceId == key.workspaceID,
                      !Task.isCancelled, stillWaiting(sender) else { continue }
                sender.choices = options
                guard options.missing(agent: request.agentId.rawValue, model: request.model) == nil else { continue }
                guard let current = try? await transport.detail(key).workspace else { continue }
                guard Rights(current, in: key) == rights, !Task.isCancelled, stillWaiting(sender) else { return }
                guard sender.pathOnline, !sender.draining else { continue }
                await sender.drain(afterLogin: self)
                return
            }
        }
    }
}
