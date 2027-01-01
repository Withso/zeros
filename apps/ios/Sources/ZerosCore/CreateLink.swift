import Foundation

/// A link can propose a draft. The cloud create request still validates its own narrower branch alphabet.
public struct CreateLink: Equatable, Sendable {
    public let repository: String
    public let branch: String?
    public let prompt: String?

    public init?(_ url: URL, channel: AppChannel) {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = parts.scheme, scheme.lowercased() == channel.createScheme,
              // Foundation treats an empty port like an absent one.
              url.dataRepresentation.starts(with: "\(scheme)://create?".utf8),
              parts.percentEncodedHost == "create", parts.user == nil, parts.password == nil, parts.port == nil,
              parts.percentEncodedPath.isEmpty, parts.fragment == nil, let query = parts.percentEncodedQuery else { return nil }

        // Form encoding turns a literal plus into a space before decoding percent escapes.
        var fields: [String: String] = [:]
        for item in query.split(separator: "&", maxSplits: 3, omittingEmptySubsequences: false) {
            let pair = item.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard pair.count == 2, let key = pair[0].removingPercentEncoding,
                  ["repo", "branch", "prompt"].contains(key), fields[key] == nil,
                  let value = pair[1].replacingOccurrences(of: "+", with: " ").removingPercentEncoding,
                  !value.isEmpty else { return nil }
            fields[key] = value
        }
        guard let repo = fields["repo"], repo.utf8.allSatisfy({ $0 < 128 }),
              repo.wholeMatch(of: #/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}/#) != nil,
              !repo.hasSuffix("/."), !repo.hasSuffix("/..") else { return nil }
        if let branch = fields["branch"], !Self.validBranch(branch) { return nil }
        if let words = fields["prompt"] {
            guard words.utf16.count <= 4000, words.unicodeScalars.allSatisfy(Self.readable) else { return nil }
        }
        repository = repo
        branch = fields["branch"]
        prompt = fields["prompt"]
    }

    // Keep emoji joiners. Reject bidi controls and invisible tags even inside a grapheme.
    private static func readable(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x09, 0x0A: true
        case 0x061C, 0x200E, 0x200F, 0x202A...0x202E, 0x2066...0x2069, 0xE0000...0xE007F: false
        default: scalar.properties.generalCategory != .control
        }
    }

    private static func validBranch(_ name: String) -> Bool {
        let bytes = name.utf8
        guard !bytes.isEmpty, name.utf16.count <= 255, name != "@",
              !["-", "/", ".", "refs/"].contains(where: { bytes.starts(with: $0.utf8) }),
              bytes.last != UInt8(ascii: "."), bytes.last != UInt8(ascii: "/"), !name.hasSuffix(".lock"),
              !["..", "//", "@{", "/.", ".lock/"].contains(where: { name.range(of: $0, options: .literal) != nil })
        else { return false }
        return name.unicodeScalars.allSatisfy {
            !$0.properties.isWhitespace && readable($0) && $0.value != 0xFEFF
                && !"~^:?*[\\".unicodeScalars.contains($0)
        }
    }
}

extension AppChannel {
    public var createScheme: String { self == .alpha ? "zeros-alpha" : "zeros" }
}
