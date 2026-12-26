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
    /// Its failure is on its way to the agent, so the button takes no second tap.
    var giving = false
    /// The setup that `info` is about, and the one whose failure the agent has.
    private var told: Int?
    private var handed: Int?

    init(workspaceID: String, document: @escaping () -> CloudWorkspaceDocument?, ask: @escaping @MainActor (String, [String: CloudJSONValue]) async throws -> CloudJSONValue) {
        self.workspaceID = workspaceID
        self.document = document
        self.ask = ask
    }

    private var status: CloudSetupStatus? { document()?.setup }

    var stage: Stage? {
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
        let current = status?.startedAt
        do {
            let next = try await SetupInfo(answer: ask("workspace.setupInfo", ["workspaceId": .string(workspaceID)]))
            if next != info {
                info = next
                lines = SetupLog.lines(next.log ?? "")
            }
            told = current
            (asleep, missed) = (false, false)
        } catch is CancellationError {
        } catch {
            asleep = error as? WorkspaceRequestFailure == .asleep
            missed = !asleep
        }
    }

    /// The server runs a setup once, so another try is the agent's: the task with what the setup printed.
    func task() async -> AgentTask {
        if told == nil || told != status?.startedAt { await read() }
        return .fixSetup(command: info?.command, log: info?.log ?? "")
    }

    /// The agent has the task, so the card has done its work.
    func handOver() { handed = status?.startedAt }
}
