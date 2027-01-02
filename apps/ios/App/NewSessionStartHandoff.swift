import Foundation
import ZerosCore

/// The receipt names the workspace and original checkout. The editable field and the current
/// project directory are deliberately absent here. A retry may be coming from a different draft.
@MainActor
struct NewSessionStartHandoff {
    let scope: OrganizationStores
    let workspace: ChatCacheKey.Workspace
    let created: CloudWorkspaceDocument
    let key: String
    let receipt: NewSessionProjectReceipt
    let current: () -> Bool
    let save: (NewSessionStartTarget?, NewSessionStartSelection?) async -> Bool

    private var authorized: Bool {
        !Task.isCancelled && current() && scope.canStartWorkspace && scope.mayWrite(in: workspace)
    }

    private func running() async throws -> CloudWorkspaceDocument {
        let end = ContinuousClock.now + .seconds(90)
        while authorized, let row = scope.workspaces.document(workspace),
              row.id == workspace.workspaceID, row.organizationId == workspace.organizationID,
              row.creatorUserId == workspace.account.accountID, row.archivedAt == nil {
            if row.state == .known(.running), row.sourcePending != true { return row }
            guard row.state == .known(.creating) || row.state == .known(.starting) || row.state == .known(.running),
                  ContinuousClock.now < end else { break }
            try await Task.sleep(for: .seconds(1))
            guard authorized else { break }
            await scope.workspaces.refresh(workspace)
        }
        throw WorkspaceRequestFailure.unavailable
    }

    private func ask(_ call: WorkspaceCall) async throws -> CloudJSONValue {
        guard authorized else { throw CancellationError() }
        return try await scope.chats.bridges[workspace].send(call, timeout: .seconds(20))
    }

    func prepare() async throws {
        guard let request = receipt.intent.request, receipt.intent.key == key, receipt.workspace == workspace,
              request.organizationId == workspace.organizationID else { throw CancellationError() }
        // A multi-repository POST receipt omits the checkout list. Its detail includes it.
        if request.repositories != nil { await scope.workspaces.refresh(workspace) }
        let row = try await running()
        guard created.id == workspace.workspaceID, created.organizationId == workspace.organizationID,
              created.creatorUserId == workspace.account.accountID, created.projectId == row.projectId,
              created.branch == row.branch, !created.branch.isEmpty else { throw WorkspaceRequestFailure.unavailable }

        // Older receipts can have the request alone. Use the immutable create response for
        // the provisioned branch, even if a detail read has already replaced the list row.
        let checkouts = row.repositories ?? created.repositories
        let names = receipt.picked.map(\.name)
        let choices = receipt.starts ?? names.map { name in
            let key = NewSessionStart.Scope(organizationID: request.organizationId, projectID: request.projectId, repository: name)
            return NewSessionStartSelection(start: .init(scope: key, selected: nil), defaultBranch: nil)
        }
        guard receipt.isHeld(by: row, created: created) == true,
              choices.map({ $0.scope.repository.lowercased() }) == names.map({ $0.lowercased() }),
              request.repositories != nil || request.repository.lowercased() == created.repository.lowercased() else {
            throw WorkspaceRequestFailure.unavailable
        }
        for (index, item) in choices.enumerated() {
            let name = item.scope.repository
            let initial = checkouts.flatMap { $0.indices.contains(index) ? $0[index] : nil }
            let base = initial?.baseBranch ?? created.baseBranch
            let specified = request.repositories?.first { $0.repository == name }?.baseBranch ?? request.baseBranch
            guard specified == nil || specified == base, item.scope.organizationID == request.organizationId,
                  initial == nil || initial?.branch == created.branch,
                  receipt.project == nil || receipt.starts == nil || receipt.project?.repositories.contains(where: {
                      receipt.project?.startScope($0) == item.scope
                  }) == true else { throw WorkspaceRequestFailure.unavailable }
            let desired = receipt.replacements?[name] ?? item.start.destination ?? base
            let identity = NewSessionStartTarget.Key(workspace: workspace, scope: item.scope, receipt: key, branch: created.branch)
            let pick = NewSessionStart(scope: item.scope, selected: base).merging(into: desired)
            guard var target = receipt.targets?[name] ?? NewSessionStartTarget(key: identity, start: pick,
                                                                               defaultBranch: nil, verifyingBase: true),
                  target.key == identity, target.target == desired else { throw WorkspaceRequestFailure.unavailable }
            try await apply(&target, item: item, at: index)
        }
    }

    private func apply(_ target: inout NewSessionStartTarget, item: NewSessionStartSelection, at index: Int) async throws {
        let identity = target.key
        switch target.next(for: identity, ready: true) {
        case .complete: break
        case .read(let read):
            if target.pending, item.start.destination != nil || receipt.replacements?[item.scope.repository] != nil {
                await scope.workspaces.starts.load(item.scope, pulls: false)
                guard authorized, let list = scope.workspaces.starts[item.scope]?.branches,
                      !list.missed, let page = list.value else { throw WorkspaceRequestFailure.unavailable }
                if !page.contains(target.target) {
                    guard page.permits(target.target), let call = target.catalog(for: identity),
                          try await target.verified(ask(call), for: identity) else {
                        _ = await save(nil, item)
                        throw WorkspaceRequestFailure.unavailable
                    }
                }
            }
            let checkout = try await ask(read)
            guard authorized, checkout.objectValue?["organizationId"] == .string(workspace.organizationID) else { throw CancellationError() }
            switch target.next(for: identity, ready: true, checkout: checkout) {
            case .write(let write):
                guard target.willSubmit(for: identity), await save(target, nil) else { throw CancellationError() }
                // Saving may have taken a while. Recheck the checkout before the only write.
                let latest = try await ask(read)
                let fields = ["id", "repoSlug", "organizationId", "branch", "baseBranch"]
                guard fields.allSatisfy({ latest.objectValue?[$0] == checkout.objectValue?[$0] }) else {
                    throw WorkspaceRequestFailure.unavailable
                }
                let result = try await ask(write)
                guard authorized, target.confirm(result, for: identity) else { throw WorkspaceRequestFailure.unavailable }
            case .complete: break
            case .blocked where target.submitted && target.observed != nil:
                // After a crash the old base may still be visible. Only an explicit new choice
                // can authorize another attempt, and only against that same checkout and base.
                _ = await save(target, item)
                throw WorkspaceRequestFailure.unavailable
            case .superseded:
                _ = await save(target, item)
                throw WorkspaceRequestFailure.unavailable
            default: throw WorkspaceRequestFailure.unavailable
            }
            if receipt.targets?[item.scope.repository] != target || receipt.targetIssue?.scope == item.scope {
                guard await save(target, nil) else { throw CancellationError() }
            }
        default: throw WorkspaceRequestFailure.unavailable
        }
        guard item.start.destination != nil || receipt.replacements?[item.scope.repository] != nil else { return }
        // The worker reports checkout metadata asynchronously. Wait for the exact comparison
        // Changes will use, including on a create replay whose response still has the old base.
        for attempt in 0..<12 {
            guard authorized else { throw CancellationError() }
            await scope.workspaces.refresh(workspace)
            if let row = scope.workspaces.document(workspace),
               let saved = SavedChangeCounts.Comparison(row)
                   .checkout(of: row.repositories.flatMap { $0.indices.contains(index) ? $0[index].repository : nil }),
               saved.branch == identity.branch, saved.baseBranch == target.target { return }
            if attempt < 11 { try await Task.sleep(for: .milliseconds(500)) }
        }
        throw WorkspaceRequestFailure.unavailable
    }
}
