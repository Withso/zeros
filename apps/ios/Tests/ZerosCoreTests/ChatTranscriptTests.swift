import Foundation
import Testing
@testable import ZerosCore

/// Texts the Mac's own code made of the same messages (features/agent/transcript-format.ts).
private struct Sample: Decodable, Sendable, CustomTestStringConvertible {
    struct Text: Decodable, Sendable {
        let text: String
        let count: Int
        let cut: Bool
    }

    let name: String
    let title: String?
    let folder: String?
    let at: Double
    let rows: [CloudMessageRow]
    let full: Text
    let concise: Text

    var testDescription: String { name }

    static let all: [Self] = {
        guard let url = Bundle.module.url(forResource: "chat-transcripts", withExtension: "json", subdirectory: "Fixtures"),
              let data = try? Data(contentsOf: url) else { return [] }
        return (try? JSONDecoder().decode([Self].self, from: data)) ?? []
    }()
}

struct ChatTranscriptTests {
    private func copied(_ rows: [CloudMessageRow], _ mode: ChatTranscript.Mode, title: String? = "Chat") -> ChatTranscript {
        ChatTranscript(rows, mode: mode, title: title, at: Date(timeIntervalSince1970: 0))
    }

    private func row(_ id: String, _ fields: CloudJSONValue, kind: String = "text") -> CloudMessageRow {
        CloudMessageRow(msgId: id, kind: kind, payload: String(decoding: (try? JSONEncoder().encode(fields)) ?? Data(), as: UTF8.self),
                        createdAt: 0)
    }

    @Test func samplesAreThere() { #expect(Sample.all.count == 15) }

    @Test(arguments: Sample.all) private func fullReadsAsOnTheMac(_ sample: Sample) {
        let made = ChatTranscript(sample.rows, mode: .full, title: sample.title, folder: sample.folder,
                                  at: Date(timeIntervalSince1970: sample.at / 1000))
        #expect(made.text == sample.full.text)
        #expect(made.count == sample.full.count)
        #expect(made.isCut == sample.full.cut)
    }

    @Test(arguments: Sample.all) private func conciseReadsAsOnTheMac(_ sample: Sample) {
        let made = ChatTranscript(sample.rows, mode: .concise, title: sample.title, folder: sample.folder,
                                  at: Date(timeIntervalSince1970: sample.at / 1000))
        #expect(made.text == sample.concise.text)
        #expect(made.count == sample.concise.count)
        #expect(made.isCut == sample.concise.cut)
    }

    @Test func aLongAnswerSaysWhatIsMissing() {
        let words = "a" + String(repeating: "😀", count: 10_050)
        let text = copied([row("1", ["kind": "text", "role": "user", "text": .string(words)])], .full).text
        // 20,000 units end inside a face, so that face goes too.
        #expect(text.contains("… (102 more characters)"))
        #expect(!text.contains("\u{FFFD}"))
    }

    @Test func aVeryLongChatKeepsItsEnd() {
        let body = CloudJSONValue.string(String(repeating: "x", count: 19_000))
        let rows = (0..<120).map { index in
            row("\(index)", ["kind": "text", "role": "agent", "text": body, "turnId": .null])
        } + [row("last", ["kind": "text", "role": "agent", "text": "the end"])]
        let made = copied(rows, .full)
        #expect(made.isCut)
        #expect(made.count < 121)
        #expect(made.text.utf16.count <= 2_000_100)
        #expect(made.text.hasSuffix("## Assistant\n\nthe end\n"))
        #expect(made.text.contains("---\n\n_… earlier messages omitted (transcript too large to copy in full)._\n\n"))
    }

    @Test func aRowThatIsntJSONIsLeftOut() {
        let rows = [CloudMessageRow(msgId: "1", kind: "text", payload: "{\"text\":", createdAt: 0),
                    row("2", ["kind": "text", "role": "user", "text": "hello"])]
        #expect(copied(rows, .full).count == 1)
        #expect(copied([rows[0]], .concise).count == 0)
    }

    @Test func aRingOfSubAgentsEnds() {
        let rows = [row("1", ["kind": "tool", "toolCallId": "a", "title": "One", "toolKind": "task", "status": "completed"], kind: "tool"),
                    row("2", ["kind": "tool", "toolCallId": "b", "title": "Two", "toolKind": "task", "status": "completed", "parentToolId": "a"], kind: "tool"),
                    row("3", ["kind": "tool", "toolCallId": "a", "title": "Three", "toolKind": "task", "status": "completed", "parentToolId": "b"], kind: "tool")]
        let text = copied(rows, .full).text
        #expect(text.contains("nested sub-agent messages omitted)_"))
    }

    @Test func jsonKeepsItsOrder() {
        let text = #"{"b":1.50,"a":[true,null,{}],"c":"\ud83d\ude00\ud800"}"#
        let json = TranscriptJSON(text)
        #expect(json?.members?.map(\.key) == ["b", "a", "c"])
        #expect(json?["b"] == .number("1.50"))
        #expect(json?["c"]?.text == "😀\u{FFFD}")
        #expect(TranscriptJSON("[1,2") == nil)
        #expect(TranscriptJSON(#"{"a":1} x"#) == nil)
        #expect(TranscriptJSON(String(repeating: "[", count: 5_000)) == nil)
    }

    @Test func secretsGo() {
        let text = "key sk-abcdefghijklmnopqrst, Bearer abcdefghijkl and {\"token\":\"abc\"} to someone@example.com"
        #expect(ProviderText.withoutSecrets(text) == "key [api-key], Bearer [redacted] and {\"token\":\"[redacted]\"} to [email]")
    }
}
