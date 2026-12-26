import Foundation

/// Words with a count in them, in the right number: "1 queued message", "3 queued messages". Apple's grammar agreement
/// works on attributed text only, so the plain words are taken from that. The count and its word stand in `^[…](inflect: true)`.
nonisolated func sessionCounted(_ words: String.LocalizationValue) -> String {
    String(AttributedString(localized: words).characters)
}
