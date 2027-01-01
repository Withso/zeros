package build.zeros.session.above

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.core.asks.Approval
import build.zeros.core.asks.FileChange
import build.zeros.core.asks.Plan
import build.zeros.core.asks.WaitingAsk
import build.zeros.design.ZerosColors
import build.zeros.session.R
import build.zeros.session.chat.PageBar

/**
 * What an ask holds, alone on the screen: its plan or the lines it changes. Null for [waiting] when it was answered in
 * the meantime, which closes it.
 */
@Composable
internal fun AskPage(
    waiting: WaitingAsk?,
    words: String,
    root: String?,
    session: String?,
    actions: AboveActions,
    onClose: () -> Unit,
    body: @Composable (markdown: String, Modifier) -> Unit,
) {
    val close = rememberUpdatedState(onClose)
    LaunchedEffect(waiting == null) { if (waiting == null) close.value() }
    when (val ask = waiting?.ask) {
        is Plan -> {
            PlanScreen(
                plan = ask,
                delivery = waiting.delivery,
                words = words,
                onBack = onClose,
                onCopy = { actions.copy(ask.text) },
                onAnswer = { actions.answer(waiting, it) },
                onRetry = { actions.answerAgain(waiting) },
                session = session,
                body = body,
            )
        }

        is Approval -> {
            ChangesScreen((ask.action as? Approval.Action.Changes)?.files.orEmpty(), root, onClose)
        }

        else -> {}
    }
}

/** The lines that an agent wants to change, with more room than in the card. The answer is given there. */
@Composable
private fun ChangesScreen(
    files: List<FileChange>,
    root: String?,
    onClose: () -> Unit,
) {
    Column(Modifier.fillMaxSize().background(ZerosColors.bg1), horizontalAlignment = Alignment.CenterHorizontally) {
        PageBar(stringResource(R.string.above_changes), onClose, details = {})
        Box(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .windowInsetsPadding(WindowInsets.navigationBars),
            Alignment.TopCenter,
        ) {
            ChangesBox(files, root, Modifier.widthIn(max = 640.dp).padding(horizontal = 16.dp, vertical = 4.dp))
        }
    }
}
