package build.zeros.core.home

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame

@OptIn(ExperimentalCoroutinesApi::class)
class RepositoryIconsTest {
    private val png = byteArrayOf(1, 2, 3)

    private fun list(vararg icons: Pair<String, String>) =
        icons.joinToString(prefix = """{"canEdit":true,"icons":[""", postfix = "]}") { (repository, icon) ->
            """{"repository":"$repository","icon":{$icon}}"""
        }

    private fun TestScope.look(
        phone: HomePhone,
        vararg repositories: String,
    ) {
        for (repository in repositories) {
            phone.home.icons.look(repository)
            runCurrent()
        }
    }

    /** The picture's bytes, the symbol's name, the emoji, or null for the letter. */
    private fun HomePhone.icon(repository: String): Any? =
        when (val icon = home.icons.icons.value[repository]) {
            is RepositoryIcon.Symbol -> icon.name
            is RepositoryIcon.Emoji -> icon.text
            is RepositoryIcon.Picture -> icon.bytes.toList()
            null -> null
        }

    private val HomePhone.lists get() = asked.count { it == "repository-icons" }

    @Test
    fun `what the organization set goes before the account's picture`() =
        runTest {
            val phone = HomePhone(this)
            phone.pictures["example"] = png
            val upload = "data:image/png;base64," + Base64.getEncoder().encodeToString(byteArrayOf(9))
            phone.icons =
                list(
                    "Example/Project" to """"kind":"lucide","value":"code-2"""",
                    "example/fun" to """"kind":"emoji","value":"🚀"""",
                    "example/own" to """"kind":"upload","dataUrl":"$upload"""",
                    "example/broken" to """"kind":"upload","dataUrl":"data:image/gif;base64,AAAA"""",
                    "example/newer" to """"kind":"lucide","value":"not-yet-here"""",
                    "example/later" to """"kind":"video","value":"x"""",
                )
            phone.start()
            look(phone, "example/PROJECT", "example/fun", "example/own", "example/broken")
            assertEquals("code-2", phone.icon("example/project"))
            assertEquals("🚀", phone.icon("example/fun"))
            assertEquals(listOf<Byte>(9), phone.icon("example/own"))
            assertNull(phone.icon("example/broken"), "the letter, as on the Mac")
            assertEquals(emptyList(), phone.askedPictures, "GitHub isn't asked for one that has its own")

            look(phone, "example/newer", "example/later", "Example/other")
            for (name in listOf("newer", "later", "other")) assertEquals(png.toList(), phone.icon("example/$name"))
            assertEquals(listOf("example"), phone.askedPictures, "one question for all repositories of an account")
            assertEquals(1, phone.lists)
        }

    @Test
    fun `icons are read again after an hour, and pictures after a day`() =
        runTest {
            val phone = HomePhone(this)
            phone.start()
            look(phone, "example/project")
            assertNull(phone.icon("example/project"))

            phone.now = phone.now.plusSeconds(3_000)
            phone.home.icons.catchUp()
            assertEquals(1, phone.lists)
            phone.home.icons.refresh(asked = true)
            assertEquals(2, phone.lists, "the person can ask at once")
            phone.now = phone.now.plusSeconds(3_600)
            phone.home.icons.catchUp()
            assertEquals(3, phone.lists)
            assertEquals(listOf("example"), phone.askedPictures, "none is an answer for a day")

            phone.pictures["example"] = png
            phone.now = phone.now.plusSeconds(86_400)
            look(phone, "example/project")
            assertEquals(png.toList(), phone.icon("example/project"))
        }

    @Test
    fun `what failed is asked for again later, or at once when the network is back`() =
        runTest {
            val phone = HomePhone(this)
            phone.pictures["example"] = png
            phone.isOnline = false
            phone.start()
            look(phone, "example/project", "example/project")
            assertEquals(listOf("example"), phone.askedPictures)

            phone.isOnline = true
            phone.home.icons.catchUp()
            runCurrent()
            assertEquals(png.toList(), phone.icon("example/project"))
            phone.home.icons.catchUp()
            assertEquals(1, phone.lists, "nothing is missing any more")
        }

    @Test
    fun `a later start shows them before it asks`() =
        runTest {
            val phone = HomePhone(this)
            phone.pictures["example"] = png
            phone.icons = list("example/fun" to """"kind":"emoji","value":"🚀"""")
            phone.start()
            look(phone, "example/project", "example/fun")

            phone.isOnline = false
            phone.start()
            look(phone, "example/project", "example/fun")
            assertEquals(png.toList(), phone.icon("example/project"))
            assertEquals("🚀", phone.icon("example/fun"))

            // Taken off for everyone while this phone was away.
            phone.isOnline = true
            phone.icons = list()
            phone.home.icons.catchUp()
            runCurrent()
            assertEquals(png.toList(), phone.icon("example/fun"))
            phone.isOnline = false
            phone.start()
            look(phone, "example/fun")
            assertEquals(png.toList(), phone.icon("example/fun"))
        }

    @Test
    fun `a picture stays the same object, so rows don't draw it anew`() =
        runTest {
            val phone = HomePhone(this)
            phone.icons = list("example/own" to """"kind":"upload","dataUrl":"data:image/png;base64,CQ=="""")
            phone.start()
            look(phone, "example/own")
            val before = phone.home.icons.icons.value["example/own"]
            phone.home.icons.refresh(asked = true)
            assertSame(before, phone.home.icons.icons.value["example/own"])
        }

    @Test
    fun `a question to GitHub names only an account`() {
        val accounts =
            listOf("Example-1/project", "example_team/project", "/project", "exa.mple/project", "a?b/project", "")
                .map(RepositoryIcons::gitHubAccount)
        assertEquals(listOf("example-1", "example_team", null, null, null, null), accounts)
    }
}
