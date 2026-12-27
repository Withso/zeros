package build.zeros.android.session.composer

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import build.zeros.composer.AgentLook
import build.zeros.composer.over.AddableChats
import build.zeros.composer.voice.Ears
import build.zeros.composer.voice.Heard
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.AgentOptions
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Lettered
import build.zeros.core.composer.OfferedAgents
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Suggestion
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import java.io.File

/** What stands in the approved drawings of the message field. */
internal class ComposerSamples(
    private val context: Context,
) {
    /** The page of a screenshot: a title and rows on paper. */
    val screenshot by lazy {
        picture("page", 390, 844) { paint ->
            drawColor(0xFFF1F0EA.toInt())
            paint.color = 0xFF5B5850.toInt()
            drawRoundRect(30f, 250f, 250f, 268f, 9f, 9f, paint)
            paint.color = 0xFFFFFFFF.toInt()
            repeat(5) { drawRoundRect(30f, 300f + it * 56, 360f, 336f + it * 56, 18f, 18f, paint) }
        }
    }

    fun photo(index: Int): String {
        val (top, end) = COLORS[index % COLORS.size]
        return picture("photo-$index", 640, 480) { paint ->
            paint.shader = LinearGradient(0f, 0f, 0f, 480f, top, end, Shader.TileMode.CLAMP)
            drawPaint(paint)
            paint.shader = null
            paint.color = 0x33FFFFFF
            drawCircle(460f, 150f, 60f, paint)
        }
    }

    private fun picture(
        name: String,
        width: Int,
        height: Int,
        draw: Canvas.(Paint) -> Unit,
    ): String {
        val file = File(context.cacheDir, "$name.png")
        if (!file.exists()) {
            val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
            Canvas(bitmap).draw(Paint(Paint.ANTI_ALIAS_FLAG))
            file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        }
        return file.path
    }

    fun shot(state: TileState = READY) =
        Tile("shot", TileContent.File("Screenshot", "image/png", 412_000, screenshot, screenshot), state)

    fun photoTile(
        index: Int,
        state: TileState = READY,
    ) = Tile(
        "photo-$index",
        TileContent.File("Photo $index", "image/jpeg", 2_400_000, photo(index), photo(index)),
        state,
    )

    fun film(state: TileState = READY) =
        Tile(
            "film",
            TileContent.File("film-of-home.mp4", "video/mp4", 38_000_000, photo(4), photo(4), seconds = 42),
            state,
        )

    companion object {
        val READY = TileState.Ready("spec.md")
        const val MATCH = "Match this layout, and keep our colours"
        const val PARITY = "Run the parity tests again and fix what fails"
        const val SIX =
            "Three things for the rows. The mark should be as large as the logo, so nothing moves when a row starts " +
                "to work. Please keep the puzzle for the chat. And when several rows work at once, they should not " +
                "all move in the same rhythm. On the Mac every row starts a little later."

        private val COLORS =
            listOf(
                0xFF2C4A7A.toInt() to 0xFF9DB7D9.toInt(),
                0xFF7A4A2C.toInt() to 0xFFE0B48C.toInt(),
                0xFF2C6A4A.toInt() to 0xFFA5D6B4.toInt(),
                0xFF5A2C7A.toInt() to 0xFFC9A5D9.toInt(),
                0xFF1E2A3A.toInt() to 0xFF5B7FA6.toInt(),
            )

        fun file(
            name: String,
            size: Long,
            state: TileState = READY,
            type: String = "application/octet-stream",
        ) = Tile(name, TileContent.File(name, type, size, "/nowhere/$name"), state)

        val spec = file("spec.md", 4_000)
        val quote = Tile("quote", TileContent.Quote("m1", "with the same timing"), TileState.Ready())
        val comment =
            Tile(
                "comment",
                TileContent.Comment("c1", "Maya", "use the shared timing", "ios/App/ActivityLead.swift", 42, null),
                TileState.Ready(),
            )
        val chat = Tile("chat", TileContent.Chat("w1", "c1", "Easing on the desktop"), TileState.Ready())

        /** [text] with each {} replaced by the next pill. */
        fun words(
            text: String,
            vararg pills: Pill,
        ): Words =
            pills
                .foldIndexed(EditedWords(Words(text), 0, 0)) { _, edited, pill ->
                    val at = edited.words.text.indexOf("{}")
                    val next = EditedWords(edited.words, at, at + 2).insert(pill)
                    // The gap that a pill leaves behind itself is in the sample already.
                    val end = next.start
                    if (next.words.text.startsWith("  ", end - 1)) {
                        EditedWords(next.words.copy(text = next.words.text.removeRange(end, end + 1)), end, end)
                    } else {
                        next
                    }
                }.words

        val stream = Pill.File("desktop/loading/run-stream.tsx")
        val loading = Pill.Folder("desktop/loading")
        val pull = Pill.PullRequest(1598, "Loader for working rows", "https://github.com/acme/app/pull/1598")

        private fun model(
            id: String,
            label: String,
        ) = AgentOptions.Model(id, label, listOf("low", "medium", "high", "xhigh", "max", "ultracode"), "high")

        val options =
            AgentOptions(
                workspaceId = "w1",
                agents =
                    listOf(
                        AgentOptions.Agent(
                            id = "claude",
                            name = "Claude Code",
                            available = true,
                            defaultModel = "claude-opus-5-6",
                            models =
                                listOf(
                                    model("claude-fable-5-2", "Fable 5.2"),
                                    model("claude-opus-5-6", "Opus 5.6"),
                                    model("claude-sonnet-5-6", "Sonnet 5.6"),
                                    model("claude-haiku-5-5", "Haiku 5.5"),
                                ),
                        ),
                        AgentOptions.Agent("codex", "Codex", true, "gpt", listOf(model("gpt", "GPT"))),
                        AgentOptions.Agent("cursor", "Cursor", true, "auto", listOf(model("auto", "Auto"))),
                    ),
                permissionModes =
                    listOf(
                        AgentOptions.PermissionMode(AgentChoice.FULL, "Full access"),
                        AgentOptions.PermissionMode("plan", "Plan"),
                    ),
                defaultPermissionMode = AgentChoice.FULL,
            )
        val choice = AgentChoice("claude", "claude-opus-5-6", "high", AgentChoice.FULL)
        val agent = AgentLook(OfferedAgents.State(options), choice, keeps = "claude")

        val chats =
            AddableChats(
                listOf(
                    AddableChats.Group(
                        "This workspace",
                        listOf(
                            addable("c1", "Easing on the desktop", "2 hours ago"),
                            addable("c2", "Snapshots on both phones", "4 minutes ago"),
                        ),
                    ),
                    AddableChats.Group(
                        "zeros",
                        listOf(
                            addable("c3", "Remote machine connection", "1 hour ago"),
                            addable("c4", "World cities markdown", "5 hours ago"),
                            addable("c5", "Onboarding copy", "Yesterday"),
                        ),
                    ),
                ),
            )

        private fun addable(
            id: String,
            title: String,
            time: String,
        ) = AddableChats.Chat(TileContent.Chat("w1", id, title), time)

        fun fileRow(
            path: String,
            typed: String,
            detail: String = path.substringBeforeLast('/', ""),
        ): Suggestion {
            val name = path.substringAfterLast('/')
            return Suggestion.File(path, lettered(name, typed), Lettered(detail))
        }

        fun lettered(
            text: String,
            typed: String,
        ): Lettered {
            val at = text.indexOf(typed)
            return Lettered(text, if (typed.isEmpty() || at < 0) emptyList() else listOf(at until at + typed.length))
        }

        /** How loud it was in the last moments. */
        val voice =
            listOf(6, 10, 5, 14, 22, 12, 8, 18, 26, 16, 9, 13, 20, 11, 6, 15, 24, 14, 8, 12, 19, 10, 6, 9)
                .map { it / 28f }

        /** Nobody speaks. */
        val silence =
            object : Ears {
                override fun listen(enough: Job): Flow<Heard> = emptyFlow()
            }
    }
}
