import Foundation
import Testing
@testable import Zeros

struct SessionCodeColorsTests {
    /// The code's coloured parts, in order, as `role: text`.
    private func parts(_ code: String, _ language: String?) -> [String] {
        let bytes = Array(code.utf8)
        return SessionCodeColors.pieces(bytes, language: language).map {
            "\($0.role): " + String(decoding: bytes[$0.range], as: UTF8.self)
        }
    }

    @Test func swiftIsColouredAsInTheFrames() {
        let code = """
            /// The mark at the start of a row.
            struct ActivityLead: View {
              @ScaledMetric var glyph = 14
              switch state {
                case .working:
                  PuzzleGlyph(working: true, style: .stream)
                default: row
                  .padding()
              }
            }
            \u{23}Preview { ActivityLead(for: "é") }
            """
        #expect(parts(code, "swift") == [
            "comment: /// The mark at the start of a row.", "keyword: struct", "type: ActivityLead", "keyword: var",
            "keyword: switch", "keyword: case", "keyword: true", "type: stream", "keyword: default", "keyword: \u{23}Preview",
            "string: \"é\"",
        ])
    }

    @Test func commandsShowTheirProgramAndOptions() {
        #expect(parts("pnpm test:ios --only LaunchTests", "bash") == ["program: pnpm", "option: --only"])
        #expect(parts("$ cd apps && CI=1 make -j4 | tee \"a b\" # done", "sh") == [
            "option: $", "program: cd", "program: make", "option: -j4", "program: tee", "string: \"a b\"", "comment: # done",
        ])
        #expect(parts("pnpm build \\\n  --watch", "shell") == ["program: pnpm", "option: --watch"])
    }

    @Test func wordsThatAreAlsoNamesStayPlain() {
        #expect(parts("type Row = { type: string }", "ts") == ["keyword: type", "type: Row"])
        #expect(parts("row.type = row.in", "ts").isEmpty)
        #expect(parts("import { a } from 'b'", "tsx") == ["keyword: import", "keyword: from", "string: 'b'"])
    }

    @Test func otherLanguages() {
        #expect(parts("{\"a\": \"b\", \"c\": true}", "json") == ["type: \"a\"", "string: \"b\"", "type: \"c\"", "keyword: true"])
        #expect(parts("def f(): # hi\n  '''a\nb'''", "python") == ["keyword: def", "comment: # hi", "string: '''a\nb'''"])
        #expect(parts("fn f<'a>(x: &'a str) {}", "rust") == ["keyword: fn"])
        #expect(parts("SELECT a FROM b -- c", "sql") == ["keyword: SELECT", "keyword: FROM", "comment: -- c"])
        #expect(parts("<a href=\"b\">if</a><!-- c -->", "html") == [
            "keyword: a", "type: href", "string: \"b\"", "keyword: a", "comment: <!-- c -->",
        ])
        #expect(parts(".row { color: red; }\n@media print {}", "css") == ["type: .row ", "keyword: @media"])
        #expect(parts("on: true # x\nname: \"a: b\"\n- run: pnpm test", "yml") == [
            "type: on", "keyword: true", "comment: # x", "type: name", "string: \"a: b\"", "type: run",
        ])
        #expect(parts("@@ -1 +1 @@\n-a\n+b\n c", "diff") == ["keyword: @@ -1 +1 @@", "removed: -a", "added: +b"])
        #expect(parts("# A\nuse `b`", "md") == ["keyword: # A", "type: `b`"])
    }

    @Test(arguments: ["swift", "ts", "json", "python", "go", "rust", "kotlin", "java", "sql", "bash", "html", "css", "yaml", "diff", "md", "odd"])
    func brokenCodeKeepsEveryLetter(_ language: String) {
        for code in ["", "\"", "\\", "'\\", "/*", "<", "<!", "</", "a:", "- ", "\"\"\"a\\", "é\n\n", "$(", "```\n`", "#", "@", ".", "case .", "{;}\u{0}"] {
            #expect(String(SessionCodeColors.color(code, language: language).characters) == code)
        }
    }

    @Test func veryLongCodeStaysPlain() {
        let code = String(repeating: "let a = 1\n", count: 30_000)
        #expect(SessionCodeColors.pieces(Array(code.utf8), language: "swift").isEmpty)
        #expect(SessionCodeColors.pieces(Array(code.utf8.prefix(100_000)), language: "swift").count == 10_000)
    }
}
