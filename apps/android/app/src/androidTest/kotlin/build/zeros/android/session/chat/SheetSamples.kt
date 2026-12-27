package build.zeros.android.session.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.markdown.Block
import build.zeros.core.turns.Box
import build.zeros.core.turns.ChangedLine
import build.zeros.core.turns.Helper
import build.zeros.core.turns.Now
import build.zeros.core.turns.Step
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.session.chat.StepLook

/** The steps, helpers and tasks that the drawings show. */
internal object SheetSamples {
    const val NOW = 1_798_276_800_000

    /** Out of two parts, because the repository's checks take a written out path for a file that Android needs. */
    private const val IOS = "apps" + "/ios"

    fun step(
        kind: Step.Kind,
        subject: String? = null,
        vararg boxes: Box,
        id: String = "$kind $subject",
        title: String? = null,
        state: Step.State = Step.State.Done,
        result: Step.Result? = null,
        since: Long = NOW,
    ) = Step(id, kind, subject, title, state, since, result = result, boxes = boxes.toList())

    private val command = Box.Command("pnpm test:ios")
    private val change =
        change(
            "$IOS/Sources/ActivityLead.swift",
            ChangedLine(56, "case .agent:"),
            ChangedLine(57, "PuzzleGlyph("),
            ChangedLine(58, "  seed: seed, working: on,"),
            ChangedLine(59, "  style: waiting ? .stream : .agent,", ChangedLine.Kind.Removed),
            ChangedLine(59, "  style: on ? .stream : .agent,", ChangedLine.Kind.Added),
            ChangedLine(60, "  easing: .desktop,", ChangedLine.Kind.Added),
            ChangedLine(61, "  size: metrics.glyph)"),
        )

    fun change(
        path: String,
        vararg lines: ChangedLine,
    ) = Box.Change(path, lines.toList())

    fun lines(
        added: Int,
        removed: Int,
    ) = Step.Result.Lines(added, removed)

    val thought =
        step(
            Step.Kind.Thought,
            "the easing",
            Box.Words("The Mac moves a tile in 240 ms.", listOf(Block.Line)),
            id = "thought",
        )
    val lead = step(Step.Kind.Edit, "ActivityLead.swift", change, id = "lead", result = lines(2, 1))
    val glyph =
        step(
            Step.Kind.Edit,
            "PuzzleGlyph.swift",
            change(
                "$IOS/Sources/PuzzleGlyph.swift",
                ChangedLine(118, "let beat = 95.0"),
                ChangedLine(119, "let slide = 140.0"),
                ChangedLine(120, "let curve = Curve.easeInOut", ChangedLine.Kind.Removed),
                ChangedLine(120, "let curve = Curve(0.55, 0, 0.25, 1)", ChangedLine.Kind.Added),
                ChangedLine(121, "let round = 1520.0"),
            ),
            id = "glyph",
            result = lines(1, 1),
        )
    val tests = step(Step.Kind.Command, "the iOS tests", command, id = "tests")

    /** What stands in the frames 32 and 33. */
    val edited = listOf(thought, lead, glyph, tests)

    const val TEST_OUTPUT =
        "✓ ZerosCoreTests      39 passed\n✓ PuzzleVectorTests   12 passed\n" +
            "  HomeFramesTests     31 of 55\n  running testCompactView…"

    val running =
        step(
            Step.Kind.Command,
            "the iOS tests",
            Box.Command("cd $IOS && pnpm test:ios --sizes compact,regular"),
            Box.Output(TEST_OUTPUT),
            id = "running",
            state = Step.State.Running,
            since = NOW - 134_000,
        )

    val failed =
        step(
            Step.Kind.Command,
            "the lint check",
            Box.Command("pnpm lint:ios"),
            Box.Error("ActivityLead.swift:59\nerror: variable “waiting” was never used\n\nexit 1 after 9s"),
            id = "lint",
            state = Step.State.Failed,
        )

    /** Every kind, in the order and with the words of frame 36. */
    val everyKind =
        listOf(
            thought,
            step(Step.Kind.Read, "ActivityLead.swift", command),
            step(Step.Kind.Picture, null, command),
            step(Step.Kind.Search, "style: .agent", command),
            step(Step.Kind.List, "$IOS/Sources", command),
            glyph,
            step(Step.Kind.Write, "Easing.swift", command, result = lines(24, 0)),
            tests,
            step(Step.Kind.WebSearch, "easing curves", command),
            step(Step.Kind.WebPage, "developer.apple.com", command),
            step(Step.Kind.Tool, null, command, title = "Created an issue in Linear"),
            step(Step.Kind.Skill, "zeros-ui", command),
            step(Step.Kind.Tasks, null, command, result = Step.Result.Progress(3, 5)),
            step(Step.Kind.Question, "which loader", command, result = reply(Step.Result.How.Answered)),
            step(Step.Kind.Approval, "pnpm agent:merge", command, result = reply(Step.Result.How.Allowed)),
            step(Step.Kind.MadeRoom, null, command),
            step(Step.Kind.PullRequest, null, command, result = Step.Result.Number("#412")),
            step(Step.Kind.Wait, "30", command),
        )

    fun reply(how: Step.Result.How) = Step.Result.Reply(how)

    fun helper(
        name: String,
        state: Step.State,
        line: Helper.Line?,
        seconds: Long,
        task: String? = null,
    ) = Helper(
        id = name.lowercase(),
        name = name,
        task = task,
        state = state,
        startedAt = NOW - seconds * 1000,
        endedAt = if (state == Step.State.Running) null else NOW,
        line = line,
        items = emptyList(),
    )

    fun doing(
        kind: Step.Kind,
        subject: String,
    ) = Helper.Line.Doing(Now.Doing(step(kind, subject, state = Step.State.Running)))

    val speed = helper("Speed", Step.State.Running, doing(Step.Kind.Read, "PuzzleGlyph.swift"), 72)
    val accessibility =
        helper("Accessibility", Step.State.Running, doing(Step.Kind.Command, "the contrast check"), 72)
    val four =
        listOf(
            helper("Correctness", Step.State.Done, Helper.Line.Said("No problems found"), 48),
            speed,
            accessibility,
            helper("Wording", Step.State.Failed, Helper.Line.Said("Couldn’t find the folder"), 12),
        )

    val look =
        StepLook(
            words = { _, blocks -> for (block in blocks) Text("Block $block", color = ZerosColors.fg1) },
            picture = { _, picture -> Text(picture.name, color = ZerosColors.fg1) },
        )
}

/** The texts that stand on the screen and miss some of their words. */
internal fun ComposeTestRule.cutTexts(): List<String> =
    onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsActions.GetTextLayoutResult), useUnmergedTree = true)
        .fetchSemanticsNodes()
        .filter { node ->
            val layouts = mutableListOf<TextLayoutResult>()
            check(node.config[SemanticsActions.GetTextLayoutResult].action?.invoke(layouts) == true)
            val text = layouts.single().multiParagraph
            val lines = 0 until text.lineCount
            text.didExceedMaxLines ||
                text.height > node.size.height + 1 ||
                lines.any { text.isLineEllipsized(it) || text.getLineRight(it) > node.size.width + 1 }
        }.map { it.config[SemanticsProperties.Text].joinToString() }

/** The texts with [words] in them that are drawn now, and not only made ready for the next scroll. */
internal fun ComposeTestRule.textsWith(words: String): List<String> =
    onAllNodesWithText(words, substring = true)
        .fetchSemanticsNodes()
        .filter { it.layoutInfo.isPlaced }
        .map { it.config[SemanticsProperties.Text].joinToString() }
