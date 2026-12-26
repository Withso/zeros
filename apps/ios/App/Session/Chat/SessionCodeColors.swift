import Foundation

/// Code in colours.
nonisolated enum SessionCodeColors {
    static func color(_ code: String, language: String?) -> AttributedString { AttributedString(code) }
}
