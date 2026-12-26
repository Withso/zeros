import Foundation
import ZerosCore

nonisolated enum WorkspaceChatStatus: Equatable { case needsYou, working, done, idle }

extension SessionModel {
    var work: WorkspaceWork { workspaces.work(workspace) }

    /// Gives the agent a task from a button: a message like any other, which waits its turn, shown with a few words.
    func give(_ task: AgentTask) { Task { await hand(over: task) } }

    /// The same, and says whether the task is on its way.
    @discardableResult
    func hand(over task: AgentTask) async -> Bool {
        guard let options = store.sendOptions(workspaces.agentOptions(workspace)?.value) else {
            work.problem = String(localized: "No agent can take the task here. Choose one in the message field.")
            return false
        }
        let bubble = task.bubble.map { CloudPromptBubble(displayText: $0, autoAction: task.autoAction) }
        let content = SendContent(text: task.bubble ?? task.text, prompt: [.text(text: task.text, annotations: nil)], bubble: bubble)
        do {
            try await store.sender.send(content, options: options)
            return true
        } catch {
            work.problem = String(localized: "The agent didn’t get the task. Try again.")
            return false
        }
    }
}
