import Foundation
import ZerosCore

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
    var repository: String? = nil
    var branch: String? = nil
}

nonisolated enum RepositoryAvailability: Codable, Sendable {
    case listing(RepositoryListing), rebuildRequired, preparing
}

nonisolated struct RepositoryListing: Codable, Sendable {
    let repositories: [RepositoryChoice]?
}

nonisolated struct RepositoryChoice: Codable, Identifiable, Sendable {
    var id: String { repository }
    let repository: String
    let defaultBranch: String?
    let level: String?
    let projectId: String?
    let readyCopy: String?
}

/// How long ago a workspace was last active: a compact row's "3m", or in words.
nonisolated enum RowAge {
    static func text(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        let seconds = max(0, now.timeIntervalSince(date)), days = days(from: date, to: now, calendar)
        return switch true {
        case seconds < 60: String(localized: "now")
        case seconds < 3600: "\(Int(seconds / 60))m"
        case seconds < 12 * 3600 || days < 1: "\(Int(seconds / 3600))h"
        case days < 365: "\(days)d"
        default: "\(days / 365)y"
        }
    }

    /// "5 hours ago", "Yesterday", "12 days ago", "3 weeks ago": the calendar day decides from half a day back.
    static func words(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        let seconds = max(0, now.timeIntervalSince(date)), days = days(from: date, to: now, calendar)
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

    /// Calendar days, as people count them.
    private static func days(from date: Date, to now: Date, _ calendar: Calendar) -> Int {
        calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
    }
}
