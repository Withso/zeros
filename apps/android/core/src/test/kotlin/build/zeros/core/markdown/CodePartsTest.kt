package build.zeros.core.markdown

import build.zeros.core.markdown.CodePart.Kind
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CodePartsTest {
    /** The colored pieces, for example "Word:true". */
    private fun colors(
        code: String,
        language: String,
    ): String {
        val parts = codeParts(code, language)
        assertEquals(code, parts.joinToString("") { it.text })
        assertTrue(parts.all { it.text.isNotEmpty() })
        assertTrue(parts.zipWithNext().all { (one, next) -> one.kind != next.kind })
        return parts.filter { it.kind != Kind.Plain }.joinToString(" ") { "${it.kind}:${it.text}" }
    }

    @Test
    fun `values with a name and words of the language are violet`() {
        assertEquals("Word:true", colors("PuzzleGlyph(\n  seed: id,\n  working: true,\n  style: .stream\n)", "swift"))
        assertEquals(
            "Word:guard Word:let Word:else Word:return Word:nil",
            colors("guard let a else { return nil }", "Swift"),
        )
        assertEquals("Word:data Word:class Word:val Word:null", colors("data class A(val b: Int? = null)", "kt"))
        assertEquals("Word:def Word:None", colors("def a(b=None):", "python"))
        assertEquals("Word:SELECT Word:from", colors("SELECT a from b", "sql"))
        assertEquals("Word:fn Word:str Word:static", colors("fn a<'b>(c: &'b str) -> &'static", "rust"))
    }

    @Test
    fun `a word that is only a name keeps its color`() {
        assertEquals("", colors("a.default(b.in)", "js"))
        assertEquals("Text:\"a\"", colors("type: \"a\"", "ts"))
        assertEquals("Word:default", colors("default: a", "java"))
        assertEquals("Word:for Word:in", colors("for (a in 0..in_b)", "kotlin"))
    }

    @Test
    fun `text between quotes is green`() {
        assertEquals("Text:\"a \\\" b\"", colors("(\"a \\\" b\")", "java"))
        assertEquals("Text:\"a", colors("\"a\nb", "java"))
        assertEquals("Text:`a\n\${b}`", colors("c(`a\n\${b}`)", "tsx"))
        assertEquals("Text:\"\"\"a\n\"b\" if\"\"\"", colors("\"\"\"a\n\"b\" if\"\"\"", "python"))
        assertEquals("Text:'a'", colors("f'a'", "python"))
        assertEquals("", colors("text: don't", "yaml"))
        assertEquals("Text:\"a\" Word:true", colors("{\"a\": true}", "json"))
    }

    @Test
    fun `remarks are grey`() {
        assertEquals("Remark:// if \"a\"", colors("a // if \"a\"\nb", "kotlin"))
        assertEquals("Remark:/* a\nb */", colors("/* a\nb */ c", "css"))
        assertEquals("Remark:/* a", colors("/* a", "go"))
        assertEquals("Remark:# a", colors("b: c#d # a", "yaml"))
        assertEquals("Remark:-- a", colors("-- a\nb", "sql"))
        assertEquals("Remark:<!-- <a> -->", colors("<!-- <a> -->", "html"))
    }

    @Test
    fun `a line of a shell shows its commands, signs and options`() {
        assertEquals(
            "Name:cd Sign:&& Name:pnpm Option:--sizes",
            colors("cd apps/ios && pnpm test:ios --sizes compact,regular", "bash"),
        )
        assertEquals("Name:git Option:-m Text:\"a; b\" Sign:| Name:cat", colors("git commit -m \"a; b\" | cat", "sh"))
        assertEquals("Name:a Option:--b", colors("C=1 a --b=2", "sh"))
        assertEquals("Name:a Option:-b Sign:> Sign:>&", colors("a \\\n  -b > c 2>&1", "sh"))
        assertEquals("Remark:# a Name:b Name:c", colors("# a\nb\nc d#e", "zsh"))
        assertEquals(
            "Word:for Word:in Sign:; Word:do Name:rm Sign:; Word:done",
            colors("for a in b c; do rm \$a; done", "sh"),
        )
        assertEquals("Name:echo Name:date", colors("echo \$(date)", "sh"))
    }

    @Test
    fun `only the lines with a prompt are commands, if there are any`() {
        assertEquals("Name:pnpm", colors("$ pnpm lint\nif a && b\n3 passed", "console"))
    }

    @Test
    fun `text that a command reads is text up to its last line`() {
        assertEquals("Name:cat Sign:<< Text:'EOF' Text:if a\nEOF Name:ls", colors("cat <<'EOF'\nif a\nEOF\nls", "sh"))
    }

    @Test
    fun `tags are violet and their values green`() {
        assertEquals(
            "Word:a-b Text:\"d\" Word:a-b",
            colors("<a-b c=\"d\">if \"e\"</a-b>", "html"),
        )
    }

    @Test
    fun `a change shows what came and what went`() {
        assertEquals("Word:@@ -1 +1 @@\n Remark:-a\n Text:+b", colors("--- a\n+++ b\n@@ -1 +1 @@\n-a\n+b", "diff"))
    }

    @Test
    fun `unknown and very long code has one color`() {
        assertEquals(listOf(CodePart("if true", Kind.Plain)), codeParts("if true", null))
        assertEquals(listOf(CodePart("if true", Kind.Plain)), codeParts("if true", "brainfuck"))
        assertEquals(emptyList(), codeParts("", "swift"))
        val long = "if \"a\" ".repeat(20_000)
        assertEquals(listOf(CodePart(long, Kind.Plain)), codeParts(long, "swift"))
    }

    @Test
    fun `the ending of a file names its language`() {
        assertEquals("kotlin", languageOf("app/build.gradle.kts"))
        assertEquals("typescript", languageOf("a/index.d.TS"))
        assertEquals("bash", languageOf("run.sh"))
        assertEquals("html", languageOf("index.htm"))
        for (path in listOf("", "Makefile", "a.kt/README", "notes.md", "a.")) assertNull(languageOf(path), path)
    }
}
