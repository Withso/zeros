package build.zeros.core.composer

import build.zeros.core.home.PullRequestState

/** Words of a row, with the letters a person typed to draw them bold. */
public data class Lettered(
    val text: String,
    val typed: List<IntRange> = emptyList(),
)

/** One row of a list. */
public sealed interface Suggestion {
    public val title: Lettered
    public val detail: Lettered

    public data class File(
        val path: String,
        override val title: Lettered,
        override val detail: Lettered,
    ) : Suggestion

    public data class Folder(
        val path: String,
        override val title: Lettered,
        override val detail: Lettered,
        /** What a tap does to it. */
        val use: Use,
    ) : Suggestion {
        public enum class Use {
            /** It becomes a pill. */
            Take,

            /** The one a person is in. It becomes a pill, and its row says that this is the whole folder. */
            TakeWhole,

            /** The list goes on inside it. */
            Open,
        }
    }

    public data class Command(
        val command: SlashCommand,
        override val title: Lettered,
        override val detail: Lettered,
        /** What a tap does at once. Null when it becomes a pill, and a person writes on behind it. */
        val act: CommandAct?,
    ) : Suggestion

    public data class PullRequest(
        val pill: Pill.PullRequest,
        val state: PullRequestState,
        override val title: Lettered,
        override val detail: Lettered,
    ) : Suggestion
}

/** What a tap on a row leaves in the field, and what else it does. */
public data class Picked(
    val edited: EditedWords,
    val act: CommandAct? = null,
)

/** The row takes the place of what was [typed]. */
public fun Words.pick(
    row: Suggestion,
    typed: Typed,
): Picked {
    val place = EditedWords(this, typed.start, typed.end)
    return when (row) {
        is Suggestion.File -> {
            Picked(place.insert(Pill.File(row.path)))
        }

        is Suggestion.Folder -> {
            if (row.use == Suggestion.Folder.Use.Open) {
                Picked(place.insert("@${row.path}/"))
            } else {
                Picked(place.insert(Pill.Folder(row.path)))
            }
        }

        is Suggestion.Command -> {
            if (row.act == null) Picked(place.insert(row.command.pill)) else Picked(place.insert(""), row.act)
        }

        is Suggestion.PullRequest -> {
            Picked(place.insert(row.pill))
        }
    }
}

/** Inside a folder a row shows its path from there on, elsewhere its name and then where it lies. */
internal fun PathMatch.row(query: String): Suggestion {
    val asked = query.asPathQuery()
    val isInside = '/' in asked
    val shown = if (entry.isFolder) "${entry.path}/" else entry.path
    val nameStart = if (isInside) 0 else entry.path.lastIndexOf('/') + 1
    // Every row has the folder's own letters, so they tell nothing.
    val bold = letters.takeUnless { asked.endsWith('/') }.orEmpty()
    val title = Lettered(shown.substring(nameStart), bold.within(nameStart, shown.length))
    val folder = maxOf(nameStart - 1, 0)
    val detail = Lettered(entry.path.take(folder), bold.within(0, folder))
    if (!entry.isFolder) return Suggestion.File(entry.path, title, detail)
    val use =
        when {
            !isInside -> Suggestion.Folder.Use.Take
            asked.endsWith('/') && score == 0 -> Suggestion.Folder.Use.TakeWhole
            else -> Suggestion.Folder.Use.Open
        }
    return Suggestion.Folder(entry.path, title, detail, use)
}

private fun List<IntRange>.within(
    start: Int,
    end: Int,
): List<IntRange> =
    mapNotNull { run ->
        val from = maxOf(run.first, start)
        val to = minOf(run.last, end - 1)
        (from - start..to - start).takeIf { from <= to }
    }

internal fun SlashCommand.row(
    agent: String,
    query: String,
): Suggestion.Command {
    val act = if (kind == SlashCommand.Kind.Command) CommandAct.of(agent, name) else null
    // A slip must not put a chat away, so it takes the whole name or Send.
    val actsNow = act != CommandAct.Clear || query == name
    val sign = if (kind == SlashCommand.Kind.Command) "/" else ""
    return Suggestion.Command(this, sign.with(title, query), Lettered(description), act.takeIf { actsNow })
}

/** Null when neither the number nor the title fits. */
internal fun PullRequestAnswer.row(query: String): Suggestion.PullRequest? {
    val number = number.toString()
    val inTitle = title.indexOf(query, ignoreCase = true)
    val fitsNumber = number.startsWith(query)
    if (!fitsNumber && inTitle < 0) return null
    return Suggestion.PullRequest(
        pill = Pill.PullRequest(this.number, title, url),
        state = shown,
        title = if (fitsNumber) "#".with(number, query) else Lettered("#$number"),
        detail =
            Lettered(
                title,
                if (query.isEmpty() ||
                    fitsNumber
                ) {
                    emptyList()
                } else {
                    listOf(inTitle until inTitle + query.length)
                },
            ),
    )
}

/** The sign was typed too, so it is bold with the letters right behind it. */
private fun String.with(
    name: String,
    query: String,
): Lettered {
    val at = name.indexOf(query, ignoreCase = true)
    if (query.isEmpty() || at < 0) return Lettered(this + name)
    val from = if (at == 0) 0 else length + at
    return Lettered(this + name, listOf(from until length + at + query.length))
}
