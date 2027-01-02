package build.zeros.session.above

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalMinimumInteractiveComponentSize
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.hintText
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.FieldValue
import build.zeros.core.asks.Form
import build.zeros.core.asks.WaitingAsk
import build.zeros.design.ShortWords
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosSwitch
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlinx.coroutines.flow.collectLatest
import build.zeros.design.R as DesignR

/** A [Form] while it is being filled in. */
@Stable
public class FormDraft(
    private val ask: Form,
    saved: Map<String, String> = emptyMap(),
) {
    internal fun matches(form: Form): Boolean = form.copy(stopsAt = ask.stopsAt) == ask

    internal val fields: List<Form.Field> = ask.fields
    private val picked = mutableStateMapOf<String, Boolean>()
    private val chosen = mutableStateMapOf<String, FieldValue>()
    private val texts = HashMap<String, TextFieldState>()

    /** How often somebody wanted to send it while something was wrong. From the first time on, each field says so. */
    internal var checks: Int by mutableIntStateOf(0)
        private set

    init {
        val first = ask.first
        for (field in fields) {
            val value = first[field.id]
            if (field.input is Form.Input.Text || field.input is Form.Input.Number) {
                val restored = if (field.isSecret) null else saved[field.id]
                texts[field.id] = TextFieldState(restored ?: (value as? FieldValue.Words)?.words.orEmpty())
            } else {
                (value ?: field.untouched)?.let { chosen[field.id] = it }
            }
        }
    }

    internal val written: Map<String, String>
        get() =
            buildMap {
                val first = ask.first
                for (field in fields) {
                    if (field.isSecret) continue
                    val words = texts[field.id]?.text?.toString() ?: continue
                    if (words != (first[field.id] as? FieldValue.Words)?.words.orEmpty()) put(field.id, words)
                }
            }

    internal fun picked(field: Form.Field) {
        picked[field.id] = true
    }

    internal fun text(field: Form.Field): TextFieldState = texts.getValue(field.id)

    internal fun value(field: Form.Field): FieldValue? = chosen[field.id]

    /** Leaves the field empty without a [value]. */
    internal fun set(
        field: Form.Field,
        value: FieldValue?,
    ) {
        if (value == null) chosen.remove(field.id) else chosen[field.id] = value
    }

    /** Check a picker when confirmed, and the entire form on Send. */
    internal val problems: Map<String, Form.Problem>
        get() = ask.problems(values).filterKeys { checks > 0 || it in picked }

    /** Null while a field is missing or wrong. */
    internal val answer: Answer.Values?
        get() = values.takeIf { ask.problems(it).isEmpty() }?.let { Answer.Values(it) }

    internal fun check() {
        checks++
    }

    private val values: Map<String, FieldValue>
        get() = chosen + texts.mapValues { FieldValue.Words(it.value.text.toString()) }

    /** What a control says before anyone touched it. A field that isn't needed is left empty instead. */
    private val Form.Field.untouched: FieldValue?
        get() =
            when (val input = input) {
                is Form.Input.YesOrNo -> FieldValue.Yes(false)
                is Form.Input.SomeOf -> if (input.takesNone) FieldValue.Chosen(emptySet()) else null
                else -> null
            }.takeIf { isRequired }
}

/** What a connected tool wants to know. */
@Composable
public fun FormCard(
    waiting: WaitingAsk,
    /** How many wait with it. */
    count: Int,
    draft: FormDraft,
    onAnswer: (Answer) -> Unit,
    /** The answer that didn't arrive goes once more. */
    onRetry: () -> Unit,
    menu: AboveMenu,
    modifier: Modifier = Modifier,
) {
    val ask = waiting.ask as? Form ?: return
    val problems = draft.problems
    val scroll = rememberScrollState()
    AskCard(
        waiting = waiting,
        count = count,
        icon = null,
        title = ask.title(),
        modifier = modifier,
        note = ask.message,
        onClose = { onAnswer(Answer.Dismiss) },
        closeLabel = stringResource(R.string.above_form_skip),
        scroll = scroll,
        foot = {
            TwoButtons(
                { QuietButton(stringResource(R.string.above_question_decline), { onAnswer(Answer.Decline) }, it) },
                second = { SendForm(waiting, draft, onAnswer, onRetry, it) },
            )
        },
    ) {
        val places = remember(draft) { draft.fields.associate { it.id to FieldPlace() } }
        // After "Send", the first field that isn't right comes into sight. While they are put right nothing moves.
        LaunchedEffect(draft.checks) {
            val wrong = draft.fields.firstOrNull { it.id in draft.problems }
            if (wrong != null) places.getValue(wrong.id).comeIntoSight()
        }
        val last =
            draft.fields.lastOrNull {
                val input = it.input
                input is Form.Input.Number || (input is Form.Input.Text && !input.hasPicker)
            }
        Column {
            for (field in draft.fields) {
                key(field.id) {
                    val action = if (field == last) ImeAction.Done else ImeAction.Next
                    FormField(
                        field,
                        draft,
                        problems[field.id],
                        action,
                        menu,
                        places.getValue(field.id),
                        scroll,
                    )
                }
            }
        }
    }
}

@Composable
internal fun Form.title(): String {
    val server = server ?: return stringResource(R.string.above_form_title_unknown)
    return stringResource(R.string.above_form_title, server)
}

@Composable
private fun SendForm(
    waiting: WaitingAsk,
    draft: FormDraft,
    onAnswer: (Answer) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier,
) {
    val answer = draft.answer
    if (answer != null && waiting.delivery == Delivery.NotDelivered(answer)) {
        MainButton(stringResource(R.string.chat_try_again), onRetry, modifier)
    } else {
        val word = stringResource(R.string.above_secret_send)
        MainButton(word, { if (answer == null) draft.check() else onAnswer(answer) }, modifier)
    }
}

/** Where a field stands in the form, and where it says what is wrong with it. */
private class FieldPlace {
    val all = BringIntoViewRequester()
    val problem = BringIntoViewRequester()

    /** In large type a field can be higher than what the form shows of itself. Then what is wrong counts more. */
    suspend fun comeIntoSight() {
        all.bringIntoView()
        problem.bringIntoView()
    }
}

@Composable
private fun FormField(
    field: Form.Field,
    draft: FormDraft,
    problem: Form.Problem?,
    action: ImeAction,
    menu: AboveMenu,
    place: FieldPlace,
    scroll: ScrollState,
) {
    val name =
        if (field.isRequired || field.input.namesItself) {
            field.label
        } else {
            stringResource(R.string.above_form_optional, field.label)
        }
    val wrong = problem?.let { stringResource(it.words) }
    var isWriting by remember { mutableStateOf(false) }
    if (isWriting && wrong != null) StaysInSight(place, scroll)
    Column(
        Modifier
            .fillMaxWidth()
            .onFocusChanged { isWriting = it.hasFocus }
            .bringIntoViewRequester(place.all),
        Arrangement.spacedBy(4.dp),
    ) {
        val input = field.input
        if (!input.namesItself) {
            if (input !is Form.Input.YesOrNo) Beside(name, ZerosColors.fg3)
            FormValue(field, draft, name, wrong, action, menu)
        } else {
            val label = @Composable { space: Modifier ->
                Text(
                    field.label.withShortWords(),
                    space.clearAndSetSemantics {},
                    ZerosColors.fg3,
                    style = AboveType.value,
                )
            }
            val value = @Composable { FormValue(field, draft, name, wrong, action, menu) }
            if (isLargeType()) {
                Column(Modifier.padding(horizontal = 4.dp, vertical = 4.dp)) {
                    label(Modifier)
                    value()
                }
            } else {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                    Arrangement.spacedBy(12.dp),
                    Alignment.CenterVertically,
                ) {
                    label(Modifier.width(64.dp))
                    Box(Modifier.weight(1f)) { value() }
                }
            }
        }
        field.description?.let { Beside(it, ZerosColors.fg3) }
        if (wrong != null) {
            Beside(
                wrong,
                ZerosColors.redText,
                Modifier.bringIntoViewRequester(place.problem).semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
    }
}

/** The keyboard takes room from the form, and what is wrong with the field it writes in could go below the edge. */
@Composable
private fun StaysInSight(
    place: FieldPlace,
    scroll: ScrollState,
) {
    LaunchedEffect(place, scroll) { snapshotFlow { scroll.viewportSize }.collectLatest { place.comeIntoSight() } }
}

@Composable
private fun FormValue(
    field: Form.Field,
    draft: FormDraft,
    name: String,
    wrong: String?,
    action: ImeAction,
    menu: AboveMenu,
) {
    val value = draft.value(field)
    if (field.isSecret && (field.input is Form.Input.Text || field.input is Form.Input.Number)) {
        SecretField(
            draft.text(field),
            name,
            {},
            wrong = wrong,
            action = action,
            requirement = formRequirement(field.isRequired),
        )
        return
    }
    when (val input = field.input) {
        is Form.Input.Text -> {
            if (input.hasPicker) {
                FormPicker(
                    draft.text(field),
                    input.format == "date",
                    name,
                    wrong,
                    field.isRequired,
                ) { draft.picked(field) }
            } else {
                WordsField(draft.text(field), name, wrong, KeyboardType.Text, action, field.isRequired)
            }
        }

        is Form.Input.Number -> {
            WordsField(draft.text(field), name, wrong, KeyboardType.Decimal, action, field.isRequired)
        }

        is Form.Input.OneOf -> {
            val chosen = (value as? FieldValue.Chosen)?.ids?.firstOrNull()
            MenuField(input.options, chosen, name, wrong, field.isRequired, menu) { id ->
                draft.set(field, id?.let { FieldValue.Chosen(setOf(it)) })
            }
        }

        is Form.Input.SomeOf -> {
            val chosen = (value as? FieldValue.Chosen)?.ids.orEmpty()
            val requirement = formRequirement(field.isRequired)
            ChoiceList {
                for (option in input.options) {
                    val isChosen = option.id in chosen
                    val change = {
                        val next = chosen.with(option.id, !isChosen)
                        draft.set(field, if (next.isEmpty() && !field.isRequired) null else FieldValue.Chosen(next))
                    }
                    ChoiceRow(
                        option.label,
                        isChosen,
                        { change() },
                        Modifier.semantics { stateDescription = requirement },
                        several = true,
                        note = option.note,
                    )
                }
            }
        }

        is Form.Input.YesOrNo -> {
            SwitchField(name, (value as? FieldValue.Yes)?.isOn == true, field.isRequired) {
                draft.set(field, FieldValue.Yes(it))
            }
        }

        Form.Input.Unknown -> {
            Beside(stringResource(R.string.above_form_unknown), ZerosColors.fg3)
        }
    }
}

/** Words above or below a field. */
@Composable
private fun Beside(
    text: String,
    color: Color,
    modifier: Modifier = Modifier,
) {
    Text(text.withShortWords(), modifier.padding(horizontal = 4.dp), color, style = ZerosType.note)
}

@Composable
internal fun formRequirement(required: Boolean): String =
    stringResource(if (required) R.string.above_form_required_value else R.string.session_optional)

@Composable
private fun WordsField(
    state: TextFieldState,
    name: String,
    wrong: String?,
    keyboard: KeyboardType,
    action: ImeAction,
    required: Boolean,
) {
    val requirement = formRequirement(required)
    BasicTextField(
        state,
        Modifier.semantics {
            hintText = name
            stateDescription = requirement
            if (wrong != null) error(wrong)
        },
        textStyle = AboveType.value.copy(color = ZerosColors.fg1),
        // The words can be a name or an address, which nobody may correct.
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = keyboard, imeAction = action),
        outputTransformation = ShortWords,
        lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = LINES),
        cursorBrush = SolidColor(ZerosColors.accent),
        decorator = { field ->
            FieldGround {
                Box(Modifier.weight(1f)) {
                    if (state.text.isEmpty()) {
                        Text(requirement, color = ZerosColors.border4, style = AboveType.value)
                    }
                    field()
                }
            }
        },
    )
}

@Composable
private fun MenuField(
    options: List<Form.Option>,
    chosen: String?,
    name: String,
    wrong: String?,
    isRequired: Boolean,
    menu: AboveMenu,
    onChoose: (String?) -> Unit,
) {
    val rows = options.map { AboveChoice(it.label, note = it.note, isChosen = it.id == chosen) { onChoose(it.id) } }
    val none =
        AboveChoice(stringResource(R.string.above_form_leave_empty), isChosen = chosen == null) { onChoose(null) }
    val page = rememberMenuPage(menu, name, if (isRequired) rows else rows + none)
    val value = options.find { it.id == chosen }?.label
    val requirement = formRequirement(isRequired)
    val shown = value ?: requirement
    FieldGround(
        modifier =
            Modifier
                .offOnItsWay()
                .opens(menu, page)
                .clickable(role = Role.DropdownList) { menu.page = page }
                .semantics {
                    contentDescription = if (value == null) name else "$name, $shown"
                    stateDescription = requirement
                    if (wrong != null) error(wrong)
                },
    ) {
        Text(
            shown.withShortWords(),
            Modifier.weight(1f),
            if (value == null) ZerosColors.border4 else ZerosColors.fg1,
            overflow = TextOverflow.Ellipsis,
            maxLines = LINES,
            style = AboveType.value,
        )
        Icon(painterResource(DesignR.drawable.ic_chevron_down), null, Modifier.size(16.dp), ZerosColors.fg3)
    }
}

@Composable
private fun SwitchField(
    name: String,
    isOn: Boolean,
    required: Boolean,
    onChange: (Boolean) -> Unit,
) {
    val requirement = formRequirement(required)
    Row(
        Modifier
            .offOnItsWay()
            .fillMaxWidth()
            .toggleable(isOn, role = Role.Switch, onValueChange = onChange)
            .semantics { stateDescription = requirement }
            .heightIn(min = 48.dp)
            .padding(start = 4.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Text(name.withShortWords(), Modifier.weight(1f), ZerosColors.fg3, style = AboveType.value)
        CompositionLocalProvider(LocalMinimumInteractiveComponentSize provides Dp.Unspecified) {
            ZerosSwitch(isOn, onChange, Modifier.clearAndSetSemantics {})
        }
    }
}

/** Fields whose own words for a screen reader begin with their name. */
private val Form.Input.namesItself: Boolean
    get() = this is Form.Input.Text || this is Form.Input.Number || this is Form.Input.OneOf

private val Form.Problem.words: Int
    get() =
        when (this) {
            Form.Problem.Missing -> R.string.above_form_missing
            Form.Problem.NotANumber -> R.string.above_form_not_a_number
            Form.Problem.NotAllowed -> R.string.above_form_not_allowed
        }

/** Many tools send the name once more as its description. */
private val Form.Option.note: String? get() = description?.takeUnless { it.equals(label, ignoreCase = true) }

private fun Set<String>.with(
    id: String,
    isIn: Boolean,
): Set<String> = if (isIn) this + id else this - id

private const val LINES = 5

private val Form.Input.Text.hasPicker: Boolean get() = format == "date" || format == "time"
