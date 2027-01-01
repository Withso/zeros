package build.zeros.android

import android.content.Intent
import android.content.pm.ShortcutManager
import android.net.Uri
import android.os.Build
import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleCreation
import build.zeros.android.cloud.SampleProject
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.session.composer.ComposerSamples
import build.zeros.android.session.composer.OtherApp
import build.zeros.composer.intake.ShareTarget
import build.zeros.composer.intake.ShareTargets
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.Words
import build.zeros.core.create.CreateDraft
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.HomeContent
import build.zeros.core.rooms.SessionRights
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.io.File
import java.io.IOException
import java.util.concurrent.CountDownLatch

@RunWith(AndroidJUnit4::class)
class OutsideFlowTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)
    private val setup = SampleCreation()
    private val field get() = compose.onNode(hasSetTextAction())
    private val send get() = compose.onNodeWithContentDescription("Send")
    private val placeholder = "Plan, ask, build…"

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private fun text(label: String) = compose.onNodeWithText(label)

    private fun start() {
        setup.install(app.cloud)
        app.start()
        app.waitUntil { text(placeholder).isDisplayed() }
    }

    private fun receive(intent: Intent) {
        compose.runOnUiThread { app.share.take(intent) }
        compose.waitForIdle()
    }

    private fun link(query: String) = receive(Intent(Intent.ACTION_VIEW, Uri.parse("zeros-alpha://create?repo=$query")))

    @Test
    fun linkUsesTheOrganizationProjectAndWaitsForSend() {
        setup.projects = listOf(
            SampleProject("Private", listOf("sample/library"), personal = true),
            SampleProject("Both", listOf("sample/library", "sample/other")),
        ) + setup.projects
        start()
        link("Sample%2FLibrary&branch=release%2Fnext&prompt=Review+this")
        text("New session").assertIsDisplayed()
        app.waitUntil { text("Library · release/next").isDisplayed() }
        field.assertTextContains("Review this")
        text("From a link. Read it before you send.").assertIsDisplayed()
        send.assertIsEnabled()
        assertTrue(app.cloud.requests.none { it.route.endsWith("/prompt") || it.route.endsWith("/start") })
    }

    @Test
    fun aLinkWithADirectionMarkLeavesHomeAndTheDraftUntouched() {
        start()
        link("sample/library&branch=next&prompt=Review%E2%80%8F+this")
        text("New session").assertDoesNotExist()
        text(placeholder).assertIsDisplayed().performClick()
        app.waitUntil { field.isDisplayed() }
        field.assertTextContains("")
        send.assertIsNotEnabled()
        assertTrue(
            app.cloud.requests.none {
                it.route == "POST /v1/cloud-v2/workspaces" ||
                    it.route.endsWith("/prompt") || it.route.endsWith("/start")
            },
        )
    }

    @Test
    fun anOldIntentCannotOpenTheDraftAgain() {
        start()
        val address = Uri.parse("zeros-alpha://create?repo=sample/library&prompt=Read")
        val link = Intent(Intent.ACTION_VIEW, address)
        receive(link)
        ready()
        compose.onNodeWithContentDescription("Close").performClick()
        app.waitUntil { text("Read").isDisplayed() }
        receive(Intent(Intent.ACTION_MAIN))
        receive(link)
        receive(Intent(link).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY))
        text("New session").assertDoesNotExist()
        text("Read").assertIsDisplayed()
    }

    @Test
    fun unknownProjectLeavesTheOnlyProjectUnselected() {
        start()
        link("another/book&prompt=Review")
        text("New session").assertIsDisplayed()
        app.waitUntil { text("You don’t have the project book.").isDisplayed() }
        field.assertTextContains("Review")
        send.assertIsNotEnabled()
        app.resetPhone()
        app.waitUntil { text("Review").isDisplayed() }
        text("Review").performClick()
        text("Choose project").assertIsDisplayed()
    }

    @Test
    fun appendSharedWordsToTheExistingField() {
        start()
        text(placeholder).performClick()
        app.waitUntil { field.isDisplayed() }
        field.performTextInput("Review ")
        receive(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "this"))
        text("New session").performClick()
        app.waitUntil { text("Library").isDisplayed() }
        field.assertTextContains("Review this")
        send.assertIsEnabled()
    }

    @Test
    fun firstLauncherActionNeedsNoExistingChats() {
        start()
        val manager = compose.activity.getSystemService(ShortcutManager::class.java)
        app.waitUntil { manager.dynamicShortcuts.any { it.rank == 0 } }
        val first = manager.dynamicShortcuts.single { it.rank == 0 }
        assertTrue(first.shortLabel == "New session")
        receive(requireNotNull(first.intent))
        text("New session").assertIsDisplayed()
        app.waitUntil { field.isDisplayed() }
        send.assertIsNotEnabled()
    }

    private fun ready() {
        app.waitUntil {
            compose.onAllNodes(hasContentDescription("Send") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun share(words: String) {
        receive(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, words))
        text("New session").performClick()
    }

    @Test
    fun holdTheProjectNameAndPickIt() {
        val running = app.cloud.running
        setup.projects += SampleProject("Selected", listOf(running.repository))
        start()
        val heading = compose.onNodeWithContentDescription("zeros, 2 workspaces")
        heading.performTouchInput { longClick(Offset(63.dp.toPx(), center.y)) }
        text("New session in zeros").performClick()
        app.waitUntil { text("Selected").isDisplayed() }
        field.assertIsFocused()
        send.assertIsNotEnabled()
    }

    @Test
    fun aReadOnlyHeadingHasNoStartAction() {
        app.cloud.running.canWrite = false
        start()
        compose
            .onNodeWithContentDescription("zeros, 2 workspaces")
            .assert(!SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick))
    }

    @Test
    fun aFullDraftKeepsSharedWordsAndReportsEveryFileThatDidNotFit() {
        val other = OtherApp(compose.activity.cacheDir)
        app.resolver = other.resolver
        val file = other.offer("Notes".toByteArray(), "Notes.txt", "text/plain")
        start()
        val inside = app.home.place.value as AccountPlace.Inside
        val owner = inside.home.creates(app.store.creations, app.drafts)
        app.waitUntil { owner.state.value != null }
        val tiles = List(AttachmentPolicy.MAX_COUNT) { Tile("note-$it", TileContent.PastedText("Note $it")) }
        runBlocking {
            assertTrue(owner.edit { it.copy(field = it.field.copy(tiles = tiles, words = Words("Keep"))) })
        }
        app.waitUntil { text("Keep").isDisplayed() }
        val words = "Read ".repeat(650)
        receive(
            Intent(Intent.ACTION_SEND)
                .setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, words)
                .putExtra(Intent.EXTRA_STREAM, file.uri),
        )
        text("New session").performClick()
        app.waitUntil { app.share.pending().isEmpty() }
        val saved = requireNotNull(owner.state.value).draft.field
        assertTrue(saved.words.text == "Keep\n$words")
        assertEquals(tiles.map { it.id }, saved.tiles.map { it.id })
        text("1 file was left out").assertIsDisplayed()
        assertTrue(other.opened.isEmpty())
    }

    @Test
    fun aFailedSaveKeepsTheDeliveryUntilRetry() {
        start()
        app.store.creations.beforeWrite = { throw IOException() }
        share("First")
        app.waitUntil { text("Couldn’t save the draft.").isDisplayed() }
        share("Second")
        assertEquals(2, compose.runOnIdle { app.share.pending().size })
        send.assertIsNotEnabled()
        app.store.creations.beforeWrite = {}
        text("Try again").performClick()
        app.waitUntil { app.share.pending().isEmpty() }
        field.assertTextContains("First\nSecond")
        ready()
    }

    @Test
    fun aShareWaitsForStorageAndAnotherOneFollowsItOnlyOnce() {
        start()
        val writing = CompletableDeferred<Unit>()
        app.store.creations.beforeWrite = { writing.await() }
        share("First")
        app.waitUntil { field.isDisplayed() }
        share("Second")
        val pending = compose.runOnIdle { app.share.pending() }
        assertEquals(2, pending.size)
        send.assertIsNotEnabled()
        writing.complete(Unit)
        app.waitUntil {
            compose.waitForIdle()
            app.share.pending().isEmpty()
        }
        field.assertTextContains("First\nSecond")
        app.resetPhone()
        compose.runOnUiThread { app.share.restore(pending) }
        app.waitUntil {
            compose.waitForIdle()
            app.share.pending().isEmpty()
        }
        app.waitUntil { text("First Second").isDisplayed() }
        text("First Second").performClick()
        app.waitUntil { field.isDisplayed() }
        field.assertTextContains("First\nSecond")
    }

    @Test
    fun aLinkWaitsForThePictureThroughRecreation() {
        val other = OtherApp(compose.activity.cacheDir)
        app.resolver = other.resolver
        val picture = File(ComposerSamples(compose.activity).screenshot)
        val source = other.offer(picture.readBytes(), "Screenshot.png", "image/png")
        val restore = StateRestorationTester(compose)
        val accepted = mutableListOf<CreateDraft>()
        setup.submit = { _, draft, _ ->
            accepted.add(draft)
            null
        }
        setup.install(app.cloud)
        app.start(restore)
        app.waitUntil { text(placeholder).isDisplayed() }
        other.gate = CountDownLatch(1)
        val pending =
            try {
                receive(Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, source.uri))
                text("New session").performClick()
                app.waitUntil { other.opened.isNotEmpty() && field.isDisplayed() }
                field.performTextInput("Keep")
                link("sample/library&branch=next&prompt=Read")
                restore.emulateSavedInstanceStateRestore()
                send.assertIsNotEnabled()
                compose.runOnIdle { app.share.pending() }.also { assertEquals(2, it.size) }
            } finally {
                other.gate.countDown()
            }
        app.waitUntil { text("Library · next").isDisplayed() }
        ready()
        field.assertTextContains("Keep")
        text("Your words are kept.").assertIsDisplayed()
        // The picker may read a thumbnail independently of the copy for the field.
        val reads = other.opened.size
        compose.runOnUiThread { app.share.restore(pending) }
        app.waitUntil { app.share.pending().isEmpty() }
        assertEquals(reads, other.opened.size)
        send.performClick()
        app.waitUntil { accepted.isNotEmpty() }
        val draft = accepted.single()
        assertEquals(1, draft.field.tiles.size)
        assertTrue(draft.field.words.text == "Keep")
    }

    @Test
    fun pictureAloneIsReadyAndALinkLeavesTheTileInPlace() {
        val other = OtherApp(compose.activity.cacheDir)
        app.resolver = other.resolver
        val picture = File(ComposerSamples(compose.activity).screenshot)
        val source = other.offer(picture.readBytes(), "Screenshot.png", "image/png")
        val accepted = mutableListOf<CreateDraft>()
        setup.submit = { _, draft, _ ->
            accepted.add(draft)
            null
        }
        start()
        val intent = Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, source.uri)
        receive(intent)
        text("New session").performClick()
        ready()
        field.assertTextContains("")
        receive(intent)
        text("Add a message").assertIsDisplayed()
        text("Add to a chat").assertDoesNotExist()
        link("sample/library&branch=next")
        app.waitUntil { text("Library · next").isDisplayed() }
        text("From a link. Read it before you send.").assertDoesNotExist()
        ready()
        assertTrue(accepted.isEmpty())
        send.performClick()
        app.waitUntil { accepted.isNotEmpty() }
        assertEquals(
            1,
            accepted
                .single()
                .field.tiles.size,
        )
        assertTrue(
            accepted
                .single()
                .field.words.isBlank,
        )
    }

    @Test
    fun editsWhileLookingUpTheProjectSurviveRotationAndLaterLinks() {
        val reads = CompletableDeferred<Unit>()
        setup.install(app.cloud)
        val list = app.cloud.routes.getValue(SampleCreation.PROJECTS)
        app.cloud.routes[SampleCreation.PROJECTS] = {
            reads.await()
            list(it)
        }
        val restore = StateRestorationTester(compose)
        app.start(restore)
        link("sample/library&prompt=Review")
        app.waitUntil { field.isDisplayed() }
        field.performTextInput(" both")
        send.assertIsNotEnabled()
        restore.emulateSavedInstanceStateRestore()
        reads.complete(Unit)
        ready()
        field.assertTextContains("Review both")
        link("sample/library&branch=next&prompt=Replace")
        app.waitUntil { text("Library · next").isDisplayed() }
        field.assertTextContains("Review both")
        text("Your words are kept.").assertIsDisplayed()
        link("missing/book&prompt=Replace")
        app.waitUntil { text("You don’t have the project book.").isDisplayed() }
        text("Your words are kept.").assertDoesNotExist()
        field.assertTextContains("Review both")
        send.assertIsNotEnabled()
    }

    @Test
    fun onlyAConfirmedListMayReplaceThePreviousChoice() {
        start()
        link("sample/library&prompt=Read")
        ready()
        val list = app.cloud.routes.getValue(SampleCreation.PROJECTS)
        app.cloud.routes[SampleCreation.PROJECTS] = { throw SampleRefusal(503, "unavailable") }
        link("sample/library&branch=next")
        app.waitUntil { text("Couldn’t load projects.").isDisplayed() }
        send.assertIsNotEnabled()
        field.assertTextContains("Read")
        app.cloud.routes[SampleCreation.PROJECTS] = list
        text("Try again").performClick()
        app.waitUntil { text("Library · next").isDisplayed() }
        ready()
    }

    @Test
    fun branchRefusalKeepsTheWordsAndWaitsForAnotherChoice() {
        app.cloud.routes["POST /v1/cloud-v2/workspaces"] = { throw SampleRefusal(404, "repository_branch_not_found") }
        start()
        link("sample/library&branch=gone&prompt=Read")
        ready()
        send.performClick()
        app.waitUntil { text("Branch gone is gone.").isDisplayed() }
        field.assertTextContains("Read")
        send.assertIsNotEnabled()
    }

    @Test
    fun directShareStillGoesToTheChatAndInvalidLinksLeaveItThere() {
        val workspace = app.cloud.running
        val chat = workspace.chats.last()
        val id = "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${chat.id}"
        start()
        receive(
            Intent(Intent.ACTION_SEND)
                .setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, "Read this")
                .putExtra(Intent.EXTRA_SHORTCUT_ID, id),
        )
        app.waitUntil { field.isDisplayed() }
        link("sample/library&branch=a..b&prompt=Ignore")
        link("sample/library&%72epo=other/project")
        receive(Intent(Intent.ACTION_VIEW, Uri.parse("zeros://create?repo=sample/library")))
        receive(
            Intent(Intent.ACTION_VIEW, Uri.parse("zeros-alpha://create?repo=sample/library"))
                .addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY),
        )
        text("New session").assertDoesNotExist()
        text("zeros · ${chat.title}").assertIsDisplayed()
        field.assertTextContains("Read this")
    }

    private fun anotherOrganization(unavailable: Boolean = false): String {
        val team = "44444444-4444-4444-8444-444444444444"
        val response = SampleAccount.me(team)
        val organizations = response.getValue("organizations").jsonArray
        val second = JsonObject(organizations.last().jsonObject + ("name" to JsonPrimitive("Team")))
        app.cloud.routes["GET /v1/me"] = {
            JsonObject(response + ("organizations" to JsonArray(listOf(organizations.first(), second))))
        }
        val route = "GET /v1/cloud-v2/workspaces"
        val list = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = { request ->
            val rows = list(request)
            if (request.query["organizationId"] == team) {
                if (unavailable) throw SampleRefusal(503, "unavailable")
                JsonObject(rows + ("workspaces" to JsonArray(emptyList())))
            } else {
                rows
            }
        }
        return team
    }

    @Test
    fun aTargetFromThePreviousOrganizationCannotSwitchBack() {
        val team = anotherOrganization()
        start()
        val pending =
            compose.runOnIdle {
                val link = Uri.parse("zeros-alpha://create?repo=sample/library&prompt=Keep")
                app.share.take(Intent(Intent.ACTION_VIEW, link))
                app.share.pending()
            }
        assertEquals(1, pending.size)
        app.waitUntil { text("Library").isDisplayed() }
        compose.onNodeWithContentDescription("Close").performClick()
        app.waitUntil { text("Keep").isDisplayed() }
        val workspace = app.cloud.running
        val id = "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${workspace.chats.first().id}"
        compose.onNodeWithContentDescription("Account and organization").performClick()
        text("Team").performClick()
        app.waitUntil { text(placeholder).isDisplayed() }
        compose.runOnIdle { app.share.restore(pending) }
        assertTrue(compose.runOnIdle { app.share.pending().isEmpty() })
        receive(Intent(Intent.ACTION_MAIN).putExtra(Intent.EXTRA_SHORTCUT_ID, id))
        text(placeholder).assertIsDisplayed()
        text("Keep").assertDoesNotExist()
        receive(
            Intent(Intent.ACTION_SEND)
                .setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, "Review")
                .putExtra(Intent.EXTRA_SHORTCUT_ID, id),
        )
        app.waitUntil { text("Add to a chat").isDisplayed() }
        assertEquals(team, (app.home.place.value as AccountPlace.Inside).organization.id)
        assertTrue(!app.cloud.isConnected(workspace))
    }

    private val launcher get() = compose.activity.getSystemService(ShortcutManager::class.java)

    private fun recentTarget(): String {
        val workspace = app.cloud.running
        text(workspace.name).performClick()
        app.waitUntil { field.isDisplayed() }
        compose.onNodeWithContentDescription("Back").performClick()
        app.waitUntil { text(placeholder).isDisplayed() && launcher.dynamicShortcuts.size == 2 }
        return launcher.dynamicShortcuts.single { it.shortLabel == workspace.name }.id
    }

    @Test
    fun aFailedListCannotKeepThePreviousOrganizationsTargets() {
        val team = anotherOrganization(unavailable = true)
        start()
        val target = recentTarget()
        compose.onNodeWithContentDescription("Account and organization").performClick()
        text("Team").performClick()
        app.waitUntil {
            val inside = app.home.place.value as? AccountPlace.Inside
            inside?.organization?.id == team && inside.home.state.value.content == HomeContent.Unavailable
        }
        assertTrue(launcher.dynamicShortcuts.none { it.id == target })
    }

    @Test
    fun aPinnedWorkspaceLosesItsNameWithWriteAccess() {
        assumeTrue(Build.FINGERPRINT == "robolectric")
        start()
        val target = recentTarget()
        assertTrue(launcher.requestPinShortcut(launcher.dynamicShortcuts.single { it.id == target }, null))
        val row = app.cloud.running
        assertEquals(row.name, launcher.pinnedShortcuts.single().shortLabel)
        val home = (app.home.place.value as AccountPlace.Inside).home
        row.canWrite = false
        app.cloud.change(row)
        // Pinning alone may have taken the shortcut out of the dynamic list.
        app.waitUntil {
            compose.waitForIdle()
            val workspace = home.currentWorkspace(row.id) ?: return@waitUntil false
            !SessionRights.of(workspace, home.viewerId).mayWrite
        }
        assertTrue(launcher.dynamicShortcuts.none { it.id == target })
        val pinned = launcher.pinnedShortcuts.single { it.id == target }
        val context = compose.activity
        assertEquals(context.applicationInfo.loadLabel(context.packageManager), pinned.shortLabel)
    }

    @Test
    fun sharingToAClosedOrUnconfirmedChatKeepsThePicker() {
        start()
        val target = recentTarget()
        val chat =
            app.cloud.running.chats
                .single { target.endsWith("/" + it.id) }
        chat.isArchived = true
        chat.closedAt = System.currentTimeMillis()
        for (online in listOf(true, false)) {
            app.cloud.isOnline = online
            receive(
                Intent(Intent.ACTION_SEND)
                    .setType("text/plain")
                    .putExtra(Intent.EXTRA_SHORTCUT_ID, target)
                    .putExtra(Intent.EXTRA_TEXT, "Review"),
            )
            app.waitUntil { app.share.named.value == null }
            text("Add to a chat").assertIsDisplayed()
            assertTrue(app.share.waiting != null)
            compose.onNodeWithContentDescription("Close").performClick()
        }
    }

    @Test
    fun bothAcceptedSharesSurviveRestartWhenSavingFailed() {
        start()
        app.store.creations.beforeWrite = { throw IOException() }
        val messages = listOf("First ".repeat(10000), "Other ".repeat(10000))
        for (message in messages) {
            share(message)
            assertTrue(app.share.waiting == null)
        }
        val saved = compose.runOnIdle { app.share.pending() }
        assertEquals(2, saved.size)
        app.resetPhone { app.store.creations.beforeWrite = {} }
        compose.runOnUiThread { app.share.restore(saved) }
        app.waitUntil { app.share.pending().isEmpty() }
        val inside = app.home.place.value as AccountPlace.Inside
        val owner = inside.home.creates(app.store.creations, app.drafts)
        app.waitUntil { owner.state.value != null }
        val tiles = requireNotNull(owner.state.value).draft.field.tiles
        assertTrue(tiles.map { (it.content as TileContent.PastedText).text } == messages)
    }

    @Test
    fun aShareBeyondSavedStateStaysInTheChooser() {
        start()
        app.store.creations.beforeWrite = { throw IOException() }
        val piece = "Later ".repeat(9000)
        repeat(4) { share(piece) }
        text("Couldn’t save this share. Try again or choose a chat.").assertIsDisplayed()
        val waiting = compose.runOnIdle { requireNotNull(app.share.waiting) }
        val accepted = compose.runOnIdle { app.share.pending() }
        assertEquals(3, accepted.size)
        app.resetPhone { app.store.creations.beforeWrite = {} }
        compose.runOnUiThread {
            app.share.restore(accepted)
            app.share.takeAgain(waiting)
        }
        app.waitUntil { app.share.pending().isEmpty() }
        text("New session").performClick()
        app.waitUntil { app.share.pending().isEmpty() }
        val inside = app.home.place.value as AccountPlace.Inside
        val owner = inside.home.creates(app.store.creations, app.drafts)
        val tiles = requireNotNull(owner.state.value).draft.field.tiles
        assertEquals(4, tiles.size)
        assertTrue(tiles.all { (it.content as TileContent.PastedText).text == piece })
    }

    @Test
    fun aLinkShowsBuildGuidanceWhenTheComputerNeedsRebuilding() {
        start()
        app.cloud.routes[SampleCreation.PROJECTS] = { throw SampleRefusal(404, "not_found") }
        val installed = "GET /v1/cloud-v2/organizations/{id}/computer/repositories"
        app.cloud.routes[installed] = { throw SampleRefusal(409, "cloud_computer_rebuild_required") }
        link("sample/library&prompt=Read")
        app.waitUntil { app.cloud.requests.any { it.route.endsWith("/computer/repositories") } }
        text("No Cloud Computer yet. Ask an admin to build it.").assertIsDisplayed()
        field.assertTextContains("Read")
        send.assertIsNotEnabled()
    }

    @Test
    fun launcherRanksWorkspacesAndForgetsThemOnSignOut() {
        start()
        val manager = compose.activity.getSystemService(ShortcutManager::class.java)

        fun shortcuts() = manager.dynamicShortcuts.sortedBy { it.rank }
        for (workspace in listOf(app.cloud.asleep, app.cloud.running)) {
            text(workspace.name).performClick()
            app.waitUntil { field.isDisplayed() }
            compose.onNodeWithContentDescription("Back").performClick()
            app.waitUntil { text(placeholder).isDisplayed() }
        }
        app.waitUntil { shortcuts().size == 3 }
        val latest = app.cloud.running
        val rows = shortcuts()
        assertEquals(listOf("New session", latest.name, app.cloud.asleep.name), rows.map { it.shortLabel })
        assertTrue(rows.first().categories.isNullOrEmpty())
        assertTrue(rows[1].id.endsWith("/${latest.chats.first().id}"))
        val shortcut = requireNotNull(rows[1].intent)
        receive(shortcut)
        app.waitUntil { text("zeros · ${latest.chats.first().title}").isDisplayed() }
        compose.onNodeWithContentDescription("Back").performClick()
        app.waitUntil { text(placeholder).isDisplayed() }
        latest.canWrite = false
        app.cloud.change(latest)
        app.waitUntil { shortcuts().none { it.id == rows[1].id } }
        receive(Intent(shortcut))
        text(placeholder).assertIsDisplayed()
        compose.onNodeWithContentDescription("Account and organization").performClick()
        text("Settings").performClick()
        text("Sign out").performClick()
        app.waitUntil { shortcuts().isEmpty() }
    }

    @Test
    fun aProjectThatLosesAccessCannotSend() {
        start()
        link("sample/library&prompt=Read")
        ready()
        setup.denied = "sample/library"
        compose.onNodeWithContentDescription("Close").performClick()
        app.waitUntil { text("Read").isDisplayed() }
        text("Read").performClick()
        val warning = "Your GitHub access doesn’t include library."
        val missing = "You don’t have the project library."
        app.waitUntil { text(warning).isDisplayed() || text(missing).isDisplayed() }
        text(warning).assertIsDisplayed()
        text("Library").assertIsDisplayed()
        text(missing).assertDoesNotExist()
        send.assertIsNotEnabled()
        field.assertTextContains("Read")

        link("sample/other&prompt=Replace")
        app.waitUntil { text("You don’t have the project other.").isDisplayed() }
        text("Choose project").assertIsDisplayed()
        text("Library").assertDoesNotExist()
        text(warning).assertDoesNotExist()
        field.assertTextContains("Read")
        send.assertIsNotEnabled()
    }

    @Test
    fun aLinkedProjectThatDisappearsLeavesTheChoiceOpen() {
        start()
        link("sample/library&prompt=Read")
        ready()
        compose.onNodeWithContentDescription("Close").performClick()
        app.waitUntil { text("Read").isDisplayed() }
        setup.projects = listOf(SampleProject("Other"))
        text("Read").performClick()
        app.waitUntil { text("You don’t have the project library.").isDisplayed() }
        text("Choose project").assertIsDisplayed()
        text("Library").assertDoesNotExist()
        text("Your GitHub access doesn’t include library.").assertDoesNotExist()
        field.assertTextContains("Read")
        send.assertIsNotEnabled()
    }

    @Test
    fun aBlockedLinkedProjectCanAlsoDisappear() {
        setup.denied = "sample/library"
        start()
        link("sample/library&prompt=Read")
        val warning = "Your GitHub access doesn’t include library."
        val missing = "You don’t have the project library."
        app.waitUntil { text(warning).isDisplayed() || text(missing).isDisplayed() }
        text(warning).assertIsDisplayed()
        compose.onNodeWithContentDescription("Close").performClick()
        app.waitUntil { text("Read").isDisplayed() }
        setup.projects = emptyList()
        text("Read").performClick()
        app.waitUntil { text(missing).isDisplayed() }
        text("Choose project").assertIsDisplayed()
        text(warning).assertDoesNotExist()
        field.assertTextContains("Read")
        send.assertIsNotEnabled()
    }

    @Test
    fun aNewLinkForgetsTheBlockedRepositoryWhenTheComputerIsMissing() {
        start()
        val installed = "GET ${SampleCreation.BASE}/computer/repositories"
        app.cloud.routes[SampleCreation.PROJECTS] = { throw SampleRefusal(404, "not_found") }
        app.cloud.routes[installed] = {
            buildJsonObject {
                putJsonArray("repositories") {
                    addJsonObject {
                        put("repository", "sample/library")
                        put("defaultBranch", "main")
                    }
                }
            }
        }
        app.cloud.routes["GET ${SampleCreation.BASE}/github/repositories/sample/library/branches"] = {
            throw SampleRefusal(403, "github_cloud_access_denied")
        }
        link("sample/library&prompt=Read")
        val warning = "Your GitHub access doesn’t include library."
        app.waitUntil { text(warning).isDisplayed() || text("You don’t have the project library.").isDisplayed() }
        text("library").assertIsDisplayed()
        send.assertIsNotEnabled()

        app.cloud.routes[installed] = { buildJsonObject { put("repositories", JsonNull) } }
        link("sample/other&prompt=Replace")
        app.waitUntil { text("No Cloud Computer yet. Ask an admin to build it.").isDisplayed() }
        text("library").assertDoesNotExist()
        text(warning).assertDoesNotExist()
        field.assertTextContains("Read")
        send.assertIsNotEnabled()
    }

    @Test
    fun aMissingProjectCannotUseAMultiRepositoryMatch() {
        setup.projects = listOf(SampleProject("Mobile", listOf("sample/library", "sample/web")))
        start()
        link("sample/library&prompt=Read")
        app.waitUntil { text("You don’t have the project library.").isDisplayed() }
        text("Choose project").assertIsDisplayed()
        send.assertIsNotEnabled()
        assertTrue(app.cloud.requests.none { it.route.endsWith("/warm") })
    }

    @Test
    fun aStatusHeadingCannotOfferANewSession() {
        start()
        compose.onNodeWithContentDescription("Filter workspaces").performClick()
        text("Group").performClick()
        text("Status").performClick()
        compose.pressBack()
        compose.pressBack()
        compose.waitForIdle()
        val headers = SemanticsMatcher.keyIsDefined(SemanticsActions.Collapse)
        val nodes = compose.onAllNodes(headers).fetchSemanticsNodes()
        assertTrue(nodes.isNotEmpty())
        assertTrue(nodes.none { it.config.contains(SemanticsActions.OnLongClick) })
    }

    @Test
    fun anIneligibleAccountPublishesNothingAndIgnoresExplicitLaunches() {
        if (Build.FINGERPRINT == "robolectric") {
            val old = ShareTarget("cloud/old/workspace/chat", "Earlier workspace")
            ShareTargets(compose.activity).show(listOf(old))
            assertTrue(launcher.requestPinShortcut(launcher.dynamicShortcuts.single(), null))
        }
        val response = SampleAccount.me()
        val first =
            response
                .getValue("organizations")
                .jsonArray
                .first()
                .jsonObject
        val row = JsonObject(first + ("seat" to JsonPrimitive("hold")))
        app.cloud.routes["GET /v1/me"] = { JsonObject(response + ("organizations" to JsonArray(listOf(row)))) }
        setup.install(app.cloud)
        app.start()
        app.waitUntil { text(app.cloud.running.name).isDisplayed() }
        assertTrue(launcher.pinnedShortcuts.none { it.shortLabel == "Earlier workspace" })
        link("sample/library&prompt=Read")
        receive(Intent(Intent.ACTION_MAIN).putExtra(Intent.EXTRA_SHORTCUT_ID, "new-session"))
        text("New session").assertDoesNotExist()
        assertTrue(
            compose.activity
                .getSystemService(ShortcutManager::class.java)
                .dynamicShortcuts
                .isEmpty(),
        )
        receive(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "Read"))
        text("Add to a chat").assertIsDisplayed()
        text("New session").assertDoesNotExist()
        assertTrue(app.cloud.requests.none { it.route == SampleCreation.PROJECTS })
    }

    @Test
    fun unavailableWorkspacesAreNotTargets() {
        val running = app.cloud.running
        val asleep = app.cloud.asleep
        running.fields["placement"] = JsonPrimitive("local")
        asleep.fields["archivedAt"] = JsonPrimitive("2026-01-01T00:00:00Z")
        start()
        for (workspace in listOf(running, asleep, app.cloud.viewOnly)) {
            val id = "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${workspace.chats.first().id}"
            receive(Intent(Intent.ACTION_MAIN).putExtra(Intent.EXTRA_SHORTCUT_ID, id))
            text(placeholder).assertIsDisplayed()
            receive(
                Intent(Intent.ACTION_SEND)
                    .setType("text/plain")
                    .putExtra(Intent.EXTRA_TEXT, "Read")
                    .putExtra(Intent.EXTRA_SHORTCUT_ID, id),
            )
            app.waitUntil { text("Add to a chat").isDisplayed() }
            assertTrue(!app.cloud.isConnected(workspace))
            compose.onNodeWithContentDescription("Close").performClick()
        }
    }
}
