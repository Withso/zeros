#if DEBUG
import Foundation
import ZerosCore

extension FixtureTransport {
    enum StopScenario: String, CaseIterable {
        case pending, completed, cancelled, offline, disconnected, lost, newer, finished, writing, teammate, mine, unnamed
    }

    static let stopScenario = StopScenario.allCases.first { ProcessInfo.processInfo.arguments.contains("-fixture-stop-" + $0.rawValue) }

    static var remoteStop: Bool { stopScenario == .teammate || stopScenario == .mine || stopScenario == .unnamed }

    func members(_ owner: OrganizationKey) async throws -> [CloudMember] {
        guard Self.remoteStop else { throw ShellError.missingFixture }
        let reply = #"{"members":[{"id":"99999999-9999-4999-8999-999999999999","display_name":"Maya"}]}"#
        return try JSONDecoder().decode(CloudMembers.self, from: Data(reply.utf8)).members
    }

    func stopStatus(_ receipt: CloudPromptReceipt, epoch: Int) throws -> [String: Any]? {
        guard let scenario = Self.stopScenario else { return nil }
        if scenario == .offline { throw URLError(.notConnectedToInternet) }
        let asked = receipt.epoch != String(epoch)
        let finished = asked && (scenario == .completed || scenario == .cancelled)
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(receipt))
        var item: [String: Any] = ["receipt": encoded, "state": finished ? scenario.rawValue : "accepted",
                                   "payload": NSNull(), "cancelRequested": asked && scenario != .completed]
        if asked && scenario == .cancelled { item["cancelCause"] = "user" }
        return item
    }
}
#endif
