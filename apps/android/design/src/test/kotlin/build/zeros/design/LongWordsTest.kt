package build.zeros.design

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame

class LongWordsTest {
    private fun words(text: String) = text.withShortWords().split(' ', '\n', '\u200A')

    @Test
    fun `usual text stays the same`() {
        for (text in listOf(
            "",
            "a",
            "x".repeat(1000),
            "Fix it. ".repeat(10_000),
            "line\n".repeat(10_000),
            "字".repeat(9000),
        )) {
            assertSame(text, text.withShortWords())
        }
    }

    @Test
    fun `a long word ends after a thousand letters`() {
        assertEquals("x".repeat(1000) + "\u200A" + "x", "x".repeat(1001).withShortWords())
        val text = "see " + "x".repeat(300_000) + " and\n" + "a,b;".repeat(5000)
        assertEquals(1000, words(text).maxOf { it.length })
        assertEquals(text, text.withShortWords().withoutHairSpaces())
    }

    @Test
    fun `no letter is cut`() {
        for (letter in listOf("🙂", "e\u0301", "👩\u200D💻")) {
            for (before in 0..4) {
                val text = "x".repeat(before) + letter.repeat(2000)
                val parts = words(text)
                assertEquals(text, parts.joinToString(""))
                assertEquals(emptyList(), parts.drop(1).filterNot { it.startsWith(letter) }, letter)
                assertEquals(emptyList(), parts.filter { it.length > 1010 })
            }
        }
    }
}
