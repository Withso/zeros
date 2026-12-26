import Foundation

/// Which files can go with a message and how they lie in the workspace. The Mac's own rules, so a file it takes is one
/// this app takes, and both write it to the same place under the same name.
public enum AttachmentPolicy {
    /// 500 MB, counted in thousands as Files does.
    public static let maxBytes = 500_000_000
    /// The most one message may carry.
    public static let maxCount = PromptAttachment.maxCount
    /// A longer paste goes along as a text file. Only the paste counts, not what the field already holds.
    public static let maxPastedCharacters = 3_000
    /// A file goes up in pieces of this size.
    public static let pieceBytes = 1024 * 1024
    /// Two files go up at a time. The workspace takes four from everyone together.
    public static let uploadsAtOnce = 2

    public enum Verdict: Sendable, Equatable { case allowed, tooLarge, notAllowed }

    /// Whether a file can go, from its name, type and size alone: nothing is read. The workspace checks the same again.
    public static func verdict(name: String, mimeType: String? = nil, size: Int) -> Verdict {
        guard size <= maxBytes else { return .tooLarge }
        let kind = fileExtension(name)
        let type = (mimeType ?? "").prefix { $0 != ";" }.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        // A Word or Excel document is a zip inside, and some apps say so.
        let document = documents.contains(kind) && zipTypes.contains(type)
        // A library with its version behind it: "libssl.so.1.2".
        let library = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            .range(of: #"\.so(\.[0-9]+)+$"#, options: .regularExpression) != nil
        return size < 0 || refusedExtensions.contains(kind) || library || (refusedTypes.contains(type) && !document)
            ? .notAllowed : .allowed
    }

    /// What a refused file is called, for "Zip files can't be attached".
    public static func refusedKind(_ name: String) -> String {
        switch fileExtension(name) {
        case "zip": "Zip files"
        case "dmg": "Disk images"
        case "exe", "app": "Programs"
        case "pkg", "msi": "Installers"
        default: "These files"
        }
    }

    /// The name a file is saved under: plain letters, digits, ".", "_" and "-", at most 80 of them, with its extension
    /// kept. Every other run becomes one "_".
    public static func safeName(_ name: String) -> String {
        var saved = ""
        var replacing = false
        // Byte by byte: every character that isn't plain is made of bytes that aren't.
        for byte in name.utf8.split(separator: UInt8(ascii: "/"), omittingEmptySubsequences: false).last ?? [] {
            let character = Character(Unicode.Scalar(byte))
            let plain = character.isASCII && (character.isLetter || character.isNumber || "._-".contains(character))
            if plain { saved.append(character) } else if !replacing { saved.append("_") }
            replacing = !plain
        }
        if saved.count > maxNameLength {
            let ending = saved.lastIndex(of: ".").map { $0 > saved.startIndex ? String(saved[$0...]) : "" } ?? ""
            saved = ending.count < maxNameLength
                ? saved.prefix(maxNameLength - ending.count) + ending : String(saved.prefix(maxNameLength))
        }
        return ["", ".", ".."].contains(saved) ? "attachment" : saved
    }

    /// Where a file lies in the workspace, from its root.
    public static func path(id: String, name: String) -> String { ".context/attachments/\(id)/\(safeName(name))" }

    /// What the agent reads for a file: its name, its path, and that it has to open it itself. Every agent takes plain
    /// words, so the file needs no part of its own in the message.
    public static func reference(name: String, mimeType: String, path: String) -> String {
        let instruction = mimeType.hasPrefix("image/")
            ? "Open this image with an image-reading tool before using it."
            : "Read this file with the appropriate tools; inspect the portions needed for the request."
        return "Attached file: \(quoted(name)) (\(mimeType))\nPath: \(quoted(path))\n\(instruction)"
    }

    /// The path in a reference, read back. The name before it is quoted, so it can't hold a line break of its own.
    static func referencedPath(_ reference: String) -> String? {
        let lines = reference.split(separator: "\n", omittingEmptySubsequences: false)
        guard lines.count == 3, lines[0].hasPrefix("Attached file: "), lines[1].hasPrefix("Path: ") else { return nil }
        return try? JSONDecoder().decode(String.self, from: Data(lines[1].dropFirst("Path: ".count).utf8))
    }

    /// Quoted as JSON, so a name with spaces, quotes or line breaks stays one name.
    private static func quoted(_ string: String) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        return (try? encoder.encode(string)).map { String(decoding: $0, as: UTF8.self) } ?? "\"\""
    }

    private static func fileExtension(_ name: String) -> String {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return name.lastIndex(of: ".").map { String(name[name.index(after: $0)...]) } ?? ""
    }

    private static let maxNameLength = 80
    private static let documents: Set = ["docx", "xlsx", "pptx", "odt", "ods", "odp", "odg", "epub"]
    private static let zipTypes: Set = ["application/zip", "application/x-zip-compressed"]

    // What a file is, not whether it is safe. Scripts stay: they are code to work on.
    private static let refusedExtensions: Set = [
        // Archives
        "zip", "zipx", "rar", "7z", "tar", "gz", "gzip", "tgz", "bz", "bz2", "tbz", "tbz2", "xz", "txz", "zst", "zstd",
        "tzst", "lz", "lzma", "lzo", "z", "br", "cab", "ar", "cpio", "sit", "sitx",
        // Apps, installers and packages
        "apk", "apks", "aab", "ipa", "app", "pkg", "mpkg", "msi", "msp", "msix", "msixbundle", "appx", "appxbundle",
        "deb", "rpm", "appimage", "run", "jar", "war", "ear", "whl", "egg", "gem", "crate", "nupkg",
        // Disk images
        "dmg", "iso", "img", "sparseimage", "sparsebundle", "vhd", "vhdx", "vmdk", "vdi", "qcow", "qcow2", "wim", "esd",
        "toast",
        // Compiled code
        "exe", "com", "scr", "dll", "so", "dylib", "elf", "o", "a", "lib", "class", "dex", "wasm",
    ]

    private static let refusedTypes: Set = zipTypes.union([
        "application/x-rar-compressed", "application/vnd.rar", "application/x-7z-compressed", "application/x-tar",
        "application/gzip", "application/x-gzip", "application/x-bzip", "application/x-bzip2", "application/x-xz",
        "application/zstd", "application/x-lzma", "application/x-compress", "application/x-cpio",
        "application/vnd.ms-cab-compressed", "application/x-apple-diskimage", "application/x-iso9660-image",
        "application/vnd.android.package-archive", "application/vnd.apple.installer+xml",
        "application/x-debian-package", "application/vnd.debian.binary-package", "application/x-rpm",
        "application/java-archive", "application/x-msdownload", "application/x-msdos-program", "application/x-msi",
        "application/vnd.microsoft.portable-executable", "application/x-executable", "application/x-pie-executable",
        "application/x-sharedlib", "application/wasm",
    ])
}
