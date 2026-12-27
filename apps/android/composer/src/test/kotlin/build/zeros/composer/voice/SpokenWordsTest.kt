package build.zeros.composer.voice

import kotlin.test.Test
import kotlin.test.assertEquals

class SpokenWordsTest {
    @Test
    fun `spoken words get the spaces they need at the cursor`() {
        assertEquals("And the rows", spokenBetween("", " And the rows ", ""))
        assertEquals(" and the rows", spokenBetween("our colours.", "and the rows", ""))
        assertEquals("and the rows", spokenBetween("our colours. ", "and the rows", ""))
        assertEquals("and the rows ", spokenBetween("", "and the rows", "stay"))
        assertEquals(" and the rows", spokenBetween("our colours", "and the rows", ", please"))
        assertEquals("the rows", spokenBetween("(", "the rows", ")"))
        assertEquals("", spokenBetween("our", "  ", "colours"))
    }

    @Test
    fun `a pill beside the cursor is a word too`() {
        assertEquals(" first ", spokenBetween("\uE000", "first", "\uE001"))
    }
}
