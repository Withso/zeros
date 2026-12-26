import SwiftUI

/// The colours of code.
nonisolated enum SessionCodeColors {
    static func color(_ code: String, language: String?) -> AttributedString { AttributedString(code) }
}
