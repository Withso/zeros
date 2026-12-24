import Foundation
import ZerosCore

enum WorkspaceSort: Hashable { case activity, creation }

extension CloudWorkspaceDocument {
    var activityDate: Date? { Self.instant(activeAt) ?? Self.instant(createdAt) }

    static func instant(_ string: String?) -> Date? {
        guard let string else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(string))
            ?? (try? Date.ISO8601FormatStyle().parse(string))
    }
}

nonisolated enum WorkspaceDetail: Sendable, Codable {
    case available(CloudWorkspaceDocument)
    case unavailableInThisVersion
}

nonisolated struct CloudRefusal: Error {
    let status: Int
    let code: String
}

nonisolated enum RepositoryAvailability: Sendable {
    case listing(RepositoryListing), rebuildRequired, preparing
}

nonisolated struct RepositoryListing: Decodable, Sendable {
    let repositories: [RepositoryChoice]?
}

nonisolated struct RepositoryChoice: Decodable, Identifiable, Sendable {
    var id: String { repository }
    let repository: String
    let defaultBranch: String?
    let level: String?
    let projectId: String?
    let readyCopy: String?
}

/// How long ago a workspace was last active: a compact row's "3m", or in words.
nonisolated enum RowAge {
    static func text(_ date: Date, now: Date = Date()) -> String {
        let seconds = max(0, now.timeIntervalSince(date))
        switch seconds {
        case ..<60: return String(localized: "now")
        case ..<3600: return "\(Int(seconds / 60))m"
        case ..<86_400: return "\(Int(seconds / 3600))h"
        case ..<(365 * 86_400): return "\(Int(seconds / 86_400))d"
        default: return "\(Int(seconds / (365 * 86_400)))y"
        }
    }

    /// "5 hours ago", "Yesterday", "12 days ago", "3 weeks ago": the calendar day decides from half a day back.
    static func words(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        let seconds = max(0, now.timeIntervalSince(date))
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        let back = switch true {
        case seconds < 60: DateComponents(second: 0)
        case seconds < 3600: DateComponents(minute: -Int(seconds / 60))
        case seconds < 12 * 3600 || days < 1: DateComponents(hour: -Int(seconds / 3600))
        case days < 14: DateComponents(day: -days)
        case days < 60: DateComponents(weekOfMonth: -(days / 7))
        case days < 365: DateComponents(month: -(days / 30))
        default: DateComponents(year: -(days / 365))
        }
        let format = RelativeDateTimeFormatter()
        format.dateTimeStyle = .named
        format.formattingContext = .beginningOfSentence
        format.calendar = calendar
        if let locale = calendar.locale { format.locale = locale }
        return format.localizedString(from: back)
    }
}
