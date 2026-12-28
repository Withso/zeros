import Foundation
import Testing
@testable import ZerosCore

struct QuoteSourceTests {
    @Test func aSavedQuoteKeepsTheAnswerItCameFrom() throws {
        let tile = ComposerItem(id: "one", kind: .quote, name: "quote.txt", detail: "", mimeType: "text/plain", size: 3)
        let encoded = try JSONEncoder().encode(tile)
        let old = try JSONDecoder().decode(ComposerItem.self, from: encoded)
        #expect(old == tile)
        var fields = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        fields["quote"] = ["chatID": "chat", "answerID": "second"]
        let saved = try JSONDecoder().decode(ComposerItem.self, from: JSONSerialization.data(withJSONObject: fields))
        let restored = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(saved)) as? [String: Any])
        #expect(restored["quote"] as? [String: String] == ["chatID": "chat", "answerID": "second"])
    }
}
