package build.zeros.android.session.above

import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsNodeInteractionsProvider
import androidx.compose.ui.test.isRoot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue

/** As a file in one line. */
internal val HUGE_WORD = "a,b;".repeat(50_000)

/**
 * [HUGE_WORD] is on the screen, and no text shows a word that is so long that Android would need gigabytes for its lines.
 * Only a real phone ends the app then, Robolectric goes on.
 */
internal fun SemanticsNodeInteractionsProvider.assertHugeWordIsBroken() {
    val texts = onAllNodes(isRoot(), useUnmergedTree = true).fetchSemanticsNodes().flatMap { it.texts() }
    assertTrue("a huge word is shown", texts.any { it.length >= HUGE_WORD.length })
    val words = texts.flatMap { it.split(' ', '\n', '\u200A') }
    assertEquals(emptyList<String>(), words.filter { it.length > 1000 }.map { it.take(40) })
}

private fun SemanticsNode.texts(): List<String> =
    config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text } +
        listOfNotNull(config.getOrNull(SemanticsProperties.EditableText)?.text) +
        children.flatMap { it.texts() }
