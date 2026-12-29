package build.zeros.android.cloud

import build.zeros.core.WorkspaceState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import kotlin.time.Duration.Companion.seconds

/**
 * How the [cloud] answers about the changes and files of a workspace's computer, and its start. An agent can go on with
 * [write], [commit] and [endTurn], which every connected phone hears of.
 */
internal class SampleGit(
    private val cloud: SampleCloud,
) {
    private val changes = mutableMapOf<SampleWorkspace, List<SampleChange>>()

    /** What each turn changed, by its session and the message that began it. */
    private val turns = mutableMapOf<Pair<String, String>, List<SampleChange>>()

    /** How long a machine takes until it runs. */
    var startTime = 3.seconds

    /** What went up with a message lies beside the repositories. */
    private val attached = cloud.operations.getValue("file.read")

    init {
        changes[cloud.running] = SampleChanges.redesign
        changes[cloud.asleep] = SampleChanges.cleanup
        endTurn(cloud.running.chats.first(), SampleChanges.redesign)
        cloud.routes["POST /v1/cloud-v2/workspaces/{id}/start"] = { start(cloud.workspace(it)) }
        cloud.operations +=
            mapOf(
                "git.mergePreview" to { _, _ -> buildJsonObject { put("state", "unknown") } },
                "git.log" to { _, _ -> buildJsonObject { putJsonArray("commits") { } } },
                "git.status" to ::status,
                "git.diff" to ::diff,
                "git.hasChanges" to
                    { workspace, _ -> buildJsonObject { put("hasChanges", of(workspace).isNotEmpty()) } },
                "git.changeCounts" to { workspace, _ -> counts(workspace) },
                "turns.diff" to { _, parameters -> turn(parameters) },
                "file.read" to { workspace, parameters ->
                    val path = parameters.text("path").orEmpty()
                    if (path.startsWith(".context/")) attached(workspace, parameters) else read(workspace, path)
                },
            )
    }

    /** Everything that is different in [workspace] since its branch began. */
    fun of(workspace: SampleWorkspace): List<SampleChange> = changes[workspace].orEmpty()

    /** Changes one file of [workspace], again if it was changed before. */
    fun write(
        workspace: SampleWorkspace,
        change: SampleChange,
    ) {
        changes[workspace] = of(workspace).filter { it.path != change.path } + change
        announce(workspace)
    }

    /** Everything is in commits from now on. */
    fun commit(workspace: SampleWorkspace) {
        changes[workspace] = of(workspace).map { it.committed() }
        announce(workspace)
    }

    /** The last turn of [chat] is over, and changed [files]. */
    fun endTurn(
        chat: SampleChat,
        files: List<SampleChange>,
    ) {
        val question = chat.lastQuestion
        turns[chat.id to question.id] = files
        val ended =
            SampleMessage(question.id, question.kind) { createdAt ->
                JsonObject(question.payload(createdAt) + ("turnSummary" to summary(files, createdAt)))
            }
        // Nobody wrote anything, so the session is as old as before.
        cloud.say(chat, ended, at = chat.updatedAt)
    }

    private fun summary(
        files: List<SampleChange>,
        startedAt: Long,
    ) = buildJsonObject {
        put("ord", 1)
        put("agentId", "claude")
        put("summary", JsonNull)
        put("startedAt", startedAt)
        put("endedAt", startedAt + TURN_TIME)
        put("stopReason", "end_turn")
        put("status", "completed")
        put("files", JsonArray(files.sortedBy { it.path }.map { it.summary() }))
    }

    private fun announce(workspace: SampleWorkspace) {
        cloud.links(workspace).forEach { link ->
            link.tell("DB_CHANGED") {
                putJsonArray("kinds") { add(JsonPrimitive("workspaces")) }
                putJsonArray("workspaceIds") { add(JsonPrimitive(workspace.id)) }
                put("gitRefsChanged", true)
            }
        }
    }

    private suspend fun start(workspace: SampleWorkspace): JsonObject {
        val before = workspace.state
        val answer = cloud.start(workspace)
        if (workspace.state == WorkspaceState.Starting && before != WorkspaceState.Starting) {
            // It goes on after the answer.
            CoroutineScope(currentCoroutineContext().minusKey(Job)).launch {
                delay(startTime)
                if (workspace.state == WorkspaceState.Starting) cloud.wake(workspace)
            }
        }
        return answer
    }

    private fun status(
        workspace: SampleWorkspace,
        parameters: JsonObject,
    ) = buildJsonObject {
        val open = of(workspace).filter { !it.isCommitted }
        putJsonArray("staged") { }
        put("unstaged", JsonArray(open.filter { !it.isNew }.map { it.name() }))
        put("untracked", JsonArray(open.filter { it.isNew }.map { JsonPrimitive(it.path) }))
        putJsonArray("conflicted") { }
        put("conflictState", JsonNull)
        val tracks = parameters.text("includeTracking") != "false"
        put("ahead", if (tracks) JsonPrimitive(0) else JsonNull)
        put("behind", if (tracks) JsonPrimitive(0) else JsonNull)
        put("upstream", if (tracks) JsonPrimitive("origin/${workspace.branch}") else JsonNull)
        put("shallow", false)
        if (parameters.text("includeFirstPush") == "true") {
            put("firstPush", JsonNull)
            put("firstPushRequired", false)
            put("firstPushProbeUnavailable", false)
        }
    }

    private fun counts(workspace: SampleWorkspace) =
        buildJsonObject {
            val open = of(workspace).count { !it.isCommitted }
            put("all", of(workspace).size)
            put("uncommitted", open)
            put("staged", 0)
            put("unstaged", open)
        }

    private fun diff(
        workspace: SampleWorkspace,
        parameters: JsonObject,
    ): JsonObject {
        val compared =
            of(workspace)
                .filter {
                    !it.isNew &&
                        (!it.isCommitted || parameters.text("mode") in setOf("worktree-vs-base", "range"))
                }.filter { it.path == (parameters.text("filePath") ?: it.path) }
                .sortedBy { it.path }
        return buildJsonObject {
            if (compared.size > (parameters.text("summaryLimit")?.toInt() ?: Int.MAX_VALUE)) {
                putJsonArray("hunks") { }
                put("files", JsonArray(compared.map { it.summary() }))
                put("summary", true)
            } else {
                val isOnlyPatch = parameters.text("patchOnly") == "true"
                put("hunks", JsonArray(if (isOnlyPatch) emptyList() else compared.flatMap { it.hunks() }))
                if (parameters.text("rawPatch") == "true") put("patch", compared.joinToString("") { it.patch() })
            }
        }
    }

    private fun turn(parameters: JsonObject): JsonObject {
        val turn =
            turns["${parameters.text("chatId")}" to "${parameters.text("turnId")}"]
                ?: throw SampleRefusal(NOT_FOUND, "WORKSPACE_NOT_FOUND", "This turn is no longer available.")
        val files = turn.filter { it.path == (parameters.text("path") ?: it.path) }
        return buildJsonObject { put("patch", files.joinToString("") { it.patch() }) }
    }

    /** The changes only ask for new files, and a session for each name that is tapped in it. */
    private fun read(
        workspace: SampleWorkspace,
        path: String,
    ) = buildJsonObject {
        val content = of(workspace).find { it.path == path }?.text ?: workspace.files[path]
        when {
            content == null -> {
                put("kind", "error")
                put("path", path)
                put("bytes", 0)
                put("error", "file no longer exists on disk")
            }

            path.endsWith(".png") -> {
                put("kind", "image")
                put("path", path)
                put("bytes", content.length)
                putJsonObject("media") {
                    put("mimeType", "image/png")
                    put("version", "1")
                }
            }

            else -> {
                put("kind", "text")
                put("path", path)
                put("bytes", content.encodeToByteArray().size)
                put("content", content)
            }
        }
    }

    private companion object {
        const val NOT_FOUND = 404

        /** In milliseconds. */
        const val TURN_TIME = 96_000L
    }
}

/** One file that is different, as Git knows it. */
internal class SampleChange(
    val path: String,
    /** `added`, `modified` or `deleted`. */
    private val status: String,
    /** The lines of its patch from the first `@@` on. */
    private val lines: List<String>,
    val isCommitted: Boolean = true,
    /** All of it, for a file that Git doesn't know yet. */
    private val content: String? = null,
) {
    val isNew: Boolean get() = !isCommitted && content != null

    /** The file as it is now, or as much of it as the patch shows. Null for one that is gone. */
    val text: String?
        get() =
            if (status == "deleted") {
                null
            } else {
                content ?: lines.filter { it[0] !in "-@" }.joinToString("\n") { it.drop(1) }
            }

    fun committed(): SampleChange = SampleChange(path, status, lines, content = content)

    fun name() =
        buildJsonObject {
            put("path", path)
            put("status", status)
        }

    fun summary() = JsonObject(name() + buildJsonObject { putNumbers() })

    private fun JsonObjectBuilder.putNumbers() {
        put("additions", lines.count { it.startsWith("+") })
        put("deletions", lines.count { it.startsWith("-") })
        put("binary", false)
    }

    fun patch(): String {
        val names =
            listOf(
                "diff --git a/$path b/$path",
                when (status) {
                    "added" -> "new file mode 100644\nindex 000000000..222222222"
                    "deleted" -> "deleted file mode 100644\nindex 111111111..000000000"
                    else -> "index 111111111..222222222 100644"
                },
                if (status == "added") "--- /dev/null" else "--- a/$path",
                if (status == "deleted") "+++ /dev/null" else "+++ b/$path",
            )
        return (names + lines).joinToString("") { "$it\n" }
    }

    fun hunks(): List<JsonObject> {
        val starts = lines.indices.filter { lines[it].startsWith("@@") }
        return starts.mapIndexed { index, start ->
            val body = lines.subList(start + 1, starts.getOrElse(index + 1) { lines.size })
            // Git leaves the count out when it is one: “@@ -1 +1 @@”.
            val (old, new) =
                lines[start]
                    .split(' ')
                    .drop(1)
                    .take(2)
                    .map { it.drop(1).split(',').map(String::toInt) }
            buildJsonObject {
                put("filePath", path)
                put("oldStart", old[0])
                put("oldLines", old.getOrElse(1) { 1 })
                put("newStart", new[0])
                put("newLines", new.getOrElse(1) { 1 })
                put("body", body.joinToString("\n"))
            }
        }
    }

    companion object {
        /** A file that was written and is in no commit yet, so that Git only knows its name. */
        fun new(
            path: String,
            content: String,
        ): SampleChange {
            val lines = content.trimEnd('\n').lines()
            return SampleChange(path, "added", added(lines), isCommitted = false, content = content)
        }

        fun added(lines: List<String>): List<String> = listOf("@@ -0,0 +1,${lines.size} @@") + lines.map { "+$it" }

        fun deleted(lines: List<String>): List<String> = listOf("@@ -1,${lines.size} +0,0 @@") + lines.map { "-$it" }
    }
}

/** Without the space of an empty line, which nobody sees here. */
private fun String.asPatch(): List<String> = trimIndent().lines().map { it.ifEmpty { " " } }

/** What the agents of the design's frames changed. */
internal object SampleChanges {
    private val lead =
        SampleChange(
            path = "$IOS/Sources/Home/ActivityLead.swift",
            status = "modified",
            lines =
                """
                @@ -48,16 +48,17 @@
                 struct ActivityLead: View {
                   let seed: Seed
                   let on: Bool

                   var body: some View {
                     switch kind {
                     case .logo:
                       RepositoryLogo(seed)
                     case .agent:
                       PuzzleGlyph(
                         seed: seed, working: on,
                -        style: waiting ? .stream : .agent,
                +        style: on ? .stream : .agent,
                +        easing: .desktop,
                         size: metrics.glyph)
                     }
                   }
                 }
                @@ -102,3 +103,6 @@ extension ActivityLead: Equatable {
                   static func == (a: Self, b: Self) -> Bool {
                -    a.seed == b.seed
                +    a.seed == b.seed && a.on == b.on
                   }
                +
                +  /// The rows of one list start together.
                +  static let beat = PuzzleGlyph.beat
                """.asPatch(),
            isCommitted = false,
        )

    private val easing =
        SampleChange(
            path = "$IOS/Sources/Home/Easing.swift",
            status = "added",
            lines =
                SampleChange.added(
                    listOf("import SwiftUI", "", "/// The curves of the desktop, by the name that they have there.") +
                        listOf("enum Easing: CaseIterable {", "  // In the order of the desktop.") +
                        List(CURVES) { "  case curve${it + 1}" } +
                        listOf("", "  var points: (Double, Double, Double, Double) {", "    switch self {") +
                        List(CURVES) { "    case .curve${it + 1}: (0.$it, 0, 0.25, 1)" } +
                        listOf("    }", "  }", "}"),
                ),
        )

    private val glyph =
        SampleChange(
            path = "$IOS/Sources/Loading/PuzzleGlyph.swift",
            status = "modified",
            lines =
                """
                @@ -112,12 +112,17 @@ struct PuzzleGlyph: View {
                   let seed: Seed
                   let working: Bool
                -  let beat = 95.0
                -  let slide = 140.0
                -  let curve = Curve.easeInOut
                -  let round = 1520.0
                +  static let beat = 95.0
                +  static let slide = 140.0
                +  static let round = 1520.0
                +
                +  var style = Style.agent
                +  var easing = Easing.curve1
                +  var size = 16.0
                +
                +  private var curve: Curve { Curve(easing.points) }

                   var body: some View {
                     TimelineView(.animation(paused: !working)) { time in
                       Tiles(seed: seed, at: time.date)
                     }
                   }
                """.asPatch(),
            isCommitted = false,
        )

    private val vectors =
        SampleChange(
            path = "$IOS/Tests/puzzle-vectors.json",
            status = "modified",
            lines =
                listOf("@@ -1,98 +1,95 @@", " {") +
                    List(96) { "-  \"old-$it\": [${it % 9}, ${it % 7}, ${it % 5}]," } +
                    List(93) { "+  \"stream-$it\": [${it % 9}, ${it % 7}, ${it % 5}]," } +
                    " }",
        )

    private val oldTests =
        SampleChange(
            path = "$IOS/Tests/OldEasingTests.swift",
            status = "deleted",
            lines = SampleChange.deleted(listOf("import XCTest", "", "final class OldEasingTests: XCTestCase {}")),
        )

    val redesign = listOf(lead, easing, glyph, vectors, oldTests)

    /** Pages that nothing links to, and the list that named them. */
    val cleanup =
        listOf("old-menu", "old-theme", "old-tokens").map { name ->
            SampleChange(
                "docs/$name.md",
                "deleted",
                SampleChange.deleted(listOf("# ${name.drop(4)}", "", "See the new page.")),
            )
        } +
            SampleChange(
                path = "docs/index.md",
                status = "modified",
                lines =
                    """
                    @@ -6,6 +6,4 @@
                     - [Colors](colors.md)
                     - [Menu](menu-rules.md)
                    -- [The old menu](old-menu.md)
                    -- [The old theme](old-theme.md)
                    -- [The old tokens](old-tokens.md)
                    +- [Tokens](tokens.md)
                     - [Type](type.md)
                    """.asPatch(),
                isCommitted = false,
            )

    private const val CURVES = 15

    /** In two parts, because this build reads none of its files. */
    private const val IOS = "apps/" + "ios"
}
