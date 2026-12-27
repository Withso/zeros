package build.zeros.android.session.composer

import android.graphics.BitmapFactory
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.OnPhone
import build.zeros.android.Screenshots
import build.zeros.android.useAppWindow
import build.zeros.composer.share.ShareChats
import build.zeros.composer.share.ShareChats.Chat
import build.zeros.composer.share.ShareChats.Group
import build.zeros.composer.share.ShareChats.Sign
import build.zeros.composer.share.ShareScreen
import build.zeros.composer.share.SharedLook
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.design.ZerosTheme
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** "Add to a chat", after a tap on Zeros in the share window of Android: frame 32. */
@RunWith(AndroidJUnit4::class)
class ComposerShareTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val samples by lazy { ComposerSamples(rule.activity) }
    private val screenshot by lazy { picture("Screenshot.png", 1_200_000, samples.screenshot) }
    private var shared by mutableStateOf(SharedLook())
    private var chats by mutableStateOf(CHATS)
    private var hasNew by mutableStateOf(true)
    private val done = mutableListOf<String>()
    private val picked = mutableListOf<ChatAddress>()

    @Before
    fun show() {
        shared = SharedLook(listOf(screenshot))
        rule.useAppWindow()
        rule.setContent {
            ZerosTheme {
                OnPhone {
                    ShareScreen(
                        shared = shared,
                        chats = chats,
                        onClose = { done += "close" },
                        onPick = { picked += it },
                        onSearch = { done += "search $it" },
                        onTryAgain = { done += "again" },
                        onNewWorkspace = if (hasNew) ({ done += "new" }) else null,
                    )
                }
            }
        }
        rule.waitForIdle()
        // It begins with the words that were there before the phone was turned, and here are none.
        assertEquals(listOf("search "), done)
        done.clear()
    }

    private fun picture(
        name: String,
        size: Long,
        place: String,
    ) = SharedLook.File(
        Tile(name, TileContent.File(name, "image/png", size, ""), TileState.Ready()),
        BitmapFactory.decodeFile(place).asImageBitmap(),
    )

    private fun save(name: String) {
        rule.waitForIdle()
        Screenshots.save(rule.onRoot().captureToImage().asAndroidBitmap(), name)
    }

    private fun search(words: String) {
        rule.onNode(hasSetTextAction()).performTextInput(words)
        rule.waitForIdle()
    }

    @Test
    fun aPictureAndTheChats() {
        save("composer-032")
        rule.onNodeWithText("Screenshot").assertIsDisplayed()
        rule.onNodeWithText("1.2 MB · PNG", useUnmergedTree = true).assertIsDisplayed()
        rule.onNodeWithText("Working rows").assertHasClickAction().assert(hasStateDescription("Working"))
        rule.onNodeWithText("Snapshots on both phones").assert(hasStateDescription("Needs you"))
        rule.onNodeWithContentDescription("4 minutes ago", useUnmergedTree = true).assertIsDisplayed()
    }

    @Test
    fun aTapPicksAChat() {
        rule.onNodeWithText("Which port?").performClick()
        assertEquals(listOf(ChatAddress(workspace("machine"), "port")), picked)
        rule.onNodeWithText("New workspace").performClick()
        rule.onNodeWithContentDescription("Close").performClick()
        assertEquals(listOf("new", "close"), done)
    }

    @Test
    fun withoutNewWorkspacesNothingOffersOne() {
        hasNew = false
        rule.onNodeWithText("New workspace").assertDoesNotExist()
    }

    @Test
    fun theSearchFindsChatsAndWorkspaces() {
        search("REMOTE")
        rule.onNodeWithText("Which port?").assertIsDisplayed()
        rule.onNodeWithText("Working rows").assertDoesNotExist()
        rule.onNodeWithText("New workspace").assertDoesNotExist()
        rule.onNodeWithContentDescription("Clear").performClick()
        search("easing ios")
        rule.onNodeWithText("Easing on the desktop").assertIsDisplayed()
        rule.onNodeWithText("Snapshots on both phones").assertDoesNotExist()
        save("composer-032-search")
        assertEquals(listOf("search REMOTE", "search ", "search easing ios"), done)
    }

    @Test
    fun nothingFoundIsOneLine() {
        search("gpu")
        rule.onNodeWithText("No results for “gpu”").assertIsDisplayed()
        save("composer-032-nothing")
        chats = CHATS.copy(isBusy = true)
        rule.onNodeWithText("No results for “gpu”").assertDoesNotExist()
    }

    @Test
    fun theChatsAreLoadedAndFail() {
        chats = ShareChats()
        rule.onNodeWithContentDescription("Loading your chats").assertIsDisplayed()
        save("composer-032-loading")
        chats = ShareChats(hasFailed = true)
        rule.onNodeWithText("Couldn’t load your chats").assertIsDisplayed()
        save("composer-032-failed")
        rule.onNodeWithText("Try again").performClick()
        assertEquals(listOf("again"), done)
        chats = CHATS.copy(hasFailed = true)
        rule.onNodeWithText("Working rows").assertIsDisplayed()
        chats = ShareChats(emptyList())
        rule.onNodeWithText("No chats yet").assertIsDisplayed()
    }

    @Test
    fun severalFilesStandInARow() {
        shared =
            SharedLook(
                listOf(
                    screenshot,
                    picture("Photo.jpg", 2_400_000, samples.photo(1)),
                    SharedLook.File(ComposerSamples.spec),
                    SharedLook.File(ComposerSamples.file("app.zip", 9_000_000, TileState.NotAllowed)),
                ),
                "Both of them jump",
            )
        rule.onNodeWithContentDescription("Photo.jpg").assertIsDisplayed()
        rule.onNodeWithContentDescription("spec.md, 4 KB").assertIsDisplayed()
        rule.onNodeWithText("Both of them jump").assertIsDisplayed()
        save("composer-032-several")
    }

    @Test
    fun oneFileWithoutAPicture() {
        shared = SharedLook(listOf(SharedLook.File(ComposerSamples.file("Terms of July.pdf", 240_000))))
        rule.onNodeWithText("Terms of July").assertIsDisplayed()
        rule.onNodeWithText("240 KB · PDF", useUnmergedTree = true).assertIsDisplayed()
        save("composer-032-file")
        shared = SharedLook(listOf(SharedLook.File(ComposerSamples.file("app.zip", 9_000, TileState.NotAllowed))))
        rule.onNodeWithText("Not allowed", useUnmergedTree = true).assertIsDisplayed()
    }

    @Test
    fun textShowsItsFirstLines() {
        shared = SharedLook(text = "https://zeros.build/changelog")
        rule.onNodeWithText("https://zeros.build/changelog").assertIsDisplayed()
        save("composer-032-link")
        shared = SharedLook(text = "\n${ComposerSamples.SIX} ${ComposerSamples.PARITY}".repeat(40))
        rule.onNodeWithText("Three things for the rows.", substring = true).assertIsDisplayed()
        rule.onNodeWithText("Working rows").assertIsDisplayed()
        save("composer-032-text")
    }

    private companion object {
        fun workspace(id: String) = WorkspaceAddress(Placement.Cloud, "organization", id)

        val CHATS =
            ShareChats(
                listOf(
                    Group(
                        workspace("redesign"),
                        "iOS native redesign",
                        listOf(
                            Chat("rows", "Working rows", "Running the iOS tests", "now", sign = Sign.Working),
                            Chat(
                                "snapshots",
                                "Snapshots on both phones",
                                "Which size first?",
                                "4m",
                                "4 minutes ago",
                                Sign.NeedsYou,
                            ),
                            Chat("easing", "Easing on the desktop", "Done. The curve has four numbers.", "2h"),
                        ),
                    ),
                    Group(
                        workspace("machine"),
                        "Remote machine connection",
                        listOf(Chat("port", "Which port?", "It listens on the usual one.", "1h")),
                    ),
                    Group(
                        workspace("cities"),
                        "World cities markdown",
                        listOf(Chat("table", "Fix the table", "All 40 rows are there.", "5h")),
                    ),
                ),
            )
    }
}
