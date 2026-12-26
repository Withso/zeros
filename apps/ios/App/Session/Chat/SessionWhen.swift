import Foundation
import ZerosCore

/// Days and times as the chat says them.
nonisolated struct SessionWhen {
    var now = Date()
    var calendar = Calendar.current
    var locale = Locale.current

    private enum Day { case today, yesterday, date(String) }

    /// "Today, 09:12", "Yesterday, 09:12", "24 December, 09:12".
    func moment(_ date: Date) -> String {
        let clock = clock(date)
        return switch day(date) {
        case .today: String(localized: "Today, \(clock)")
        case .yesterday: String(localized: "Yesterday, \(clock)")
        case .date(let day): String(localized: "\(day), \(clock)")
        }
    }

    /// The first line of your message's menu: "Sent today, 09:12".
    func sent(_ date: Date) -> String {
        let clock = clock(date)
        return switch day(date) {
        case .today: String(localized: "Sent today, \(clock)")
        case .yesterday: String(localized: "Sent yesterday, \(clock)")
        case .date(let day): String(localized: "Sent on \(day), \(clock)")
        }
    }

    /// Always with its date: "24 December, 09:12".
    func dated(_ date: Date) -> String { String(localized: "\(name(of: date)), \(clock(date))") }

    private func day(_ date: Date) -> Day {
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day
        return days == 0 ? .today : days == 1 ? .yesterday : .date(name(of: date))
    }

    private var style: Date.FormatStyle {
        Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone)
    }

    private func clock(_ date: Date) -> String { date.formatted(style.hour().minute()) }

    /// With the year when it isn't this one.
    private func name(of date: Date) -> String {
        let day = style.day().month(.wide)
        return date.formatted(calendar.isDate(date, equalTo: now, toGranularity: .year) ? day : day.year())
    }
}

/// The names of agents and models as the chat shows them, from ids alone where the workspace lists none.
nonisolated enum SessionNames {
    /// "Claude Code". `saved`: the name the chat was stored with.
    static func agent(_ id: String?, saved: String? = nil, in options: CloudAgentOptions?) -> String? {
        let short = id.flatMap { options?.agent($0)?.name } ?? saved
        guard let id, !id.isEmpty else { return short }
        return AgentNames.product(agentID: id, name: short ?? id)
    }

    /// "Opus 5.6". A larger context ("[1m]") is the same model to the reader.
    static func model(_ id: String?, of agentID: String?, in options: CloudAgentOptions?) -> String? {
        guard let id, !id.isEmpty else { return nil }
        let agent = agentID.flatMap { options?.agent($0) }
        let listed = agent?.models.first { base($0.id) == base(id) }
        return listed.map { AgentNames.model($0.label, agentName: agent?.name ?? "") } ?? AgentNames.model(id: id)
    }

    private static func base(_ id: String) -> Substring { id.prefix { $0 != "[" } }

    /// "High". Efforts go by the provider's own words, so only their form is made readable.
    static func effort(_ id: String?) -> String? {
        switch id {
        case nil, "": nil
        case "low": String(localized: "Low")
        case "medium": String(localized: "Medium")
        case "high": String(localized: "High")
        case "xhigh": String(localized: "Extra high")
        case "max": String(localized: "Max")
        case let id?: id.prefix(1).uppercased() + id.dropFirst()
        }
    }
}
