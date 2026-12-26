package build.zeros.core.transcripts

import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.Message
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import java.time.Instant

/**
 * Invented sessions, each with the texts that the Mac's own `formatTranscript` makes of it: `<name>.full.md` and
 * `<name>.concise.md`, or only their SHA-256 if they are very long. A payload that is a text is meant letter by letter.
 */
@Serializable
internal class TranscriptSample(
    val title: String?,
    val exportedAt: Long,
    val messages: List<Row>,
) {
    @Serializable
    class Row(
        val msgId: String,
        val kind: String,
        val createdAt: Long,
        val payload: JsonElement,
    )

    val rows: List<Message>
        get() =
            messages.mapIndexed { index, row ->
                val payload = row.payload
                val text = if (payload is JsonPrimitive && payload.isString) payload.content else payload.toString()
                Message(index, row.msgId, row.kind, filled(text), row.createdAt)
            }

    companion object {
        private val directory = File(checkNotNull(TranscriptSample::class.java.getResource("/transcripts")).toURI())

        /** Of the workspace that all samples are from. */
        val CHAT =
            ChatAddress(
                WorkspaceAddress(
                    Placement.Cloud,
                    organizationId = "22222222-2222-4222-8222-222222222222",
                    workspaceId = "44444444-4444-4444-8444-44444444444a",
                ),
                "chat",
            )

        val names: List<String> =
            directory
                .list()
                .orEmpty()
                .filter {
                    it.endsWith(".json")
                }.sorted()
                .map { it.removeSuffix(".json") }

        fun read(name: String): TranscriptSample = WireJson.decodeFromString(directory.resolve("$name.json").readText())

        /** The text to compare with what [visible] or [fingerprint] make of a transcript. */
        fun expected(
            name: String,
            kind: TranscriptKind,
        ): String {
            val text = directory.resolve("$name.${kind.wireName}.md")
            return if (text.exists()) {
                text.readText()
            } else {
                directory
                    .resolve(
                        "$name.${kind.wireName}.sha256",
                    ).readText()
                    .trim()
            }
        }

        fun isLong(
            name: String,
            kind: TranscriptKind,
        ): Boolean = directory.resolve("$name.${kind.wireName}.sha256").exists()

        /** Built here, so that no file has anything that looks like a real one. */
        private val SECRETS =
            mapOf(
                "github" to "gh" + "p_" + "Fake0123456789Fake01",
                "openai" to "sk" + "-" + "fake-fake-fake-0123",
                "jwt" to "ey" + "Jfakefake" + ".fakefakefake.fakefake",
                "zeros" to "zws" + "_" + "f".repeat(43),
                "device" to "z0d" + "_" + "0".repeat(43),
                "slack" to "xo" + "xb-" + "0000000000-fake",
                "mail" to "someone" + "@" + "example.com",
                "bearer" to "abcdefgh" + "12345678",
            )

        private val SECRET = Regex("""\{\{secret:([a-z]+)\}\}""")
        private val REPEATED = Regex("""\{\{([0-9]+) times (.*?)\}\}""")

        private fun filled(payload: String): String =
            payload
                .replace(SECRET) { SECRETS.getValue(it.groupValues[1]) }
                .replace(REPEATED) { match ->
                    val (_, count, text) = match.groupValues
                    (1..count.toInt()).joinToString("") { text.replace("{n}", "$it") }
                }

        /** What a text file can't keep, in words: secrets, carriage returns and halves of characters. */
        fun visible(text: String): String =
            SECRETS.entries
                .fold(text) { rest, (name, secret) -> rest.replace(secret, "{{secret:$name}}") }
                .replace('\r', '␍')
                .replace(HALF) {
                    "\\u" +
                        it.value
                            .single()
                            .code
                            .toString(radix = 16)
                }

        private val HALF = Regex("[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]")
    }
}
