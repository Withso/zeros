package build.zeros.core.composer

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class TypedTest {
    /** What is typed at the `|`. */
    private fun typed(text: String): Typed? = Words(text.replace("|", "")).typedAt(text.indexOf('|'))

    @Test
    fun `an at sign looks for files anywhere a word begins`() {
        assertEquals(Typed(Sign.At, "run-", 7), typed("change @run-|"))
        assertEquals(Typed(Sign.At, "", 0), typed("@|"))
        assertEquals(Typed(Sign.At, "docs", 1), typed("(@docs|)"))
        assertEquals(Typed(Sign.At, "docs", 6), typed("first\n@docs|"))
        assertEquals(12, typed("change @run-|")?.end)
        assertNull(typed("maya@example|"))
        assertNull(typed("@ run|"))
        assertNull(typed("no sign|"))
    }

    @Test
    fun `only the part before the cursor counts`() {
        assertEquals(Typed(Sign.At, "ru", 0), typed("@ru|n-stream"))
        assertNull(typed("|@run"))
    }

    @Test
    fun `a name of a file can have spaces`() {
        assertEquals(Typed(Sign.At, "my file", 5), typed("open @my file|"))
        assertEquals(Typed(Sign.At, "b", 3), typed("@a @b|"))
    }

    @Test
    fun `a slash opens commands where a word begins, but not in a path`() {
        assertEquals(Typed(Sign.Slash, "", 0), typed("/|"))
        assertEquals(Typed(Sign.Slash, "zer", 6), typed("first /zer|"))
        assertNull(typed("apps/ios|"))
        assertNull(typed("/usr/bin|"))
        assertNull(typed("(/review|"))
        assertNull(typed("/review now|"))
    }

    @Test
    fun `a hash looks for pull requests`() {
        assertEquals(Typed(Sign.Hash, "15", 12), typed("do it as in #15|"))
        assertNull(typed("a#15|"))
        assertNull(typed("##|"))
        assertNull(typed("#15 is|"))
    }

    @Test
    fun `the sign closest to the cursor wins`() {
        assertEquals(Typed(Sign.Slash, "rev", 9), typed("@my file /rev|"))
        assertEquals(Typed(Sign.Hash, "4", 7), typed("@notes #4|"))
    }

    @Test
    fun `a pill ends what was typed, and right behind it a word begins`() {
        assertEquals(Typed(Sign.At, "do", 4), typed("@me\uE000@do|"))
        assertNull(typed("@me\uE000 do|"))
    }
}
