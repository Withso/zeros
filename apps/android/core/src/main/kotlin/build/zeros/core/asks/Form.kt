package build.zeros.core.asks

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import java.time.Instant

/** What a connected tool wants filled in, with the limits it chose to share. */
public data class Form(
    override val id: String,
    override val chatId: String,
    override val agent: ServerValue<AgentId>?,
    override val executionId: String?,
    val server: String?,
    /** The public site of [server]. */
    val host: String?,
    val message: String?,
    val fields: List<Field>,
    val stopsAt: Instant?,
) : Ask {
    /** What the form is filled in with when it appears. */
    public val first: Map<String, FieldValue>
        get() = fields.mapNotNull { field -> field.first?.let { field.id to it } }.toMap()

    /** What keeps [values] from being sent, by field. A field without a value is left empty. */
    public fun problems(values: Map<String, FieldValue>): Map<String, Problem> =
        fields
            .mapNotNull { field ->
                (field.read(values[field.id]) as? Read.Wrong)?.let { field.id to it.problem }
            }.toMap()

    internal fun replies(values: Map<String, FieldValue>): List<Reply>? =
        fields.map { (it.read(values[it.id]) as? Read.Right)?.reply ?: return null }

    public enum class Problem {
        Missing,
        NotANumber,

        /** The server takes no text like this one, whatever the field is for. */
        NotAllowed,
    }

    public data class Field(
        val id: String,
        val label: String,
        val description: String?,
        val isRequired: Boolean,
        val input: Input,
        val isSecret: Boolean = false,
    ) {
        internal val first: FieldValue?
            get() =
                when (input) {
                    is Input.Text -> input.first?.let(FieldValue::Words)
                    is Input.Number -> input.first?.let(FieldValue::Words)
                    is Input.OneOf -> input.first?.let { FieldValue.Chosen(setOf(it)) }
                    is Input.SomeOf -> input.first.takeIf { it.isNotEmpty() }?.let(FieldValue::Chosen)
                    is Input.YesOrNo -> input.first?.let(FieldValue::Yes)
                    Input.Unknown -> null
                }

        internal fun read(value: FieldValue?): Read =
            when (input) {
                is Input.Text -> {
                    text(value, input)
                }

                is Input.Number -> {
                    number(value, input)
                }

                is Input.OneOf -> {
                    chosen(value, input.options, most = 1, none = null)
                }

                is Input.SomeOf -> {
                    chosen(
                        value,
                        input.options,
                        minOf(
                            Reply.MAX_OPTIONS,
                            input.maxItems ?: Reply.MAX_OPTIONS,
                        ),
                        NONE.takeIf { input.takesNone },
                        input.minItems ?: 0,
                    )
                }

                is Input.YesOrNo -> {
                    chosen((value as? FieldValue.Yes)?.let { yes(it.isOn) })
                }

                Input.Unknown -> {
                    empty
                }
            }

        private fun text(
            value: FieldValue?,
            input: Input.Text,
        ): Read {
            val words = (value as? FieldValue.Words)?.words.orEmpty().let { if (input.keepsBlanks) it else it.trim() }
            return when {
                words.isEmpty() && !(isRequired && input.takesEmpty) -> empty
                !Reply.takes(words) || !input.accepts(words) -> Read.Wrong(Problem.NotAllowed)
                else -> Read.Right(Reply(id, emptyList(), words))
            }
        }

        private fun number(
            value: FieldValue?,
            input: Input.Number,
        ): Read {
            val words = (value as? FieldValue.Words)?.words.orEmpty().trim()
            val number =
                when {
                    words.isEmpty() -> return empty
                    NUMBER.matches(words) -> words
                    WITH_COMMA.matches(words) -> words.replace(',', '.')
                    else -> return Read.Wrong(Problem.NotANumber)
                }
            if (!input.accepts(number)) return Read.Wrong(Problem.NotAllowed)
            return Read.Right(Reply(id, emptyList(), number))
        }

        private fun chosen(
            value: FieldValue?,
            options: List<Option>,
            most: Int,
            none: String?,
            least: Int = 0,
        ): Read {
            val ids = (value as? FieldValue.Chosen)?.ids ?: return empty
            val offered = options.map { it.id }.filter { it in ids }
            return when {
                offered.size != ids.size || ids.size > most || ids.size < least -> Read.Wrong(Problem.NotAllowed)
                ids.isEmpty() -> none?.let { chosen(it) } ?: empty
                else -> Read.Right(Reply(id, offered, null))
            }
        }

        private fun chosen(optionId: String?): Read = optionId?.let { Read.Right(Reply(id, listOf(it), null)) } ?: empty

        private val empty: Read
            get() = if (isRequired) Read.Wrong(Problem.Missing) else Read.Right(Reply(id, listOf(OMITTED), null))
    }

    public sealed interface Input {
        public data class Text(
            val first: String?,
            /** Nothing at all is a value too. */
            val takesEmpty: Boolean,
            val keepsBlanks: Boolean,
            val format: String? = null,
            val minLength: Int? = null,
            val maxLength: Int? = null,
        ) : Input

        public data class Number(
            val first: String?,
            val whole: Boolean = false,
            val minimum: Double? = null,
            val maximum: Double? = null,
        ) : Input

        public data class OneOf(
            val options: List<Option>,
            val first: String?,
        ) : Input

        public data class SomeOf(
            val options: List<Option>,
            val first: Set<String>,
            /** Choosing none of them is an answer, which isn't the same as leaving the field empty. */
            val takesNone: Boolean,
            val minItems: Int? = null,
            val maxItems: Int? = null,
        ) : Input

        public data class YesOrNo(
            val first: Boolean?,
        ) : Input

        /** Nothing this version can fill in. The field is never a required one and is left empty. */
        public data object Unknown : Input
    }

    public data class Option(
        val id: String,
        val label: String,
        val description: String?,
    )

    internal sealed interface Read {
        class Right(
            val reply: Reply,
        ) : Read

        class Wrong(
            val problem: Problem,
        ) : Read
    }

    internal companion object {
        const val OMITTED = "__zeros_omit__"
        const val NONE = "__zeros_empty_array__"
        const val YES = "boolean:true"
        const val NO = "boolean:false"
        private val NUMBER = Regex("""[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?""")

        /** Many keyboards have only that. Before three digits it can also stand for thousands, so that isn't one. */
        private val WITH_COMMA = Regex("""[+-]?(0?,\d+|\d+,(?!\d{3}$)\d+)""")

        fun yes(isOn: Boolean): String = if (isOn) YES else NO
    }
}

/** What the person filled in for one field. */
public sealed interface FieldValue {
    public data class Words(
        val words: String,
    ) : FieldValue {
        /** Field values stay out of logs. */
        override fun toString(): String = "Words(hidden)"
    }

    public data class Chosen(
        val ids: Set<String>,
    ) : FieldValue

    public data class Yes(
        val isOn: Boolean,
    ) : FieldValue
}
