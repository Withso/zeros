package build.zeros.session.above

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Approval
import build.zeros.core.asks.Approval.Action
import build.zeros.core.asks.Approval.Choice
import build.zeros.core.asks.Approval.Kind
import build.zeros.core.asks.Ask
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.Form
import build.zeros.core.asks.OnlyOnMac
import build.zeros.core.asks.Plan
import build.zeros.core.asks.Question
import build.zeros.core.asks.Unknown
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.known
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/**
 * Asks for a yes to an [Approval], and shows all of what the yes is for. A choice that also counts later can't be taken
 * back from the phone, so it is asked once more in the card.
 */
@Composable
public fun ApprovalCard(
    waiting: WaitingAsk,
    /** How many wait with it. */
    count: Int,
    onAnswer: (Answer) -> Unit,
    /** Sends the answer that didn't arrive once more. */
    onRetry: () -> Unit,
    menu: AboveMenu,
    /** Shows the changed lines on the whole screen. None where there is no such place. */
    onOpenChanges: ((Action.Changes) -> Unit)?,
    modifier: Modifier = Modifier,
    /** The workspace's folder on its computer. A file that isn't in it is named with its whole path. */
    root: String? = null,
) {
    val approval = waiting.ask as? Approval ?: return
    var askedId by rememberSaveable(approval.id) { mutableStateOf<String?>(null) }
    val ways = Ways(approval)
    val sent = waiting.delivery.choice
    val unsent = sent.takeIf { waiting.delivery is Delivery.NotDelivered }
    // A no that didn't arrive leaves all the other answers open.
    val asked =
        (
            sent?.takeIf { it != approval.deny } ?: ways.find(
                askedId,
            )
        )?.takeIf { it != approval.deny && !it.isOnce }
    val action = approval.action
    val face = approval.face()
    val openChanges = if (onOpenChanges != null && action is Action.Changes) ({ onOpenChanges(action) }) else null
    val hasSeveral = action is Action.Changes && action.files.size > 1 && action.files.any { it.hasLines }
    AskCard(
        waiting = waiting,
        count = count,
        icon = face.icon,
        title = if (asked == null) face.title else stringResource(R.string.above_approval_sure, asked.word(action)),
        modifier = modifier,
        note = face.note,
        titleAlign = if (hasSeveral) Alignment.CenterVertically else Alignment.Top,
        beside =
            if (hasSeveral && openChanges != null) {
                {
                    val label = stringResource(R.string.chat_text_open_wide)
                    TitleButton(R.drawable.ic_above_expand, label, openChanges, isLast = true)
                }
            } else {
                null
            },
        foot = {
            // Its buttons change their meaning, so each time they wait a moment before they take a tap.
            StillGuard(asked to unsent) {
                ApprovalButtons(
                    approval = approval,
                    ways = ways,
                    asked = asked,
                    unsent = unsent,
                    onChoose = {
                        if (it == approval.deny) askedId = null
                        onAnswer(Answer.Choose(it))
                    },
                    onAsk = { askedId = it?.optionId },
                    onRetry = onRetry,
                    menu = menu,
                )
            }
        },
    ) {
        Subject(approval.action, approval.title, approval.extras, root, openChanges.takeUnless { hasSeveral })
        when {
            asked != null -> SmallText(asked.meaning(action))

            // The words that it didn't arrive take this place.
            unsent == null -> face.explanation?.let { SmallText(it) }
        }
    }
}

/** What the agent asks while the person writes: what it is about, and the way back to its card. */
@Composable
public fun FoldedApproval(
    waiting: WaitingAsk,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val ask = waiting.ask
    val face =
        when (ask) {
            is Approval -> {
                ask.face()
            }

            is Plan -> {
                Face(R.drawable.ic_above_plan, stringResource(R.string.above_plan_ready))
            }

            is Form -> {
                Face(R.drawable.ic_above_plug, ask.title(), line = ask.message)
            }

            is OnlyOnMac -> {
                Face(
                    R.drawable.ic_above_only_mac,
                    ask.title(),
                    line = ask.command?.asCommand,
                    isCode = true,
                )
            }

            is Unknown -> {
                Face(R.drawable.ic_above_only_mac, ask.title())
            }

            is Question -> {
                Face(R.drawable.ic_above_globe, ask.pageTitle())
            }
        }
    // The person can only read there where to answer.
    val word = if (ask is OnlyOnMac || ask is Unknown) R.string.above_trouble_show else R.string.above_approval_answer
    val isUnsent = waiting.delivery is Delivery.NotDelivered
    val isOnItsWay = waiting.delivery is Delivery.Answering
    // Its button still leads back to the card.
    AboveLines(waiting.ask.id, modifier.alpha(if (isOnItsWay) ON_ITS_WAY else 1f), face.title) {
        CardLine(
            title = face.title,
            note = if (isUnsent) stringResource(R.string.above_ask_not_delivered) else face.line?.take(ONE_LINE),
            red = if (isUnsent) RedPart.Note else null,
            isStrong = true,
            noteLines = 1,
            noteStyle = if (isUnsent || !face.isCode) AboveType.note else AboveType.code.copy(lineHeight = 22.sp),
            icon = face.icon,
            iconColor = ZerosColors.fg2,
            action = stringResource(word),
            onAction = onOpen,
        )
    }
}

// ---- what it is about

/** The words of an [Approval]. */
private class Face(
    @param:DrawableRes val icon: Int,
    val title: String,
    /** Below the title. */
    val note: String? = null,
    /** What it is good for, in small words that can go. */
    val explanation: String? = null,
    /** What it is about in one line. */
    val line: String? = null,
    val isCode: Boolean = false,
)

@Composable
private fun Approval.face(): Face = faceOf(action, title, isExplicit)

@Composable
internal fun ViewerApproval(action: Action) {
    val face = faceOf(action, null, false)
    CardTitle(face.title, icon = face.icon, note = face.note)
    Subject(action, null, emptyList(), null, null)
    face.explanation?.let { SmallText(it) }
}

@Composable
private fun faceOf(
    action: Action,
    title: String?,
    isExplicit: Boolean,
): Face =
    when (action) {
        is Action.Command -> {
            Face(
                icon = R.drawable.ic_above_terminal,
                title = title ?: stringResource(R.string.above_approval_command),
                explanation = action.reason,
                line =
                    action.command.asCommand
                        .lineSequence()
                        .first(),
                isCode = true,
            )
        }

        is Action.Changes -> {
            val count = action.files.size
            val several = pluralStringResource(R.plurals.above_approval_changes, count, count)
            Face(
                icon = R.drawable.ic_above_edit,
                title = title ?: if (count > 1) several else stringResource(R.string.above_approval_change),
                explanation = action.reason,
                line = action.files.joinToString { it.path.substringAfterLast('/') }.ifEmpty { null },
            )
        }

        is Action.Tool -> {
            tool(action, title, isExplicit)
        }

        is Action.OutsideWrite -> {
            Face(
                icon = R.drawable.ic_above_shield,
                title = title ?: stringResource(R.string.above_approval_outside),
                explanation = stringResource(R.string.above_approval_outside_note),
                line = action.path,
                isCode = true,
            )
        }

        is Action.Network -> {
            Face(
                icon = R.drawable.ic_above_globe,
                title = title ?: stringResource(R.string.above_approval_network, action.host),
                explanation = action.reason,
                line =
                    action.command
                        ?.asCommand
                        ?.lineSequence()
                        ?.first() ?: action.host,
                isCode = true,
            )
        }

        is Action.Other -> {
            val name = action.name?.let(::plainName)
            Face(
                icon = R.drawable.ic_above_shield,
                title = title ?: stringResource(R.string.above_approval_action),
                note = name,
                explanation = action.reason,
                line = action.text?.lineSequence()?.first() ?: name,
            )
        }
    }

@Composable
private fun tool(
    action: Action.Tool,
    title: String?,
    isExplicit: Boolean,
): Face {
    val server = action.server?.let(::serverName)
    val name = action.name?.let(::plainName)
    val words = if (server == null || name == null) null else stringResource(R.string.above_approval_tool, server, name)
    // The server's words for a tool say less. Only when it wants a deliberate answer they say why.
    val own = title.takeIf { isExplicit || words == null }
    val access =
        when (action.canMakeChanges) {
            true -> stringResource(R.string.above_approval_tool_changes)
            false -> stringResource(R.string.above_approval_tool_reads)
            null -> null
        }
    val account = action.account?.let { stringResource(R.string.above_approval_tool_account, it) }
    val note = listOfNotNull(words.takeIf { own != null }, access, account).joinToString(" · ").ifEmpty { null }
    return Face(
        icon = R.drawable.ic_above_plug,
        title = own ?: words ?: stringResource(R.string.above_approval_action),
        note = note,
        line = note ?: action.about,
    )
}

/** All that is allowed with a yes. None of it is ever left out or cut. */
@Composable
private fun Subject(
    action: Action,
    title: String?,
    extras: List<String>,
    root: String?,
    onOpenChanges: (() -> Unit)?,
) {
    when (action) {
        is Action.Command -> {
            CodeBox(action.command.asCommand)
        }

        is Action.Changes -> {
            if (action.files.isNotEmpty()) ChangesBox(action.files, root, onOpen = onOpenChanges)
            when {
                action.files.isEmpty() -> SmallText(stringResource(R.string.above_changes_no_files))
                action.files.any { it.lines == null } -> SmallText(stringResource(R.string.above_changes_no_lines))
            }
            action.opensFolder?.let { SmallText(stringResource(R.string.above_changes_opens_folder, it), ALSO) }
        }

        is Action.Tool -> {
            Values(action.values)
            action.about?.let { SmallText(it) }
        }

        is Action.OutsideWrite -> {
            CodeBox(action.path)
            action.command?.let { CodeBox(it.asCommand) }
            action.reason?.let { SmallText(it) }
        }

        is Action.Network -> {
            val address = listOfNotNull(action.protocol, action.host).joinToString("://")
            // The title names the host only where it is ours.
            if (title != null || action.protocol !in listOf(null, "https")) CodeBox(address)
            action.command?.let { CodeBox(it.asCommand) }
        }

        is Action.Other -> {
            action.text?.let { SmallText(it, ALSO) }
            Values(action.values)
        }
    }
    for (extra in extras) SmallText(extra, ALSO)
}

@Composable
private fun Values(values: List<Approval.Value>) {
    if (values.isNotEmpty()) ValuesTable(values.map { plainName(it.name) to it.value })
}

@Composable
private fun SmallText(
    text: String,
    color: Color = ZerosColors.fg2,
) {
    Text(text.withShortWords(), Modifier.padding(horizontal = 12.dp), color, style = ZerosType.small)
}

private val String.asCommand: String get() = "$ $this"

/** Something else that is allowed, so it is as bright as the box above it. */
private val ALSO = ZerosColors.fg1

/** `create_issue` and `createIssue` are "Create issue". "PR" and "GitHub" stay so, and so does a name made of words. */
internal fun plainName(name: String): String {
    if (name.any { it.isWhitespace() }) return name.capitalized
    val parts = name.split(JOINT).filter { it.isNotEmpty() }
    val words = parts.singleOrNull()?.split(HUMP) ?: parts
    return words.joinToString(" ") { if (it.matches(WORD)) it.lowercase() else it }.capitalized.ifEmpty { name }
}

/** Claude has only the short name of a server, with its number at the end when it was set up in Zeros. */
private fun serverName(name: String): String {
    val plain = name.replace(NUMBER, "")
    return if (plain == plain.lowercase()) plain.replace('_', ' ').capitalized else plain
}

private val String.capitalized: String get() = replaceFirstChar { it.titlecase() }

private val JOINT = Regex("""[_\-.]+""")
private val HUMP = Regex("(?<=[a-z0-9])(?=[A-Z])")
private val WORD = Regex("[A-Z][a-z]+")
private val NUMBER = Regex("_[0-9a-f]{32}$")

/** Longer than any line of a phone. */
private const val ONE_LINE = 200

// ---- the ways to answer

/** What goes on the buttons of an [Approval], and what is not worth a place there. */
private class Ways(
    private val approval: Approval,
) {
    private val offered =
        approval.choices.filter {
            when (it.kind.known) {
                Kind.Once, Kind.Workspace -> true

                // One that doesn't last is "Allow once" under a name that promises more, or one more plain no.
                Kind.Always, Kind.DenyAlways -> it.lasts

                Kind.Deny -> false

                null -> it.name != null
            }
        }

    val main: Choice? =
        approval.once
            ?: offered.find { it.kind.known == Kind.Always || it.kind.known == Kind.Workspace }
            ?: offered.firstOrNull()

    /** Behind the arrow. None where the server wants a deliberate answer. */
    val more: List<Choice> = if (approval.isExplicit) emptyList() else offered - setOfNotNull(main)

    fun find(optionId: String?): Choice? = offered.find { optionId != null && it.optionId == optionId }
}

@Composable
private fun ApprovalButtons(
    approval: Approval,
    ways: Ways,
    /** The choice that is asked once more. */
    asked: Choice?,
    /** The one that didn't arrive. Its button sends it again, and the other answers stay. */
    unsent: Choice?,
    onChoose: (Choice) -> Unit,
    onAsk: (Choice?) -> Unit,
    onRetry: () -> Unit,
    menu: AboveMenu,
) {
    val again = stringResource(R.string.chat_try_again)
    // Where the server wants a deliberate answer, its own words are the clearer ones and no is the safe one.
    val isExplicit = approval.isExplicit
    val no = approval.deny.name.takeIf { isExplicit } ?: stringResource(R.string.above_approval_deny)
    val main = ways.main
    val deny = @Composable { modifier: Modifier ->
        val isUnsent = unsent == approval.deny
        val word = if (isUnsent) again else no
        val onClick = if (isUnsent) onRetry else ({ onChoose(approval.deny) })
        if (isExplicit) MainButton(word, onClick, modifier) else QuietButton(word, onClick, modifier)
    }
    when {
        unsent != null && unsent != approval.deny -> {
            TwoButtons(deny, isExplicit) {
                if (isExplicit) QuietButton(again, onRetry, it) else MainButton(again, onRetry, it)
            }
        }

        asked != null -> {
            TwoButtons(
                { QuietButton(stringResource(R.string.session_back), { onAsk(null) }, it) },
                second = { MainButton(asked.yes(), { onChoose(asked) }, it) },
            )
        }

        main == null -> {
            deny(Modifier.fillMaxWidth())
        }

        else -> {
            val word = main.name.takeIf { isExplicit } ?: main.word(approval.action)
            val onMain = { if (main.isOnce) onChoose(main) else onAsk(main) }
            val more = ways.more.map { it.inMenu(approval.action, onAsk) }
            when {
                isExplicit -> TwoButtons(deny, isFirstWhite = true) { QuietButton(word, onMain, it) }
                more.isEmpty() -> TwoButtons(deny) { MainButton(word, onMain, it) }
                else -> ButtonAndSplit(deny) { SplitButton(word, onMain, more, menu, it) }
            }
        }
    }
}

@Composable
private fun Choice.inMenu(
    action: Action,
    onAsk: (Choice?) -> Unit,
): AboveChoice =
    AboveChoice(
        text = word(action),
        wrap = reach(action) == Reach.Project || reach(action) == Reach.Rule,
        icon =
            when (reach(action)) {
                Reach.Chat -> R.drawable.ic_above_chat
                Reach.Project -> R.drawable.ic_above_project
                Reach.AllEdits -> R.drawable.ic_above_edit
                Reach.Rule -> R.drawable.ic_above_terminal
                Reach.AsNamed -> R.drawable.ic_above_shield
            },
        isDanger = kind.known == Kind.DenyAlways,
    ) { onAsk(this) }

/** How far a choice goes that also counts later. */
private enum class Reach {
    Chat,
    Project,

    /** Of any file, not only this one. */
    AllEdits,

    /** Of every command that begins the same way. */
    Rule,

    /** Only the server's own words say it. */
    AsNamed,
}

private fun Choice.reach(action: Action): Reach =
    when {
        rememberedHere -> Reach.Chat
        kind.known == Kind.Always && optionId.orEmpty().startsWith(COMMAND_RULE) -> Reach.Rule
        kind.known == Kind.Workspace -> if (action is Action.Changes) Reach.AllEdits else Reach.Project
        else -> Reach.AsNamed
    }

private const val COMMAND_RULE = "acceptWithExecpolicyAmendment"

@Composable
private fun Choice.word(action: Action): String {
    if (isOnce) return stringResource(R.string.above_approval_allow_once)
    val isNo = kind.known == Kind.DenyAlways
    return when (reach(action)) {
        Reach.Chat -> {
            stringResource(R.string.above_approval_chat)
        }

        Reach.Project -> {
            name ?: stringResource(R.string.above_approval_project)
        }

        Reach.AllEdits -> {
            stringResource(R.string.above_approval_edits)
        }

        Reach.Rule -> {
            name ?: stringResource(R.string.above_approval_rule)
        }

        Reach.AsNamed -> {
            name
                ?: stringResource(if (isNo) R.string.above_approval_never else R.string.above_approval_always)
        }
    }
}

@Composable
private fun Choice.meaning(action: Action): String =
    stringResource(
        when (reach(action)) {
            Reach.Chat -> R.string.above_approval_sure_chat
            Reach.Project -> R.string.above_approval_sure_project
            Reach.AllEdits -> R.string.above_approval_sure_edits
            Reach.Rule -> R.string.above_approval_sure_rule
            Reach.AsNamed -> R.string.above_approval_sure_later
        },
    )

/** The answer to the second question. */
@Composable
private fun Choice.yes(): String =
    stringResource(
        when (kind.known) {
            Kind.DenyAlways, Kind.Deny -> R.string.above_approval_deny
            null -> R.string.above_approval_yes
            Kind.Once, Kind.Always, Kind.Workspace -> R.string.above_approval_allow
        },
    )

private val Delivery.choice: Choice?
    get() =
        when (this) {
            is Delivery.Answering -> answer
            is Delivery.NotDelivered -> answer
            Delivery.Waiting -> null
        }.let { (it as? Answer.Choose)?.choice }

@Composable
internal fun OtherTurn(
    ask: Ask,
    root: String?,
) {
    AboveCard(ask.id) {
        when (ask) {
            is Approval -> {
                val face = ask.face()
                CardTitle(face.title, icon = face.icon, note = face.note)
                Subject(ask.action, ask.title, ask.extras, root, null)
                face.explanation?.let { SmallText(it) }
            }

            is Question -> {
                for (item in ask.items) {
                    CardTitle(item.prompt, icon = R.drawable.ic_above_question)
                    for (option in item.options) {
                        SmallText(listOfNotNull(option.label, option.description).joinToString(" · "))
                    }
                }
            }

            is Form -> {
                ask.message?.let { CardTitle(it) }
                for (field in ask.fields) SmallText(field.label)
            }

            is Plan -> {
                CardTitle(stringResource(R.string.above_plan_ready), icon = R.drawable.ic_above_plan)
            }

            is Unknown -> {
                ask.title?.let { CardTitle(it) }
            }

            is OnlyOnMac -> {
                ask.command?.let { SmallText(it) }
            }
        }
    }
}
