import Foundation
import Observation
import ZerosCore

/// The repository's setup in a new workspace: whether it runs, and what it prints. What it prints comes from the
/// workspace's own computer; that it runs or failed also stands in the workspace's document.
@MainActor @Observable
final class SetupWork {
    enum Stage: Equatable { case running(since: Date), failed }

    @ObservationIgnored private let workspaceID: String
    @ObservationIgnored private let ask: WorkspaceAsk
    @ObservationIgnored private let document: () -> CloudWorkspaceDocument?
    private(set) var info: SetupInfo?
    /// What it printed, as plain text.
    private(set) var log = ""
    private(set) var asleep = false
    /// The setup whose failure was given to the agent: its card has gone.
    private var handed: Int?

    init(workspaceID: String, document: @escaping () -> CloudWorkspaceDocument?, ask: @escaping WorkspaceAsk) {
        self.workspaceID = workspaceID
        self.document = document
        self.ask = ask
    }

    private var status: CloudSetupStatus? { document()?.setup }

    var stage: Stage? {
        guard let status else { return nil }
        // The computer knows first that it ended.
        if status.state == "running", info?.state != .known(.passed) {
            return info?.state == .known(.failed) ? failed(status) : .running(since: Date(timeIntervalSince1970: Double(status.startedAt) / 1000))
        }
        return status.state == "failed" ? failed(status) : nil
    }

    private func failed(_ status: CloudSetupStatus) -> Stage? { handed == status.startedAt ? nil : .failed }

    /// Reads what it printed, and goes on while it runs and someone looks.
    func follow() async {
        while !Task.isCancelled {
            await read()
            guard case .running = stage, !asleep else { return }
            do { try await Task.sleep(for: .milliseconds(900)) } catch { return }
        }
    }

    func read() async {
        do {
            let next = try await SetupInfo(answer: ask("workspace.setupInfo", ["workspaceId": .string(workspaceID)]))
            info = next
            log = SetupLog.plain(next.log ?? "")
            asleep = false
        } catch is WorkspaceAsleep {
            asleep = true
        } catch {}
    }

    /// The server runs a setup once, so another try is the agent's: the task with what the setup printed.
    func handOver() async -> AgentTask {
        if info == nil { await read() }
        handed = status?.startedAt
        return .fixSetup(command: info?.command, log: info?.log ?? "")
    }
}
