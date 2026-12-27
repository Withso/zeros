package build.zeros.core.composer

import build.zeros.core.WireJson
import kotlinx.serialization.json.JsonPrimitive

/**
 * Which files a message can bring and how the workspace names them, as on the Mac. The workspace checks it again. A test
 * compares it with `packages/protocol/src/attachment-policy.ts`.
 */
public object AttachmentPolicy {
    /** 500 MB, counted as people count them. */
    public const val MAX_BYTES: Long = 500_000_000

    /** What one request to the workspace carries at most. */
    public const val CHUNK_BYTES: Int = 1024 * 1024

    /** In one message. */
    public const val MAX_COUNT: Int = 100

    /** Pasted text with more characters than this becomes a tile. An emoji counts once. */
    public const val MAX_PASTED_CHARACTERS: Int = 3_000

    internal val excludedExtensions: Set<String> =
        setOf(
            "zip",
            "zipx",
            "rar",
            "7z",
            "tar",
            "gz",
            "gzip",
            "tgz",
            "bz",
            "bz2",
            "tbz",
            "tbz2",
            "xz",
            "txz",
            "zst",
            "zstd",
            "tzst",
            "lz",
            "lzma",
            "lzo",
            "z",
            "br",
            "cab",
            "ar",
            "cpio",
            "sit",
            "sitx",
            "apk",
            "apks",
            "aab",
            "ipa",
            "app",
            "pkg",
            "mpkg",
            "msi",
            "msp",
            "msix",
            "msixbundle",
            "appx",
            "appxbundle",
            "deb",
            "rpm",
            "appimage",
            "run",
            "jar",
            "war",
            "ear",
            "whl",
            "egg",
            "gem",
            "crate",
            "nupkg",
            "dmg",
            "iso",
            "img",
            "sparseimage",
            "sparsebundle",
            "vhd",
            "vhdx",
            "vmdk",
            "vdi",
            "qcow",
            "qcow2",
            "wim",
            "esd",
            "toast",
            "exe",
            "com",
            "scr",
            "dll",
            "so",
            "dylib",
            "elf",
            "o",
            "a",
            "lib",
            "class",
            "dex",
            "wasm",
        )

    internal val excludedMimeTypes: Set<String> =
        setOf(
            "application/zip",
            "application/x-zip-compressed",
            "application/x-rar-compressed",
            "application/vnd.rar",
            "application/x-7z-compressed",
            "application/x-tar",
            "application/gzip",
            "application/x-gzip",
            "application/x-bzip",
            "application/x-bzip2",
            "application/x-xz",
            "application/zstd",
            "application/x-lzma",
            "application/x-compress",
            "application/x-cpio",
            "application/vnd.ms-cab-compressed",
            "application/x-apple-diskimage",
            "application/x-iso9660-image",
            "application/vnd.android.package-archive",
            "application/vnd.apple.installer+xml",
            "application/x-debian-package",
            "application/vnd.debian.binary-package",
            "application/x-rpm",
            "application/java-archive",
            "application/x-msdownload",
            "application/x-msdos-program",
            "application/x-msi",
            "application/vnd.microsoft.portable-executable",
            "application/x-executable",
            "application/x-pie-executable",
            "application/x-sharedlib",
            "application/wasm",
        )

    /** Documents that are zip files inside. */
    internal val documentContainers: Set<String> =
        setOf("docx", "xlsx", "pptx", "odt", "ods", "odp", "odg", "epub")

    private val zipTypes = setOf("application/zip", "application/x-zip-compressed")
    private val versionedLibrary = Regex("""\.so(\.[0-9]+)+$""")
    private val unsafeCharacters = Regex("[^a-zA-Z0-9._-]+")
    private val unusableNames = setOf("", ".", "..")
    private const val MAX_NAME = 80
    private const val OPEN_PICTURE = "Open this image with an image-reading tool before using it."
    private const val READ_FILE =
        "Read this file with the appropriate tools; inspect the portions needed for the request."
    private const val QUOTED = """"(?:[^"\\]|\\.)*""""
    private val references =
        Regex("""Attached file: ($QUOTED) \([^)\n]*\)\nPath: $QUOTED\n(?:\Q$OPEN_PICTURE\E|\Q$READ_FILE\E)""")

    /** Without archives, installers, disk images and programs. An empty [name] or [mimeType] is one that isn't known. */
    public fun allows(
        name: String,
        mimeType: String,
    ): Boolean {
        val file = name.trim().lowercase()
        val extension = file.substringAfterLast('.', missingDelimiterValue = "")
        val type = mimeType.substringBefore(';').trim().lowercase()
        val isDocument = extension in documentContainers && type in zipTypes
        return extension !in excludedExtensions &&
            !versionedLibrary.containsMatchIn(file) &&
            (type !in excludedMimeTypes || isDocument)
    }

    /** What is wrong with a file, or null. */
    public fun fault(
        name: String,
        mimeType: String,
        size: Long,
    ): TileState? =
        when {
            size > MAX_BYTES -> TileState.TooLarge
            !allows(name, mimeType) -> TileState.NotAllowed
            else -> null
        }

    public fun isTooLongToPaste(text: String): Boolean =
        text.length > MAX_PASTED_CHARACTERS && text.codePointCount(0, text.length) > MAX_PASTED_CHARACTERS

    /** The name of the file in the workspace. */
    public fun safeFilename(name: String): String {
        val cleaned = name.substringAfterLast('/').replace(unsafeCharacters, "_")
        val dot = cleaned.lastIndexOf('.')
        val extension = if (dot > 0 && cleaned != "..") cleaned.substring(dot) else ""
        val short =
            when {
                cleaned.length <= MAX_NAME -> cleaned
                extension.length in 1 until MAX_NAME -> cleaned.take(MAX_NAME - extension.length) + extension
                else -> cleaned.take(MAX_NAME)
            }
        return if (short in unusableNames) "attachment" else short
    }

    /** How a prompt names a file, the same for every agent. */
    public fun reference(
        name: String,
        mimeType: String,
        path: String,
    ): String {
        val instruction = if (mimeType.startsWith("image/")) OPEN_PICTURE else READ_FILE
        return "Attached file: ${JsonPrimitive(name)} ($mimeType)\nPath: ${JsonPrimitive(path)}\n$instruction"
    }

    /** [text] as a person reads it, with only the name of each file that it has a [reference] to. */
    public fun withNames(text: String): String =
        references.replace(text) { found ->
            try {
                WireJson.decodeFromString<String>(found.groupValues[1])
            } catch (_: IllegalArgumentException) {
                found.value
            }
        }
}
