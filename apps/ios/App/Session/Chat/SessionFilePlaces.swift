import Foundation
import ZerosCore

/// One place to look for a file, as the workspace's requests name it.
nonisolated struct SessionFilePlace: Equatable, Sendable {
    let path: String
    /// `owner/name`, in a workspace of several repositories. Its paths are relative to that repository.
    var repository: String?
    /// The folder around the repositories, which holds what you attached.
    var project = false

    var params: [String: CloudJSONValue] {
        var params: [String: CloudJSONValue] = ["path": .string(path)]
        if let repository { params["repository"] = .string(repository) }
        if project { params["project"] = true }
        return params
    }
}

/// Turns the paths a chat names into places in its workspace, as the Mac does.
nonisolated struct SessionFilePlaces: Equatable, Sendable {
    struct Repository: Equatable, Sendable {
        let name: String
        let root: String
        var folder: String { root.split(separator: "/").last.map(String.init) ?? "" }
    }

    /// Where the workspace's own repository lies on its computer.
    var root: String?
    /// Only for a workspace of several.
    var repositories: [Repository] = []

    init(root: String? = nil, repositories: [Repository] = []) {
        self.root = root
        self.repositories = repositories
    }

    init(_ row: CloudWorkspaceDocument?) {
        let several = row?.repositories ?? []
        if several.count > 1 {
            self.init(root: row?.root, repositories: several.map { Repository(name: $0.repository, root: $0.checkoutPath) })
        } else {
            self.init(root: row?.checkoutPath ?? several.first?.checkoutPath)
        }
    }

    /// Where the file can be, the likeliest first. Empty for a file outside the workspace. `attachment`: the id of the
    /// photo or file you sent, whose record earlier versions kept in other folders.
    func places(for named: String, attachment: String? = nil) -> [SessionFilePlace] {
        guard let path = relative(named) else { return [] }
        return ([path] + Self.records(of: path, attachment: attachment).filter { $0 != path }).map(place)
    }

    /// The path below the workspace's folder. Nil outside of it.
    func relative(_ named: String) -> String? {
        var path = named
        if path.hasPrefix("file://") { path = String(path.dropFirst(7)).removingPercentEncoding ?? path }
        while path.hasPrefix("./") { path.removeFirst(2) }
        if path.hasPrefix("/") {
            guard let root, let rest = Self.below(root, path) else { return nil }
            path = rest
        }
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        return path.isEmpty || path.hasPrefix("~") || parts.contains("..") ? nil : path
    }

    private func place(_ path: String) -> SessionFilePlace {
        guard !repositories.isEmpty, let slash = path.firstIndex(of: "/") else { return SessionFilePlace(path: path) }
        let folder = path[..<slash]
        if folder == ".context" { return SessionFilePlace(path: path, project: true) }
        guard let repository = repositories.first(where: { $0.folder == folder }) else { return SessionFilePlace(path: path) }
        return SessionFilePlace(path: String(path[path.index(after: slash)...]), repository: repository.name)
    }

    private static func below(_ root: String, _ path: String) -> String? {
        let root = root.hasSuffix("/") ? root : root + "/"
        return path.hasPrefix(root) && path.count > root.count ? String(path.dropFirst(root.count)) : nil
    }

    // MARK: Attachments

    /// Every place the record of an attachment can have. A path that isn't a record has none, so no message can make the
    /// phone search the workspace.
    static func records(of path: String, attachment: String?) -> [String] {
        let parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        let isID = { (text: String) in text.wholeMatch(of: #/[a-zA-Z0-9_-]{1,128}/#) != nil }
        let isFile = { (text: String) in text.wholeMatch(of: #/[a-zA-Z0-9._-]+/#) != nil }
        let folder: String, file: String
        if parts.count == 4, parts[0] == ".context", parts[1] == "attachments" {
            // The oldest chats kept a chat's files under the chat's id. Only the attachment's own id names a record.
            guard parts[2] == attachment else { return [] }
            (folder, file) = (parts[2], parts[3])
        } else if parts.count == 5, [".context", ".context-graph"].contains(parts[0]), ["local", "shared"].contains(parts[1]),
                  parts[2] == "attachments" {
            (folder, file) = (parts[3], parts[4])
        } else {
            return []
        }
        guard isID(folder), isFile(file) else { return [] }
        let id = attachment.flatMap { isID($0) ? $0 : nil } ?? folder
        return [".context/attachments/\(id)/\(file)"] + [".context", ".context-graph"].flatMap { root in
            ["local", "shared"].map { "\(root)/\($0)/attachments/\(id)/\(file)" }
        }
    }

    // MARK: Words

    static func name(of path: String) -> String { path.split(separator: "/").last.map(String.init) ?? path }

    /// The folder a file's page shows under the name. Nil for a file at the top, and for what you attached: its folder is
    /// only an id.
    func folder(of named: String) -> String? {
        let path = relative(named) ?? named
        guard !path.hasPrefix(".context/attachments/"), !path.hasPrefix(".context/local/"), !path.hasPrefix(".context/shared/"),
              let slash = path.lastIndex(of: "/"), slash > path.startIndex else { return nil }
        return String(path[..<slash])
    }

    /// The word for the file's language: its ending, or its name where it has none, such as `Dockerfile`.
    static func language(of path: String) -> String? {
        let name = name(of: path).lowercased()
        guard let dot = name.lastIndex(of: "."), dot > name.startIndex else { return name.isEmpty ? nil : name }
        return String(name[name.index(after: dot)...])
    }

    /// "4 KB". Apple's newer format writes "4 kB".
    static func size(_ bytes: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(max(0, bytes)), countStyle: .file) }
}
