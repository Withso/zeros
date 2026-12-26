import Foundation
import ZerosCore

/// Works out a step's boxes. Call it when the step is opened, away from `body`: a row can hold a whole file.
nonisolated enum SessionStepBoxes {
    static func make(_ step: SessionStep) -> [SessionStepBox] {
        let input = step.row.fields["rawInput"]?.objectValue ?? [:]
        let output = step.row.fields["rawOutput"]?.text ?? step.row.fields["rawOutput"]?.blockText ?? ""
        var parts: [(title: String?, content: SessionStepBox.Content, copy: String)] = []
        if let words = step.row.fields["text"]?.text { parts.append((nil, .words(SessionBlock.parse(words)), words)) }
        if let command = input["command"]?.text { parts.append(("Command", .command(command), command)) }
        if let change = ToolDiff.of(step.row.fields, input: input) {
            parts.append(("Change", .change(change.lines, more: change.more), change.lines.map(\.text).joined(separator: "\n")))
        } else if !output.isEmpty {
            let failed = step.state == .failed
            parts.append((failed ? "Error" : "Output", failed ? .error(output, leftOut: 0) : .output(output, leftOut: 0), output))
        }
        return parts.enumerated().map { SessionStepBox(id: $0, title: $1.title, content: $1.content, copyText: $1.copy) }
    }
}
