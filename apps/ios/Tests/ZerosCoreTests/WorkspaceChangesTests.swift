import Foundation
import Testing
@testable import ZerosCore

struct WorkspaceChangesTests {
    private func file(_ path: String, _ kind: ChangedFile.Kind = .modified, _ added: Int? = 1, _ removed: Int? = 0) -> ChangedFile {
        ChangedFile(repositoryPath: path, kind: kind, additions: added, deletions: removed)
    }

    @Test func foldersStandBeforeTheFilesBesideThem() {
        let changes = WorkspaceChanges(["README.md", "apps/ios/Tests/a.json", "apps/ios/App/WorkspaceRow.swift", "apps/ios/App/Design/Row10.swift",
                                        "apps/ios/App/Design/Row2.swift", "apps/ios/App/RowLoader.swift", "apps/ios/App/RowLoader.swift"].map { file($0) })
        #expect(changes.folders.map(\.path) == ["apps/ios/App/Design", "apps/ios/App", "apps/ios/Tests", ""])
        #expect(changes.files.map(\.name) == ["Row2.swift", "Row10.swift", "RowLoader.swift", "WorkspaceRow.swift", "a.json", "README.md"])
    }

    @Test func totalsCountOnlyWhatWasCounted() {
        let changes = WorkspaceChanges([file("a", .modified, 6, 2), file("b", .added, nil, nil), file("c", .deleted, 0, 88)])
        #expect(changes.additions == 6 && changes.deletions == 90)
    }

    @Test func aFileIsFoundByTheFullPathOfAnAgent() {
        let changes = WorkspaceChanges([file("README.md"), file("docs/README.md"), file("App/Row.swift")])
        #expect(changes.file(at: "App/Row.swift")?.path == "App/Row.swift")
        #expect(changes.file(at: "/workspace/zeros/App/Row.swift")?.path == "App/Row.swift")
        #expect(changes.file(at: "/workspace/zeros/docs/README.md")?.path == "docs/README.md")
        #expect(changes.file(at: "/workspace/zeros/App/Other.swift") == nil)
        #expect(changes.file(at: "Row.swift") == nil)
        let several = WorkspaceChanges([ChangedFile(repositoryPath: "App/Row.swift", kind: .modified, repository: "example/api", prefix: "api")])
        #expect(several.file(at: "/workspace/api/App/Row.swift")?.path == "api/App/Row.swift")
    }

    @Test func theListOfOneRepository() throws {
        let diff: CloudJSONValue = ["hunks": [], "summary": true, "files": [
            ["path": "a.swift", "status": "modified", "additions": 6, "deletions": 2, "binary": false],
            ["path": "b.swift", "status": "added", "additions": 31, "deletions": 0],
            ["path": "c.swift", "status": "deleted", "additions": 0, "deletions": 88],
            ["path": "new/d.swift", "oldPath": "old/c.swift", "status": "renamed", "additions": 1, "deletions": 1],
            ["path": "e.swift", "status": "conflicted"],
            ["path": "f.png", "status": "copied", "binary": true],
        ]]
        let files = try WorkspaceChangeAnswers.files(diff: diff, status: ["untracked": ["notes.txt"], "staged": []])
        #expect(files.map(\.kind) == [.modified, .added, .deleted, .renamed, .conflicted, .modified, .added])
        #expect(files[3].oldPath == "old/c.swift" && files[3].name == "d.swift" && files[3].folder == "new")
        #expect(files[5].binary && !files[5].untracked)
        #expect(files[6].untracked && files[6].additions == nil)
        #expect(files.allSatisfy { $0.repository == nil && $0.path == $0.repositoryPath })
    }

    @Test func nothingChanged() throws {
        #expect(try WorkspaceChangeAnswers.files(diff: ["hunks": []], status: nil).isEmpty)
        #expect(WorkspaceChanges([]).folders.isEmpty)
    }

    @Test func severalRepositoriesStandInTheirFolders() throws {
        let diff: CloudJSONValue = ["hunks": [], "files": [["path": "src/a.ts", "status": "modified"]]]
        let files = try WorkspaceChangeAnswers.files(diff: diff, status: ["untracked": ["b.ts"]], repository: "example/api", prefix: "api")
        #expect(files.map(\.path) == ["api/src/a.ts", "api/b.ts"])
        #expect(files.map(\.repositoryPath) == ["src/a.ts", "b.ts"])
        #expect(files.allSatisfy { $0.repository == "example/api" })
    }
}

struct FileChangeTests {
    private func hunk(_ body: String, old: Int64, new: Int64) -> CloudJSONValue {
        ["filePath": "a", "oldStart": .integer(old), "oldLines": 1, "newStart": .integer(new), "newLines": 1, "body": .string(body)]
    }

    private func lines(_ bodies: (String, Int64, Int64)...) throws -> [FileChange.Passage] {
        let change = try FileChange(diff: ["hunks": .array(bodies.map { hunk($0.0, old: $0.1, new: $0.2) })], binary: false)
        guard case .lines(let passages) = change else { throw CancellationError() }
        return passages
    }

    @Test func eachSideKeepsItsOwnNumbers() throws {
        let passages = try lines(("@@ -24,4 +24,5 @@ struct\n struct Lead {\n-  let waiting: Bool\n+  let on: Bool\n+  let off: Bool\n \n }\n", 24, 24),
                                 ("-gone", 90, 91))
        #expect(passages[0].lines == [.init(.context, 24, "struct Lead {"), .init(.removed, 25, "  let waiting: Bool"), .init(.added, 25, "  let on: Bool"),
                                      .init(.added, 26, "  let off: Bool"), .init(.context, 27, ""), .init(.context, 28, "}")])
        #expect(passages[0].range == 24...28 && passages[0].additions == 2 && passages[0].deletions == 1)
        // Nothing of the new file is left there, so the old one's line is named.
        #expect(passages[1].range == 90...90)
    }

    @Test func filesFromWindowsAndWithoutALastNewline() throws {
        let passages = try lines((" one\r\n-two\r\n+zwei\r\n\\ No newline at end of file", 1, 1))
        #expect(passages[0].lines == [.init(.context, 1, "one"), .init(.removed, 2, "two"), .init(.added, 2, "zwei")])
    }

    @Test func tabsBecomeSpaces() throws {
        #expect(try lines(("+\tif a {\n+ab\tc", 1, 1))[0].lines.map(\.text) == ["    if a {", "ab  c"])
    }

    @Test func wordsBesideLines() throws {
        #expect(try FileChange(diff: ["hunks": []], binary: false) == .noLines)
        #expect(try FileChange(diff: ["hunks": []], binary: true) == .binary)
        #expect(try FileChange(diff: ["hunks": [], "summary": true], binary: false) == .tooLarge)
        #expect(try FileChange(diff: ["hunks": [], "summary": true], binary: true) == .binary)
    }

    @Test func aFileGitDoesNotKnowIsAllNew() throws {
        guard case .lines(let passages) = try FileChange(file: ["kind": "text", "content": "one\r\ntwo\r\n\r\nfour\n"]) else { return #expect(Bool(false)) }
        #expect(passages.count == 1)
        #expect(passages[0].lines == [.init(.added, 1, "one"), .init(.added, 2, "two"), .init(.added, 3, ""), .init(.added, 4, "four")])
        #expect(try FileChange(file: ["kind": "text", "content": ""]) == .noLines)
        #expect(try FileChange(file: ["kind": "binary"]) == .binary)
        #expect(try FileChange(file: ["kind": "too-large"]) == .tooLarge)
        #expect(try FileChange(file: ["kind": "error"]) == .missing)
        #expect(try FileChange(file: ["kind": "image", "dataUrl": "data:image/png;base64,AQID"]) == .image(Data([1, 2, 3])))
        #expect(try FileChange(file: ["kind": "image", "dataUrl": "https://example.invalid/a.png"]) == .binary)
    }

    @Test func sharedAsGitWritesIt() throws {
        let change = FileChange.lines(try lines((" a\n-b\n+c\n+d", 4, 4), ("+z", 9, 11)))
        let renamed = ChangedFile(repositoryPath: "new.txt", oldPath: "old.txt", kind: .renamed)
        #expect(change.text(of: renamed) == "--- a/old.txt\n+++ b/new.txt\n@@ -4,2 +4,3 @@\n a\n-b\n+c\n+d\n@@ -9,0 +11,1 @@\n+z\n")
        let new = try FileChange(file: ["kind": "text", "content": "one\n"])
        #expect(new.text(of: ChangedFile(repositoryPath: "a", kind: .added, untracked: true)) == "--- /dev/null\n+++ b/a\n@@ -0,0 +1,1 @@\n+one\n")
        #expect(FileChange.binary.text(of: renamed) == nil)
    }
}
