#if DEBUG
import Foundation
import ZerosCore

/// Changed files and pull requests, with the words and numbers of the approved frames.
nonisolated extension SessionSample {
    static func changes(_ name: String) -> SessionSample? {
        switch name {
        case "changes": pulling(pull(mergeable: "unknown"))
        case "changes-list": listing(SampleChange.workspace)
        case "no-pull-request": listing(SampleChange.turn)
        case "pull-pending": pulling(pull(mergeable: "blocked"), checks: [
            check("Build", ran: 372), check("Tests", began: 250), check("Composer", began: 130), check("Secret scan", ran: 20), check("Review"),
        ])
        case "pull-failed": pulling(pull(mergeable: "blocked"), checks: [
            check("Build", ran: 372), check("Tests", "failure", ran: 254), check("Composer", "failure", ran: 130), check("Secret scan", ran: 20),
        ])
        case "pull-conflicts": pulling(pull(mergeable: "dirty", ["isMergeable": false]), checks: [check("Secret scan", ran: 20)])
        case "pull-ready": pulling(pull(mergeable: "clean"), checks: [
            check("Build", ran: 372), check("Tests", ran: 254), check("Composer", ran: 130), check("Secret scan", ran: 20), check("Review", ran: 65),
        ])
        case "pull-merged": pulling(pull("merged", mergeable: "unknown", ["mergedAt": .integer(Int64(time(ago: 60)))]), state: "merged")
        case "asleep-files": asleep()
        case "asleep-file": asleep(file: "apps/ios/App/Design/ActivityLead.swift")
        default: nil
        }
    }

    private static func asleep(file: String? = nil) -> SessionSample {
        var sample = listing(SampleChange.turn)
        sample.file = file
        sample.workspace["state"] = "stopped"
        return sample
    }

    /// The finished chat of frame 108.
    private static func chat() -> SessionSample {
        let commands = ["pnpm test:ios", "swift test --filter RowMetrics", "git status"]
        return SessionSample(
            messages: [.user("use the run stream loader for working rows, and match the timing of the Mac")]
                + SampleChange.turn.map(\.edit)
                + commands.map { .tool("Bash", kind: "execute", input: ["command": .string($0)], output: "ok") }
                + [.agent("Working rows now use the Run stream, with the timing of the Mac. The tests pass on both sizes.")],
            workspace: ["checkoutPath": .string(SampleChange.checkout), "baseBranch": "main", "github": nil])
    }

    /// Changes and no pull request.
    private static func listing(_ files: [SampleChange]) -> SessionSample {
        var sample = chat()
        sample.answers = ["gh.prSync": nil, "git.status": ["staged": [], "unstaged": [], "untracked": [], "conflicted": [], "upstream": nil],
                          "git.changeCounts": ["uncommitted": .integer(Int64(files.count))],
                          "git.diff": ["hunks": [], "summary": true, "files": .array(files.map(\.listed))]]
        for file in files { sample.answers["git.diff " + file.path] = file.lines }
        return sample
    }

    private static func pulling(_ pull: CloudJSONValue, checks: [CloudJSONValue] = [], state: String = "ready") -> SessionSample {
        var sample = listing(SampleChange.turn)
        sample.workspace["github"] = ["repositoryId": "1", "baseBranch": "main", "prNumber": 1598, "prState": .string(state),
                                      "prUrl": "https://example.invalid/pull/1598"]
        if state == "merged" { sample.answers["git.changeCounts"] = ["uncommitted": 0] }
        sample.answers["gh.prSync"] = pull
        sample.answers["gh.prGet"] = pull
        sample.answers["gh.prChecks"] = ["checks": .array(checks), "total": .integer(Int64(checks.count))]
        return sample
    }

    private static func pull(_ state: String = "ready", mergeable: String, _ more: [String: CloudJSONValue] = [:]) -> CloudJSONValue {
        let fields: [String: CloudJSONValue] = [
            "number": 1598, "url": "https://example.invalid/pull/1598", "title": "Use the Run stream for working rows",
            "state": .string(state), "baseBranch": "main", "headSha": "1111111111111111111111111111111111111111",
            "baseSha": "2222222222222222222222222222222222222222", "mergeableState": .string(mergeable), "isMergeable": true,
            "additions": 149, "deletions": 105, "changedFiles": 4, "canMerge": true, "allowedMergeMethods": ["squash"],
        ]
        return .object(fields.merging(more) { $1 })
    }

    /// `ran`: seconds it took. `began`: seconds since it began, while it runs. Neither: it waits for a computer.
    private static func check(_ name: String, _ conclusion: String = "success", ran: Double? = nil, began: Double? = nil) -> CloudJSONValue {
        var fields: [String: CloudJSONValue] = [
            "name": .string(name), "detailsUrl": .string("https://example.invalid/checks/" + name.lowercased().replacing(" ", with: "-")),
            "status": .string(ran != nil ? "completed" : began != nil ? "in_progress" : "queued"), "required": true,
        ]
        if let ran {
            fields["conclusion"] = .string(conclusion)
            fields["startedAt"] = .integer(Int64(time(ago: 600)))
            fields["completedAt"] = .integer(Int64(time(ago: 600 - ran)))
        } else if let began {
            fields["startedAt"] = .integer(Int64(time(ago: began)))
        }
        return .object(fields)
    }
}

/// One file a sample changed: how the list names it, its lines, and the step of the agent that changed it.
nonisolated private struct SampleChange {
    static let checkout = "/workspace/zeros"
    let path: String
    var status = "modified"
    let start: Int
    /// As `git diff` writes them.
    let body: [String]

    private func count(_ mark: Character) -> Int64 { Int64(body.count { $0.first == mark }) }
    private var old: CloudJSONValue { .integer(status == "added" ? 0 : Int64(start)) }
    private var new: CloudJSONValue { .integer(status == "deleted" ? 0 : Int64(start)) }

    var listed: CloudJSONValue {
        ["path": .string(path), "status": .string(status), "additions": .integer(count("+")), "deletions": .integer(count("-")), "binary": false]
    }

    var lines: CloudJSONValue {
        ["hunks": [["filePath": .string(path), "oldStart": old, "newStart": new, "body": .string(body.joined(separator: "\n"))]]]
    }

    var edit: SessionSample.Message {
        .tool("Edit", kind: "edit", input: ["file_path": .string(Self.checkout + "/" + path)],
              output: ["structuredPatch": [["oldStart": old, "newStart": new, "lines": .array(body.map { .string($0) })]]])
    }

    /// A change with these many lines, for the files nobody opens.
    private init(_ path: String, _ status: String = "modified", adds: Int = 0, removes: Int = 0) {
        self.path = path
        self.status = status
        start = status == "modified" ? 12 : 1
        let around = status == "modified" ? ["     // Rows"] : []
        body = around + (0..<removes).map { "-    row(\($0), beat: 90)" } + (0..<adds).map { "+    row(\($0), beat: 95)" } + around
    }

    private init(_ path: String, start: Int, body: [String]) {
        self.path = path
        self.start = start
        self.body = body
    }

    private static let design = "apps/ios/App/Design/"

    /// The file of frame 110.
    private static let lead = SampleChange(design + "ActivityLead.swift", start: 24, body: [
        " struct ActivityLead: View {",
        "   let state: WorkspaceState",
        "-  let waiting: Bool",
        "+  let on: Bool",
        "   let metrics: RowMetrics",
        " ",
        "   var body: some View {",
        "     PuzzleGlyph(",
        "       seed: state.seed,",
        "       working: on,",
        "-      style: waiting ? .stream : .agent,",
        "+      style: on ? .stream : .agent,",
        "       size: metrics.glyph)",
        "+    .frame(width: metrics.lead)",
        "+    .animation(nil, value: on)",
        "+    .id(state.seed)",
        "+    .accessibilityHidden(true)",
        "   }",
        " }",
    ])

    /// What the last turn changed: the four files of frames 108 and 111.
    static let turn = [
        lead, SampleChange(design + "PuzzleGlyph.swift", adds: 9, removes: 4), SampleChange(design + "DesignGallery.swift", adds: 14, removes: 3),
        SampleChange("apps/ios/Tests/puzzle-vectors.json", adds: 120, removes: 96),
    ]

    /// What the whole workspace changed: the seven files of frame 109.
    static let workspace = turn + [
        SampleChange(design + "OldLoader.swift", "deleted", removes: 88), SampleChange("apps/ios/App/WorkspaceRow.swift", adds: 4, removes: 4),
        SampleChange("apps/ios/App/RowLoader.swift", "added", adds: 31),
    ]
}
#endif
