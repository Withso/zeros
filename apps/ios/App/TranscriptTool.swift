import Foundation
import ZerosCore

/// Small readings of what a tool was asked and answered, shared by the chat and the cards.
nonisolated enum ToolFace {
    /// The exit code in a command's output: at its top, or inside the `value`, `success` or `result.value` envelope a
    /// provider wraps it in, as the Mac reads it.
    static func exitCode(_ output: CloudJSONValue?) -> Int? {
        guard let outer = output?.objectValue else { return nil }
        let inner = [outer, outer["value"]?.objectValue, outer["success"]?.objectValue,
                     outer["result"]?.objectValue?["value"]?.objectValue]
        return inner.lazy.compactMap { $0?["exitCode"]?.integer }.first
    }

    /// The first line, with runs of spaces folded, ending in an ellipsis past the limit.
    static func oneLine(_ text: String, limit: Int) -> String {
        let first = text.split(whereSeparator: \.isNewline).first { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? ""
        let folded = first.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let more = text.contains(where: \.isNewline) && text.split(whereSeparator: \.isNewline).count > 1
        if folded.count > limit { return String(folded.prefix(limit)) + "…" }
        return more ? folded + " …" : folded
    }

    static func basename(_ path: String) -> String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
    }

    static func isImage(_ path: String) -> Bool {
        ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic", "heif"]
            .contains(path.split(separator: ".").last?.lowercased() ?? "")
    }

    /// A command as typed: `bash -lc "<script>"` shows only the script; nothing is evaluated.
    static func command(_ value: CloudJSONValue?) -> String? {
        switch value {
        case .string(let text): return text.isEmpty ? nil : text
        case .array(let parts):
            let words = parts.compactMap(\.text)
            guard words.count == parts.count, let first = words.first else { return nil }
            if first.range(of: #"^(.*/)?(ba|z|da|k)?sh$"#, options: .regularExpression) != nil {
                var index = 1
                while index < words.count, words[index] == "-l" || words[index] == "-i" { index += 1 }
                if index + 2 == words.count, words[index].range(of: #"^-[li]*c[li]*$"#, options: .regularExpression) != nil {
                    return words[index + 1]
                }
            }
            return words.joined(separator: " ")
        default: return nil
        }
    }
}

/// How long a step or a run took, as on the Chat board: "12s", "1m 02s", "1h 05m". Nothing under a second.
nonisolated func runDuration(milliseconds: Int) -> String? {
    let seconds = milliseconds / 1000
    guard seconds > 0 else { return nil }
    if seconds < 60 { return "\(seconds)s" }
    if seconds < 3600 { return "\(seconds / 60)m " + String(format: "%02ds", seconds % 60) }
    return "\(seconds / 3600)h " + String(format: "%02dm", seconds / 60 % 60)
}

extension CloudJSONValue {
    nonisolated var text: String? { if case .string(let text) = self { text } else { nil } }
    /// A whole number, written as an integer or as a number with no fraction.
    nonisolated var integer: Int? {
        switch self {
        case .integer(let value): return Int(exactly: value)
        case .number(let value): return value.rounded() == value ? Int(exactly: value) : nil
        default: return nil
        }
    }
    /// A time in milliseconds since 1970, or a duration in milliseconds, as the transcript stores them. A value past
    /// 10^15 (some 30,000 years) is bad data and reads as none, so it can't trap here or in a difference of two.
    nonisolated var milliseconds: Int? {
        let limit = 1e15
        switch self {
        case .integer(let value): return abs(Double(value)) <= limit ? Int(exactly: value) : nil
        case .number(let value): return value.isFinite && abs(value) <= limit ? Int(exactly: value.rounded(.down)) : nil
        default: return nil
        }
    }
    nonisolated var objectValue: [String: CloudJSONValue]? { if case .object(let object) = self { object } else { nil } }
    /// Text from content blocks, `[{type: "text", text}]` or `[{type: "content", content: {type: "text", text}}]`.
    nonisolated var blockText: String? {
        guard case .array(let items) = self else { return nil }
        let parts = items.compactMap { item -> String? in
            if let text = item.text { return text }
            guard let outer = item.objectValue else { return nil }
            let block = outer["type"]?.text == "content" ? outer["content"]?.objectValue ?? [:] : outer
            return block["type"]?.text == "text" ? block["text"]?.text : nil
        }
        return parts.isEmpty ? nil : parts.joined(separator: "\n")
    }
}
