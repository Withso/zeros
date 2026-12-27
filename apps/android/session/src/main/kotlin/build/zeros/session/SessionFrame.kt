package build.zeros.session

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosType
import build.zeros.design.ZerosWorkingMark
import build.zeros.design.R as DesignR

public data class SessionTitle(
    /** The workspace. */
    val name: String,
    /** The repository and the session. */
    val place: String,
    val mark: SessionMark? = null,
)

public enum class SessionMark {
    Working,

    /** An agent of the workspace waits for an answer, here or in another session. */
    NeedsYou,
}

/**
 * The places of an open session, from the top of the screen to the bottom. It keeps them clear of the phone's own edges
 * and of the keyboard, so none of them has to.
 */
@Composable
public fun SessionFrame(
    title: SessionTitle,
    onBack: () -> Unit,
    /** Opens the sessions of the workspace. None while there is only this one. */
    onSessions: (() -> Unit)?,
    onMore: (() -> Unit)?,
    /** A menu or a sheet is open, so nothing below it can be reached, by a screen reader neither. */
    isCovered: Boolean,
    modifier: Modifier = Modifier,
    /** Changes how everything below [over] looks, as while something is dragged onto the screen. */
    veil: Modifier = Modifier,
    /** One small pill at the most. */
    notice: (@Composable () -> Unit)? = null,
    /** The cards that stand on the message field. Each of them leaves 6 below it. */
    above: @Composable ColumnScope.() -> Unit = {},
    /** None where the person can't write. */
    field: (@Composable () -> Unit)? = null,
    /** Menus and sheets, each over the whole screen. */
    over: @Composable () -> Unit = {},
    /** The messages. They fill the room, and leave free what they are given. */
    messages: @Composable (PaddingValues) -> Unit,
) {
    val bottom = WindowInsets.navigationBars.union(WindowInsets.ime)
    Box(modifier.fillMaxSize().background(ZerosColors.bg1).windowInsetsPadding(sides)) {
        Column(
            veil
                .fillMaxSize()
                .windowInsetsPadding(bottom.only(WindowInsetsSides.Bottom))
                .then(if (isCovered) Modifier.clearAndSetSemantics {} else Modifier),
        ) {
            TitleBar(title, onBack, onSessions, onMore)
            Box(Modifier.weight(1f).readable()) {
                messages(PaddingValues(16.dp, if (notice == null) 4.dp else 48.dp, 16.dp, 12.dp))
                if (notice != null) Box(Modifier.fillMaxWidth(), Alignment.TopCenter) { notice() }
            }
            val isTyping = with(LocalDensity.current) { bottom.getBottom(this) > NAVIGATION.roundToPx() }
            Column(
                Modifier
                    .readable()
                    .padding(horizontal = if (isTyping) 8.dp else 12.dp)
                    .padding(bottom = if (isTyping) 8.dp else 4.dp),
            ) {
                above()
                if (field == null) Spacer(Modifier.height(4.dp)) else field()
            }
        }
        over()
    }
}

@Composable
private fun TitleBar(
    title: SessionTitle,
    onBack: () -> Unit,
    onSessions: (() -> Unit)?,
    onMore: (() -> Unit)?,
) {
    Row(
        Modifier
            .statusBarsPadding()
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ZerosIconButton(DesignR.drawable.ic_back, stringResource(R.string.session_back), onBack)
        TitleBlock(title, onSessions, Modifier.weight(1f))
        if (onMore == null) {
            Spacer(Modifier.size(12.dp))
        } else {
            ZerosIconButton(R.drawable.ic_session_more, stringResource(R.string.session_more), onMore)
        }
    }
}

@Composable
private fun TitleBlock(
    title: SessionTitle,
    onSessions: (() -> Unit)?,
    modifier: Modifier,
) {
    // With the largest text the name keeps the room, and is a step smaller, or little of it would be left.
    val isLarge = LocalDensity.current.fontScale >= 1.5f
    val label = stringResource(R.string.session_chats)
    val mark =
        when (title.mark) {
            SessionMark.Working -> stringResource(R.string.session_working)
            SessionMark.NeedsYou -> stringResource(R.string.session_needs_you)
            null -> null
        }
    Column(
        modifier
            .clip(RoundedCornerShape(12.dp))
            .then(
                if (onSessions == null) {
                    Modifier
                } else {
                    Modifier.clickable(onClickLabel = label, role = Role.Button, onClick = onSessions)
                },
            ).semantics(mergeDescendants = true) {
                heading()
                if (mark != null) stateDescription = mark
            }.heightIn(min = 48.dp)
            .padding(start = 2.dp, end = 4.dp),
        Arrangement.Center,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                title.name,
                Modifier.weight(1f, fill = false),
                ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = 1,
                style = if (isLarge) LARGE_NAME else ZerosType.barTitle,
            )
            if (onSessions != null && !isLarge) {
                Icon(painterResource(DesignR.drawable.ic_chevron_down), null, Modifier.size(15.dp), ZerosColors.fg3)
            }
            when (title.mark) {
                SessionMark.Working -> ZerosWorkingMark(title.place, size = 13.dp)
                SessionMark.NeedsYou -> Box(Modifier.size(8.dp).background(ZerosColors.orangeText, CircleShape))
                null -> Unit
            }
        }
        Text(
            title.place,
            color = ZerosColors.fg3,
            overflow = TextOverflow.Ellipsis,
            maxLines = 1,
            style = if (isLarge) LARGE_PLACE else ZerosType.note,
        )
    }
}

private val LARGE_NAME = ZerosType.barTitle.copy(fontSize = 15.sp, lineHeight = 20.sp)
private val LARGE_PLACE = ZerosType.note.copy(fontSize = 12.sp, lineHeight = 17.sp)

/** On a tablet a line that goes from one edge to the other is hard to read. */
private fun Modifier.readable(): Modifier =
    fillMaxWidth().wrapContentWidth(Alignment.CenterHorizontally).widthIn(max = 640.dp).fillMaxWidth()

/** The phone's own edges at the sides, when it lies on its side. */
private val sides: WindowInsets
    @Composable get() = WindowInsets.systemBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Horizontal)

/** No bar of the phone is higher, and every keyboard is. */
private val NAVIGATION = 80.dp
