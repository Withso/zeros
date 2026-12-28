#if DEBUG
import Foundation

extension FixtureTransport {
    static var missingChoice: [String: String]? {
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("-fixture-retired-model") { return ["agentId": "claude", "model": "claude-opus-4-6"] }
        if arguments.contains("-fixture-missing-agent") { return ["agentId": "cursor", "model": "composer"] }
        return nil
    }
}
#endif
