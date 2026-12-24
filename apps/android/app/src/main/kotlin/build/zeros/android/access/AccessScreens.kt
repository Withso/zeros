package build.zeros.android.access

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import build.zeros.android.R
import build.zeros.design.ZerosButton
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosMark
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosType

/** The first screen: the mark where the start left it, and one way on. */
@Composable
fun WelcomeScreen(
    notice: String?,
    action: String,
    isBusy: Boolean,
    onAction: () -> Unit,
    /** For someone whose sign-in is kept. It has the place of the legal links. */
    onSignOut: (() -> Unit)? = null,
) {
    WelcomeLayout {
        ZerosMark(Modifier.named(stringResource(R.string.app_name)))
        Column(
            modifier = Modifier.navigationBarsPadding().padding(bottom = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            ZerosButton(
                text = action,
                onClick = onAction,
                modifier = Modifier.padding(horizontal = 24.dp).widthIn(max = 480.dp),
                busy = isBusy,
            )
            val below = Modifier.padding(top = 4.dp)
            if (onSignOut == null) {
                Legal(below)
            } else {
                QuietAction(stringResource(R.string.access_sign_out), below, isEnabled = !isBusy, onClick = onSignOut)
            }
        }
        Box(Modifier.statusBarsPadding().padding(top = 8.dp)) { if (notice != null) ZerosPill(notice) }
    }
}

private fun Modifier.named(name: String): Modifier = semantics { contentDescription = name }

/**
 * The mark in the middle of the whole screen, where the splash screen has it, unless the actions need the place. Then it
 * has the middle of what is left between them and the notice.
 */
@Composable
private fun WelcomeLayout(content: @Composable () -> Unit) {
    Layout(content, Modifier.fillMaxSize()) { (markToPlace, actionsToPlace, noticeToPlace), constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val mark = markToPlace.measure(loose)
        val actions = actionsToPlace.measure(loose)
        val notice = noticeToPlace.measure(loose)
        val (width, height) = constraints.maxWidth to constraints.maxHeight
        layout(width, height) {
            val space = height - actions.height
            val middle = (height - mark.height) / 2
            val fits = middle + mark.height + 24.dp.roundToPx() <= space && middle >= notice.height
            mark.place((width - mark.width) / 2, if (fits) middle else (notice.height + space - mark.height) / 2)
            actions.place((width - actions.width) / 2, space)
            notice.place((width - notice.width) / 2, 0)
        }
    }
}

@Composable
private fun Legal(modifier: Modifier = Modifier) {
    val browser = LocalUriHandler.current
    val open = { address: String ->
        try {
            browser.openUri(address)
        } catch (_: IllegalArgumentException) {
            // A phone without a browser.
        }
    }
    Row(modifier, Arrangement.spacedBy(4.dp), Alignment.CenterVertically) {
        QuietAction(stringResource(R.string.access_terms)) { open("https://zeros.build/terms") }
        Text("·", Modifier.clearAndSetSemantics {}, ZerosColors.fg3, style = ZerosType.small)
        QuietAction(stringResource(R.string.access_privacy)) { open("https://zeros.build/privacy") }
    }
}

@Composable
private fun QuietAction(
    text: String,
    modifier: Modifier = Modifier,
    isEnabled: Boolean = true,
    onClick: () -> Unit,
) {
    Text(
        text = text,
        modifier =
            modifier
                .clickable(isEnabled, role = Role.Button, onClick = onClick)
                .sizeIn(minWidth = 48.dp, minHeight = 48.dp)
                .wrapContentSize()
                .padding(horizontal = 8.dp),
        color = ZerosColors.fg3,
        style = ZerosType.small,
    )
}

/** Over everything while the server turns this version down. Only an update closes it, and Back leaves the app. */
@Composable
fun UpdateDialog(
    onUpdate: () -> Unit,
    onLeave: () -> Unit,
) {
    Dialog(onLeave, DialogProperties(dismissOnClickOutside = false, usePlatformDefaultWidth = false)) {
        Column(
            modifier =
                Modifier
                    .safeDrawingPadding()
                    .padding(horizontal = 50.dp)
                    .widthIn(max = 360.dp)
                    .background(CARD, CARD_SHAPE)
                    .border(1.dp, Color.White.copy(alpha = .14f), CARD_SHAPE)
                    .padding(start = 18.dp, top = 22.dp, end = 18.dp, bottom = 18.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = stringResource(R.string.access_update_title),
                modifier = Modifier.padding(horizontal = 6.dp).semantics { heading() },
                color = ZerosColors.fg1,
                style = ZerosType.title,
            )
            Text(
                text = stringResource(R.string.access_update_text),
                modifier = Modifier.padding(horizontal = 6.dp),
                color = ZerosColors.fg2,
                style = ZerosType.text,
            )
            ZerosButton(
                text = stringResource(R.string.access_update),
                onClick = onUpdate,
                modifier = Modifier.padding(top = 14.dp).heightIn(min = 48.dp),
                height = 48.dp,
            )
        }
    }
}

private val CARD = Color(0xFF242426)
private val CARD_SHAPE = RoundedCornerShape(34.dp)
