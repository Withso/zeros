import Foundation

/// Days as people say them, in the phone's own format: "Today", "Yesterday", "24 December", and with the year once it
/// is another one.
nonisolated enum SessionDay {
    static func words(_ date: Date, now: Date = Date(), calendar: Calendar = .current, inside: Bool = false) -> String {
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        let locale = calendar.locale ?? .current
        guard days == 0 || days == 1 else {
            var style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone).day().month(.wide)
            if calendar.component(.year, from: date) != calendar.component(.year, from: now) { style = style.year() }
            return date.formatted(style)
        }
        let format = RelativeDateTimeFormatter()
        format.dateTimeStyle = .named
        format.formattingContext = inside ? .middleOfSentence : .beginningOfSentence
        format.calendar = calendar
        format.locale = locale
        return format.localizedString(from: DateComponents(day: -days))
    }

    /// "Today, 09:02".
    static func moment(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        var style = Date.FormatStyle(date: .omitted, time: .shortened)
        style.calendar = calendar
        style.timeZone = calendar.timeZone
        style.locale = calendar.locale ?? .current
        return words(date, now: now, calendar: calendar) + ", " + date.formatted(style)
    }
}
