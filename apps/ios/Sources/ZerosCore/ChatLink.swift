import Foundation

/// A chat's page on the web, which opens Zeros at that chat for people who may see the workspace. The Mac makes the
/// same link (`cloud-workspace-link.ts` of the shared protocol).
public enum ChatLink {
    /// Names the web app keeps for its own pages, so no organization's link can start with one.
    private static let reserved: Set<String> = [
        "agents", "api", "assets", "auth", "chat", "cloud-workspace", "github",
        "invite", "local", "open", "personal", "schemas", "w", "workspace",
    ]

    /// `<app>/<organization>/w/<number>?session=<chat>`, or nil where one of them can't stand in a link.
    public static func url(app: URL, organization slug: String?, workspace number: Int?, chat: String) -> URL? {
        guard let owner = slug?.lowercased(), isOwner(owner), !reserved.contains(owner),
              let number, (1...Int(Int32.max)).contains(number), isChat(chat) else { return nil }
        // The Mac writes a colon as %3A too.
        let session = chat.replacingOccurrences(of: ":", with: "%3A")
        return URL(string: "\(app.absoluteString)/\(owner)/w/\(number)?session=\(session)")
    }

    private static func isOwner(_ text: String) -> Bool {
        (1...100).contains(text.utf8.count) && !text.hasPrefix("-") && !text.hasSuffix("-") &&
            text.utf8.allSatisfy { letter($0) || $0 == UInt8(ascii: "-") }
    }

    private static func isChat(_ text: String) -> Bool {
        (1...200).contains(text.utf8.count) &&
            text.lowercased().utf8.allSatisfy { letter($0) || "_.:-".utf8.contains($0) } && text.utf8.allSatisfy { $0 < 0x80 }
    }

    private static func letter(_ byte: UInt8) -> Bool {
        (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(byte) || (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte)
    }
}

extension AppChannel {
    /// The web app of the same release.
    public var webApp: URL {
        switch self {
        case .production: URL(string: "https://app.zeros.build")!
        case .alpha: URL(string: "https://app-alpha.zeros.build")!
        }
    }
}
