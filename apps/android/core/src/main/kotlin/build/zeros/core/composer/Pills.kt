package build.zeros.core.composer

import build.zeros.core.WireJson
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** What the agent reads in place of a pill, letter for letter as the Mac writes it. */
public val Pill.written: String
    get() =
        when (this) {
            is Pill.File -> "`$path`"
            is Pill.Folder -> "`$path/`"
            is Pill.Command -> "/$name"
            is Pill.Skill -> "/$name"
            is Pill.PullRequest -> "#$number"
        }

/** What stands on a pill. */
public val Pill.label: String
    get() =
        when (this) {
            is Pill.File -> path.name
            is Pill.Folder -> "${path.name}/"
            is Pill.Command -> written
            is Pill.Skill -> label
            is Pill.PullRequest -> written
        }

/** What a person can copy to find it again. Null for a command, which lies nowhere. */
public val Pill.place: String?
    get() =
        when (this) {
            is Pill.File -> path
            is Pill.Folder -> "$path/"
            is Pill.Command -> null
            is Pill.Skill -> path
            is Pill.PullRequest -> url
        }

/** Every skill's file has the same name, so its folder says which one it is. */
private val String.name: String
    get() = substringAfterLast('/').let { if (it == "SKILL.md" && '/' in this) substringBeforeLast('/').name else it }

/** A long name keeps its beginning and its end, which says what kind of file it is. [fits] measures it. */
public fun String.cutInTheMiddle(fits: (String) -> Boolean): String {
    if (fits(this)) return this
    val kept = (length - 1 downTo 2).firstOrNull { fits(cutTo(it)) } ?: return "…"
    return cutTo(kept)
}

private fun String.cutTo(kept: Int): String {
    val end = kept * 3 / 7
    val head = take(kept - end).dropLastWhile { it.isHighSurrogate() }
    val tail = takeLast(end).dropWhile { it.isLowSurrogate() }
    return "$head…$tail"
}

/** The words of the field with its cursor, or with what is selected from [start] to [end]. */
public data class EditedWords(
    val words: Words,
    val start: Int,
    val end: Int = start,
) {
    /** The pill and a space behind it, so a person can write on. */
    public fun insert(pill: Pill): EditedWords {
        val mark = words.freeMark() ?: return this
        val marked = words.copy(pills = words.pills + (mark to pill))
        val spaced = words.text.getOrNull(end)?.isWhitespace() == true
        val inserted = copy(words = marked).insertText(if (spaced) "$mark" else "$mark ")
        return if (spaced) EditedWords(inserted.words, inserted.start + 1) else inserted
    }

    /** Text of another app. One of its characters could look like a pill of this message, so those are left out. */
    public fun insert(text: String): EditedWords = insertText(text.filterNot { it in Words.Marks })

    /** Words copied inside Zeros. Each of their pills gets a mark that is free here. */
    public fun insert(copied: Words): EditedWords {
        var target = words
        val text =
            buildString {
                for (letter in copied.text) {
                    val pill = copied.pills[letter]
                    val mark = pill?.let { target.freeMark() }
                    if (pill != null && mark != null) target = target.copy(pills = target.pills + (mark to pill))
                    if (letter !in Words.Marks) append(letter) else mark?.let(::append)
                }
            }
        return copy(words = target).insertText(text)
    }

    /**
     * The pill that a press of delete would take away. The press only selects it, and the next one takes away what is
     * selected, so no pill is lost by accident.
     */
    public val pillToSelect: Int?
        get() = (start - 1).takeIf { start == end && words.pillAt(it) != null }

    private fun insertText(text: String) =
        EditedWords(words.copy(text = words.text.replaceRange(start, end, text)), start + text.length)
}

public fun Words.pillAt(index: Int): Pill? = text.getOrNull(index)?.let(pills::get)

/** The words with every pill written out. */
public val Words.written: String
    get() = expand { it.written }

/** Clipboard text is ordinary text. Only messages sent to the agent quote paths as code. */
public val Words.plain: String
    get() = expand { if (it is Pill.File || it is Pill.Folder) it.place.orEmpty() else it.written }

private inline fun Words.expand(render: (Pill) -> String): String =
    buildString {
        for (letter in text) {
            val pill = pills[letter]
            if (pill != null) {
                append(render(pill))
            } else if (letter !in Words.Marks) {
                append(letter)
            }
        }
    }

/** From [start] to [end], with only the pills in it. */
public fun Words.part(
    start: Int,
    end: Int,
): Words = text.substring(start, end).let { part -> Words(part, pills.filterKeys(part::contains)) }

private fun Words.freeMark(): Char? =
    Words.Marks.firstOrNull { it !in pills } ?: Words.Marks.firstOrNull { it !in text }

/**
 * Copied words as Zeros writes them beside the plain text of [written], so a paste brings the pills back. [home] is what
 * their names belong to: the repository, or the workspace when it has several. Elsewhere they are plain words.
 */
@Serializable
public data class CopiedWords(
    val home: String,
    val words: Words,
    private val version: Int = VERSION,
) {
    public fun encoded(): String = json.encodeToString(this)

    public fun at(home: String): Words = if (home.isNotEmpty() && home == this.home) words else Words(words.plain)

    public companion object {
        private const val VERSION = 1
        private const val LONGEST = 2_000_000
        private val json = Json(WireJson) { encodeDefaults = true }

        /** Null for anything else: any app can write to the clipboard. */
        public fun decoded(text: String): CopiedWords? {
            if (text.length > LONGEST) return null
            val copied =
                try {
                    json.decodeFromString<CopiedWords>(text)
                } catch (_: IllegalArgumentException) {
                    return null
                }
            return copied.takeIf {
                it.version == VERSION &&
                    it.words.pills.keys
                        .all(Words.Marks::contains)
            }
        }
    }
}
