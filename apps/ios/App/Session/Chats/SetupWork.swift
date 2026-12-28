import Foundation
import Observation
import ZerosCore

/// The repository's setup in a new workspace: whether it runs, and what it prints. What it prints comes from the
/// workspace's own computer; that it runs or failed also stands in the workspace's document.
@MainActor @Observable
final class SetupWork {
    enum Stage: Equatable { case running(since: Date), failed }

    @ObservationIgnored private let workspaceID: String
    @ObservationIgnored private let ask: @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue
    @ObservationIgnored private let document: () -> CloudWorkspaceDocument?
    private(set) var info: SetupInfo?
    /// What it printed, line by line, without a terminal's colours.
    private(set) var lines: [String] = []
    private(set) var asleep = false
    /// The last read brought nothing.
    private(set) var missed = false
    /// One tap per attempt.
    var giving = false
    /// The setup that `info` is about, and the one whose failure the agent has.
    private var told: Int?
    private var handed: Int?

    init(workspaceID: String, document: @escaping () -> CloudWorkspaceDocument?, ask: @escaping @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue) {
        self.workspaceID = workspaceID
        self.document = document
        self.ask = ask
    }

    /// The reply can arrive before the workspace document catches up.
    private var retry: (repository: String, start: Int)?
    var retried: Bool { retry != nil }

    private var repository: String? {
        if let retry { return retry.repository }
        guard let row = document() else { return nil }
        return row.repositories?.first { $0.setup?.startedAt == row.setup?.startedAt && $0.setup != nil }?.repository ?? row.repository
    }

    private var status: CloudSetupStatus? {
        guard let row = document() else { return nil }
        return row.repositories?.first { $0.repository == repository }?.setup ?? row.setup
    }

    private var start: Int? { retry.map { max($0.start, status?.startedAt ?? 0) } ?? status?.startedAt }

    var stage: Stage? {
        if let retry, retry.start >= (status?.startedAt ?? 0) {
            if status?.startedAt == retry.start && status?.state == "succeeded" { return nil }
            switch told == retry.start ? info?.state : nil {
            case .known(.passed): return nil
            case .known(.failed), .known(.stopped): return .failed
            default:
                if status?.startedAt == retry.start, status?.state == "failed" { return .failed }
                return .running(since: Date(timeIntervalSince1970: Double(retry.start) / 1000))
            }
        }
        guard let status else { return nil }
        switch status.state {
        case "running":
            // The computer knows first that it ended.
            switch told == status.startedAt ? info?.state : nil {
            case .known(.passed), .known(.stopped): return nil
            case .known(.failed): break
            default: return .running(since: Date(timeIntervalSince1970: Double(status.startedAt) / 1000))
            }
        case "failed": break
        default: return nil
        }
        return handed == status.startedAt ? nil : .failed
    }

    /// When it failed, or when it began while that isn't known yet.
    var endedAt: Int? { status.map { $0.finishedAt ?? $0.startedAt } }

    /// Reads what it printed, and goes on while it runs and someone looks.
    func follow() async {
        while !Task.isCancelled {
            await read()
            guard case .running = stage, !asleep, info != nil else { return }
            do { try await Task.sleep(for: missed ? .seconds(4) : .milliseconds(900)) } catch { return }
        }
    }

    func read() async {
        let current = start
        var params: [String: CloudJSONValue] = ["workspaceId": .string(workspaceID)]
        if let repository { params["repository"] = .string(repository) }
        do {
            let next = try await SetupInfo(answer: ask("workspace.setupInfo", params))
            guard current == start else { return }
            if next != info {
                info = next
                lines = SetupLog.lines(next.log ?? "")
            }
            told = current
            (asleep, missed) = (false, false)
        } catch is CancellationError {
        } catch {
            guard current == start else { return }
            asleep = error as? WorkspaceRequestFailure == .asleep
            missed = !asleep
        }
    }

    /// Only an older workspace that explicitly refused the operation needs the agent.
    func retryNeedsAgent() async -> Bool {
        guard let repository, let start, stage == .failed else { return false }
        do {
            let answer = try await ask("workspace.rerunSetup", [
                "workspaceId": .string(workspaceID), "repository": .string(repository), "expectedStartedAt": .integer(Int64(start))
            ])
            guard case .integer(let next) = answer.objectValue?["startedAt"], next > start else { return false }
            retry = (repository, Int(next))
            info = nil
            lines = []
            told = nil
            await read()
        } catch let WorkspaceRequestFailure.refused(code, message) {
            let unknown = code == "CLOUD_V2_UNSUPPORTED" ||
                (code == "VALIDATION_FAILED" && message == "unknown workspace op: workspace.rerunSetup")
            return unknown && start == self.start && stage == .failed
        } catch { }
        return false
    }

    func task() async -> AgentTask {
        if told == nil || told != start { await read() }
        return .fixSetup(command: info?.command, log: info?.log ?? "")
    }

    /// The agent has the task, so the card has done its work.
    func handOver() { handed = status?.startedAt }
}
