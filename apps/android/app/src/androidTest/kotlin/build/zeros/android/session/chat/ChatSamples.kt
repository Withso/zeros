package build.zeros.android.session.chat

import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Item
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.Target
import build.zeros.core.turns.Activity
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.Author
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Count
import build.zeros.core.turns.Details
import build.zeros.core.turns.Group
import build.zeros.core.turns.Helpers
import build.zeros.core.turns.Now
import build.zeros.core.turns.Said
import build.zeros.core.turns.Step
import build.zeros.core.turns.TurnEnd
import build.zeros.core.turns.Turning
import build.zeros.core.turns.Unreadable
import build.zeros.core.turns.Working
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.ShownChat
import java.time.LocalDateTime
import java.time.ZoneId

/** The chats of the design. */
internal object ChatSamples {
    val NOW: Long =
        LocalDateTime
            .of(2026, 12, 16, 9, 20)
            .atZone(ZoneId.systemDefault())
            .toInstant()
            .toEpochMilli()

    val STARTED: Long =
        LocalDateTime
            .of(2026, 12, 9, 16, 12)
            .atZone(ZoneId.systemDefault())
            .toInstant()
            .toEpochMilli()

    val DETAILS =
        Details(
            finishedAt = NOW,
            workedFor = 200_000,
            model = "Opus 5.6",
            effort = "High",
            read = 48_210,
            readFromMemory = 312_400,
            written = 6_120,
            cost = .94,
        )

    fun asked(
        text: String,
        id: String = text,
        attachments: List<Attachment> = emptyList(),
        author: Author? = null,
        isOnItsWay: Boolean = false,
    ) = Asked(id, text, NOW, attachments, author, isOnItsWay)

    fun group(
        vararg counts: Pair<Activity, Int>,
        id: String = counts.joinToString { "${it.first} ${it.second}" },
    ) = Group(id, emptyList(), counts.map { (activity, times) -> Count(activity, times) })

    /** Plain words, or blocks as in Markdown. */
    fun said(
        text: String,
        vararg blocks: Block = arrayOf(paragraph(Span(text))),
        isAnswer: Boolean = true,
        id: String = text,
    ) = Said(id, text, blocks.toList(), NOW, isAnswer)

    fun end(
        said: Said,
        details: Details? = DETAILS,
    ) = TurnEnd("end of ${said.id}", said.text, details)

    fun working(
        now: Now,
        seconds: Long? = null,
        opens: String? = null,
        id: String = "working",
    ) = Working(id, now, seconds?.let { NOW - it * 1_000 }, opens)

    fun turning(what: Turning.Change) = Turning("$what", what)

    fun paragraph(vararg words: Span) = Block.Paragraph(words.toList())

    fun dots(
        vararg items: List<Span>,
        first: Int? = null,
    ) = Block.Items(items.map { Item(listOf(Block.Paragraph(it))) }, first)

    private fun strong(
        name: String,
        words: String,
    ) = listOf(Span(name, isStrong = true), Span(words))

    private fun file(name: String) = Span(name, target = Target.File(name))

    fun messages(
        vararg items: ChatItem,
        startedAt: Long? = null,
    ) = ChatContentState.Messages(ShownChat(ChatPage(items.toList(), startedAt)))

    private val LOADER_WORDS =
        arrayOf(
            Span("It is already in the app. "),
            Span("PuzzleGlyph", isCode = true),
            Span(" draws it with the same pattern and the same timing as the Mac:"),
        )
    private val TIMES =
        dots(
            strong("Beat:", " a new row starts every 95 ms"),
            strong("Slide:", " each row moves one tile in 140 ms"),
            strong("Cycle:", " 1,520 ms for a full pass"),
        )

    val Q1 = asked("how does the run stream loader work on iOS?")
    val EXPLORED_4 = group(Activity.Explored to 4)
    val A1 = said("It is already in the app.", paragraph(*LOADER_WORDS), TIMES)
    val Q2 = asked("use it for the working rows, and match the desktop easing")
    val EDITED_2_RAN_1 = group(Activity.Edited to 2, Activity.Ran to 1)
    val A2 =
        said("Done. Working rows now use the run stream, with the easing of the Mac. All 51 tests pass.")

    /** The first frame. */
    val FINISHED = listOf(Q1, EXPLORED_4, A1, end(A1), Q2, EDITED_2_RAN_1, A2, end(A2))

    /** The frame with the menu of an answer leaves the buttons out. */
    val WITHOUT_FOOTERS = FINISHED.dropLast(1).map { if (it is TurnEnd) it.copy(answer = "") else it }

    val RUNNING = asked("use run stream for the working rows, and match the desktop easing")

    private val THREE_PLACES =
        arrayOf(
            paragraph(Span("There are three places where a loader shows today:")),
            dots(
                listOf(Span("The rows on Home, while an agent works")),
                listOf(Span("The top of a list, while the app gets the news")),
                listOf(Span("The start of the app")),
                first = 1,
            ),
            paragraph(
                Span(
                    "The first one is the agent puzzle, the other two are the run stream. On the Mac both exist as " +
                        "well, and they mean different things: the puzzle says that an agent works, the stream says " +
                        "that the app itself is busy.",
                ),
            ),
            paragraph(
                Span(
                    "So I would not mix them. If you want the stream in the rows, the smallest change is one line in ",
                ),
                file("ActivityLead.swift"),
                Span(", and the snapshots have to be made again."),
            ),
        )

    /** Its first lines are above the screen where the person reads. */
    val LONG_ANSWER = said("There are three places where a loader shows today:", *THREE_PLACES)
    private val PULL_TO_REFRESH =
        said("It uses the run stream too, 20 points high and grey. It fades in while you pull.")

    val LONG =
        listOf(
            LONG_ANSWER,
            end(LONG_ANSWER),
            asked("ok, and what about the pull to refresh?"),
            group(Activity.Explored to 3),
            PULL_TO_REFRESH,
            end(PULL_TO_REFRESH),
        )

    val LONG_MESSAGE =
        asked(
            "The list on Home feels good now. For the chat I want the same calm: small text, no boxes around " +
                "everything, and only the parts that need me may be loud. Please look at the Mac first, then at the " +
                "old drawings, and write down every case before you draw. When something is not possible yet because " +
                "the server doesn’t send it, give the case a mark and go on with the next one. I look at all of them " +
                "in the evening.",
        )

    /** The words of frame 146, without the list. */
    val WITH_SOMETHING_NEW: List<ChatItem>
        get() {
            val answer = said("It is already in the app.", paragraph(*LOADER_WORDS))
            return listOf(Q1, EXPLORED_4, answer, Unreadable("new"), end(answer), Q2, EDITED_2_RAN_1, A2, end(A2))
        }

    val BEING_WRITTEN =
        said(
            "Done.",
            paragraph(Span("Done. Working rows now use the run stream, with the easing of the Mac.")),
            paragraph(Span("What changed:")),
            dots(
                listOf(file("ActivityLead.swift"), Span(" picks the stream while an agent works")),
                listOf(file("PuzzleGlyph.swift"), Span(" has the new curve")),
                listOf(Span("The snapshots are made aga")),
            ),
        ).copy(isBeingWritten = true)

    fun step(
        kind: Step.Kind,
        subject: String? = null,
        title: String? = null,
    ) = Step("step", kind, subject, title, Step.State.Running, NOW)

    /** Takes the place of what others draw. */
    val HELPERS = Helpers("helpers", emptyList())

    /** A chat with [count] turns of three lines, the first with the number [from]. */
    fun turns(
        count: Int,
        from: Int = 0,
    ): List<ChatItem> =
        (from until from + count).flatMap {
            listOf(
                asked("question $it"),
                group(Activity.Explored to it + 1, id = "group $it"),
                said("answer $it. ${"It has a few more words, so it needs more than one line. ".repeat(it % 4 + 1)}"),
            )
        }
}
