import SwiftUI
import ZerosCore

extension WorkspaceStart {
    var recoveryReason: String {
        switch progress.end {
        case .cancelled: String(localized: "Stopped, nothing was made")
        case .parked: String(localized: "Not sent")
        default: String(localized: "The workspace couldn’t be made")
        }
    }
}

struct StartRecoveryCard: View {
    let item: WorkspaceStart
    let scope: OrganizationStores
    let open: () -> Void
    var restarted: (WorkspaceStart) -> Void = { _ in }

    var body: some View {
        let end = item.progress.end
        SessionWaitingCard(messages: item.preview.isEmpty ? [item.composedText] : item.preview,
                           reason: item.recoveryReason, isError: end == .failed || end == .recoverable,
                           id: "pending-card", open: open) {
            StartRecoveryAction(item: item, scope: scope, restarted: restarted)
        }
    }
}

struct StartRecoveryAction: View {
    let item: WorkspaceStart
    let scope: OrganizationStores
    var restarted: (WorkspaceStart) -> Void = { _ in }

    var body: some View {
        let end = item.progress.end
        Group {
            if end == .parked {
                button("Keep as draft") { item.keepAsDraft(in: scope) }
            } else if end == .recoverable {
                button("Try again") { item.recover(in: scope) }.disabled(!scope.chats.online)
            } else if end == .cancelled {
                button("Create again", action: restart)
            } else {
                button("Try again", action: restart)
            }
        }
        .disabled(!scope.canStartWorkspace || item.flight != nil || scope.newWorkspace.storageProblem ||
                  item.dictating || item.attachments.contains { $0.state == .preparing })
    }

    private func button(_ title: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        SessionCardButton(title: Text(title), small: true, action: action)
    }

    private func restart() {
        if let next = scope.newWorkspace.restart(item, in: scope) { restarted(next) }
    }
}
