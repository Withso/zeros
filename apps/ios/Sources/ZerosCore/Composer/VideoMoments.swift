import Foundation

/// Which moments of a video become pictures, since agents can't watch it: the first, the last, and where the picture
/// changed most. The Mac's own rules ("Attach as frames", video-key-frames.ts), so both make the same ones out of the
/// same video. Times are in whole milliseconds.
public enum VideoMoments {
    static let maxCount = 8
    /// The last picture is read this far before the end, where every video has one.
    static let endInset = 50
    /// Closer together than this, two show the same.
    static let minGap = 400
    /// How much the picture has to change, from 0 to 1, to count as another one.
    static let minChange = 0.04
    /// So a long video takes no longer to look through than a short one.
    static let maxSamples = 40
    static let sampleSpacing = 500.0
    /// What still changes this soon after it began is one change under way, such as a screen sliding in.
    static let settling = 1200

    public enum Reason: Sendable, Equatable { case first, last, change }

    public struct Moment: Sendable, Equatable {
        public let time: Int
        public let reason: Reason
    }

    /// The picture at one moment, tiny: how bright each of its points is.
    public struct Sample: Sendable {
        let time: Int
        let brightness: [UInt8]

        public init(time: Int, brightness: [UInt8]) {
            self.time = time
            self.brightness = brightness
        }
    }

    struct Change: Equatable {
        /// When the new picture stood still.
        let time: Int
        /// How different it is from the one before the change.
        let amount: Double
        let sample: Int
    }

    /// When to look at the picture: about every half second, from the first to the last.
    public static func sampleTimes(length: Double) -> [Int] {
        guard isKnown(length) else { return [] }
        let last = last(length)
        let count = min(maxSamples, max(2, Int((Double(last) / sampleSpacing).rounded()) + 1))
        return (0..<count).map { Int((Double(last * $0) / Double(count - 1)).rounded()) }
    }

    /// How bright each point is, from its red, green, blue and alpha.
    public static func brightness(rgba: [UInt8]) -> [UInt8] {
        func share(_ at: Int, _ weight: Int) -> Int { Int(rgba[at]) * weight }
        return (0..<rgba.count / 4).map { point in
            let at = point * 4
            let bright: Int = share(at, 299) + share(at + 1, 587) + share(at + 2, 114)
            return UInt8((bright + 500) / 1000)
        }
    }

    /// Up to eight moments, in order. `samples` are the pictures at `sampleTimes`.
    public static func pick(length: Double, samples: [Sample]) -> [Moment] {
        var picked = [Moment(time: 0, reason: .first)]
        guard isKnown(length) else { return picked }
        let last = last(length)
        if last >= minGap { picked.append(Moment(time: last, reason: .last)) }
        // A change back to a picture already there, such as the screen it began with, shows nothing new.
        var kept = picked.compactMap { moment in samples.first { $0.time == moment.time }?.brightness }
        let biggest = changes(samples).filter { $0.amount >= minChange }
            .sorted { $0.amount == $1.amount ? $0.time < $1.time : $0.amount > $1.amount }
        for change in biggest where picked.count < maxCount {
            let picture = samples[change.sample].brightness
            guard picked.allSatisfy({ abs($0.time - change.time) >= minGap }),
                  kept.allSatisfy({ difference($0, picture) >= minChange }) else { continue }
            picked.append(Moment(time: change.time, reason: .change))
            kept.append(picture)
        }
        return picked.sorted { $0.time < $1.time }
    }

    static func changes(_ samples: [Sample]) -> [Change] {
        func changed(_ from: Int, _ to: Int) -> Bool {
            difference(samples[from].brightness, samples[to].brightness) >= minChange
        }
        var changes: [Change] = []
        var index = 1
        while index < samples.count {
            guard changed(index - 1, index) else {
                index += 1
                continue
            }
            let began = samples[index - 1]
            var settled = index
            while settled + 1 < samples.count, samples[settled + 1].time - began.time <= settling,
                  changed(settled, settled + 1) { settled += 1 }
            changes.append(Change(time: samples[settled].time,
                                  amount: difference(began.brightness, samples[settled].brightness), sample: settled))
            index = settled + 1
        }
        return changes
    }

    /// How different two pictures of one size are, from 0 to 1.
    static func difference(_ one: [UInt8], _ other: [UInt8]) -> Double {
        guard !one.isEmpty, one.count == other.count else { return 0 }
        let total = zip(one, other).reduce(0) { $0 + abs(Int($1.0) - Int($1.1)) }
        return Double(total) / Double(one.count * 255)
    }

    private static func isKnown(_ length: Double) -> Bool { length.isFinite && length > 0 }

    private static func last(_ length: Double) -> Int { max(0, Int(length) - endInset) }

    public static func pictureName(_ video: String, index: Int) -> String { "\(stem(video))-frame-\(index + 1).jpg" }

    public static func timelineName(_ video: String) -> String { "\(stem(video))-timeline.txt" }

    /// What the Mac calls the pictures of one video, which it shows as one.
    public static func groupName(_ video: String) -> String { "\(video) frames" }

    /// A text that goes with the pictures and tells the agent when each was taken.
    public static func timeline(_ video: String, length: Double, pictures: [(name: String, moment: Moment)]) -> String {
        var lines = ["Video: \(video)"]
        if isKnown(length) { lines.append("Length: \(clock(length))") }
        lines += ["", "Key frames:"] + pictures.map { name, moment in
            let reason = switch moment.reason {
            case .first: "first frame"
            case .last: "last frame"
            case .change: "the picture changed"
            }
            return "\(clock(Double(moment.time))) \(name): \(reason)"
        }
        return lines.joined(separator: "\n") + "\n"
    }

    /// "00:12.4", and with hours "1:00:12.4".
    private static func clock(_ milliseconds: Double) -> String {
        let tenths = Int((milliseconds / 100).rounded())
        let clock = String(format: "%02d:%02d.%d", tenths % 36_000 / 600, tenths % 600 / 10, tenths % 10)
        return tenths < 36_000 ? clock : "\(tenths / 36_000):\(clock)"
    }

    /// The video's name without its ending, in plain letters, digits, "_" and "-".
    private static func stem(_ video: String) -> String {
        let name = video.lastIndex(of: ".").map { video[..<$0] } ?? video[...]
        // Byte by byte, as an accent can stand behind its letter.
        let plain = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-".utf8)
        let words = name.utf8.split { !plain.contains($0) }.map { String(decoding: $0, as: UTF8.self) }
        let dashes = CharacterSet(charactersIn: "-")
        let stem = words.joined(separator: "-").trimmingCharacters(in: dashes).prefix(60)
        return stem.isEmpty ? "video" : String(stem).trimmingCharacters(in: dashes)
    }
}
