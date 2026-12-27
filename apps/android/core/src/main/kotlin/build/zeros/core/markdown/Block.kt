package build.zeros.core.markdown

/** What an agent's words consist of, from top to bottom. */
public sealed interface Block {
    public data class Paragraph(
        val words: List<Span>,
    ) : Block

    public data class Heading(
        /** From 1, the largest. The app draws 1 and 2 large and all others small. */
        val level: Int,
        val words: List<Span>,
    ) : Block

    /** A list with dots, with numbers from [first], or with boxes to tick. */
    public data class Items(
        val items: List<Item>,
        val first: Int?,
    ) : Block

    public data class Quote(
        val blocks: List<Block>,
    ) : Block

    public data class Code(
        val language: String?,
        val text: String,
    ) : Block

    public data class Table(
        val head: List<List<Span>>,
        /** Every row has as many cells as [head]. */
        val rows: List<List<List<Span>>>,
    ) : Block

    /** Numbers that are drawn. [toTable] has the same numbers in words. */
    public data class Chart(
        val title: String,
        val unit: String?,
        val kind: Kind,
        /** What [labels] are, for example "Build". */
        val axis: String,
        /** From the left to the right. */
        val labels: List<String>,
        /** At most [MOST_SERIES], so that each one has a color of its own. */
        val series: List<Series>,
    ) : Block {
        public enum class Kind { Line, Area, Bar, Stacked }

        public data class Series(
            val name: String,
            /** One for each label. Null leaves a gap. */
            val numbers: List<Double?>,
        )

        public companion object {
            public const val MOST_SERIES: Int = 8
        }
    }

    /** A picture that stands on its own line. */
    public data class Picture(
        /** On the web, a `data:` address, or the path of a file of the workspace. */
        val address: String,
        val description: String,
    ) : Block

    /** A thin line between two parts. */
    public data object Line : Block
}

public data class Item(
    val blocks: List<Block>,
    /** Null for an item without a box. */
    val isDone: Boolean? = null,
)

/** Words that look the same from their first letter to their last. A line break is `\n`. */
public data class Span(
    /** For a file, the words on its sign. */
    val text: String,
    val isStrong: Boolean = false,
    val isSlanted: Boolean = false,
    val isStruck: Boolean = false,
    val isCode: Boolean = false,
    val target: Target? = null,
)

/** What a tap on words opens. */
public sealed interface Target {
    public data class Web(
        val address: String,
    ) : Target

    /** A file of the workspace, drawn as a small sign with its name. */
    public data class File(
        val path: String,
        val line: Int? = null,
    ) : Target
}
