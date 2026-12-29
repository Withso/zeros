#if DEBUG
import Foundation
import ZerosCore

nonisolated extension SessionSample {
    /// Notices, rights and the setup.
    static func notices(_ name: String) -> SessionSample? {
        var sample = SessionSample(messages: finished)
        switch name {
        case "offline": sample.online = false
        case "reconnecting":
            sample = atWork
            sample.reconnecting = true
        case "not-up-to-date": sample.failing = [.news]
        case "view-only": sample.workspace = ["readOnly": true, "canExecute": false, "canManage": false]
        case "asleep": sample.workspace = ["state": "stopped"]
        case "asleep-button": sample.workspace = ["state": "stopped", "wakesOnUseUntil": .null]
        case "asleep-use":
            sample.workspace = ["state": "stopped", "wakesOnUseUntil": .string(Date().addingTimeInterval(600).formatted(.iso8601))]
        case "asleep-refused":
            sample.workspace = ["state": "stopped", "wakesOnUseUntil": .null]
            sample.answers["start"] = ["refused": "workspace_unavailable"]
        case "asleep-failed", "asleep-failed-message":
            // The longest reason of a workspace that can start again.
            sample.workspace = ["state": "stopped", "wakesOnUseUntil": .null, "errorCode": "workspace_creator_required", "canExecute": true]
            if name == "asleep-failed-message" {
                sample.queued = ["Look at the total"]
                sample.sends = [.refused(ChatSendQueue.startFailed)]
            }
        case "archived": sample.workspace = ["archivedAt": "2026-01-01T09:00:00.000Z"]
        case "setup-running": sample = settingUp(["state": "running", "startedAt": .integer(Int64(time(ago: 42)))])
        case "setup-failed":
            sample = settingUp(["state": "failed", "startedAt": .integer(Int64(time(ago: 60))), "finishedAt": .integer(Int64(time(ago: 5))),
                                "exitCode": 1, "reason": "exited"])
        default: return nil
        }
        // The example workspace has a pull request, which would stand above the field.
        sample.workspace["github"] = .null
        return sample
    }

    /// The agent runs a command, and has for a minute.
    private static var atWork: SessionSample {
        var sample = SessionSample(messages: [
            .user("use the run stream loader for working rows, and match the timing of the Mac", ago: 90),
            .tool("Edit", kind: "edit", input: ["file_path": "App/WorkspaceRow.swift"], output: "Updated", ago: 80),
            .tool("Edit", kind: "edit", input: ["file_path": "App/Design/ActivityLead.swift"], output: "Updated", ago: 75),
            .tool("Build", kind: "execute", input: ["command": "xcodebuild build"], output: "** BUILD SUCCEEDED **", ago: 70),
            .agent("The rows are moved. I’m checking them with the iPhone tests now.", ago: 64),
            .tool("Run the iPhone tests", kind: "execute", input: ["command": "xcodebuild test"], status: "in_progress", ago: 62),
        ])
        sample.live = .working
        return sample
    }

    /// A workspace that was just made: its first message is at work while the repository's setup runs, or has failed.
    private static func settingUp(_ setup: [String: CloudJSONValue]) -> SessionSample {
        let failed = setup["state"] == "failed"
        var sample = SessionSample(messages: [.user("use the run stream loader for working rows, and match the timing of the Mac", ago: 50)])
        sample.live = .working
        sample.workspace = ["setup": .object(setup)]
        let printed = ["Lockfile is up to date, resolution step is skipped", "Progress: resolved 1, reused 0\rProgress: resolved 412, reused 398",
                       "\u{1B}[32mdependencies:\u{1B}[39m", "+ react 19.2.0", "+ typescript 5.9.3", ""]
            + (failed ? ["> prepare", "> node scripts/prepare.mjs", "", "\u{1B}[31mError: Cannot find module 'sharp'\u{1B}[39m", "ELIFECYCLE  Command failed with exit code 1."] : [])
        sample.answers["workspace.setupInfo"] = [
            "hasCommand": true, "command": "pnpm install && pnpm prepare", "state": failed ? "failed" : "running",
            "log": .string(printed.joined(separator: "\r\n")), "truncated": false,
        ]
        sample.answers["repository-behavior"] = [:]
        return sample
    }
}
#endif
