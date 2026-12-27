package build.zeros.android.session.chat

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Shader
import android.graphics.Typeface
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Item
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.Target
import build.zeros.core.turns.Activity
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.BackgroundTask
import build.zeros.core.turns.ChangedLine
import build.zeros.core.turns.Count
import build.zeros.core.turns.Group
import build.zeros.core.turns.Now
import build.zeros.core.turns.Step
import build.zeros.core.turns.Working
import java.io.ByteArrayOutputStream

/** What the drawings of everything that opens from a chat show. */
internal object OpenedSamples {
    const val CHART = "chart.png"
    const val PHOTO = "references/first.png"
    const val FILE = "docs/menu-rules.md"

    val PLAN =
        ChatSamples.said(
            "The plan",
            Block.Heading(1, listOf(Span("Session on both phones"))),
            ChatSamples.paragraph(
                Span("The Mac is the model. Its words are used everywhere, see "),
                Span("the list of cases", target = Target.Web("https://example.invalid/cases")),
                Span(" and "),
                Span("#1598", target = Target.Web("https://example.invalid/1598")),
                Span("."),
            ),
            Block.Quote(
                listOf(
                    says(
                        "Same product and same words on both. But iPhone follows Apple’s habits and Android " +
                            "follows Android’s.",
                    ),
                ),
            ),
            Block.Heading(3, listOf(Span("What comes first"))),
            ChatSamples.dots(
                listOf(Span("Read a chat, also "), strong("without a network")),
                listOf(Span("Answer the agent in "), strong("one tap")),
                listOf(Span("Send, queue and stop")),
                first = 1,
            ),
            Block.Heading(3, listOf(Span("State"))),
            Block.Items(
                listOf(
                    ticked(true, Span("Read the Mac’s chat")),
                    ticked(true, Span("Agree on one list")),
                    ticked(
                        false,
                        Span("Draw every frame, start with "),
                        Span("Session-01", target = Target.File("Session-01")),
                    ),
                ),
                first = null,
            ),
        )

    private val CODE = Block.Code("swift", "PuzzleGlyph(\n  seed: id,\n  working: true,\n  style: .stream\n)\n")

    /** The whole table, as it stands alone on the screen. */
    val CHECKS =
        table(
            "Check|Status|Time|Runner|Attempt|Started",
            "Unit tests|Passed|48s|macos-15|1|10:00",
            "Simulator UI|Passed|3m 12s|macos-15|1|10:02",
            "Lint|Passed|9s|ubuntu|2|10:04",
            "TestFlight|Waiting||macos-15|1|10:00",
            "Android build|Passed|4m 02s|ubuntu|1|10:03",
            "Emulator 12|Passed|7m 40s|ubuntu|1|10:01",
            "Emulator 17|Failed|8m 11s|ubuntu|2|10:01",
            "Contract|Passed|31s|ubuntu|1|10:08",
            "Secrets|Passed|6s|ubuntu|1|10:07",
        )

    /** As many of them as stand in the answer. */
    val FEW_CHECKS = CHECKS.copy(rows = CHECKS.rows.take(4))

    /** So small that all of it fits. */
    val SMALL = Block.Table(CHECKS.head.take(4), FEW_CHECKS.rows.map { it.take(4) })

    /** It came at 10:06. */
    fun checked(table: Block.Table) =
        ChatSamples
            .said(
                "The checks",
                says("Give it a seed and a style:"),
                CODE,
                says("The last run on main:"),
                table,
                says("Only the upload to TestFlight waits."),
            ).copy(at = ChatSamples.NOW + 46 * 60_000)

    val CHARTED =
        ChatSamples.said(
            "The chart",
            says("It fell from 1.9 to 0.8 seconds in ten builds. The big step came with the saved list."),
            Block.Picture(CHART, "Start time over ten builds, falling from 1.9 to 0.8 seconds"),
        )

    /** A message with two photos and a file. */
    val WITH_FILES =
        Asked(
            "references",
            "here are two references. follow the second one for the menus, the rules are in the file",
            ChatSamples.NOW,
            listOf(
                Attachment("first.png", "image/png", Attachment.Kind.Image, path = PHOTO),
                Attachment("second.png", "image/png", Attachment.Kind.Image, path = "references/second.png"),
                Attachment("menu-rules.md", "text/markdown", Attachment.Kind.Text, 4_096, path = FILE),
            ),
        )

    val RULES =
        """
        # Rules for menus

        - A row is 44 high
        - The check stands on the right
        - No blue when something is on
        - Long names end with three dots

        ## Where they open

        Right under the button that was
        tapped. A choice behind the arrow
        takes the place of the menu.

        ## Colours

        Ground   #212121
        Line     #3d3d3d
        Text     #ebebeb
        """.trimIndent()

    private const val LEAD = "I’ll switch the rows and take the easing from the desktop source."
    val LEADING = ChatSamples.said(LEAD, isAnswer = false)

    fun group(
        steps: List<Step>,
        vararg counts: Count,
        failed: Int = 0,
    ) = Group("group", steps, counts.toList(), failed)

    val EDITED = group(SheetSamples.edited, Count(Activity.Edited, 2), Count(Activity.Ran, 1))

    /** The group that works now, and its line in the chat. */
    val RUNNING =
        with(SheetSamples) {
            group(
                listOf(lead, glyph, running),
                Count(Activity.Edited, 2),
                Count(Activity.Ran, 1, isRunning = true),
            )
        }
    val RUNS = Working("working", Now.Doing(SheetSamples.running), SheetSamples.running.startedAt, RUNNING.id)

    val FAILED =
        with(SheetSamples) {
            group(
                listOf(
                    lead,
                    failed,
                    lead.copy(id = "repair", result = lines(0, 1)),
                    step(Step.Kind.Command, "the lint check again", failed.boxes.first(), id = "again"),
                ),
                Count(Activity.Edited, 1),
                Count(Activity.Ran, 2),
                failed = 1,
            )
        }

    val EVERY_KIND =
        group(
            SheetSamples.everyKind,
            Count(Activity.Explored, 2),
            Count(Activity.SawPictures, 1),
            Count(Activity.Edited, 1),
            Count(Activity.Wrote, 1),
            Count(Activity.Ran, 1),
        )

    /** The messages in between are steps of the group. */
    val WITH_MESSAGES =
        with(SheetSamples) {
            val box = thought.boxes.first()
            group(
                listOf(
                    step(Step.Kind.Search, "style: .agent", box),
                    step(Step.Kind.Read, "ActivityLead.swift", box),
                    step(Step.Kind.Said, LEAD, box),
                    lead,
                    glyph,
                    step(Step.Kind.Said, "Both files are changed. Now I check it with the tests.", box),
                    tests,
                ),
                Count(Activity.Explored, 2),
                Count(Activity.Edited, 2),
                Count(Activity.Ran, 1),
            )
        }

    val HELPER =
        SheetSamples
            .helper(
                "Check the Android rows",
                Step.State.Running,
                SheetSamples.doing(Step.Kind.Read, "HomeRow.kt"),
                seconds = 64,
                task =
                    "Compare the working rows of Android Home with the ones on iOS. Report differences in size, " +
                        "colour and timing. Change nothing.",
            ).copy(
                items =
                    listOf(
                        ChatSamples.group(Activity.Explored to 9),
                        ChatSamples.said("The timing is the same. The mark is 16 high on both.", isAnswer = false),
                        Working(
                            "reading",
                            Now.Doing(SheetSamples.step(Step.Kind.Read, "HomeSizes.kt", state = Step.State.Running)),
                            SheetSamples.NOW - 64_000,
                            "its group",
                        ),
                    ),
            )

    val PREVIEW = BackgroundTask("dev", "pnpm dev", "pnpm dev", SheetSamples.NOW - 250_000, hasOutput = true)

    const val PRINTED =
        "  VITE ready in 612 ms\n  Local  http://localhost:5173\n\n10:58:12 page reload src/app.tsx\n" +
            "10:58:40 hmr update src/rows.css\n10:59:03 hmr update src/rows.css\n11:00:27 GET / 200 in 14 ms\n" +
            "11:00:27 GET /src/app.tsx 200\n11:01:55 GET / 200 in 9 ms\n11:02:08 hmr update src/loader.ts\n"

    fun says(text: String) = ChatSamples.paragraph(Span(text))

    private fun strong(text: String) = Span(text, isStrong = true)

    private fun ticked(
        isDone: Boolean,
        vararg words: Span,
    ) = Item(listOf(Block.Paragraph(words.toList())), isDone)

    private fun table(vararg lines: String): Block.Table {
        val rows = lines.map { line -> line.split("|").map { listOf(Span(it)) } }
        return Block.Table(rows.first(), rows.drop(1))
    }

    /** The chart of the design, with the ground that it brings along. */
    fun chart(): ByteArray {
        val bitmap = Bitmap.createBitmap(380 * 3, 202 * 3, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        canvas.scale(3f, 3f)
        canvas.drawColor(0xFF1C1C1C.toInt())
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.color = 0xFFEBEBEB.toInt()
        paint.typeface = Typeface.create(Typeface.DEFAULT, 500, false)
        paint.textSize = 12.43f
        canvas.drawText("Start time, in seconds", 17f, 28f, paint)
        canvas.translate(17f, 40.8f)
        paint.typeface = Typeface.DEFAULT
        paint.textSize = 10f
        for ((words, y) in listOf("2.0" to 20f, "1.5" to 60f, "1.0" to 100f)) {
            paint.color = 0xFF2E2E2E.toInt()
            canvas.drawRect(24f, y - .5f, 346f, y + .5f, paint)
            paint.color = 0xFF888888.toInt()
            canvas.drawText(words, 0f, y + 4, paint)
        }
        canvas.drawText("998", 24f, 146f, paint)
        paint.textAlign = Paint.Align.RIGHT
        canvas.drawText("1007", 346f, 146f, paint)
        paint.color = 0xFFEBEBEB.toInt()
        canvas.drawCircle(342f, 116f, 4f, paint)
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = 2f
        val line = Path()
        line.moveTo(28f, 28f)
        for ((x, y) in CURVE.chunked(2)) line.lineTo(x.toFloat(), y.toFloat())
        canvas.drawPath(line, paint)
        return bitmap.asFile()
    }

    private val CURVE = listOf(64, 34, 100, 30, 136, 52, 172, 58, 208, 76, 244, 84, 280, 104, 312, 112, 342, 116)

    /** Plain shapes that stand for a photo. */
    fun photo(): ByteArray {
        val bitmap = Bitmap.createBitmap(820, 1_120, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.shader =
            LinearGradient(
                220f,
                38f,
                600f,
                1_082f,
                intArrayOf(0xFF5D7F9C.toInt(), 0xFF2B3A4A.toInt()),
                floatArrayOf(0f, .7f),
                Shader.TileMode.CLAMP,
            )
        canvas.drawPaint(paint)
        paint.shader = null
        paint.color = 0x8CFFFFFF.toInt()
        canvas.drawRoundRect(98f, 179f, 722f, 258f, 6f, 6f, paint)
        paint.color = 0x4DFFFFFF
        canvas.drawRoundRect(98f, 358f, 541f, 409f, 6f, 6f, paint)
        paint.color = 0x38000000
        canvas.drawRoundRect(98f, 493f, 656f, 963f, 12f, 12f, paint)
        return bitmap.asFile()
    }

    private fun Bitmap.asFile(): ByteArray =
        ByteArrayOutputStream().also { compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
}
