import SwiftUI

enum ActivityMark: String {
    case attention = "Needs input"
    case done = "Done"
    case failed = "Failed"
    var color: Color {
        switch self {
        case .attention: Color("orange-text")
        case .done: Color("violet-text")
        case .failed: Color("red-text")
        }
    }
}

enum ActivitySubject: Equatable {
    case workspace(seed: String)
    case session(id: String)
}

struct ActivityLead: View {
    let subject: ActivitySubject
    var working = false
    var waitingOnBackgroundTasks = false
    var mark: ActivityMark?
    var surfaceActive = true
    private let metrics = ZerosMetrics()

    var stateLabel: String {
        if case .session = subject, mark == .done { return "Finished" }
        if let mark { return mark.rawValue }
        if waitingOnBackgroundTasks { return "Waiting on background tasks" }
        return working ? "Working" : "Idle"
    }
    var body: some View {
        Group {
            if let mark {
                if case .session = subject, mark == .done {
                    Color.clear
                } else {
                    Circle().fill(mark.color).frame(
                        width: metrics.glyph * 0.4, height: metrics.glyph * 0.4)
                }
            } else {
                switch subject {
                case .workspace(let seed):
                    puzzle(seed)
                case .session(let id):
                    if working || waitingOnBackgroundTasks { puzzle(id) } else { Color.clear }
                }
            }
        }
        .frame(width: metrics.glyph, height: metrics.glyph)
        .accessibilityHidden(true)
    }

    private func puzzle(_ seed: String) -> some View {
        PuzzleGlyph(
            seed: seed, working: working || waitingOnBackgroundTasks,
            style: waitingOnBackgroundTasks ? .stream : .agent,
            surfaceActive: surfaceActive, size: metrics.glyph)
    }
}

enum DomainGlyph: String, CaseIterable {
    case workspaces
    case newAgent = "new-agent"
    case starting, running, idle, stopped, failed, archived
    case working
    case needsInput = "needs-input"
    case finished
    case agentFailed = "agent-failed"
    case prOpen = "pr-open"
    case prDraft = "pr-draft"
    case prMerged = "pr-merged"
    case prClosed = "pr-closed"
    case read = "tool-read"
    case edit = "tool-edit"
    case search = "tool-search"
    case terminal = "tool-terminal"
    case fetch = "tool-fetch"
    case mcp = "tool-mcp"
    case subagent = "tool-subagent"
    case thinking = "tool-thinking"

    var label: String {
        switch self {
        case .mcp: return "MCP"
        case .prOpen, .prDraft, .prMerged, .prClosed:
            return "Pull request " + rawValue.dropFirst(3)
        default:
            return rawValue.replacingOccurrences(of: "tool-", with: "")
                .replacingOccurrences(of: "-", with: " ").capitalized
        }
    }
    var image: Image { Image("z-" + rawValue) }
    var view: some View { image.symbolRenderingMode(.hierarchical).accessibilityLabel(label) }
}
