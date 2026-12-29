package build.zeros.core.composer

/** The same text limit as file.read. Larger files stay with the system viewer. */
private const val TEXT_LIMIT = 2_000_000L

private val textTypes = setOf("application/json", "application/xml", "application/javascript", "application/yaml")
private val textEndings =
    setOf(
        "txt",
        "md",
        "mdx",
        "json",
        "jsonl",
        "xml",
        "yaml",
        "yml",
        "toml",
        "csv",
        "tsv",
        "log",
        "ini",
        "kt",
        "kts",
        "java",
        "swift",
        "m",
        "h",
        "c",
        "cpp",
        "hpp",
        "cs",
        "rs",
        "go",
        "py",
        "rb",
        "php",
        "js",
        "jsx",
        "ts",
        "tsx",
        "mjs",
        "cjs",
        "html",
        "css",
        "scss",
        "sh",
        "bash",
        "sql",
        "gradle",
        "diff",
        "patch",
    )

public val TileContent.File.previewLength: Int?
    get() {
        if (size !in 0..TEXT_LIMIT) return null
        val type = mimeType.substringBefore(';').lowercase()
        val text =
            type.startsWith("text/") || type in textTypes ||
                type.isEmpty() || type == "application/octet-stream" ||
                type.endsWith("+json") || type.endsWith("+xml") ||
                name.substringAfterLast('.').lowercase() in textEndings
        return if (text) size.toInt() else null
    }

public fun TileContent.File.previewText(bytes: ByteArray): String? {
    if (bytes.size != previewLength || bytes.any { it == 0.toByte() }) return null
    return try {
        bytes.decodeToString(throwOnInvalidSequence = true)
    } catch (_: CharacterCodingException) {
        null
    }
}
