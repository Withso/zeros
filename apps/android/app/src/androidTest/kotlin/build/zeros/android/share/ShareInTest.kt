package build.zeros.android.share

import android.content.Intent
import android.content.pm.ShortcutManager
import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleWorkspace
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

/** From another app to the field of a chat and back again, with the real core: frames 31 to 33. */
@RunWith(AndroidJUnit4::class)
class ShareInTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val running = app.cloud.running
    private val asleep = app.cloud.asleep
    private val field = compose.onNode(hasSetTextAction())
    private val title = compose.onNodeWithText("Add to a chat")

    @Before
    fun openHome() {
        app.start()
        waitFor(hasText(running.name))
    }

    private fun waitFor(what: SemanticsMatcher) {
        app.waitUntil { compose.onAllNodes(what).fetchSemanticsNodes().isNotEmpty() }
    }

    private fun waitUntilGone(what: SemanticsMatcher) {
        app.waitUntil { compose.onAllNodes(what).fetchSemanticsNodes().isEmpty() }
    }

    private fun share(
        text: String,
        chat: String? = null,
    ) {
        val intent = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
        compose.runOnUiThread { app.share.take(intent.putExtra(Intent.EXTRA_SHORTCUT_ID, chat)) }
    }

    private fun id(
        workspace: SampleWorkspace,
        chat: SampleChat,
    ) = "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${chat.id}"

    private fun place(
        workspace: SampleWorkspace,
        chat: SampleChat,
    ) = hasText("${workspace.repository.substringAfter('/')} · ${chat.title}")

    private fun row(chat: SampleChat) = compose.onNode(hasText(chat.title) and hasClickAction())

    private fun pressBack() {
        compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
        compose.waitForIdle()
    }

    @Test
    fun theChatThatIsPickedOpensWithEverything() {
        val chat = asleep.chats.last()
        share("https://zeros.build/changes")
        waitFor(hasText(chat.title))
        title.assertIsDisplayed()
        compose.onNodeWithText("https://zeros.build/changes").assertIsDisplayed()
        // The person has nothing to say in this one.
        compose.onNodeWithText(app.cloud.viewOnly.name).assertDoesNotExist()
        // Nothing of the screens below can be reached.
        compose.onNodeWithContentDescription("Account and organization").assertDoesNotExist()
        waitFor(hasText("Three pages had no links to them", substring = true))
        Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), "share-choice")

        row(chat).performClick()
        waitFor(hasSetTextAction() and hasText("https://zeros.build/changes"))
        title.assertDoesNotExist()
        compose.onNodeWithText(asleep.name).assertIsDisplayed()
        field.assertIsFocused()
        assertTrue("nothing is sent", app.cloud.requests.none { it.route.endsWith("/prompt") })
    }

    @Test
    fun whoComesFromTheListOfTheLastAppsSharesNothing() {
        val intent = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "Look")
        intent.addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)
        compose.runOnUiThread { app.share.take(intent) }
        compose.waitForIdle()
        title.assertDoesNotExist()
        compose.onNodeWithText(running.name).assertIsDisplayed()
    }

    @Test
    fun backLeadsToTheOtherApp() {
        share("Look")
        waitFor(hasText(running.chats.first().title))
        pressBack()
        assertEquals(1, app.left)
        title.assertDoesNotExist()
        compose.onNodeWithText(running.name).assertIsDisplayed()

        share("Look")
        waitFor(hasText(running.chats.first().title))
        compose.onNodeWithContentDescription("Close").performClick()
        assertEquals(2, app.left)
        title.assertDoesNotExist()
    }

    @Test
    fun aChatThatWasTappedOpensAtOnce() {
        val chat = running.chats.last()
        share("Look at this", id(running, chat))
        title.assertDoesNotExist()
        waitFor(place(running, chat))
        waitFor(hasSetTextAction() and hasText("Look at this"))
        title.assertDoesNotExist()
    }

    @Test
    fun whoeverCantWriteThereChooses() {
        val foreign = app.cloud.viewOnly
        val none = "cloud/${SampleAccount.ORGANIZATION}/${running.id}/nobody"
        for (chat in listOf(id(foreign, foreign.chats.first()), none, "cloud/other/${running.id}/x")) {
            share("Look", chat)
            waitFor(hasText("Add to a chat"))
            waitFor(hasText(running.chats.first().title))
            compose.onNodeWithContentDescription("Close").performClick()
            waitUntilGone(hasText("Add to a chat"))
        }
    }

    @Test
    fun theSearchLooksInAllWorkspaces() {
        share("Look")
        val chat = running.chats.last()
        waitFor(hasText(chat.title))
        field.performClick()
        field.performTextInput(asleep.name.take(6))
        waitUntilGone(hasText(chat.title))
        row(asleep.chats.first()).assertIsDisplayed()
        field.performTextReplacement("nothing like that")
        waitFor(hasText("nothing like that", substring = true) and !hasSetTextAction())
    }

    @Test
    fun aSwipeBackInTheChatLeadsToTheOtherAppAndTheArrowHome() {
        val chat = running.chats.first()
        share("Look", id(running, chat))
        waitFor(place(running, chat))
        waitFor(hasSetTextAction() and hasText("Look"))
        // The cursor is in the field, so the first swipe only closes the keyboard.
        pressBack()
        assertFalse("the system does it", compose.activity.onBackPressedDispatcher.hasEnabledCallbacks())
        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasText(asleep.name))

        compose.onNodeWithText(running.name).performClick()
        waitFor(place(running, chat))
        assertTrue("from Home, Back leads Home", compose.activity.onBackPressedDispatcher.hasEnabledCallbacks())
        pressBack()
        waitFor(hasText(asleep.name))
    }

    @Test
    fun withoutAConnectionItSaysSo() {
        app.cloud.isOnline = false
        share("Look")
        waitFor(hasText("Try again"))
        app.cloud.isOnline = true
        compose.onNodeWithText("Try again").performClick()
        waitFor(hasText(running.chats.first().title))
    }

    @Test
    fun theLastChatsStandInTheShareWindowUntilTheSignOut() {
        val shortcuts = compose.activity.getSystemService(ShortcutManager::class.java)
        val names = { shortcuts.dynamicShortcuts.map { "${it.shortLabel}" } }
        compose.onNodeWithText(running.name).performClick()
        waitFor(place(running, running.chats.first()))
        app.waitUntil { running.chats.first().title in names() }
        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasContentDescription("Account and organization"))
        compose.onNodeWithContentDescription("Account and organization").performClick()
        waitFor(hasText("Settings"))
        compose.onNodeWithText("Settings").performClick()
        waitFor(hasText("Sign out"))
        compose.onNodeWithText("Sign out").performClick()
        app.waitUntil { names().isEmpty() }
    }

    @Test
    fun theLastChatsLeaveTheShareWindowWithTheAccessToTheirOrganization() {
        val shortcuts = compose.activity.getSystemService(ShortcutManager::class.java)
        compose.onNodeWithText(running.name).performClick()
        app.waitUntil { shortcuts.dynamicShortcuts.any { it.shortLabel == running.chats.first().title } }
        val nowhere = JsonObject(SampleAccount.me() + ("organizations" to JsonArray(emptyList())))
        app.cloud.routes["GET /v1/me"] = { nowhere }
        app.cloud.routes["GET /v1/cloud-v2/workspaces"] = { throw SampleRefusal(404, "NOT_FOUND") }
        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasText(asleep.name))
        compose.onNodeWithText(asleep.name).performTouchInput { swipeDown(endY = 400.dp.toPx()) }
        app.waitUntil { shortcuts.dynamicShortcuts.isEmpty() }
    }
}
