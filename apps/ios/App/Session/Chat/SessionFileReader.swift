import Foundation
import ZerosCore

/// Why a file or picture can't be shown.
nonisolated enum SessionFileFailure: Error, Equatable, Sendable {
    case asleep, missing, outside, tooLarge
    /// It is there and can't be shown: a program, a film, or a picture of a kind this iPhone doesn't draw.
    case unknownKind
    /// The connection or the time ran out, or the workspace refused.
    case noAnswer

    init(_ error: any Error) {
        self = switch error {
        case let failure as SessionFileFailure: failure
        case WorkspaceRequestFailure.asleep: .asleep
        default: .noAnswer
        }
    }

    var words: LocalizedStringResource {
        switch self {
        case .asleep: "The workspace is asleep"
        case .missing: "This file no longer exists"
        case .outside: "This file is outside the workspace"
        case .tooLarge: "This file is too large to show"
        case .unknownKind: "This file can’t be shown here"
        case .noAnswer: "Couldn’t load this file"
        }
    }

    /// The same for a picture in the chat.
    var pictureWords: LocalizedStringResource {
        switch self {
        case .asleep: words
        case .missing: "This picture no longer exists"
        case .outside: "This picture is outside the workspace"
        case .tooLarge: "This picture is too large to show"
        case .unknownKind, .noAnswer: "Couldn’t load this picture"
        }
    }

    /// Asking once more can help.
    var canRetry: Bool { self == .noAnswer || self == .missing }
}

/// Reads files of a running workspace over its live connection. It never wakes one.
nonisolated struct SessionFileReader: Sendable {
    enum Content: Equatable, Sendable {
        case text(String)
        /// `version` changes whenever the file does. An older workspace sends none.
        case picture(Data, version: String?)
        /// Still the version the caller has.
        case unchanged
    }

    /// Larger pictures aren't read: a phone's memory and a mobile connection.
    static let mostPictureBytes = 25 << 20
    /// The most the workspace gives in one piece.
    static let piece = 1 << 20

    let requests: any WorkspaceRequests
    var places = SessionFilePlaces()

    /// `having`: the version of a picture the caller has already, which isn't sent again.
    @concurrent func read(_ path: String, attachment: String? = nil, having version: String? = nil) async throws -> Content {
        let places = places.places(for: path, attachment: attachment)
        guard !places.isEmpty else { throw SessionFileFailure.outside }
        var failure = SessionFileFailure.missing
        for place in places {
            do {
                return try await readTwice(place, having: version)
            } catch let error as Unreadable {
                // The workspace looked and has nothing here. The next place can still have it.
                failure = error.gone ? failure : .noAnswer
            }
        }
        throw failure
    }

    /// The workspace has no such file here, or couldn't read it.
    private struct Unreadable: Error { let gone: Bool }
    /// The file was written while it was read.
    private struct Changed: Error {}

    private func readTwice(_ place: SessionFilePlace, having version: String?) async throws -> Content {
        do {
            return try await read(place, having: version)
        } catch is Changed {
            do { return try await read(place, having: nil) } catch is Changed { throw SessionFileFailure.noAnswer }
        }
    }

    private func read(_ place: SessionFilePlace, having version: String?) async throws -> Content {
        // A picture comes as its version alone, and then in pieces: whole, a large one wouldn't fit in one message.
        let answer = try await ask("file.read", place.params.merging(["streamMedia": true]) { $1 }, .seconds(20))
        switch answer["kind"]?.text {
        case "text":
            guard let text = answer["content"]?.text else { throw SessionFileFailure.noAnswer }
            return .text(text)
        case "image": return try await picture(answer, at: place, having: version)
        case "too-large": throw SessionFileFailure.tooLarge
        case "error": throw Unreadable(gone: answer["error"]?.text == Self.gone)
        default: throw SessionFileFailure.unknownKind
        }
    }

    private func picture(_ answer: [String: CloudJSONValue], at place: SessionFilePlace, having version: String?)
        async throws -> Content {
        let bytes = answer["bytes"]?.integer ?? 0, current = answer["media"]?.objectValue?["version"]?.text
        guard bytes <= Self.mostPictureBytes else { throw SessionFileFailure.tooLarge }
        let data: Data
        if let address = answer["dataUrl"]?.text {
            guard let whole = SessionDataAddress(address) else { throw SessionFileFailure.unknownKind }
            data = whole.data
        } else {
            guard let current else { throw SessionFileFailure.noAnswer }
            if current == version { return .unchanged }
            data = try await pieces(of: place, version: current, bytes: bytes)
        }
        // A drawing in words is shown as its words.
        return Self.isDrawing(place.path) ? .text(String(decoding: data, as: UTF8.self)) : .picture(data, version: current)
    }

    /// The one read error that workspaces of every version send word for word.
    private static let gone = "file no longer exists on disk"

    static func isDrawing(_ path: String) -> Bool { SessionFilePlaces.language(of: path) == "svg" }

    private func pieces(of place: SessionFilePlace, version: String, bytes: Int) async throws -> Data {
        var data = Data()
        data.reserveCapacity(bytes)
        while data.count < bytes {
            try Task.checkCancellation()
            let length = min(Self.piece, bytes - data.count)
            let part: [String: CloudJSONValue] = ["version": .string(version), "offset": .integer(Int64(data.count)),
                                                  "length": .integer(Int64(length))]
            let answer = try await ask("file.readRange", place.params.merging(part) { $1 }, .seconds(25))
            guard let text = answer["base64"]?.text, let piece = Data(base64Encoded: text), !piece.isEmpty,
                  data.count + piece.count <= bytes else { throw SessionFileFailure.noAnswer }
            data.append(piece)
        }
        return data
    }

    private func ask(_ op: String, _ params: [String: CloudJSONValue], _ time: Duration) async throws -> [String: CloudJSONValue] {
        do {
            guard let answer = try await requests.request(op, params, timeout: time).objectValue else {
                throw SessionFileFailure.noAnswer
            }
            return answer
        } catch is CancellationError {
            throw CancellationError()
        } catch WorkspaceRequestFailure.refused(code: "FILE_CHANGED", _) {
            throw Changed()
        } catch {
            throw SessionFileFailure(error)
        }
    }
}

/// Bytes written as text: `data:image/png;base64,…`, or base64 alone.
nonisolated struct SessionDataAddress: Equatable, Sendable {
    let data: Data
    /// `image/png`; nil when the text doesn't say.
    let type: String?

    init(data: Data, type: String?) {
        self.data = data
        self.type = type
    }

    init?(_ text: String) {
        guard text.utf8.count <= SessionFileReader.mostPictureBytes / 3 * 4 + 200 else { return nil }
        guard text.hasPrefix("data:") else {
            guard let data = Data(base64Encoded: text, options: .ignoreUnknownCharacters), !data.isEmpty else { return nil }
            (self.data, type) = (data, nil)
            return
        }
        guard let comma = text.firstIndex(of: ",") else { return nil }
        let head = text[text.index(text.startIndex, offsetBy: 5)..<comma].split(separator: ";").map { $0.lowercased() }
        let rest = String(text[text.index(after: comma)...])
        let data = head.contains("base64") ? Data(base64Encoded: rest, options: .ignoreUnknownCharacters)
            : rest.removingPercentEncoding.map { Data($0.utf8) }
        guard let data, !data.isEmpty else { return nil }
        self.data = data
        type = head.first { $0.contains("/") }
    }

    /// The first `count` bytes, without reading the rest: enough for a picture's size.
    static func beginning(of text: String, _ count: Int = 64) -> Data? {
        let start = text.hasPrefix("data:") ? text.firstIndex(of: ",").map { text.index(after: $0) } : text.startIndex
        guard let start else { return nil }
        let letters = text[start...].prefix((count + 2) / 3 * 4)
        return Data(base64Encoded: String(letters.prefix(letters.count / 4 * 4)))
    }
}
