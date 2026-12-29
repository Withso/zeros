#if DEBUG
import Foundation

extension FixtureTransport {
    func sideChatRow(_ index: Int) throws -> [String: Any]? {
        guard ProcessInfo.processInfo.arguments.contains("-fixture-long-side-chat") else { return nil }
        let text = switch index {
        case 0, 2: String(repeating: "👩🏽‍💻界", count: 4_000)
        case 4: "Check the notebook."
        case 5: "The notebook is ready."
        default: "Done."
        }
        let payload = try JSONEncoder().encode(["role": index.isMultiple(of: 2) ? "user" : "agent", "text": text])
        return ["index": index, "msgId": "notebook-\(index)", "kind": "text", "createdAt": 1_700_000_000_000 + index,
                "payload": String(decoding: payload, as: UTF8.self)]
    }
}
#endif
