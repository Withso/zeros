package build.zeros.session.chat

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.setValue

/** A sheet or a page that a person opened. It only names what it shows, because that can change or go. */
internal data class Opened(
    val kind: Kind,
    /** The id of a message, a group, a helper, a task, a plan or an ask, or the path of a file. */
    val id: String = "",
    /** Which one of several, or the line of a file. */
    val number: Int = 0,
) {
    enum class Kind(
        val isSheet: Boolean = false,
        /** The workspace has it, and not the chat. */
        val isFile: Boolean = false,
    ) {
        /** The chat itself. */
        Messages,
        Steps(isSheet = true),
        Details(isSheet = true),
        Helper,
        Task,

        /** A plan that was decided. */
        Plan,

        /** A table or code of a message or a step, alone on the screen. */
        Wide,
        Change,

        /** The pictures of a message or a step. */
        Photos,

        /** The picture in a file of the workspace. */
        Photo(isFile = true),
        File(isFile = true),
        DraftFile(isFile = true),

        /** The plan or the changes of what the agent asks. */
        Ask(isFile = true),
    }
}

internal val MESSAGES = Opened(Opened.Kind.Messages)

/** What a person opened in a chat, one over the other. A page covers everything, and a sheet lies on a page. */
@Stable
internal class OpenedStack(
    all: List<Opened> = emptyList(),
) {
    var all: List<Opened> by mutableStateOf(all)
        private set

    val page: Opened get() = pages.last()

    /** The page that Back leads to. */
    val behind: Opened? get() = pages.dropLast(1).lastOrNull()

    private val pages: List<Opened> get() = listOf(MESSAGES) + all.filterNot { it.kind.isSheet }

    /** The sheet that lies on [page]. */
    fun sheetOn(page: Opened): Opened? {
        val place = all.indexOf(page)
        // A page that was just left has nothing on it.
        if (place < 0 && page != MESSAGES) return null
        return all.getOrNull(place + 1)?.takeIf { it.kind.isSheet }
    }

    /** The same thing is never there twice. */
    fun open(next: Opened) {
        all = all.takeWhile { it != next } + next
    }

    /** Closes [opened] and everything that lies on it. */
    fun close(opened: Opened) {
        all = all.takeWhile { it != opened }
    }

    companion object {
        val Saver: Saver<OpenedStack, Any> =
            listSaver(
                save = { stack -> stack.all.flatMap { listOf(it.kind.name, it.id, it.number.toString()) } },
                restore = { saved ->
                    OpenedStack(
                        saved.chunked(3) { (kind, id, number) ->
                            Opened(Opened.Kind.valueOf(kind), id, number.toInt())
                        },
                    )
                },
            )
    }
}
