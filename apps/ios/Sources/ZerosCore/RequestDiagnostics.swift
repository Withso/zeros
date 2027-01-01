import Foundation

public enum CloudReadRoute: String, Sendable {
    case me = "/v1/me"
    case list = "/v1/cloud-v2/workspaces"
    case detail = "/v1/cloud-v2/workspaces/:id"
    case projects = "/v1/cloud-v2/organizations/:org/cloud-projects"
    case warmProject = "/v1/cloud-v2/organizations/:org/cloud-projects/:project/warm"
    case agentConnections = "/v1/organizations/:org/agent-connections"
    case repositories = "/v1/cloud-v2/organizations/:org/computer/repositories"
    case repositoryIcons = "/v1/cloud-v2/organizations/:org/repository-icons"
    case branches = "/v1/cloud-v2/organizations/:org/github/repositories/:owner/:name/branches"
    /// Of a repository, and of a workspace's branch at its own address.
    case pullRequests = "/v1/cloud-v2/organizations/:org/github/repositories/:owner/:name/pulls"
    case create = "/v1/cloud-v2/workspaces [create]"
    case sessions = "/v1/cloud-v2/workspaces/:id/history [chats.list]"
    case range = "/v1/cloud-v2/workspaces/:id/history [messages.range]"
    case since = "/v1/cloud-v2/workspaces/:id/history [messages.since]"
    case senders = "/v1/cloud-v2/workspaces/:id/history [messages.senders]"
    case prompts = "/v1/cloud-v2/workspaces/:id/prompts"
    case send = "/v1/cloud-v2/workspaces/:id/prompts [send]"
    case stop = "/v1/cloud-v2/workspaces/:id/prompts/stop"
    case agentOptions = "/v1/cloud-v2/workspaces/:id/agent-options"
    case connect = "/v1/cloud-v2/workspaces/:id/connect"
    case github = "/v1/cloud-v2/workspaces/:id/github"
    case chatTools = "/v1/cloud-v2/workspaces/:id/chats/:chat/tools"
    case editChat = "/v1/cloud-v2/workspaces/:id/chats/:chat/edit"
    case sentMessages = "/v1/cloud-v2/workspaces/:id/history [messages.prompts]"
    case archive = "/v1/cloud-v2/workspaces/:id/archive"
    case repositoryPrompts = "/v1/cloud-v2/organizations/:org/repository-behavior"
    case members = "/v1/organizations/:org/members"
    case stopWorkspace = "/v1/cloud-v2/workspaces/:id/stop"
    case start = "/v1/cloud-v2/workspaces/:id/start"
    case recover = "/v1/cloud-v2/workspaces/:id/recover"
    case dismissLostWork = "/v1/cloud-v2/workspaces/:id/lost-work/dismiss"
    case tools = "/v1/organizations/:org/extensions"
    case toolSignIn = "/v1/organizations/:org/extensions/mcp/oauth/start"
    case events = "/v1/auth/events"
    case snapshot = "/v1/auth/snapshot"
    case deletion = "/v1/account/deletion"
    case restoreAccount = "/v1/account/deletion/restore"
    case revokeOthers = "/v1/auth/sessions/revoke-others"
    case revoke = "/auth/ios-revoke"
    case authenticate = "/user_management/authenticate"
}

#if DEBUG
import OSLog

public final class RequestDiagnostics: @unchecked Sendable {
    private let lock = NSLock()
    private var counts: [String: Int] = [:]
    private let logger = Logger(subsystem: "build.zeros.ios", category: "cloud-reads")

    func record(_ route: CloudReadRoute, status: Int, elapsed: TimeInterval, bytes: Int) {
        let screen = switch route {
        case .me, .list, .repositoryIcons: "Home"
        case .detail, .sessions, .github, .editChat, .archive, .repositoryPrompts, .members: "Workspace"
        case .since, .range, .prompts, .senders, .sentMessages, .chatTools: "Chat"
        case .send, .stop, .agentOptions, .connect, .start, .stopWorkspace, .recover, .dismissLostWork, .tools, .toolSignIn,
             .pullRequests: "Send"
        case .repositories, .branches, .create, .projects, .warmProject, .agentConnections: "New workspace"
        case .events: "Account events"
        case .snapshot, .deletion, .restoreAccount, .revokeOthers, .revoke, .authenticate: "Authentication"
        }
        lock.withLock { counts[screen, default: 0] += 1 }
        let ms = Int(elapsed * 1000)
        logger.debug("\(route.rawValue, privacy: .public) \(status) \(ms)ms \(bytes)B")
    }

    public var screenCounts: [String: Int] { lock.withLock { counts } }
}
#endif
