import Foundation
import ZerosCore

enum ChatNaming {
    /// The Mac's fallback. Inspect whole words for links before removing markup or cutting the title.
    static func title(_ text: String) -> String? {
        for line in text.split(whereSeparator: { $0 == "\n" || $0 == "\r\n" }) {
            let cleaned = String(line).replacingOccurrences(of: #"(?![\x{200C}\x{200D}])\p{Cf}"#, with: "", options: .regularExpression)
            let plain = cleaned.split(whereSeparator: \.isWhitespace).filter { word in
                let visible = word.replacingOccurrences(of: #"[\x{200C}\x{200D}]"#, with: "", options: .regularExpression)
                return visible.range(of: #"[a-zA-Z][a-zA-Z\d+.-]*://"#, options: .regularExpression) == nil
            }.joined(separator: " ")
                .replacingOccurrences(of: #"\p{Cc}"#, with: " ", options: .regularExpression)
                .replacingOccurrences(of: #"[\x60*_#>]"#, with: "", options: .regularExpression)
            let title = plain.split(whereSeparator: \.isWhitespace)
                .filter { $0.range(of: #"[\p{L}\p{N}]"#, options: .regularExpression) != nil }
                .prefix(6).joined(separator: " ")
                .replacingOccurrences(of: #"["'“”‘’.!?:;,…]+$"#, with: "", options: .regularExpression)
            if title.isEmpty { continue }
            return title.unicodeScalars.count > 60 ? String(title.unicodeScalars.prefix(59)) + "…" : title
        }
        return nil
    }
}

extension WorkspaceStore {
    /// The account stream need not have reported a rename made elsewhere.
    func nameFirstMessage(_ key: ChatCacheKey, title: String) async {
        guard let initial = session(key), initial.chat.title == nil, !initial.isClosed else { return }
        guard await stillUntitled(key) else { return }
        do {
            try await edit(key, .suggestTitle(title))
        } catch let refusal as CloudRefusal where refusal.status == 400 && refusal.code == "invalid_request" {
            // Older servers reject the extra field before performing an edit.
            if await stillUntitled(key) { try? await edit(key, .rename(title), automatic: true) }
        } catch { }
    }

    private func stillUntitled(_ key: ChatCacheKey) async -> Bool {
        await loadSessions(in: key.workspace, fresh: true)
        guard !Task.isCancelled, sessions(in: key.workspace)?.missed == false, hasConfirmedSession(key),
              canStartSession(in: key.workspace), (document(key.workspace)?.chatEdits ?? 0) >= 1,
              let chat = session(key) else { return false }
        return chat.isChat && !chat.isClosed && chat.chat.title == nil
    }
}
