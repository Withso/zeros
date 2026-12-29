import Foundation
import Testing
@testable import ZerosCore

struct PromptAttachmentTests {
    private let photo = PromptAttachment(id: "a", name: "IMG_0412.jpg", content: .image(Data([0xFF, 0xD8, 0xFF, 0xE0]), mimeType: "image/jpeg"))
    private let notes = PromptAttachment(id: "b", name: "spec \"v2\".md", content: .text("# Spec\nShip it"))

    private func request(_ text: String, _ attachments: [PromptAttachment]) -> CloudPromptRequest {
        CloudPromptRequest(chatId: "chat-1", userMessageId: "msg-1", agentId: .claude,
                           prompt: PromptAttachment.prompt(text: text, attachments: attachments), startedAt: 0,
                           bubble: PromptAttachment.bubble(text: text, attachments: attachments))
    }

    private func json(_ request: CloudPromptRequest) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: CloudPendingSend(request).body) as? [String: Any])
    }

    @Test func aPlainMessageIsSentAsBefore() throws {
        let body = try json(request("Plan the parity run", []))
        #expect(body["bubble"] == nil)
        #expect((body["prompt"] as? [[String: Any]])?.count == 1)
    }

    @Test func attachmentsRideInTheRequestAndTheBubbleHoldsOnlyTheirNames() throws {
        let body = try json(request("Match this layout", [photo, notes]))
        let prompt = try #require(body["prompt"] as? [[String: Any]])
        #expect(prompt.count == 3)
        #expect(prompt[0]["text"] as? String == "Match this layout")
        #expect(prompt[1]["type"] as? String == "image")
        #expect(prompt[1]["mimeType"] as? String == "image/jpeg")
        #expect(prompt[1]["data"] as? String == Data([0xFF, 0xD8, 0xFF, 0xE0]).base64EncodedString())
        #expect(prompt[2]["text"] as? String == "<file name=\"spec 'v2'.md\">\n# Spec\nShip it\n</file>")
        let bubble = try #require(body["bubble"] as? [String: Any])
        #expect(bubble["displayText"] as? String == "Match this layout")
        let named = try #require(bubble["attachments"] as? [[String: Any]])
        #expect(named.map { $0["name"] as? String } == ["IMG_0412.jpg", "spec \"v2\".md"])
        #expect(named.map { $0["kind"] as? String } == ["image", "text"])
        #expect(named.map { $0["size"] as? Int } == [4, 14])
        #expect(named.allSatisfy { $0["thumbnailUri"] == nil && $0["diskPath"] == nil && $0["delivery"] == nil })
    }

    @Test func aSavedMessageComesBackWithItsAttachments() throws {
        let saved = try JSONDecoder().decode(CloudPromptRequest.self, from: CloudPendingSend(request("Again", [photo, notes])).body)
        let recovered = PromptAttachment.recover(saved)
        #expect(recovered.text == "Again")
        #expect(recovered.attachments.map(\.name) == [photo.name, notes.name])
        #expect(recovered.attachments.map(\.content) == [photo.content, notes.content])
        #expect(PromptAttachment.recover(try JSONDecoder().decode(CloudPromptRequest.self,
            from: CloudPendingSend(request("Plain", [])).body)).attachments.isEmpty)
    }

    @Test func aNewWorkspacesMessageHoldsMoreThanTheServerTakesInOneRequest() throws {
        let limit = PromptAttachment.maxHeldBytes
        let fits = PromptAttachment(id: "c", name: "big.jpg", content: .image(Data(count: limit / 4 * 3 - 128 * 1024), mimeType: "image/jpeg"))
        let over = PromptAttachment(id: "d", name: "huge.jpg", content: .image(Data(count: limit / 4 * 3), mimeType: "image/jpeg"))
        #expect(PromptAttachment.fit([fits], text: "Look"))
        #expect(!PromptAttachment.fit([over], text: "Look"))
        #expect(!PromptAttachment.fit([fits, fits], text: "Look"))
        // The server refuses a request over 256 KB, whatever its route says.
        #expect(PromptAttachment.maxRequestBytes == 256 * 1024)
        #expect(throws: CloudPromptValidationError.tooLarge) { try CloudPendingSend(request("Look", [fits])) }
        let small = PromptAttachment(id: "s", name: "small.jpg", content: .image(Data(count: 180 * 1024), mimeType: "image/jpeg"))
        _ = try CloudPendingSend(request("Look", [small]))
    }

    @Test func aPhotoOnlyMessageHasNoEmptyTextBlock() throws {
        let body = try json(request("", [photo]))
        let prompt = try #require(body["prompt"] as? [[String: Any]])
        #expect(prompt.map { $0["type"] as? String } == ["image"])
        let saved = try JSONDecoder().decode(CloudPromptRequest.self, from: CloudPendingSend(request("", [photo])).body)
        let recovered = PromptAttachment.recover(saved)
        #expect(recovered.text.isEmpty && recovered.attachments.map(\.content) == [photo.content])
    }

    @Test func theTextCountsOnceForEachPlaceTheRequestCarriesIt() throws {
        // Prompt, retryText and displayText each carry the text, so 90 KB of text can't go with even a tiny file.
        let long = String(repeating: "a", count: 90 * 1024)
        #expect(throws: CloudPromptValidationError.tooLarge) { try CloudPendingSend(request(long, [notes])) }
        _ = try CloudPendingSend(request(String(repeating: "a", count: 80 * 1024), [notes]))
        // A new workspace's message holds more, by the same count, until its files can go up.
        #expect(!PromptAttachment.fit([notes], text: String(repeating: "a", count: 3 * 1024 * 1024)))
        #expect(PromptAttachment.fit([notes], text: String(repeating: "a", count: 2 * 1024 * 1024)))
    }

    @Test func aMessageCarriesAtMostAHundredAttachments() throws {
        let files = (0..<101).map { PromptAttachment(id: "\($0)", name: "\($0).txt", content: .text("x")) }
        #expect(PromptAttachment.fit(Array(files.prefix(100)), text: "Many"))
        #expect(PromptAttachment.fitting(files, text: "Many") == Array(repeating: true, count: 100) + [false])
        _ = try CloudPendingSend(request("Many", Array(files.prefix(100))))
        #expect(throws: CloudPromptValidationError.tooLarge) { try CloudPendingSend(request("Many", files)) }
    }

    @Test func aSmallFileStillFitsAfterALargeOneThatDoesNot() {
        let large = PromptAttachment(id: "l", name: "large.jpg",
                                     content: .image(Data(count: PromptAttachment.maxHeldBytes / 4 * 3), mimeType: "image/jpeg"))
        #expect(PromptAttachment.fitting([photo, large, notes], text: "Look") == [true, false, true])
    }
}
