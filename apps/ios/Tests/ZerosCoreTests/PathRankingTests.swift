import Foundation
import Testing
@testable import ZerosCore

/// `composer-paths.json` was written by the Mac's own code (workspace-paths.ts, mentions.ts, name-match.ts) run over
/// the same paths and words.
struct PathRankingTests {
    private struct Vectors: Decodable {
        struct Row: Decodable {
            let path: String, kind: String, label: String, folder: String?, token: String, score: Int, matches: [Int]
        }
        struct Query: Decodable { let query: String, rows: [Row], files: [String] }
        struct Paths: Decodable { let files: [String], entries: [[String]], limit: Int, queries: [Query] }
        struct Name: Decodable { let query: String, name: String, tier: Int?, strict: Int?, matches: [Int]? }
        struct Order: Decodable { let words: [String], sorted: [String] }
        let sets: [Paths], tiers: [Name], order: Order
    }

    private func vectors() throws -> Vectors {
        let url = try #require(Bundle.module.url(forResource: "composer-paths", withExtension: "json",
                                                 subdirectory: "Fixtures"))
        return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
    }

    @Test func everyQueryListsWhatTheMacLists() throws {
        for set in try vectors().sets {
            let entries = PathRanking.entries(files: set.files)
            #expect(entries.map(\.path) == set.entries.map { $0[0] })
            #expect(entries.map { $0.kind == .folder ? "folder" : "file" } == set.entries.map { $0[1] })
            for expected in set.queries {
                let rows = PathRanking.mentions(entries, query: expected.query, limit: set.limit)
                #expect(rows.map(\.id) == expected.rows.map { $0.kind + ":" + $0.path }, "\(expected.query)")
                let query = PathRanking.normalized(expected.query)
                for (row, mac) in zip(rows, expected.rows) {
                    #expect(PathRanking.score(query, row.entry) == mac.score, "\(expected.query) in \(mac.path)")
                    #expect(row.matches == mac.matches, "\(expected.query) in \(mac.path)")
                    #expect(row.folder == mac.folder && row.pill.label == mac.label && row.pill.sent == mac.token)
                }
                let files = PathRanking.files(set.files, query: expected.query, limit: set.limit)
                #expect(files == expected.files, "\(expected.query)")
            }
        }
    }

    @Test func aNameFitsInTheMacsSteps() throws {
        for name in try vectors().tiers {
            let tier = PathRanking.tier(name.query, name: name.name)
            #expect(tier?.rawValue == name.tier, "\(name.query) in \(name.name)")
            #expect(PathRanking.tier(name.query, name: name.name, fuzzy: false)?.rawValue == name.strict)
            #expect(PathRanking.matches(name.query, name: name.name) == name.matches, "\(name.query) in \(name.name)")
        }
    }

    @Test func wordsSortAsTheMacSortsThem() throws {
        let order = try vectors().order
        #expect(Set(order.words).sorted { $0.precedes($1) } == order.sorted)
    }

    @Test func aFoldersNameAloneFindsItFirst() {
        let entries = PathRanking.entries(files: ["src/features/agent/agent-chat.tsx", "src/features/agent/mentions.ts",
                                                  "src/engine/agents/registry.ts", "docs/how-auth-works.md",
                                                  "README.md"])
        func rows(_ query: String) -> [String] { PathRanking.mentions(entries, query: query).map(\.pill.copied) }
        #expect(rows("./docs/") == ["docs/", "docs/how-auth-works.md"])
        #expect(rows("agent") == ["src/features/agent/", "src/engine/agents/", "src/features/agent/agent-chat.tsx",
                                  "src/engine/agents/registry.ts", "src/features/agent/mentions.ts"])
        #expect(rows("zzz").isEmpty)
        #expect(rows("").first == "README.md" && rows("").count == PathRanking.rows)
    }

    @Test func aPackagesFilesComeAfterYourOwn() {
        let files = ["node_modules/x/client.ts", "src/deep/client.ts", "src/client.ts", "client.ts", "lib.ts"]
        #expect(PathRanking.files(files, query: "c", limit: 3) == ["client.ts", "src/client.ts", "src/deep/client.ts"])
        #expect(PathRanking.files(files, query: "client", limit: 9).last == "node_modules/x/client.ts")
        // One letter must be there as typed; two may be scattered.
        #expect(PathRanking.files(["alpha"], query: "z", limit: 3).isEmpty)
        #expect(PathRanking.files(["abc"], query: "ac", limit: 3) == ["abc"])
    }

    @Test func theMarkedLettersExplainTheOrder() {
        func matches(_ query: String, _ path: String, _ kind: WorkspacePath.Kind = .file) -> [Int]? {
            PathRanking.matches(query, WorkspacePath(path, kind: kind))
        }
        #expect(matches("button", "src/button.tsx") == Array(4...9))
        #expect(matches("src/bu", "src/button.tsx") == Array(0...5))
        #expect(matches("bttn", "src/button.tsx") == [4, 6, 7, 9])
        #expect(matches("sbt", "src/button.tsx") == [0, 4, 6])
        #expect(matches("test", "src/latest-test.ts") == Array(11...14))
        #expect(matches("comp/", "src/comp", .folder) == Array(4...7))
        #expect(matches("", "src/a.ts") == [] && matches("zzz", "src/a.ts") == nil && matches("i", "İ/i.ts") == [])

        let row = PathMention(entry: WorkspacePath("src/button.tsx"), matches: [0, 4, 6])
        #expect(row.folderMatches == [0] && row.nameMatches == [0, 2])
        #expect(PathMention(entry: WorkspacePath("a.ts"), matches: [0]).nameMatches == [0])
    }

    @Test func aMarkAsksForAListOnlyAtTheStartOfAWord() {
        func typed(_ mark: Character, _ text: String) -> String? {
            PathRanking.typed(after: mark, in: text, caret: text.utf16.count).map { "\($0.start) \($0.query)" }
        }
        #expect(typed("@", "look at @src/features") == "8 src/features")
        #expect(typed("@", "🐈 @") == "3 ")
        #expect(typed("@", "ping me@example") == nil && typed("@", "@a b") == nil && typed("@", "@a@b") == nil)
        #expect(typed("#", "see #12") == "4 12")
        #expect(PathRanking.typed(after: "@", in: "@src and more", caret: 3)?.query == "sr")
    }
}
