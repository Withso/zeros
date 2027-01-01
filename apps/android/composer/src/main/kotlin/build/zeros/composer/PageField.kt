package build.zeros.composer

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.composer.intake.DropArea
import build.zeros.composer.over.AddableChats
import build.zeros.composer.voice.Dictation
import build.zeros.core.composer.AgentNames
import build.zeros.core.composer.Suggestion
import build.zeros.core.composer.SuggestionList
import build.zeros.core.composer.typedAt
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosMenuAnchor
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.design.zerosMenuButton

public interface PageField : ComposerActions {
    public val state: ComposerState
    public val dictation: Dictation
    public val locked: Boolean
    public val isCovered: Boolean
        get() = state.isCovered

    @Composable
    public fun DropTarget(content: @Composable () -> Unit) {
        DropArea(state.drop, MessageRules, ::take) { content() }
    }
}

internal class FirstMessage(
    private val composer: Composer,
) : PageField,
    ComposerActions by composer {
    val anchor = ZerosMenuAnchor((-8).dp)
    override val state get() = composer.state
    override val dictation get() = composer.dictation
    override val locked get() = false

    override fun pick(row: Suggestion) {
        if (isCovered) return
        val menu = composer.look.value.list ?: return
        val rows = menu.list as? SuggestionList.Rows ?: return
        val edited = state.words.edited
        if (menu.typed == edited.words.typedAt(edited.start) && row in rows.rows) composer.pick(row)
    }

    override fun send() {
        if (!isCovered && composer.look.value.agent.offered.options != null) composer.send()
    }
}

@Composable
public fun NewChatPage(
    title: String,
    composer: Composer,
    chats: AddableChats,
    onClose: () -> Unit,
    content: @Composable () -> Unit,
) {
    val field = remember(composer) { FirstMessage(composer) }
    val look by composer.look.collectAsState()
    val agent = look.agent
    val options = agent.offered.options
    val name =
        agent.unavailable?.let { AgentNames.agent(it) }
            ?: agent.choice?.let { AgentNames.model(it, options) }?.takeIf { it.isNotBlank() }
            ?: stringResource(if (agent.offered.hasNone) R.string.composer_no_agent else R.string.composer_model)
    NewSessionPage(
        title,
        field,
        look.copy(send = if (options == null) SendLook.Off else look.send),
        onClose,
        covered = false,
        chats = chats,
        above = content,
        controls = {
            SessionSettings(field.anchor, AnnotatedString(name.withShortWords()), ZerosColors.fg2, true) {
                field.state.over = if (agent.unavailable == null) Over.Agent() else Over.Agent(AgentPage.Agents)
            }
        },
    )
}

@Composable
public fun SessionSettings(
    anchor: ZerosMenuAnchor,
    text: AnnotatedString,
    color: Color,
    enabled: Boolean,
    open: () -> Unit,
) {
    Row(
        Modifier
            .zerosMenuButton(anchor)
            .clickable(enabled, role = Role.Button, onClick = open)
            .heightIn(min = 48.dp)
            .padding(horizontal = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Canvas(Modifier.size(19.dp)) {
            val stroke = Stroke(1.5.dp.toPx())
            for (side in listOf(false, true)) {
                val x = size.width * if (side) .68f else .32f
                val y = size.height * if (side) .74f else .26f
                drawCircle(color, size.width * .13f, Offset(x, y), style = stroke)
                drawLine(
                    color,
                    Offset(x, size.height * if (side) .12f else .39f),
                    Offset(x, size.height * if (side) .61f else .88f),
                    stroke.width,
                )
            }
        }
        Text(
            text,
            Modifier.padding(start = 8.dp),
            color,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = ZerosType.body,
        )
    }
}
