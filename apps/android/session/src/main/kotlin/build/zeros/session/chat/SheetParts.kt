package build.zeros.session.chat

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.design.R as DesignR

/** The sizes of the sheet and of the pages that a chat opens. */
internal object SheetType {
    val step: TextStyle = ZerosType.body.copy(lineHeight = 22.sp)
    val name: TextStyle = ZerosType.text.copy(lineHeight = 21.sp)
    val under: TextStyle = ZerosType.small.copy(fontSize = 13.5.sp, lineHeight = 18.sp)
    val result: TextStyle = under.withEvenDigits
    val lines: TextStyle = ZerosType.small.copy(fontSize = 13.sp).withEvenDigits
    val box: TextStyle = ZerosType.small.copy(fontSize = 14.5.sp)
    val output: TextStyle = ZerosType.code.copy(fontSize = 13.sp)
    val pageTitle: TextStyle = ZerosType.label.copy(lineHeight = 22.sp)
    val pageState: TextStyle = under.copy(fontSize = 13.sp).withEvenDigits
}

/** All digits are equally wide, so nothing moves while a number changes. */
internal val TextStyle.withEvenDigits: TextStyle get() = copy(fontFeatureSettings = "tnum")

/** From here on two things no longer fit beside each other, so names take as many lines as they need. */
@Composable
@ReadOnlyComposable
internal fun isLargeText(): Boolean = LocalDensity.current.fontScale >= 1.5f

@Composable
@ReadOnlyComposable
internal fun nameLines(): Int = if (isLargeText()) Int.MAX_VALUE else 1

/** The top of a page that a chat opens: the way out, its name, what else there is to know, and what it can do. */
@Composable
internal fun PageBar(
    title: String,
    onLeave: () -> Unit,
    details: @Composable () -> Unit,
    @DrawableRes icon: Int = DesignR.drawable.ic_back,
    label: String = stringResource(R.string.session_back),
    actions: @Composable RowScope.() -> Unit = {},
) {
    Row(
        Modifier
            .statusBarsPadding()
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ZerosIconButton(icon, label, onLeave)
        Column(Modifier.weight(1f).padding(start = 2.dp)) {
            Text(
                title.withShortWords(),
                Modifier.semantics { heading() },
                ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = if (isLargeText()) MOST_LINES else 1,
                style = SheetType.pageTitle,
            )
            details()
        }
        actions()
    }
}

/** What stands above the content of such a page when a line follows its bar. */
internal val pageTop: Dp
    @Composable
    get() = WindowInsets.statusBars.asPaddingValues().calculateTopPadding() + 57.dp

/** What the page shows is on its way. It stands where the chat has its own loader. */
@Composable
internal fun PageLoader(label: String) {
    Box(
        Modifier.fillMaxWidth().height(40.dp).semantics { contentDescription = label },
        Alignment.Center,
    ) { ZerosLoader() }
}

/** A task is named after its command, which can be a whole script. */
private const val MOST_LINES = 4

/** What else there is to know, below the name of a page. */
@Composable
internal fun PageDetails(text: String) {
    Text(
        text.withShortWords(),
        color = ZerosColors.fg3,
        overflow = TextOverflow.Ellipsis,
        maxLines = nameLines(),
        style = SheetType.pageState,
    )
}

/** A list can't hold the same key twice, and nobody promises that what the server names is named once. */
internal fun <T> List<T>.keyed(id: (T) -> String): List<Pair<String, T>> {
    val seen = HashMap<String, Int>()
    return map { item ->
        val name = id(item)
        val times = seen.merge(name, 1, Int::plus) ?: 1
        (if (times == 1) name else "$name#$times") to item
    }
}
