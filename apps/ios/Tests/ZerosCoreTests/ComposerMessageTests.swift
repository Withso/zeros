import Foundation
import Testing
@testable import ZerosCore

struct ComposerMessageTests {
    private static let mark = "\u{FFFC}"
    private static let root = "/home/user/acme/app/"

    private static func item(_ id: String, _ kind: ComposerItem.Kind, _ name: String, _ mimeType: String,
                             size: Int = 2_100_000, group: CloudPromptSegmentGroupName? = nil) -> ComposerItem {
        let path = AttachmentPolicy.path(id: id, name: name)
        return ComposerItem(id: id, kind: kind, name: name,
                            detail: ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file),
                            mimeType: mimeType, size: size, group: group,
                            state: .uploaded(path: path, absolutePath: root + path))
    }

    private static let frames = CloudPromptSegmentGroupName(id: "group-1", name: "clip.mov frames")
    private static let everyItem = [
        item("att-1", .photo, "IMG 0412.jpg", "image/jpeg", size: 4),
        item("att-2", .video, "clip.mov", "video/quicktime"),
        item("att-3", .photo, "clip-frame-1.jpg", "image/jpeg", group: frames),
        item("att-4", .file, "clip-timeline.txt", "text/plain", group: frames),
        item("att-5", .file, "spec \"v2\".pdf", "application/pdf"),
        item("att-6", .pastedText, "Pasted text 14.31.22.txt", "text/plain"),
        item("att-7", .chat, "fix-login.concise.txt", "text/plain"),
        item("att-8", .quote, "chat-selection-2026-12-26_19-48-02.txt", "text/plain"),
        item("att-9", .comment, "pr42-login.ts-L18.md", "text/plain"),
    ]
    private static let everyPill = ComposerText(
        "\(mark) \(mark) with \(mark), then \(mark) and \(mark).\n",
        pills: [ComposerPill(kind: .command, value: "review"), ComposerPill(kind: .file, value: "src/a.ts"),
                ComposerPill(kind: .folder, value: "src/lib"), ComposerPill(kind: .skill, value: "zeros-ui"),
                ComposerPill(kind: .pullRequest, value: "1598")])

    private static let inlinePhoto = PromptAttachment(id: "p", name: "Photo.jpg",
                                                      content: .image(Data([1, 2, 3]), mimeType: "image/jpeg"))

    private func request(_ text: ComposerText, _ items: [ComposerItem] = []) -> CloudPromptRequest {
        let message = ComposerMessage(text, items: items)
        return CloudPromptRequest(chatId: "chat-1", userMessageId: "msg-1", agentId: .claude, prompt: message.prompt,
                                  startedAt: 0, bubble: message.bubble)
    }

    private func json(_ request: CloudPromptRequest) throws -> CloudJSONValue {
        try JSONDecoder().decode(CloudJSONValue.self, from: CloudPendingSend(request).body)
    }

    private func saved(_ request: CloudPromptRequest) throws -> CloudPromptRequest {
        try JSONDecoder().decode(CloudPromptRequest.self, from: CloudPendingSend(request).body)
    }

    @Test func everyKindOfPillAndTileOnTheWire() throws {
        let words = #"/review `src/a.ts` with `src/lib/`, then /zeros-ui and #1598."#
        let image = "Open this image with an image-reading tool before using it."
        let other = "Read this file with the appropriate tools; inspect the portions needed for the request."
        func block(_ name: String, _ type: String, _ path: String, _ instruction: String) -> String {
            #"{"type":"text","text":"Attached file: \"\#(name)\" (\#(type))\n"#
                + #"Path: \"/home/user/acme/app/.context/attachments/\#(path)\"\n\#(instruction)"}"#
        }
        func entry(_ name: String, _ type: String, _ kind: String, _ id: String, _ saved: String,
                   size: Int = 2_100_000) -> String {
            #""name":"\#(name)","mimeType":"\#(type)","kind":"\#(kind)","size":\#(size),"delivery":"reference","#
                + #""diskPath":".context/attachments/\#(id)/\#(saved)","attachmentId":"\#(id)""#
        }
        let photo = entry("IMG 0412.jpg", "image/jpeg", "image", "att-1", "IMG_0412.jpg", size: 4)
        let video = entry("clip.mov", "video/quicktime", "file", "att-2", "clip.mov")
        let frame = entry("clip-frame-1.jpg", "image/jpeg", "image", "att-3", "clip-frame-1.jpg")
        let timeline = entry("clip-timeline.txt", "text/plain", "file", "att-4", "clip-timeline.txt")
        let spec = entry(#"spec \"v2\".pdf"#, "application/pdf", "file", "att-5", "spec_v2_.pdf")
        let pasted = entry("Pasted text 14.31.22.txt", "text/plain", "text", "att-6", "Pasted_text_14.31.22.txt")
        let chat = entry("fix-login.concise.txt", "text/plain", "text", "att-7", "fix-login.concise.txt")
        let quoteName = "chat-selection-2026-12-26_19-48-02.txt"
        let quote = entry(quoteName, "text/plain", "text", "att-8", quoteName)
        let comment = entry("pr42-login.ts-L18.md", "text/plain", "text", "att-9", "pr42-login.ts-L18.md")
        let group = #""group":{"id":"group-1","name":"clip.mov frames"}"#
        let space = #"{"type":"text","text":" "}"#
        let literal = """
        {"chatId":"chat-1","userMessageId":"msg-1","agentId":"claude","startedAt":0,
         "prompt":[{"type":"text","text":"\(words)"},
          \(block("IMG 0412.jpg", "image/jpeg", "att-1/IMG_0412.jpg", image)),
          \(block("clip.mov", "video/quicktime", "att-2/clip.mov", other)),
          \(block("clip-frame-1.jpg", "image/jpeg", "att-3/clip-frame-1.jpg", image)),
          \(block("clip-timeline.txt", "text/plain", "att-4/clip-timeline.txt", other)),
          \(block(#"spec \\\"v2\\\".pdf"#, "application/pdf", "att-5/spec_v2_.pdf", other)),
          \(block("Pasted text 14.31.22.txt", "text/plain", "att-6/Pasted_text_14.31.22.txt", other)),
          \(block("fix-login.concise.txt", "text/plain", "att-7/fix-login.concise.txt", other)),
          \(block(quoteName, "text/plain", "att-8/\(quoteName)", other)),
          \(block("pr42-login.ts-L18.md", "text/plain", "att-9/pr42-login.ts-L18.md", other))],
         "bubble":{"retryText":"\(words)","displayText":"\(words)",
          "attachments":[{\(photo)},{\(video)},{\(frame)},{\(timeline)},{\(spec)},{\(pasted)},{\(chat)},{\(quote)},
                         {\(comment)}],
          "segments":[
           {"type":"attachment",\(photo)},\(space),
           {"type":"attachment",\(video)},\(space),
           {"type":"attachment",\(frame),\(group)},{"type":"attachment",\(timeline),\(group)},\(space),
           {"type":"attachment",\(spec)},\(space),
           {"type":"attachment",\(pasted)},\(space),
           {"type":"attachment",\(chat)},\(space),
           {"type":"attachment",\(quote)},\(space),
           {"type":"attachment",\(comment)},\(space),
           {"type":"text","text":"/review"},{"type":"text","text":" "},
           {"type":"mention","label":"a.ts","path":"src/a.ts","kind":"file"},{"type":"text","text":" with "},
           {"type":"mention","label":"lib/","path":"src/lib","kind":"folder"},{"type":"text","text":", then "},
           {"type":"text","text":"/zeros-ui"},{"type":"text","text":" and "},
           {"type":"text","text":"#1598"},{"type":"text","text":".\\n"}]}}
        """
        #expect(try json(request(Self.everyPill, Self.everyItem))
            == JSONDecoder().decode(CloudJSONValue.self, from: Data(literal.utf8)))
    }

    @Test func plainWordsAreSentAsBefore() throws {
        let message = ComposerMessage(ComposerText("  Plan the parity run\n"), items: [])
        #expect(message.bubble == nil)
        #expect(try json(request(ComposerText("  Plan the parity run\n"))) == json(CloudPromptRequest(
            chatId: "chat-1", userMessageId: "msg-1", agentId: .claude,
            prompt: PromptAttachment.prompt(text: "Plan the parity run", attachments: []), startedAt: 0,
            bubble: PromptAttachment.bubble(text: "Plan the parity run", attachments: []))))
    }

    @Test func pillsAloneHaveABubbleToo() throws {
        let text = ComposerText("Open \(Self.mark) ", pills: [ComposerPill(kind: .file, value: "README.md")])
        let request = request(text)
        #expect(try json(request) == JSONDecoder().decode(CloudJSONValue.self, from: Data("""
        {"chatId":"chat-1","userMessageId":"msg-1","agentId":"claude","startedAt":0,
         "prompt":[{"type":"text","text":"Open `README.md`"}],
         "bubble":{"retryText":"Open `README.md`","displayText":"Open `README.md`","attachments":[],
          "segments":[{"type":"text","text":"Open "},
                      {"type":"mention","label":"README.md","path":"README.md","kind":"file"},
                      {"type":"text","text":" "}]}}
        """.utf8)))
    }

    @Test func aMessageWithoutWordsHasNoEmptyTextBlock() throws {
        let message = ComposerMessage(ComposerText(" \n"), items: [Self.everyItem[0]])
        #expect(!message.isEmpty && message.text.isEmpty && message.prompt.count == 1)
        #expect(message.bubble?.displayText == "")
        #expect(ComposerMessage(ComposerText(" \n"), items: []).isEmpty)
    }

    @Test func onlyWhatIsInTheWorkspaceGoes() {
        var waiting = Self.everyItem[1], refused = Self.everyItem[3]
        waiting.state = .waiting
        refused.state = .notFound
        let message = ComposerMessage(ComposerText("Look"),
                                      items: [Self.everyItem[0], waiting, Self.everyItem[2], refused])
        #expect(message.attachments.map(\.id) == ["att-1", "att-3"])
        // The rest of its group stayed behind, so the frame stands for itself.
        guard case .attachment(_, nil)? = message.segments?[2] else {
            Issue.record("The frame kept its group"); return
        }
    }

    @Test func groupsHoldOnlyFilesRightAfterEachOther() {
        let other = CloudPromptSegmentGroupName(id: "group-2", name: "clip.mov frames")
        let unnamed = CloudPromptSegmentGroupName(id: "group-3", name: "")
        let groups = [Self.frames, Self.frames, other, other, nil, Self.frames, unnamed, unnamed]
        let items = groups.enumerated().map { Self.item("f\($0)", .photo, "\($0).jpg", "image/jpeg", group: $1) }
        let pieces = ComposerMessage(ComposerText(), items: items).segments?.map { segment -> String in
            switch segment {
            case .attachment(_, let group): group?.id ?? "alone"
            case .text(let words): words
            case .mention: "mention"
            }
        }
        #expect(pieces == ["group-1", "group-1", " ", "group-2", "group-2", " ", "alone", " ", "alone", " ",
                           "alone", " ", "alone", " "])
    }

    @Test func theWordsCountOnceMoreInPieces() throws {
        let pill = ComposerPill(kind: .file, value: "src/a.ts")
        // 2.5 MB go three times but not four.
        let long = String(repeating: "a", count: 2_500_000)
        #expect(PromptAttachment.fit([], text: long))
        #expect(ComposerMessage(ComposerText(long), items: []).fits)
        let segmented = ComposerText("\(long)\(Self.mark)", pills: [pill])
        #expect(!ComposerMessage(segmented, items: []).fits)
        #expect(throws: CloudPromptValidationError.tooLarge) { try CloudPendingSend(request(segmented)) }
        let shorter = ComposerText("\(long.prefix(2_000_000))\(Self.mark)", pills: [pill])
        #expect(ComposerMessage(shorter, items: Self.everyItem).fits)
        _ = try CloudPendingSend(request(shorter, Self.everyItem))
    }

    @Test func aHundredFilesOfAnySizeGoAndOneMoreDoesNot() throws {
        let files = (0..<101).map { Self.item("f\($0)", .video, "\($0).mov", "video/quicktime", size: 500_000_000) }
        #expect(ComposerMessage(ComposerText("Many"), items: Array(files.prefix(100))).fits)
        _ = try CloudPendingSend(request(ComposerText("Many"), Array(files.prefix(100))))
        #expect(!ComposerMessage(ComposerText("Many"), items: files).fits)
        #expect(throws: CloudPromptValidationError.tooLarge) {
            try CloudPendingSend(request(ComposerText("Many"), files))
        }
    }

    @Test func pillsPastTheServersLimitsGoAsWords() {
        let pills = (0..<400).map { ComposerPill(kind: .file, value: "src/\($0).ts") }
        let text = ComposerText(String(repeating: "\(Self.mark) ", count: 400), pills: pills)
        let files = (0..<100).map { Self.item("f\($0)", .photo, "\($0).jpg", "image/jpeg") }
        let message = ComposerMessage(text, items: files)
        #expect(message.segments?.count == 512)
        guard case .text(let rest)? = message.segments?.last else { Issue.record("No words at the end"); return }
        #expect(rest.hasSuffix("`src/399.ts` "))
        #expect(message.text == text.sent.dropLast())
        let deep = ComposerPill(kind: .file, value: String(repeating: "d/", count: 1024) + "a.ts")
        #expect(ComposerMessage(ComposerText(Self.mark, pills: [deep]), items: []).segments?.count == 1)
    }

    @Test func aQueuedMessageComesBackWithItsPillsAndTiles() throws {
        let back = ComposerMessage.recover(try saved(request(Self.everyPill, Self.everyItem)), skills: ["zeros-ui"])
        #expect(back.text == Self.everyPill)
        #expect(back.items == Self.everyItem)
        #expect(back.inline.isEmpty)
        // Sent again, it is the same message.
        #expect(try json(request(back.text, back.items)) == json(request(Self.everyPill, Self.everyItem)))
    }

    @Test(arguments: ["", " and words", "/tmp is full", "#1 thing", "\(mark)", "\(mark) \(mark)", " \n\(mark)\n"])
    func wordsNextToTilesKeepTheirShape(_ string: String) throws {
        let pills = [ComposerPill(kind: .file, value: "a b/c.ts"), ComposerPill(kind: .pullRequest, value: "7")]
        let text = ComposerText(string, pills: pills)
        let items = [Self.everyItem[0], Self.everyItem[5]]
        let back = ComposerMessage.recover(try saved(request(text, items)))
        #expect(back.text == text)
        #expect(back.items == items)
    }

    @Test func plainWordsComeBackAsWords() throws {
        for words in ["/review", "#16", "Fix `src/a.ts`"] {
            #expect(ComposerMessage.recover(try saved(request(ComposerText(words)))).text == ComposerText(words))
        }
    }

    @Test func aSkillIsACommandUntilTheChatKnowsIt() throws {
        let text = ComposerText("\(Self.mark) ", pills: [ComposerPill(kind: .skill, value: "zeros-ui")])
        let request = try saved(request(text))
        #expect(ComposerMessage.recover(request).text.pills == [ComposerPill(kind: .command, value: "zeros-ui")])
        #expect(ComposerMessage.recover(request, skills: ["zeros-ui"]).text == text)
    }

    @Test func aMessageFromAnEarlierVersionKeepsItsPhotos() throws {
        let photo = Self.inlinePhoto
        let old = CloudPromptRequest(chatId: "chat-1", userMessageId: "msg-1", agentId: .claude,
                                     prompt: PromptAttachment.prompt(text: "Look", attachments: [photo]), startedAt: 0,
                                     bubble: PromptAttachment.bubble(text: "Look", attachments: [photo]))
        let back = ComposerMessage.recover(try saved(old))
        #expect(back.text == ComposerText("Look") && back.items.isEmpty)
        #expect(back.inline.map(\.content) == [photo.content])
    }

    @Test func aReferenceGoesBesideAnInlinePhotoAndComesBack() throws {
        let photo = Self.inlinePhoto
        let file = PromptAttachment(id: "att-1", name: "a \"b\".pdf", content: .reference(
            path: ".context/attachments/att-1/a_b_.pdf", absolutePath: "/w/.context/attachments/att-1/a_b_.pdf",
            mimeType: "application/pdf", size: 400_000_000, kind: .file))
        #expect(file.kind == .file && file.mimeType == "application/pdf" && file.size == 400_000_000)
        #expect(PromptAttachment.fitting([file, photo], text: "Look") == [true, true])
        let sent = CloudPromptRequest(chatId: "chat-1", userMessageId: "msg-1", agentId: .claude,
                                      prompt: PromptAttachment.prompt(text: "", attachments: [photo, file]),
                                      startedAt: 0,
                                      bubble: PromptAttachment.bubble(text: "", attachments: [photo, file]))
        let back = PromptAttachment.recover(try saved(sent))
        #expect(back.text.isEmpty)
        #expect(back.attachments.map(\.content) == [photo.content, file.content])
        #expect(back.attachments.last?.id == "att-1")

        // What it says it adds is at least what it adds, and not much more.
        func size(_ attachments: [PromptAttachment]) throws -> Int {
            try CloudPendingSend(CloudPromptRequest(
                chatId: "chat-1", userMessageId: "msg-1", agentId: .claude,
                prompt: PromptAttachment.prompt(text: "", attachments: attachments), startedAt: 0,
                bubble: PromptAttachment.bubble(text: "", attachments: attachments))).body.count
        }
        let added = try size([photo, file]) - size([photo])
        #expect((added...added + 200).contains(file.requestBytes))
    }

    @Test func nothingIsSentThatTheServerDoesNotKnow() throws {
        let attachment: Set = ["name", "mimeType", "kind", "delivery", "size", "thumbnailUri", "diskPath",
                               "attachmentId"]
        let known: [String: Set<String>] = [
            "": ["chatId", "userMessageId", "agentId", "model", "effort", "mode", "permissionMode", "planReview",
                 "prompt", "startedAt", "bubble"],
            "prompt": ["type", "text"], "bubble": ["retryText", "displayText", "autoAction", "attachments", "segments"],
            "attachments": attachment, "text": ["type", "text"], "mention": ["type", "label", "path", "kind"],
            "attachment": attachment.union(["type", "group"]), "group": ["id", "name"],
        ]
        func check(_ value: CloudJSONValue, _ place: String) {
            switch value {
            case .null: Issue.record("null in \(place)")
            case .array(let items): items.forEach { check($0, place) }
            case .object(let fields):
                var place = place
                if place == "segments", case .string(let type)? = fields["type"] { place = type }
                #expect(Set(fields.keys).isSubset(of: known[place] ?? []), "\(place)")
                for (key, value) in fields { check(value, key) }
            default: break
            }
        }
        for request in [request(ComposerText("Plain")), request(Self.everyPill),
                        request(ComposerText(), Self.everyItem), request(Self.everyPill, Self.everyItem)] {
            check(try json(request), "")
        }
    }
}
