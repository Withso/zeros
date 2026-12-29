package build.zeros.android.cloud

import build.zeros.core.WireJson
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.util.Base64

internal const val SAMPLE_FIGMA = "33333333-3333-4333-8333-333333333333"

/** What the message field asks: agents and models, files and skills to name, pull requests, uploads and tools. */
internal class SampleComposer {
    /** By file, what arrived of it. */
    private val partial = mutableMapOf<String, Arrived>()
    private val arrived = mutableMapOf<String, Arrived>()

    /** Large ones are only counted, because the sample lives in the memory of the phone. */
    private class Arrived(
        val total: Long,
        val hash: String?,
        val id: String,
        val file: String,
    ) {
        val bytes = if (total <= KEPT) ByteArray(total.toInt()) else null
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        var size = 0L
    }

    val operations: Map<String, (SampleWorkspace, JsonObject) -> JsonElement> =
        mapOf(
            "attachment.write" to { _, asked -> write(asked) },
            "file.read" to { _, asked -> read(asked) },
            "file.readRange" to { _, asked -> readPart(asked) },
            "file.tree" to { _, asked -> files(asked.text("query").orEmpty()) },
            "skills.list" to { _, _ -> SKILLS },
            "tools.session.repositoryInventory" to { _, _ -> TOOLS },
        )

    val savedTools =
        buildJsonObject {
            putJsonArray("tools") {
                for ((name, state) in listOf(
                    "Docs" to "stale",
                    "Figma" to "needs-auth",
                    "Linear" to "unknown",
                    "Sentry" to "off",
                )) {
                    addJsonObject {
                        put("id", if (name == "Figma") SAMPLE_FIGMA else name.lowercase())
                        put("name", name)
                        put("enabled", state != "off")
                        put("state", state)
                        put("canToggle", false)
                        put("canRetry", false)
                        if (state == "stale") {
                            put("observedAt", 1767323045000L)
                            put("lastState", "connected")
                        } else {
                            put("observedAt", JsonNull)
                        }
                    }
                }
            }
        }

    var offersSpeed = true
    var reportsUsage = false
    var payer = SampleAccount.ID
    var usage: JsonObject? = null

    /** `GET …/agent-options` */
    fun options(
        workspace: SampleWorkspace,
        requested: Boolean = false,
        speed: Boolean = false,
    ): JsonObject {
        val options =
            (if (offersSpeed && speed) FAST else OPTIONS) + buildJsonObject { put("workspaceId", workspace.id) }
        if (!reportsUsage || !requested) return JsonObject(options)
        val agents =
            options.getValue("agents").jsonArray.map {
                val agent = it.jsonObject
                val reading =
                    usage?.takeIf { report ->
                        payer == SampleAccount.ID &&
                            report.text("provider") == agent.text("id")
                    }
                JsonObject(agent + ("usage" to (reading ?: JsonNull)))
            }
        return JsonObject(options + ("agents" to JsonArray(agents)))
    }

    /** Whole, in parts, or only the question whether it is there already. */
    private fun write(asked: JsonObject): JsonObject {
        val file = "${asked.text("attachmentId")}/${asked.text("filename")}"
        if ("resolve" in asked) {
            val saved = arrived[file] ?: throw SampleRefusal(NOT_FOUND, "ATTACHMENT_UNAVAILABLE")
            return receipt(asked, file, saved.size, false)
        }
        val id = checkNotNull(asked.text("uploadId"))
        val resume = asked["resume"]?.jsonObject
        val hash = resume?.text("sha256")
        val size = asked["totalBytes"]?.jsonPrimitive?.long
        val current = partial[id]
        if (current != null && (current.hash != hash || current.file != file)) invalid()
        if ("abort" in asked) {
            partial.remove(id)
            return receipt(asked, file, 0, true)
        }
        if (resume != null) {
            check("base64" !in asked && hash != null)
            if ("probe" in resume) {
                val saved = arrived[file]?.takeIf { it.id == id && it.hash == hash }
                return receipt(asked, file, saved?.size ?: current?.size ?: 0L, saved == null)
            }
        }
        val upload = current ?: Arrived(checkNotNull(size), hash, id, file)
        val offset = asked.getValue("offset").jsonPrimitive.long
        if (upload.size != offset || upload.total != size) invalid()
        val part = Base64.getDecoder().decode(checkNotNull(resume?.text("chunk") ?: asked.text("base64")))
        upload.bytes?.let { part.copyInto(it, offset.toInt()) }
        upload.digest.update(part)
        upload.size += part.size
        if (upload.size < upload.total) {
            partial[id] = upload
            return receipt(asked, file, upload.size, true)
        }
        partial.remove(id)
        if (hash != null && upload.digest.digest().toHexString() != hash) invalid()
        arrived[file] = upload
        return receipt(asked, file, upload.size, false)
    }

    private fun invalid(): Nothing = throw SampleRefusal(400, "ATTACHMENT_INVALID")

    private fun receipt(
        asked: JsonObject,
        file: String,
        bytes: Long,
        pending: Boolean,
    ): JsonObject =
        buildJsonObject {
            put("absolutePath", if (pending) "" else "/workspace/$FOLDER$file")
            put("relativePath", if (pending) "" else "$FOLDER$file")
            put("mimeType", asked.text("mimeType"))
            put("bytes", bytes)
            if (pending) put("pending", true)
            if ("resolve" in asked) put("skipped", true)
        }

    /** Only of what went up. */
    private fun read(asked: JsonObject): JsonObject =
        buildJsonObject {
            val path = asked.text("path").orEmpty()
            val bytes = arrived[path.removePrefix(FOLDER)]?.bytes
            if (bytes != null && bytes.size <= 2_000_000 && bytes.take(8000).none { it == 0.toByte() }) {
                put("kind", "text")
                put("path", path)
                put("bytes", bytes.size)
                put("content", bytes.decodeToString())
                return@buildJsonObject
            }
            put("kind", if (bytes == null) "error" else "image")
            put("path", path)
            put("bytes", bytes?.size ?: 0)
            if (bytes == null) {
                put("error", "file no longer exists on disk")
            } else {
                putJsonObject("media") {
                    put("mimeType", "image/png")
                    put("version", "1")
                }
            }
        }

    private fun readPart(asked: JsonObject): JsonObject =
        buildJsonObject {
            val bytes = checkNotNull(arrived.getValue(asked.text("path").orEmpty().removePrefix(FOLDER)).bytes)
            val from = asked.getValue("offset").jsonPrimitive.int
            val part = bytes.copyOfRange(from, from + asked.getValue("length").jsonPrimitive.int)
            put("base64", Base64.getEncoder().encodeToString(part))
        }

    private fun files(typed: String): JsonObject =
        buildJsonObject {
            putJsonArray("files") {
                FILES.filter { it.contains(typed, ignoreCase = true) }.forEach { add(JsonPrimitive(it)) }
            }
        }

    private companion object {
        const val NOT_FOUND = 404

        /** As much as a phone reads of a file. */
        const val KEPT = 25L * 1024 * 1024

        /** Where the workspace keeps what goes along with messages. */
        const val FOLDER = ".context/attachments/"

        val FILES =
            listOf(
                "desktop/src/renderer/shared/ui/run-stream.tsx",
                "desktop/src/renderer/shared/ui/loading/loader.tsx",
                "ios/App/Loading/RunStream.swift",
                "ios/App/Loading/AgentPuzzle.swift",
                "desktop/src/renderer/shared/ui/loading/agent-puzzle.tsx",
                "android/design/src/main/kotlin/build/zeros/design/RunStream.kt",
                "design/tokens/base.tokens.json",
                "README.md",
            )

        val SKILLS =
            json(
                """
                {"skills": [
                  {"id": "parity", "name": "Parity", "description": "Compare both phones with the desktop",
                   "icon": "FileText", "path": "/home/user/.claude/skills/parity/SKILL.md",
                   "content": "---\nname: Parity\ndescription: Compare both phones with the desktop\n---\nMatch each phone to the desktop.",
                   "body": "Match each phone to the desktop."},
                  {"id": "review", "name": "Review", "description": "Look over a change",
                   "icon": "FileText", "path": "/home/user/.claude/skills/review/SKILL.md",
                   "content": "---\nname: Review\ndescription: Look over a change\n---\nRead the change.",
                   "body": "Read the change."}
                ]}
                """,
            )

        val TOOLS =
            json(
                """
                {"state": "ready", "entries": [
                  {"id": "linear", "name": "Linear", "status": "connected", "toolCount": 12},
                  {"id": "Figma_${SAMPLE_FIGMA.replace("-", "")}", "name": "Figma", "status": "needs-auth"},
                  {"id": "sentry", "name": "Sentry", "status": "connected", "toolCount": 8}
                ]}
                """,
            )

        val OPTIONS = catalog(false)
        val FAST = catalog(true)

        fun catalog(speed: Boolean) =
            json(
                """
                {"agents": [
                  {"id": "claude", "name": "Claude Code", "available": true, "defaultModel": "claude-opus-5-6", "models": [
                    ${model(speed, "claude-fable-5-2", "Fable 5.2")},
                    ${model(speed, "claude-opus-5-6", "Opus 5.6")},
                    ${model(speed, "claude-sonnet-5-6", "Sonnet 5.6")},
                    ${model(speed, "claude-haiku-5-5", "Haiku 5.5")}
                  ]},
                  {"id": "codex", "name": "Codex", "available": true, "defaultModel": "gpt", "models": [
                    ${model(speed, "gpt", "GPT")}
                  ]},
                  {"id": "cursor", "name": "Cursor", "available": true, "defaultModel": "auto", "models": [
                    ${model(speed, "auto", "Auto")}
                  ]}
                ],
                "permissionModes": [{"id": "bypass", "label": "Full access"}, {"id": "plan", "label": "Plan"}],
                "defaultPermissionMode": "bypass"}
                """,
            )

        fun model(
            speed: Boolean,
            id: String,
            label: String,
        ) = """
            {"id": "$id", "label": "$label", "effortLevels": ["low", "medium", "high", "max"], "defaultEffort": "high"
            ${if (speed) ""","supportsFast":${id == "claude-opus-5-6"}""" else ""}}
            """

        fun json(text: String): JsonObject = WireJson.parseToJsonElement(text).jsonObject
    }
}
