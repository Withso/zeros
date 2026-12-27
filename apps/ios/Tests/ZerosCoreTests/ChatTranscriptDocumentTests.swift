import Foundation
import Testing
@testable import ZerosCore

/// `composer-transcripts.json` was written by the Mac's own code (transcript-format.ts and chat-transcript-attach.ts)
/// from made-up chats with every kind of row.
struct ChatTranscriptDocumentTests {
    private struct Vectors: Decodable {
        struct Row: Decodable { let msgId: String, kind: String, payload: String }
        struct Case: Decodable {
            let rows: [Row], title: String, summary: String, folder: String
            let text: String?, truncated: Bool, label: String, fileName: String
        }
        let cases: [Case]
    }

    @Test func theDocumentIsTheMacsWordForWord() throws {
        let url = try #require(Bundle.module.url(forResource: "composer-transcripts", withExtension: "json",
                                                 subdirectory: "Fixtures"))
        let cases = try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url)).cases
        for (number, expected) in cases.enumerated() {
            let rows = expected.rows.enumerated().map { index, row in
                CloudIndexedMessage(index: index, msgId: row.msgId, kind: row.kind, payload: row.payload, createdAt: 0)
            }
            let document = ChatTranscriptDocument(title: expected.title, firstPrompt: expected.summary,
                                                  folder: expected.folder, rows: rows)
            #expect(document?.text == expected.text, "chat \(number)")
            #expect(document?.leavesOutOlder ?? false == expected.truncated)
            let label = ChatTranscriptDocument.label(title: expected.title, firstPrompt: expected.summary)
            #expect(label == expected.label)
            #expect(ChatTranscriptDocument.fileName(for: label) == expected.fileName)
        }
    }

    private func rows(_ texts: [(role: String, text: String)], from first: Int = 0) throws -> [CloudIndexedMessage] {
        try texts.enumerated().map { index, message in
            let payload = try JSONEncoder().encode(["role": message.role, "text": message.text])
            return CloudIndexedMessage(index: first + index, msgId: "m\(first + index)", kind: "text",
                                       payload: String(decoding: payload, as: UTF8.self), createdAt: 0)
        }
    }

    private func brought(_ rows: [CloudIndexedMessage], isComplete: Bool = true) -> ChatTranscriptDocument? {
        ChatTranscriptDocument(title: "Long", firstPrompt: nil, folder: nil, rows: rows, isComplete: isComplete)
    }

    @Test func oneMessageIsCutWithoutHalvingAnEmoji() throws {
        let text = String(repeating: "x", count: 19_999) + "🙂🙂"
        let document = try #require(brought(rows([("user", text)])))
        #expect(document.text.hasSuffix("x\n… (4 more characters)\n") && !document.leavesOutOlder)
    }

    @Test func aLongChatKeepsItsEnd() throws {
        let page = String(repeating: "x", count: 19_000)
        let document = try #require(brought(rows((0..<150).map { ("user", "\($0) " + page) })))
        #expect(document.text.utf16.count <= ChatTranscriptDocument.lengthLimit + 100 && document.leavesOutOlder)
        #expect(document.text.hasPrefix("# Long\n\nconcise transcript\n\n---\n\n_… earlier messages omitted "
            + "(transcript too large to copy in full)._\n\n## User\n\n"))
        #expect(document.text.contains("\n\n149 xxx") && !document.text.contains("\n\n0 xxx"))
    }

    @Test func aTurnThatAloneIsTooLongIsCut() throws {
        let page = String(repeating: "x", count: 19_000)
        let answers = try rows([("user", "Go")] + (0..<120).map { _ in ("agent", page) })
        let document = try #require(brought(answers))
        #expect(document.text.hasSuffix("x\n…\n") && document.leavesOutOlder)
        #expect(document.text.utf16.count <= ChatTranscriptDocument.lengthLimit)
    }

    @Test func aChatReadInPartSaysSo() throws {
        let document = try #require(brought(rows([("agent", "Done.")]), isComplete: false))
        #expect(document.leavesOutOlder && document.text.contains("earlier messages omitted"))
    }

    @Test func aChatWithoutWordsBringsNothing() throws {
        #expect(brought([]) == nil)
        #expect(try brought(rows([("agent", "  "), ("thought", "Hm")])) == nil)
    }

    // MARK: Pages

    private func page(_ request: CloudHistoryRequest?, of count: Int, size: Int = 1) throws -> TranscriptRange {
        guard case .range("chat", let from, let to) = request else { throw UnreadableList() }
        let range = min(from, count)..<min(to, count)
        let text = String(repeating: "x", count: size)
        return try TranscriptRange(revision: 1, messageCount: count, indices: range,
                                   rows: rows(range.map { _ in ("user", text) }, from: range.lowerBound),
                                   historyState: nil)
    }

    @Test func pagesRunFromTheNewestToTheFirst() throws {
        var pages = ChatTranscriptPages(chatID: "chat", messageCount: 1_200)
        #expect(pages.next == .range(chatId: "chat", fromIndex: 800, toIndex: 1_300))
        // Three messages came since the list was read.
        try pages.take(page(pages.next, of: 1_203))
        #expect(pages.next == .range(chatId: "chat", fromIndex: 300, toIndex: 800) && !pages.isComplete)
        try pages.take(page(pages.next, of: 1_203))
        #expect(pages.next == .range(chatId: "chat", fromIndex: 0, toIndex: 300))
        try pages.take(page(pages.next, of: 1_204))
        // And one more while the pages were read.
        #expect(pages.next == .range(chatId: "chat", fromIndex: 1_203, toIndex: 1_204))
        try pages.take(page(pages.next, of: 1_204))
        #expect(pages.next == nil && pages.isComplete)
        #expect(pages.rows.map(\.index) == Array(0..<1_204))
    }

    @Test func aChatWithoutACountIsAskedForIt() throws {
        var pages = ChatTranscriptPages(chatID: "chat", messageCount: nil)
        #expect(pages.next == .range(chatId: "chat", fromIndex: 0, toIndex: 0))
        try pages.take(page(pages.next, of: 3))
        try pages.take(page(pages.next, of: 3))
        #expect(pages.next == nil && pages.isComplete && pages.rows.count == 3)

        var empty = ChatTranscriptPages(chatID: "chat", messageCount: nil)
        try empty.take(page(empty.next, of: 0))
        try empty.take(page(empty.next, of: 0))
        #expect(empty.next == nil && empty.isComplete && empty.rows.isEmpty)
    }

    @Test func readingStopsWhenThereIsMoreThanADocumentHolds() throws {
        var pages = ChatTranscriptPages(chatID: "chat", messageCount: 5_000)
        while let next = pages.next { try pages.take(page(next, of: 5_000, size: 5_000)) }
        #expect(pages.rows.count == 900 && !pages.isComplete)
    }

    @Test func messagesDeletedWhileReadingAreNoticed() throws {
        var pages = ChatTranscriptPages(chatID: "chat", messageCount: 1_200)
        try pages.take(page(pages.next, of: 1_200))
        let older = try page(pages.next, of: 700)
        #expect(throws: UnreadableList.self) { try pages.take(older) }

        // Before the first page nothing is lost: the new count is used.
        var shorter = ChatTranscriptPages(chatID: "chat", messageCount: 1_200)
        try shorter.take(page(shorter.next, of: 10))
        try shorter.take(page(shorter.next, of: 10))
        #expect(shorter.rows.count == 10 && shorter.isComplete)
    }
}
