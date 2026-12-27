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
    assertTrue("a huge word is shown", texts().any { it.length >= HUGE_WORD.length })
    assertNoWordIsHuge()
}

/** The same for a place that shows only a part of it. */
internal fun SemanticsNodeInteractionsProvider.assertNoWordIsHuge() {
    val words = texts().flatMap { it.split(' ', '\n', '\u200A') }
    assertEquals(emptyList<String>(), words.filter { it.length > LONGEST }.map { it.take(40) })
}

private fun SemanticsNodeInteractionsProvider.texts(): List<String> =
    onAllNodes(isRoot(), useUnmergedTree = true).fetchSemanticsNodes().flatMap { it.texts() }

/** The first word of a line has its number with it. */
private const val LONGEST = 1010

private fun SemanticsNode.texts(): List<String> =
    config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text } +
        listOfNotNull(config.getOrNull(SemanticsProperties.EditableText)?.text) +
        children.flatMap { it.texts() }
