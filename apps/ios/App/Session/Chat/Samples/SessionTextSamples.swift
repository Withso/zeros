#if DEBUG
import Foundation
import ZerosCore

extension SessionSample {
    /// The agent's text as in the approved frames, word for word. `largest-14` is meant for the largest text size.
    nonisolated static func text(_ name: String) -> SessionSample? {
        switch name {
        case "largest-14": SessionSample(messages: Array(finished.dropLast()) + [.agent(largest)])
        case "text-15": SessionSample(messages: [.agent(everyKind)], answers: ["file.read ActivityLead.swift": file])
        case "code-16": SessionSample(messages: [.agent(codeAndTable)])
        case "table-17": SessionSample(messages: [.agent(wideTable)])
        case "writing-31":
            SessionSample(messages: [
                .user("use the run stream loader for working rows, and match the timing of the Mac"),
                .tool("Edit", kind: "edit", input: ["file_path": "ActivityLead.swift", "old_string": "  style: waiting ? .stream : .agent,",
                                                    "new_string": "  style: on ? .stream : .agent,"]),
                .tool("Edit", kind: "edit", input: ["file_path": "PuzzleGlyph.swift", "old_string": "let beat = 100",
                                                    "new_string": "let beat = 95"]),
                .tool("Bash", kind: "execute", input: ["command": "pnpm test:ios --only LaunchTests", "description": "Run the iPhone tests"],
                      output: "39 passed"),
                .agent(halfWritten),
            ], live: .working)
        default: nil
        }
    }

    private nonisolated static let largest = """
        ## Run stream on iOS

        It draws the same pattern as the Mac, with the same timing: a new row starts every 95 ms.
        """

    private nonisolated static let everyKind = """
        ## What is left for the loader

        Two places still use the old one. I checked them against [the Mac’s source](https://example.invalid/run-stream.tsx).

        1. Change `ActivityLead.swift`
        2. Take the timing from the Mac
        3. Record the test pictures again

        ### Done so far

        - [x] Row on Home
        - [x] Row in Search
        - [ ] Loader while pulling down

        > With Reduce Motion the square rests in its place.

        The numbers are in `RUN_STREAM_CYCLE_MS`.
        """

    private nonisolated static let file: CloudJSONValue = [
        "kind": "text", "path": "ActivityLead.swift", "bytes": 16, "content": "import SwiftUI\n",
    ]

    private nonisolated static let codeAndTable = """
        This is how a row asks for it:

        ```swift
        PuzzleGlyph(
          seed: id,
          working: true,
          style: .stream
        )
        ```

        The three apps run at the same speed:

        | Where | Beat | Slide | Round | Sizes |
        | --- | --- | --- | --- | --- |
        | Mac | 95 ms | 140 ms | 1,520 ms | 12, 14, 16 |
        | iPhone | 95 ms | 140 ms | 1,520 ms | 13, 15, 20 |
        | Android | 95 ms | 140 ms | 1,520 ms | 14, 16, 20 |

        Only the sizes differ, because the text next to them does.
        """

    private nonisolated static let wideTable = """
        ## Loader sizes

        | Place | iPhone | Mac | Same speed | Checked |
        | --- | --- | --- | --- | --- |
        | Row on Home | 14 | 16 | yes | today |
        | Row in Search | 14 | 16 | yes | today |
        | Chat title | 14 | 16 | yes | today |
        | Running step | 13 | 14 | yes | today |
        | Pull to refresh | 20 | none | yes | today |
        | First load | 20 | 24 | yes | today |
        | Under a message | 12 | 14 | yes | today |
        | Helper agent | 13 | 14 | yes | today |
        | Background task | 13 | 14 | yes | today |
        | Making room | 12 | 12 | yes | today |
        | Reconnecting | 15 | 16 | no | later |
        | Settings row | 14 | 14 | no | later |
        | Alerts | none | 14 | no | later |
        """

    private nonisolated static let halfWritten = """
        Working rows now use the Run stream, with the timing of the Mac. I changed two files:

        - `ActivityLead.swift` asks for the new style
        - `PuzzleGlyph.swift` takes the timing from the Mac’s list

        The tests pass on both sizes. One thing I noticed: the row in Search still uses the old
        """
}
#endif
