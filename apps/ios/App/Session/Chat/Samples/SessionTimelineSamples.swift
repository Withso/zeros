#if DEBUG
import Foundation
import ZerosCore

/// The chat itself: how it loads, where it stands, your messages and the answers.
extension SessionSample {
    nonisolated static func timeline(_ name: String) -> SessionSample? {
        switch name {
        case "saved-3": SessionSample(messages: finished, slow: [.news])
        case "loading-2": SessionSample(messages: finished, slow: [.messages])
        case "failed-4": SessionSample(messages: finished, failing: [.messages])
        case "offline-5": SessionSample(messages: finished, online: false, failing: [.messages])
        case "change-27": SessionSample(messages: finished, answers: ["turns.reset": ["applied": [], "conflicts": [], "skipped": []]])
        case "gone-6": SessionSample(messages: finished, failing: [.messages], isDeleted: true)
        case "new-7": SessionSample(title: "New chat", chat: ["agentId": nil, "agentName": nil, "model": nil])
        // Longer than the screen: a chat that fits begins with your words.
        case "start-8": SessionSample(messages: answered + reading, chat: ["createdAt": .integer(startOfChat)])
        case "earlier-9": SessionSample(messages: long, slow: [.earlier])
        case "earlier-failed-10": SessionSample(messages: long, failing: [.earlier])
        case "long-9": SessionSample(messages: long)
        case "reading-11": SessionSample(messages: answered + reading)
        case "tall-11": SessionSample(messages: answered + reading, draft: (1...16).map { "Line \($0) of what comes next" }.joined(separator: "\n"))
        case "stop-11": SessionSample(messages: answered + writing, live: .working)
        case "activity-12": SessionSample(messages: answered + reading, later: [
            .agent("Home is done. Search asks for the same view now, and the chat’s title is next."),
        ])
        case "large-14": SessionSample(messages: large)
        case "folded-19": SessionSample(messages: folded)
        case "teammate-23": SessionSample(messages: shared, workspace: ["canExecute": true], senders: ["from-maya": "Maya"])
        case "answer-24": SessionSample(messages: answered)
        case "groups-30": SessionSample(messages: working, live: .working)
        case "writing-31": SessionSample(messages: writing, live: .working)
        case "compacting-43": SessionSample(messages: compacting, live: .working)
        case "no-room-43": SessionSample(messages: noRoom)
        case "switched-44": SessionSample(messages: switched)
        case "unknown-146": SessionSample(messages: unknown)
        default: nil
        }
    }

    /// December 24, 2026, 09:12 in London.
    private nonisolated static let startOfChat: Int64 = 1_798_103_520_000
    private nonisolated static let ask = "use the run stream loader for working rows, and match the timing of the Mac"

    private nonisolated static func searched(_ words: String, ago: Double? = nil) -> Message {
        .tool("Grep", kind: "search", input: ["pattern": .string(words)], output: "App/ActivityLead.swift", ago: ago)
    }

    /// The steps that make "Read n files", and with a search among them "Explored n files".
    private nonisolated static func explored(_ files: String..., ago: Double? = nil) -> [Message] {
        files.map { .tool("Read", kind: "read", input: ["file_path": .string("App/" + $0)], output: "import SwiftUI", ago: ago) }
    }

    private nonisolated static func edited(_ files: String..., ago: Double? = nil) -> [Message] {
        files.map {
            .tool("Edit", kind: "edit", input: ["file_path": .string("App/" + $0), "old_string": "style: .agent", "new_string": "style: .run"],
                  ago: ago)
        }
    }

    private nonisolated static func ran(_ what: String, _ command: String, status: String = "completed", ago: Double? = nil) -> Message {
        .tool("Bash", kind: "execute", input: ["command": .string(command), "description": .string(what)], status: status, ago: ago)
    }

    /// The approved chat, with what its answer took.
    private nonisolated static let answered: [Message] = {
        var messages = finished
        messages[0] = .user("how does the run stream loader work on iOS?", id: "question", ["turnSummary": [
            "agentId": "claude", "status": "completed", "startedAt": .integer(Int64(time(ago: 3_600))),
            "endedAt": .integer(Int64(time(ago: 3_588))), "run": ["model": "claude-opus-5-6", "effort": "high"],
            "usage": ["accountingVersion": 1, "inputTokens": 48_200, "cacheReadTokens": 41_000, "outputTokens": 1_140,
                      "totalCostUsd": 0.09],
        ]])
        return messages
    }()

    private nonisolated static let reading: [Message] = [.user("and does it stop when Reduce Motion is on?")]
        + explored("Design/RunStream.swift", "Design/Motion.swift") + [
            .agent("""
                Yes. The square then rests in its first picture, and the word next to it stays still. The Mac does the same.

                The setting is read once when the row appears and again when you change it, so you don’t have to open the chat again.
                """),
            .user("good. now use it for working rows"),
        ] + explored("WorkspaceRow.swift", "HomeList.swift")
        + [searched("RunStream"), .agent("I’ll start with the row on Home, because every other place takes its loader from there.")]

    /// More than one page of the server's history.
    private nonisolated static let long: [Message] = (1...250).flatMap { place -> [Message] in
        [.user("move row \(place) to the new loader", id: "long-\(place)")] + explored("Rows/Row\(place).swift")
            + [.agent("Row \(place) now uses the same view as Home, so both rows move alike.")]
    }

    private nonisolated static let large: [Message] = [.user("how does the run stream loader work on iOS?")]
        + explored("RunStream.swift", "PuzzleGlyph.swift", "ActivityLead.swift") + [searched("RunStream")]
        + [.agent("## Run stream on iOS\n\nIt draws the same pattern as the Mac, with the same timing: a new row starts every 95 ms.")]

    private nonisolated static let folded: [Message] = [
        .user("""
            Go through every place where something loads and use the same loader. Start with Home, then Search, then the chat. \
            Take the timing from the Mac and don’t round it. In the chat the running step gets it too, but the finished steps \
            keep their icon. Please don’t change the colours, they come from the design system and are the same on every \
            screen. When you are done, take a picture of each place in the light and in the dark, and tell me which of them \
            still use the old one.
            """),
    ] + explored("Home.swift", "Search.swift", "Chat.swift") + [
        searched("ProgressView"),
        .agent("""
            I found nine places. Six of them can share one view, the other three need their own size.

            I’ll begin with Home and Search and show you a picture before I touch the chat.
            """),
    ]

    private nonisolated static let shared: [Message] = [
        .user("use the same loader for the row in Search, please", id: "from-maya"),
    ] + edited("WorkspaceSearch.swift") + [
        ran("Build the app", "xcodebuild build"),
        .agent("Search now uses the same view as Home, so both rows move alike."),
        .user("thanks. and the pull to refresh?"),
    ] + explored("PullToRefresh.swift", "RunStream.swift")
        + [.agent("It is the only place with its own size: 20 points instead of 14. The timing is the same.")]

    private nonisolated static let working: [Message] = [
        .user(ask, ago: 130), .agent("I’ll look at how the rows get their mark first.", ago: 125),
    ] + explored("ActivityLead.swift", "PuzzleGlyph.swift", ago: 110) + [
        searched("style: .agent", ago: 100),
        .agent("Two places draw the mark on their own. I’ll give both the same view.", ago: 90),
    ] + edited("ActivityLead.swift", "PuzzleGlyph.swift", ago: 60) + [
        .agent("Both use one view now. I’ll check them on the iPhone.", ago: 35),
        ran("Run the iPhone tests", "xcodebuild test", status: "in_progress", ago: 31),
    ]

    private nonisolated static let writing: [Message] = [.user(ask, ago: 80)]
        + edited("ActivityLead.swift", "PuzzleGlyph.swift", ago: 50) + [
            ran("Run the iPhone tests", "xcodebuild test", ago: 30),
            .agent("""
                Working rows now use the Run stream, with the timing of the Mac. I changed two files:

                - `ActivityLead.swift` asks for the new style
                - `PuzzleGlyph.swift` takes the timing from the Mac’s list

                The tests pass on both sizes. One thing I noticed: the row in Search still uses the old
                """, ago: 2, ["phase": "partial_answer"]),
        ]

    private nonisolated static func compaction(_ status: String, ago: Double? = nil) -> Message {
        .tool("Compact", kind: "compaction", input: ["trigger": "auto"], status: status, ago: ago)
    }

    private nonisolated static let compacting: [Message] = [
        .user("now the rest of the rows", ago: 900),
        .agent("All rows are moved. Next I’ll look at the pull to refresh.", ago: 200), compaction("completed", ago: 190),
        .user("go on with the pull to refresh", ago: 60),
    ] + explored("Pull.swift", "Refresh.swift", "RunStream.swift", "Home.swift", "Search.swift", "Motion.swift", ago: 40) + [
        .agent("The loader there needs its own size. I’ll keep the timing and change only the points.", ago: 20),
        compaction("in_progress", ago: 3),
    ]

    private nonisolated static let noRoom: [Message] = [
        .user("go on with the pull to refresh", ["turnSummary": ["agentId": "claude", "status": "failed",
                                                                 "stopReason": "prompt_too_long"]]),
        .agent("The loader there needs its own size. I’ll keep the timing and change only the points."), compaction("failed"),
    ]

    private nonisolated static let switched: [Message] = [
        .user("plan the pull to refresh first"), .raw("mode_switch", ["from": "bypass", "to": "plan", "reason": "user"]),
    ] + explored("Pull.swift", "Refresh.swift", "RunStream.swift", "Home.swift") + [
        .agent("The loader needs 20 points and its own space of 56. The list has to rest while it runs."),
        .raw("mode_switch", ["from": "plan", "to": "bypass", "reason": "user"]),
        .tool("Switched to Sonnet 5.6", kind: "harness_switch", input: [
            "fromAgentId": "claude", "fromModel": "claude-opus-5-6", "toAgentId": "claude", "toModel": "claude-sonnet-5-6",
            "harnessChanged": false,
        ]),
        .user("good, build it"),
    ] + edited("Pull.swift") + [.agent("Done. The list now rests 56 points lower while the loader runs.")]

    private nonisolated static let unknown: [Message] = [.user("how does the run stream loader work on iOS?")]
        + explored("RunStream.swift", "PuzzleGlyph.swift", "ActivityLead.swift") + [
            searched("RunStream"),
            .agent("It draws the same pattern as the Mac, with the same timing.", ["phase": "final_answer"]),
            .raw("hologram", ["scene": "loader"]),
            .agent("The rows on Home still use the agent mark. I can change them if you like."),
        ]
}
#endif
