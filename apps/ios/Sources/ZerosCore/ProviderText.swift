import Foundation

/// A provider's own words, made safe to show and to copy, by the Mac's rules (`scrub.ts` of the shared protocol).
public enum ProviderText {
    /// Without keys, tokens and addresses.
    public static func withoutSecrets(_ text: String) -> String {
        var text = text
        for (pattern, template) in secrets {
            text = text.replacingOccurrences(of: pattern, with: template, options: .regularExpression)
        }
        return text
    }

    /// The sentence in an error, without the envelope, the colours and the stack it came in.
    public static func readable(_ text: String) -> String {
        let plain = text.replacingOccurrences(of: escapes, with: "", options: .regularExpression)
            .transcriptLines.map { $0.hasSuffix("\r") ? String($0.unicodeScalars.dropLast()) : $0 }
            .filter { $0.range(of: #"^\s+at\s+(?:.+[(]|(?:[\w.+-]+:|[/\\]))"#, options: .regularExpression) == nil }
            .joined(separator: "\n").transcriptTrimmed
        if let start = plain.firstIndex(of: "{"), let end = plain.lastIndex(of: "}"), start < end,
           let decoded = TranscriptJSON(String(plain[start...end])), decoded.members != nil {
            let error = decoded["error"]
            if let message = (error?.text ?? error?["message"]?.text ?? decoded["message"]?.text),
               !message.transcriptTrimmed.isEmpty { return readable(message) }
            if error != nil || plain.range(of: #"^API Error\b"#, options: [.regularExpression, .caseInsensitive]) != nil {
                return "The provider reported an error."
            }
        }
        return withoutSecrets(plain)
    }

    private static let escapes = "\u{1B}(?:\\[[0-?]*[ -/]*[@-~]|\\][^\u{1B}\u{7}]*(?:\u{7}|\u{1B}\\\\))"

    private static let github =
        #"\b(?:ghs_\d+_[A-Za-z0-9._-]{40,}|ghs_[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{8,})+|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,})\b"#

    private static let secrets: [(String, String)] = [
        (#"\bz0d_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])"#, "[redacted]"),
        (#"\b(?:zws|zwh|zwb|zwp|zsh|zgw|zgp|zgn|zwa)_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])"#, "[redacted]"),
        (#"\bzeros-cloud-token\.[A-Za-z0-9_-]{63}(?![A-Za-z0-9_-])"#, "[redacted]"),
        (#"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]++@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"#, "[email]"),
        (#"(?i)(\\?"(?:password|passwd|secret|token|access_token|refresh_token|refresh_binding|refreshBinding|id_token|api_key|apikey|authorization|client_secret|private_key|session_key)\\?"\s*:\s*\\?")[^"\\]*(\\?")"#,
         "$1[redacted]$2"),
        (#"(?i)\b(password|passwd|secret|token|access_token|refresh_token|refresh_binding|refreshBinding|api_key|apikey|client_secret)(=|:\s*)[^\s&"'\\,;]+"#,
         "$1$2[redacted]"),
        (#"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}"#, "$1 [redacted]"),
        (#"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b"#, "[jwt]"),
        (github, "[api-key]"),
        (#"\bzghrb_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b"#, "[redacted]"),
        (#"\b(?:sk-[A-Za-z0-9_-]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[a-z]-[A-Za-z0-9-]{10,}|(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b"#,
         "[api-key]"),
    ]
}

extension String {
    /// Split at every line feed. Swift reads "\r\n" as one character, so this counts bytes.
    var transcriptLines: [String] {
        utf8.split(separator: 0x0A, omittingEmptySubsequences: false).map { String(Substring($0)) }
    }

    var transcriptTrimmed: String {
        let scalars = unicodeScalars
        guard let first = scalars.firstIndex(where: { !$0.isTranscriptSpace }) else { return "" }
        return String(scalars[first...]).transcriptTrimmedEnd
    }

    var transcriptTrimmedEnd: String {
        let scalars = unicodeScalars
        guard let last = scalars.lastIndex(where: { !$0.isTranscriptSpace }) else { return "" }
        return String(scalars[...last])
    }
}

private extension Unicode.Scalar {
    var isTranscriptSpace: Bool { properties.isWhitespace || self == "\u{FEFF}" }
}
