package build.zeros.core.create

import build.zeros.core.auth.Channel
import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CreateLinkTest {
    private val repository = "zeros://create?repo=acme/web"

    @Test
    fun channelAndDecodedFields() {
        for ((channel, scheme) in listOf(Channel.Alpha to "zeros-alpha", Channel.Production to "zeros")) {
            val prefix = "$scheme://create?"
            val link =
                assertNotNull(
                    channel.createLink(prefix + "repo=Acme%2Fweb.app&branch=feature%2Flogin-2&prompt=Read+%2520%2B"),
                )
            assertTrue(link.repository == "Acme/web.app")
            assertTrue(link.branch == "feature/login-2")
            assertTrue(link.prompt == "Read %20+")
            assertNotNull(channel.createLink("  " + scheme.uppercase() + "://create?%72epo=acme/web  "))
            assertNotNull(channel.createLink("$scheme://create:?repo=acme/web#"))
            assertNotNull(channel.createLink(prefix + "repo=acme/\nweb&&branch=ma\tin"))
            assertNull(channel.createLink(prefix + "repo=acme/web&%62ranch=one&branch=two"))
            val literal = channel.createLink(prefix + "repo=acme/web&branch=coverage-100%&prompt=Read+%25+%")
            assertTrue(literal?.branch == "coverage-100%" && literal.prompt == "Read % %")
            val plain = assertNotNull(channel.createLink(prefix + "repo=acme/web"))
            assertTrue(plain.repository == "acme/web" && plain.branch == null && plain.prompt == null)
            assertTrue(channel.createLink(prefix + "repo=acme/web&branch=main")?.branch == "main")
            val other = if (channel == Channel.Alpha) Channel.Production else Channel.Alpha
            assertNull(other.createLink(prefix + "repo=acme/web"))
        }
    }

    @Test
    fun decodedControlsInvalidateTheWholeLink() {
        for (control in listOf("%00", "%08", "%0B", "%0D", "%1F", "%7F", "%C2%80", "%C2%85", "%C2%9F")) {
            assertNull(Channel.Production.createLink("$repository&branch=main&prompt=read$control"))
            assertNull(Channel.Production.createLink("$repository&prompt=read&branch=main$control"))
        }
        assertNull(Channel.Production.createLink("$repository&branch=ma%09in"))
    }

    @Test
    fun rawControlsCannotDisappearDuringUrlCleanup() {
        for (field in listOf("branch", "prompt")) {
            for (value in listOf("a\rb", "a\r", "a\u0000", "a\u001F  ", "a\u0085")) {
                assertNull(Channel.Production.createLink("$repository&$field=$value"))
            }
        }
    }

    @Test
    fun bidiControlsAndTagsInvalidateEitherField() {
        val bidi = listOf("\u202A", "%E2%80%AE", "\u2066", "\u2069", "\u200E", "\u200F", "\u061C")
        val tags = listOf("%F3%A0%80%80", "%F3%A0%81%A1", "%F3%A0%81%BF")
        for (control in bidi + tags) {
            assertNull(Channel.Production.createLink("$repository&prompt=read&branch=ma${control}in"))
            assertNull(Channel.Production.createLink("$repository&branch=main&prompt=re${control}ad"))
        }
    }

    @Test
    fun visibleTextAndEncodedLayoutSurviveOneDecode() {
        val text = "日本語-👨‍👩‍👧‍👦-✈️"
        val link = assertNotNull(Channel.Production.createLink("$repository&branch=$text&prompt=$text%0A%09%250D"))
        assertTrue(link.branch == text)
        assertTrue(link.prompt == "$text\n\t%0D")
        for (point in listOf(0x2029, 0x202F, 0x2065, 0x206A, 0xDFFFF, 0xE0080)) {
            val value = "a" + String(Character.toChars(point)) + "b"
            assertTrue(Channel.Production.createLink("$repository&prompt=$value")?.prompt == value)
        }
    }

    @Test
    fun onlyOneTargetAndKnownParameters() {
        for (repo in listOf(
            "",
            "acme",
            "acme/web/extra",
            "-acme/web",
            "acme/..",
            "acme/.",
            "acme%20x/web",
            "acme%252Fweb",
            "a".repeat(40) + "/web",
            "acme/" + "b".repeat(101),
            "a_b/web",
            "acme/web&repo=acme/other",
            "acme/web&%72epo=another/web",
            "acme/web&branch=main&branch=dev",
            "acme/web&extra=hi",
            "acme/web&prompt=read&pro%6Dpt=write",
            "acme/web&prompt=" + "a".repeat(4001),
        )) {
            assertNull(Channel.Production.createLink("zeros://create?repo=$repo"))
        }
        for (target in listOf(
            "zeros://create",
            "zeros://create?branch=main",
            "zeros://create/?repo=acme/web",
            "zeros://create/x?repo=acme/web",
            "zeros://create?repo=acme/web#x",
            "zeros://user@create?repo=acme/web",
            "zeros://create:44?repo=acme/web",
            "zeros-beta://create?repo=acme/web",
            "zeros-dev://create?repo=acme/web",
            "https://create?repo=acme/web",
            "zeros://open?repo=acme/web",
        )) {
            assertNull(Channel.Production.createLink(target))
        }
    }

    @Test
    fun shortBranchNamesOnly() {
        val prefix = "zeros://create?repo=acme/web&branch="
        for (branch in listOf(
            "",
            "a..b",
            "-x",
            ".a",
            "/a",
            "refs/heads/main",
            "a%20b",
            "a~1",
            "x.lock",
            "x/",
            "a@{1}",
            "%0Amain",
            "@",
            "x//y",
            "x/.a",
            "a.lock/b",
            "a.",
            "a:b",
            "a%5Cb",
            "a%7F",
            "a%5B",
            "a%EF%BB%BF",
            "a".repeat(256),
            "😀".repeat(128),
        )) {
            assertNull(Channel.Production.createLink(prefix + branch))
        }
        assertNotNull(Channel.Production.createLink(prefix + "😀".repeat(127) + "b&prompt=" + "a".repeat(4000)))
    }
}
