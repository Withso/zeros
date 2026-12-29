package build.zeros.core.asks

import build.zeros.core.ServerValue
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import java.time.Instant

/** Claude is told to write it behind the option it would take. */
private val RECOMMENDED = Regex("""\s*\(recommended\)\s*$""", RegexOption.IGNORE_CASE)

private val String.isRecommended: Boolean get() = RECOMMENDED.containsMatchIn(this)

/** A label without the mark, which the card shows its own way. */
internal val String.plainLabel: String get() = replace(RECOMMENDED, "").ifEmpty { this }

/** Reads `AGENT_QUESTION_REQUEST`: a question, a form, or Codex' way to ask for a tool. */
internal class QuestionReader(
    private val frame: JsonObject,
    private val chatId: String,
    private val now: Instant,
) {
    private val request = frame.child("request") ?: NOTHING
    private val agent = AskFrame.agent(frame["agentId"])
    private val executionId = request.words("executionId") ?: request.words("sessionId")
    private val specs = request.children("questions")
    private val agentWaits = request.flag("blocking") != false

    /** By the phone's own clock, which can be wrong. */
    private val deadline: Instant? =
        request.number("expiresAt")?.let { end ->
            val left = end - (frame.number("timestamp") ?: now.toEpochMilli())
            now.plusMillis(left.coerceIn(0, LONGEST_WAIT))
        }

    fun read(): AskFrame.Asked? {
        val questionId = frame.words("questionId") ?: return null
        val nativeRequestId = request.words("nativeRequestId")
        val ids = specs.mapNotNull { it.text("id") }
        val isWhole = executionId != null && ids.isNotEmpty() && ids.toSet().size == specs.size
        val id = AskFrame.QUESTION + questionId
        val ask = if (isWhole) form(id) ?: approval(id) ?: question(id) else null
        val route =
            executionId?.let {
                val approvalId = ids.firstOrNull().takeIf { ask is Approval }
                Route.OfQuestion(chatId, it, questionId, nativeRequestId, approvalId)
            }
        return AskFrame.Asked(
            ask = ask ?: Unknown(id, chatId, agent, executionId, specs.firstNotNullOfOrNull { it.words("prompt") }),
            route = route.takeIf { ask != null },
            nativeRequestId = nativeRequestId,
            toolCallId = request.words("toolCallId") ?: questionId,
        )
    }

    private fun question(id: String): Question? =
        Question(
            id = id,
            chatId = chatId,
            agent = agent,
            executionId = executionId,
            items = specs.map { questionItem(it) ?: return null },
            agentWaits = agentWaits,
            skipsAt = deadline.takeUnless { agentWaits },
            stopsAt = deadline.takeIf { agentWaits },
            canDecline = request.flag("allowDecline") == true,
        )

    /** Null for one without any way to answer. */
    private fun form(id: String): Form? {
        val head = request.child("mcpForm") ?: return null
        return Form(
            id = id,
            chatId = chatId,
            agent = agent,
            executionId = executionId,
            server = head.words("server") ?: specs.first().words("header"),
            host = head.words("host"),
            message = head.words("message"),
            fields = specs.map { field(it) ?: return null },
            stopsAt = deadline.takeIf { agentWaits },
        )
    }

    private fun field(spec: JsonObject): Form.Field? {
        val about = spec.child("mcpField") ?: return null
        val isRequired = options(spec).none { it.text("id") == Form.OMITTED }
        val input = input(spec, about)
        if (isRequired && input == Form.Input.Unknown) return null
        val id = spec.text("id").orEmpty()
        return Form.Field(
            id,
            about.words("label") ?: id,
            about.words("description"),
            isRequired,
            input,
            spec.flag("secret") == true,
        )
    }

    private fun input(
        spec: JsonObject,
        about: JsonObject,
    ): Form.Input {
        val type = about.text("type")

        fun limit(key: String) = (about[key] as? JsonPrimitive)?.takeUnless { it.isString }?.doubleOrNull
        val defaults = spec.texts("defaultOptionIds").toSet()
        val options =
            options(spec).filter { it.text("id") != Form.OMITTED && it.text("id") != Form.NONE }.map {
                val id = it.text("id").orEmpty()
                Form.Option(id, it.words("label") ?: id, it.words("description"))
            }
        val chosen = options.map { it.id }.filter { it in defaults }
        val words = spec.text("defaultFreeText")?.takeIf { it.isNotEmpty() }
        val takesNone = options(spec).any { it.text("id") == Form.NONE }
        val keepsBlanks = spec.flag("preserveFreeText") == true
        val takesEmpty = spec.flag("allowEmptyFreeText") == true
        return when {
            options.isNotEmpty() && options.all { it.id == Form.YES || it.id == Form.NO } -> {
                Form.Input.YesOrNo(chosen.firstOrNull()?.let { it == Form.YES })
            }

            spec.flag("multiSelect") == true && (options.isNotEmpty() || takesNone) -> {
                Form.Input.SomeOf(
                    options,
                    chosen.toSet(),
                    takesNone,
                    about.number("minItems")?.toInt(),
                    about.number("maxItems")?.toInt(),
                )
            }

            options.isNotEmpty() -> {
                Form.Input.OneOf(options, chosen.firstOrNull())
            }

            spec.flag("allowOther") != true -> {
                Form.Input.Unknown
            }

            // On older servers only text fields preserve spaces or take empty strings.
            type == "integer" || type == "number" ||
                (type == null && !keepsBlanks && !takesEmpty && about.text("format") == null) -> {
                Form.Input.Number(words, type == "integer", limit("minimum"), limit("maximum"))
            }

            else -> {
                Form.Input.Text(
                    words,
                    takesEmpty,
                    keepsBlanks,
                    about.text("format"),
                    about.number("minLength")?.toInt(),
                    about.number("maxLength")?.toInt(),
                )
            }
        }
    }

    /** Codex asks for a connected tool with a question whose options each answer at once. */
    private fun approval(id: String): Approval? {
        val spec = specs.singleOrNull()?.takeIf { it.text("presentation") == "one_click_approval" } ?: return null
        val choices =
            options(spec).map { option ->
                val optionId = option.text("id")
                val kind = if (optionId == "accept") Approval.Kind.Once else Approval.Kind.Always
                Approval.Choice(optionId, option.words("label"), ServerValue.Known(kind), lasts = optionId != "accept")
            }
        if (choices.isEmpty()) return null
        val title = spec.words("approvalPrompt")
        val prompt = spec.words("prompt")
        return Approval(
            id = id,
            chatId = chatId,
            agent = agent,
            executionId = executionId,
            title = title ?: prompt,
            action =
                Approval.Action.Tool(
                    server = spec.words("header"),
                    name = null,
                    canMakeChanges = null,
                    account = null,
                    origin = spec.words("approvalTarget"),
                    values = emptyList(),
                    // The text for the transcript goes on with the tool and its values.
                    about = title?.let { prompt?.substringAfter(it, "") }?.trim()?.takeIf { it.isNotEmpty() },
                ),
            extras = emptyList(),
            choices = choices,
            deny = Approval.Choice(null, null, ServerValue.Known(Approval.Kind.Deny), lasts = false),
            isExplicit = false,
        )
    }

    private companion object {
        /** Longer than any server waits, in milliseconds. */
        const val LONGEST_WAIT = 24L * 60 * 60 * 1000
    }
}

internal fun questionItem(spec: JsonObject): Question.Item? {
    val several = spec.flag("multiSelect") == true
    val defaults = spec.texts("defaultOptionIds")
    val options = options(spec)
    val recommended = options.filter { it.words("label")?.isRecommended == true }.mapNotNull { it.text("id") }
    val chosen = if (several) defaults else defaults.ifEmpty { recommended }.take(1)
    val takesWords = spec.flag("allowOther") ?: options.isEmpty()
    if (options.isEmpty() && !takesWords) return null
    return Question.Item(
        id = spec.text("id").orEmpty(),
        prompt = spec.text("prompt").orEmpty(),
        header = spec.words("header"),
        options =
            options.map { option ->
                val optionId = option.text("id").orEmpty()
                Question.Option(
                    id = optionId,
                    label = option.words("label")?.plainLabel ?: optionId,
                    description = option.words("description"),
                    preview = option.words("preview"),
                    isRecommended = optionId in defaults || optionId in recommended,
                    isPreselected = optionId in chosen,
                    isExclusive = option.flag("exclusive") == true,
                    link =
                        option
                            .child("externalAction")
                            ?.takeIf { it.text("kind") == "open-url" }
                            ?.words("url")
                            ?.takeIf { it.startsWith("https://") },
                )
            },
        takesSeveral = several,
        takesWords = takesWords,
        isSecret = spec.flag("secret") == true,
        suggestion = spec.text("defaultFreeText")?.takeIf { takesWords && it.isNotEmpty() },
        takesEmptyWords = spec.flag("allowEmptyFreeText") == true,
        keepsBlanks = spec.flag("preserveFreeText") == true,
    )
}

private fun options(spec: JsonObject): List<JsonObject> =
    spec.children("options").filter { it.text("id") != null }.distinctBy { it.text("id") }
