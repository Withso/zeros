package build.zeros.session.above

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Form
import build.zeros.core.asks.Pick
import build.zeros.core.asks.Question
import build.zeros.core.asks.WaitingAsk

/**
 * What the person has chosen and written so far, for everything that waits in one session. It lives as long as the
 * session is kept. Only ordinary fields and partial answers can be restored from disk.
 */
@Stable
public class AskDrafts(
    private val saved: (Form) -> Map<String, String> = { emptyMap() },
    private val restored: (Question) -> Map<String, Pick> = { emptyMap() },
    private val remember: (Question, Map<String, Pick>) -> Unit = { _, _ -> },
) {
    private val questions = HashMap<String, QuestionDraft>()
    private val forms = HashMap<String, FormDraft>()

    /** The same one for as long as the question stays the same, also when it comes again after a reconnect. */
    public fun of(ask: Question): QuestionDraft =
        questions[ask.id]?.takeIf { it.matches(ask) } ?: QuestionDraft(ask, restored(ask), remember).also {
            questions[ask.id] = it
        }

    public fun of(ask: Form): FormDraft =
        forms[ask.id]?.takeIf { it.matches(ask) } ?: FormDraft(ask, saved(ask)).also { forms[ask.id] = it }

    /** Once submitted, the desk takes care of returning words if delivery fails. */
    internal fun submitted(id: String) {
        questions[id]?.submitted()
    }

    /** Forgets the rest, so that a secret goes with its card. */
    public fun keep(waiting: List<WaitingAsk>) {
        val asks = waiting.associate { it.ask.id to it.ask }
        questions.entries.removeAll { (id, draft) ->
            val ask = asks[id]
            ask !is Question || !draft.matches(ask)
        }
        forms.entries.removeAll { (id, draft) ->
            val ask = asks[id]
            ask !is Form || !draft.matches(ask)
        }
    }
}

/** The answer to a [Question] while it is being made. One item of it is in front at a time. */
@Stable
public class QuestionDraft(
    ask: Question,
    restored: Map<String, Pick> = emptyMap(),
    private val remember: (Question, Map<String, Pick>) -> Unit = { _, _ -> },
) {
    private val question = ask

    // An earlier secret can only be edited by leaving this page. Count the navigation without copying the secret.
    internal var revision: Long = 0
        private set
    internal val items: List<Question.Item> = ask.items

    internal fun matches(ask: Question): Boolean = question == ask.copy(stopsAt = question.stopsAt, skipsAt = question.skipsAt)

    private val picks = mutableStateMapOf<String, Pick>().apply { items.forEach { put(it.id, it.first.shareable(it)) } }

    private val written = mutableSetOf<String>()

    init {
        for (item in items) {
            if (item.isSecret) continue
            val pick = restored[item.id] ?: continue
            picks[item.id] = pick
            if (pick.words != null) written += item.id
        }
    }

    private fun save() {
        if (items.size == 1) return
        val partial = items.filterNot { it.isSecret }.mapNotNull { item ->
            val pick = picks.getValue(item.id)
            if (item.id !in written && pick.options == item.first.options) return@mapNotNull null
            item.id to if (item.id in written) pick else pick.copy(words = null)
        }
        remember(question, partial.toMap())
    }

    internal fun submitted() {
        revision++
        written.clear()
        if (items.size > 1) remember(question, emptyMap())
    }

    internal fun editingInField() {
        revision++
        written -= item.id
        save()
    }

    /** Where a secret is written. It stands nowhere else until it is sent. */
    private val secrets =
        items.filter { it.isSecret && it.takesWords }.associate { it.id to TextFieldState(it.suggestion.orEmpty()) }

    /** The item in front, from 0. */
    internal var page: Int by mutableIntStateOf(0)
        private set

    /**
     * The message field is open for an answer. The screen says so when that field opens and when it closes, and closes it
     * when this turns false by itself.
     */
    public var isWriting: Boolean by mutableStateOf(false)

    /** Send can wait on an earlier save. Later choices belong to the next answer. */
    internal fun unchanged(): () -> Boolean {
        val at = page
        val selected = picks.toMap()
        val fields = secrets.mapValues { it.value.text }
        return { page == at && selected == picks && secrets.all { (id, field) -> fields[id] == field.text } }
    }

    /** The person writes a secret in the card. The screen leaves the message field out for that long. */
    public var isTypingSecret: Boolean by mutableStateOf(false)
        internal set

    /** Whether [FoldedQuestion] stands in place of the card. A secret has its field in the card, so that one stays. */
    public val isFolded: Boolean get() = isWriting && !item.isSecret

    /** Whether what is sent from the message field is the answer to the item in front. If not, it is a message. */
    public val takesFieldWords: Boolean get() = item.takesWords && !item.isSecret

    /** The person's own words for the item in front, for the message field to begin with. Never a secret. */
    public val words: String? get() = picks[item.id]?.words?.takeIf { it.isNotBlank() }

    /**
     * Takes [words] from the message field as the answer to the item in front. Then the next one comes, or this gives the
     * whole answer to send. Words that are no answer change nothing.
     */
    public fun write(words: String): Answer.Picks? {
        if (!takesFieldWords) return null
        val pick = item.write(pick, words.takeIf { it.isNotBlank() || item.takesEmptyWords })
        if (!item.takes(pick)) return null
        revision++
        picks[item.id] = pick
        written += item.id
        if (isLast) return answer
        save()
        next()
        isWriting = false
        return null
    }

    internal val item: Question.Item get() = items[page]
    internal val pick: Pick get() = pick(item)
    internal val secret: TextFieldState? get() = secrets[item.id]
    internal val isLast: Boolean get() = page == items.lastIndex

    /** Whether the item in front has an answer that the server takes. */
    internal val isAnswered: Boolean get() = item.takes(pick)

    /** Null while an item has no answer yet. */
    internal val answer: Answer.Picks?
        get() =
            if (items.all { it.takes(pick(it)) }) Answer.Picks(items.associate { it.id to pick(it) }) else null

    internal fun choose(optionId: String) {
        revision++
        picks[item.id] = item.tap(pick, optionId).shareable(item)
        if (!item.takesSeveral) secret?.clearText()
        save()
    }

    /** Takes the person's own words back. What is chosen with them stays. */
    internal fun removeWords() {
        revision++
        picks[item.id] = pick.copy(words = null)
        written -= item.id
        save()
    }

    /** One item is answered after the other, so the last one never waits for one before. */
    internal fun next() {
        if (isAnswered && !isLast) {
            revision++
            page++
        }
    }

    internal fun back() {
        if (page > 0) {
            revision++
            page--
        }
    }

    private fun pick(item: Question.Item): Pick {
        val pick = picks[item.id] ?: Pick()
        val secret = secrets[item.id]?.text ?: return pick
        // An option that was chosen counts again when the field is empty.
        return if (secret.isEmpty() && pick.options.isNotEmpty()) pick else item.write(pick, secret.toString())
    }

    private fun Pick.shareable(item: Question.Item): Pick = if (item.isSecret) copy(words = null) else this
}
