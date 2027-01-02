import Foundation
import SwiftUI
import Testing
@testable import Zeros

/// The blocks of a text in short words, so that a test reads like the page: `h2 Title`, `p words`, `• item`.
private func outline(_ blocks: [SessionBlock], _ indent: String = "") -> [String] {
    blocks.flatMap { block -> [String] in
        switch block {
        case .text(let text): return [indent + "p " + words(text)]
        case .heading(let level, let text): return [indent + "h\(level) " + words(text)]
        case .code(let code, let language): return [indent + "code \(language ?? "-") " + code.replacingOccurrences(of: "\n", with: "⏎")]
        case .divider: return [indent + "divider"]
        case .quote(let inner): return [indent + "quote"] + outline(inner, indent + "  ")
        case .table(let rows): return rows.map { indent + "row " + $0.map(words).joined(separator: " | ") }
        case .picture(let picture): return [indent + "picture \(picture.name) \(picture.source)"]
        case .chart(let chart): return [indent + "chart " + chart.title]
        case .page(let page): return [indent + "page " + page.title]
        case .list(let items):
            return items.flatMap { item -> [String] in
                let box = item.checked.map { $0 ? "☑" : "☐" } ?? ""
                return [indent + String(repeating: ">", count: item.depth) + item.marker + box] + outline(item.blocks, indent + "  ")
            }
        }
    }
}

private func words(_ text: AttributedString) -> String { String(text.characters).replacingOccurrences(of: "\n", with: "⏎") }

private func outline(_ source: String) -> [String] { outline(SessionBlock.parse(source) { AttributedString($0) }) }

struct SessionBlockTests {
    @Test func headingsAndParagraphs() {
        #expect(outline("# One\n## Two ##\ntext\nmore\n\nend\\\nof it\n#no\n\nBig\n===\n\n***\n###") == [
            "h1 One", "h2 Two", "p text⏎more", "p end⏎of it⏎#no", "h1 Big", "divider", "h3 ",
        ])
    }

    @Test func aLineUnderWordsIsAHeadingOnlyWhenItIsLong() {
        #expect(outline("Title\n---") == ["h2 Title"])
        #expect(outline("Steps:\n-") == ["p Steps:⏎-"])
    }

    @Test func listsWithNumbersAndBullets() {
        #expect(outline("Steps:\n1. a\n2. b\n   more\n\n5. c\n- d\n* e") == [
            "p Steps:", "1.", "  p a", "2.", "  p b⏎more", "3.", "  p c", "•", "  p d", "•", "  p e",
        ])
        #expect(outline("7) a\n8) b") == ["7.", "  p a", "8.", "  p b"])
        #expect(outline("In\n2025. was") == ["p In⏎2025. was"])
    }

    @Test func listsInListsStandFurtherIn() {
        #expect(outline("- a\n  - b\n    1. c\n  end\n- d\n\n  second\n\n      code") == [
            "•", "  p a", ">•", "  p b", ">>1.", "  p c⏎end", "•", "  p d", "  p second", "  code - code",
        ])
        #expect(outline("- a\n  - b\n\n  words after") == ["•", "  p a", ">•", "  p b", "", "  p words after"])
    }

    @Test func tasksHaveBoxes() {
        #expect(outline("- [x] a\n- [ ] b\n- [X] c\n- [] d\n1. [ ] e") == [
            "☑", "  p a", "☐", "  p b", "☑", "  p c", "•", "  p [] d", "☐", "  p e",
        ])
    }

    @Test func quotes() {
        #expect(outline("> a\n> - b\n>\n> ```swift\n> c\n> ```\nout\n> [!NOTE]\n> d\nlazy") == [
            "quote", "  p a", "  •", "    p b", "  code swift c", "p out", "quote", "  p **Note**", "  p d⏎lazy",
        ])
        #expect(outline("> ```\n> a\nb") == ["quote", "  code - a", "p b"])
    }

    @Test func codeKeepsItsSpacesAndTabs() {
        #expect(outline("```go title=\"a\"\nif a {\n\tb\n\n}\n```\nafter") == ["code go if a {⏎\tb⏎⏎}", "p after"])
        #expect(outline("- a\n  ~~~~\n    b\n  ~~~\n  ~~~~") == ["•", "  p a", "  code -   b⏎~~~"])
        #expect(outline("```a`b```") == ["p ```a`b```"])
    }

    @Test func anOpenFenceIsCodeAlready() {
        #expect(outline("Run:\n```bash\npnpm test\n") == ["p Run:", "code bash pnpm test"])
        #expect(outline("```bash\npnpm test\n``") == ["code bash pnpm test"])
        #expect(outline("```") == ["code - "])
    }

    @Test func tables() {
        #expect(outline("Sizes:\n| A | B |\n|:--|--:|\n| 1 | a \\| b |\n| 2 |\n| 3 | 4 | 5 |\n\nend") == [
            "p Sizes:", "row A | B", "row 1 | a | b", "row 2 | ", "row 3 | 4", "p end",
        ])
        #expect(outline("A | B\n--- | ---\n1 | 2") == ["row A | B", "row 1 | 2"])
        #expect(outline("| A | B |\n| - |") == ["p | A | B |⏎| - |"])
        #expect(outline("a | b\nc") == ["p a | b⏎c"])
    }

    @Test func picturesStandBetweenTheWords() {
        #expect(outline("Before ![Home](shots/home.png) after\n![a](https://example.invalid/b(1).jpg \"t\")") == [
            "p Before", "picture Home path(\"shots/home.png\")", "p after", "picture a web(https://example.invalid/b(1).jpg)",
        ])
        #expect(outline("[![b](https://example.invalid/b.svg)](https://example.invalid)") == [
            "picture b web(https://example.invalid/b.svg)",
        ])
        #expect(outline("`![a](b.png)` and ![no](../b.png)") == ["p `![a](b.png)` and no"])
        let ids = SessionBlock.parse("![a](b.png)\n\n![a](b.png)") { AttributedString($0) }.compactMap { block in
            if case .picture(let picture) = block { picture.id } else { nil }
        }
        #expect(Set(ids).count == 2)
    }

    @Test func addressesApartFromTheTextAreFilledIn() {
        #expect(outline("See [the docs][1], [Two] and [none].\n\n[1]: https://example.invalid/a\n[two]: https://example.invalid/b") == [
            "p See [the docs](https://example.invalid/a), [Two](https://example.invalid/b) and [none].",
        ])
    }

    @Test func everyBeginningOfATextCanBeRead() {
        let source = """
            # A\r\n\n1. one\n   - [x] two\n\n> q\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```swift\nlet a = "`"\n```\n![p](a.png) **b** [l](c.swift:3)\n***
            """
        for end in source.indices {
            let blocks = SessionBlock.parse(String(source[..<end])) { AttributedString($0) }
            _ = SessionWritingEnd.tidied(blocks)
        }
        #expect(outline(source).count == 13)
    }

    @Test func deepAndLongTextsAreRead() {
        let deep = String(repeating: "> ", count: 400) + "a"
        #expect(!outline(deep).isEmpty)
        #expect(outline(String(repeating: "- a\n", count: 5_000)).count == 10_000)
    }
}

struct SessionFileReferenceTests {
    @Test(arguments: [
        ("ActivityLead.swift", "ActivityLead.swift", nil), ("App/Design/Row.swift:58", "App/Design/Row.swift", 58),
        ("./a/b.ts:3:9", "a/b.ts", 3), ("/workspace/a.md", "/workspace/a.md", nil), ("file:///tmp/a%20b.png", "/tmp/a b.png", nil),
        ("~/notes.txt", "~/notes.txt", nil), ("Größe (1).json", "Größe (1).json", nil), ("a.ts:0", "a.ts", nil),
    ] as [(String, String, Int?)])
    func codeThatIsAFile(_ raw: String, _ path: String, _ line: Int?) {
        let file = SessionFileReference(raw, isLink: false)
        #expect(file?.path == path)
        #expect(file?.line == line)
    }

    @Test(arguments: ["ready", "mcp_auth", "../a.ts", "a/../b.ts", "@scope/pkg", ".env", "a.b.d", "git status", "x == y.ts", "//a.ts",
                      "https://example.invalid/a.ts", "a.ts#L3", "", "a:b.ts", "file://a.ts", "a//b.ts"])
    func codeThatIsNot(_ raw: String) { #expect(SessionFileReference(raw, isLink: false) == nil) }

    @Test func aLinkMayNameAFileWithoutAnEnding() {
        #expect(SessionFileReference("apps/ios/Makefile:4", isLink: true)?.path == "apps/ios/Makefile")
        #expect(SessionFileReference("mailto:a@example.invalid", isLink: true) == nil)
        #expect(SessionFileReference("#top", isLink: true) == nil)
    }

    @Test func aFileComesBackFromItsAddress() {
        for raw in ["a b/ü+&=.swift:7", "/x/y.ts", "~/a.md"] {
            let file = SessionFileReference(raw, isLink: true)
            #expect(file != nil && file?.url.flatMap(SessionFileReference.init(url:)) == file)
        }
        #expect(URL(string: "https://example.invalid?path=a.ts").flatMap(SessionFileReference.init(url:)) == nil)
    }
}

struct SessionInlineTests {
    private func text(_ words: String, _ intent: InlinePresentationIntent? = nil, link: String? = nil) -> AttributedString {
        var text = AttributedString(words)
        text.inlinePresentationIntent = intent
        text.link = link.flatMap(URL.init(string:))
        return text
    }

    private func links(_ text: AttributedString) -> [String] {
        text.runs.compactMap { run in run.link.map { String(text[run.range].characters) + " → " + $0.absoluteString } }
    }

    @Test func filesBecomeChipsAndOnlyTheWebStaysALink() {
        let whole = text("Row.swift:3", .code) + text(" ") + text("ready", .code) + text("source", link: "App/Row.swift")
            + text("site", link: "https://example.invalid/a") + text("call", link: "tel:+1") + text("up", link: "#top")
        #expect(links(SessionInline.finished(whole)) == [
            "Row.swift:3 → zeros-file:open?path=Row.swift&line=3", "source → zeros-file:open?path=App/Row.swift",
            "site → https://example.invalid/a",
        ])
    }

    @Test func bareAddressesAreLinks() {
        #expect(links(SessionInline.finished(text("See https://example.invalid/a_(b). Or (http://localhost:3000/x), https:// no"))) == [
            "https://example.invalid/a_(b) → https://example.invalid/a_(b)", "http://localhost:3000/x → http://localhost:3000/x",
        ])
    }

    @Test func tagsGoAndGenericsStay() {
        let whole = text("a") + text("<br/>", .inlineHTML) + text("<kbd>", .inlineHTML) + text("K") + text("</kbd>", .inlineHTML)
            + text("<!-- x -->", .inlineHTML) + text("Array") + text("<Row>", .inlineHTML)
        #expect(String(SessionInline.finished(whole).characters) == "a\nKArray<Row>")
    }

    static let hasParser = (try? AttributedString(markdown: "**a**"))?.characters.isEmpty == false

    @Test(.enabled(if: hasParser)) func needsApplesParserInlineMarks() {
        let text = SessionInline.read("**a** _b_ ~~c~~ `d.swift` [e](https://example.invalid)\n[f](App/Row.swift:3) 2 * 3")
        #expect(String(text.characters) == "a b c d.swift e\nf 2 * 3")
        #expect(links(text) == ["d.swift → zeros-file:open?path=d.swift", "e → https://example.invalid",
                                "f → zeros-file:open?path=App/Row.swift&line=3"])
        #expect(text.runs.first?.inlinePresentationIntent == .stronglyEmphasized)
    }

    @Test(.enabled(if: hasParser)) func needsApplesParserHalfWrittenMarks() {
        for (source, words) in [("a **bo", "a bo"), ("a **bold*", "a bold"), ("**a** `b", "a b"), ("a [b](htt", "a b"), ("_a_ ~~b", "a b")] {
            let end = SessionWritingEnd.tidied([.text(SessionInline.read(source))])
            #expect(end == [.text(end.compactMap { if case .text(let text) = $0 { text } else { nil } }.first ?? "")])
            guard case .text(let text) = end.first else { Issue.record("no text"); continue }
            #expect(String(text.characters) == words)
        }
    }
}

struct SessionWritingEndTests {
    private func tidied(_ source: String) -> [String] {
        outline(SessionWritingEnd.tidied(SessionBlock.parse(source) { AttributedString($0) }))
    }

    @Test(arguments: [
        ("One **bold wo", "p One bold wo"), ("One **", "p One "), ("One *it", "p One it"), ("a ~~b", "p a b"), ("run `pnpm te", "p run pnpm te"),
        ("run ``", "p run "), ("see [the doc", "p see the doc"), ("see [the doc]", "p see the doc"), ("see [the doc](https://exa", "p see the doc"),
        ("shot ![Home](pa", "p shot "), ("shot ![", "p shot "), ("snake_case and 2 * 3", "p snake_case and 2 * 3"),
        ("an array[0] and (b", "p an array[0] and (b"), ("Text:\n-", "p Text:"), ("Text:\n1.", "p Text:"), ("Text:\n| A | B |\n|--", "p Text:"),
        ("Text\n##", "h2 "), ("- a **b", "•|  p a b"), ("- a\n- [x", "•|  p a|•"), ("> a `b", "quote|  p a b"), ("## A **b", "h2 A b"),
        ("|A|B|\n|-|-|\n|1|`2", "row A | B|row 1 | 2"),
    ])
    func marksWithoutTheirPartnersAreLeftOut(_ source: String, _ expected: String) {
        #expect(tidied(source).suffix(expected.split(separator: "|", omittingEmptySubsequences: false).count > 1 ? 9 : 1).joined(separator: "|") == expected)
    }

    @Test func aLoneMarkIsNothingYet() {
        for source in ["*", "**", "#", "1.", "|", "[", "`"] { #expect(tidied(source) == [] || tidied(source) == ["p "] || tidied(source) == ["•"] || tidied(source) == ["h1 "] || tidied(source) == ["1."]) }
    }

    @Test func openMarksAlreadyLookAsTheyWill() {
        let text = SessionWritingEnd.tidied(AttributedString("a **b"))
        #expect(text.runs.map(\.inlinePresentationIntent) == [nil, .stronglyEmphasized])
        // `**b*`, as the parser reads it: a star and italic words.
        var half = AttributedString("b")
        half.inlinePresentationIntent = .emphasized
        #expect(SessionWritingEnd.tidied(AttributedString("a *") + half).runs.map(\.inlinePresentationIntent) == [nil, .stronglyEmphasized])
    }
}

struct SessionTableTests {
    @Test func widthsOfColumns() {
        #expect(SessionTableLayout.fitted([100, 50], to: nil) == [100, 50])
        #expect(SessionTableLayout.fitted([100, 50], to: 200) == [125, 75])
        #expect(SessionTableLayout.fitted([50, 400], to: 300) == [50, 250])
        #expect(SessionTableLayout.fitted([200, 220], to: 350) == [140, 210])
        #expect(SessionTableLayout.fitted([400, 50], to: 300) == [250, 50])
        #expect(SessionTableLayout.fitted([200, 200, 200], to: 350) == [200, 200, 200])
        #expect(SessionTableLayout.fitted([400], to: 300) == [300])
        #expect(SessionTableLayout.fitted([], to: 300) == [])
    }

    @Test func aSharedTableHasTabsBetweenItsColumns() {
        #expect(SessionTableText.tabbed([["A", "B"], ["one\ntwo", "3\t4"]]) == "A\tB\none two\t3 4")
    }
}

struct SessionWritingFadeTests {
    @Test func theNewestWordsAreFainter() {
        func opacity(_ place: Double, faint: Double = 1) -> Double { SessionWritingRenderer.opacity(at: place, shown: 100, faint: faint) }
        #expect(opacity(101) == 0)
        #expect(abs(opacity(96) - 0.34) < 0.001)
        #expect(opacity(85) > 0.5 && opacity(85) < 0.8)
        #expect(opacity(78) == 1)
        #expect(opacity(101, faint: 0) == 1 && opacity(96, faint: 0) == 1)
    }
}

struct SessionTextSampleTests {
    @Test func samplesHaveTheFramesParts() throws {
        for (name, parts) in [("text-15", 7), ("code-16", 5), ("table-17", 2), ("writing-31", 3), ("largest-14", 2)] {
            let sample = try #require(SessionSample.text(name))
            let payload = try #require(sample.messages.last?.payload)
            let row = SessionRow(id: "a", kind: "text", payload: payload, createdAt: nil)
            guard case .string(let text) = row.fields["text"] else { Issue.record("no text"); continue }
            #expect(SessionBlock.parse(text) { AttributedString($0) }.count == parts, "\(name)")
        }
    }
}

struct SessionChipTests {
    /// A name longer than its line goes on in the next one, and its mark stands before its first letters. The mark is all
    /// that has a colour here.
    @Test(arguments: ["Row.swift", "ALongNameThatHasNoPlaceToBreakAtAndGoesOn.swift"])
    @MainActor func aFilesMarkStandsBeforeItsName(_ name: String) throws {
        var words = AttributedString(name)
        words.link = try #require(SessionFileReference(name, isLink: false)).url
        let renderer = ImageRenderer(content: SessionText(words).frame(width: 200, alignment: .leading)
            .background(ZerosColor.canvas).environment(\.colorScheme, .dark))
        let image = try #require(renderer.cgImage)
        let bytes = try #require(CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8,
                                           bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                           bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        bytes.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        let pixels = try #require(bytes.data).assumingMemoryBound(to: UInt8.self)
        let coloured = (0..<image.width * image.height).filter { abs(Int(pixels[$0 * 4]) - Int(pixels[$0 * 4 + 2])) > 60 }
        #expect(coloured.count > 8, "The mark is missing")
        #expect(coloured.allSatisfy { $0 % image.width < 20 && $0 / image.width < 26 }, "The mark stands somewhere else")
    }
}
