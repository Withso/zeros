package build.zeros.android

import android.content.Intent
import android.content.pm.ShortcutManager
import android.net.Uri
import android.os.Build
import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleCreation
import build.zeros.android.cloud.SampleProject
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.android.session.composer.ComposerSamples
import build.zeros.android.session.composer.OtherApp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.AssumptionViolatedException
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.io.File

/** How a new session opens from Home or another app. */
@RunWith(AndroidJUnit4::class)
class OutsideFramesTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private fun start() {
        val setup = SampleCreation()
        setup.projects = listOf(SampleProject("zeros", listOf(app.cloud.running.repository)))
        setup.install(app.cloud)
        app.start()
        app.waitUntil { text("Plan, ask, build…").isDisplayed() }
    }

    private fun text(words: String) = compose.onNodeWithText(words)

    private fun receive(intent: Intent) {
        compose.runOnUiThread { app.share.take(intent) }
        compose.waitForIdle()
    }

    private fun screenshot(name: String) {
        compose.waitForIdle()
        Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), name)
    }

    private fun capture(
        name: String,
        keyboard: Boolean = true,
    ) {
        if (keyboard) app.keyboard = 281.dp
        screenshot(name)
        app.fontScale = 2f
        screenshot("$name-large")
    }

    @Test
    fun holdAProjectName() {
        val cloud = app.cloud
        val first = cloud.asleep
        val second = cloud.running
        val titles = listOf("Search", "Contrast", "Keyboard", "Shortcuts", "Theme", "Diffs", "History")
        for ((index, title) in titles.withIndex()) {
            val project = if (index < 5) first else second
            cloud.workspaces +=
                SampleWorkspace(
                    "44444444-4444-4444-8444-44444444442$index",
                    50 + index,
                    title,
                    project.repository,
                    "main",
                    second.state,
                    second.updatedAt.plusSeconds((7 - index) * 60L),
                    emptyList(),
                )
        }
        start()
        // Something to hold doesn't make it higher.
        compose.onNodeWithContentDescription("zeros, 4 workspaces").assertHeightIsEqualTo(40.dp).performTouchInput {
            longClick(Offset(63.dp.toPx(), center.y))
        }
        app.waitUntil { text("New session in zeros").isDisplayed() }
        capture("new-070", keyboard = false)
    }

    @Test
    fun shareAPicture() {
        val other = OtherApp(compose.activity.cacheDir)
        app.resolver = other.resolver
        val picture = File(ComposerSamples(compose.activity).screenshot)
        val source = other.offer(picture.readBytes(), "Screenshot.png", "image/png")
        start()
        receive(Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, source.uri))
        app.waitUntil { text("Working rows").isDisplayed() }
        // ComposerShareTest keeps the normal picture of this chooser.
        app.fontScale = 2f
        screenshot("composer-032-large")
        app.fontScale = SMALL_TEXT
        text("New session").performClick()
        app.waitUntil {
            compose.onAllNodes(hasContentDescription("Send") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
        capture("new-071")
    }

    @Test
    fun openTheFirstShortcut() {
        start()
        val manager = compose.activity.getSystemService(ShortcutManager::class.java)
        app.waitUntil { manager.dynamicShortcuts.any { it.rank == 0 } }
        val shortcut = manager.dynamicShortcuts.single { it.rank == 0 }
        assertEquals("New session", shortcut.shortLabel.toString())
        receive(requireNotNull(shortcut.intent))
        app.waitUntil { text("zeros").isDisplayed() && compose.onNode(hasSetTextAction()).isDisplayed() }
        // Android draws the launcher's menu. This is where its action leads.
        app.keyboard = 281.dp
        screenshot("new-072-opened")
    }

    private fun withRecentWorkspaces(check: (ShortcutManager) -> Unit) {
        start()
        val manager = compose.activity.getSystemService(ShortcutManager::class.java)
        try {
            for (workspace in listOf(app.cloud.asleep, app.cloud.running)) {
                text(workspace.name).performClick()
                app.waitUntil { compose.onNode(hasSetTextAction()).isDisplayed() }
                compose.onNodeWithContentDescription("Back").performClick()
                app.waitUntil { text("Plan, ask, build…").isDisplayed() }
            }
            app.waitUntil { manager.dynamicShortcuts.size == 3 }
            check(manager)
        } finally {
            manager.removeAllDynamicShortcuts()
        }
    }

    @Test
    fun launcherShortcuts() {
        withRecentWorkspaces { manager ->
            val context = compose.activity
            val shortcuts = manager.dynamicShortcuts.sortedBy { it.rank }
            assertEquals(listOf(0, 1, 2), shortcuts.map { it.rank })
            val names = listOf("New session", app.cloud.running.name, app.cloud.asleep.name)
            assertEquals(names, shortcuts.map { it.shortLabel.toString() })

            val launch = requireNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
            for (shortcut in shortcuts) {
                assertTrue(shortcut.isEnabled)
                val intent = requireNotNull(shortcut.intent)
                assertEquals(launch.component, intent.component)
                assertEquals(Intent.ACTION_MAIN, intent.action)
                assertEquals(shortcut.id, intent.getStringExtra(Intent.EXTRA_SHORTCUT_ID))
            }
        }
    }

    @Test
    fun launcherMenu() {
        val arguments = InstrumentationRegistry.getArguments()
        assumeTrue(
            "The launcher is captured only on managed Android phones",
            Build.FINGERPRINT != "robolectric" &&
                Build.HARDWARE in setOf("ranchu", "goldfish") &&
                arguments.containsKey("numShards") &&
                arguments.containsKey("additionalTestOutputDir"),
        )
        withRecentWorkspaces { captureLauncherMenu() }
    }

    private fun captureLauncherMenu() {
        val context = compose.activity
        val phone = WholePhone()

        fun unavailable(
            reason: String,
            missingIcon: Boolean = false,
        ): Nothing {
            phone.save("launcher-unavailable")
            // Quickstep can stay on Home or hide the icon. launcherShortcuts checks every target independently.
            if (missingIcon || Build.VERSION.SDK_INT == Build.VERSION_CODES.CINNAMON_BUN) {
                throw AssumptionViolatedException(reason)
            }
            throw AssertionError(reason)
        }

        try {
            val label = context.applicationInfo.loadLabel(context.packageManager).toString()
            val screen = context.windowManager.currentWindowMetrics.bounds
            val icon =
                phone.launcherIcon(label, screen) ?: unavailable("The launcher exposed no app icon", missingIcon = true)
            phone.hold(icon)
            phone.launcherItem("New session") ?: unavailable("The launcher did not show the New session shortcut")
            phone.save("new-072")
        } finally {
            phone.press("KEYCODE_BACK")
            phone.press("KEYCODE_HOME")
        }
    }

    private fun link(repository: String) {
        start()
        val uri =
            "zeros-alpha://create?repo=$repository&branch=release%2F1.4&prompt=make+the+empty+state+one+short+line"
        receive(Intent(Intent.ACTION_VIEW, Uri.parse(uri)))
    }

    @Test
    fun openALink() {
        link(app.cloud.running.repository)
        app.waitUntil { text("zeros · release/1.4").isDisplayed() }
        capture("new-073")
    }

    @Test
    fun openALinkWithoutAccessToItsProject() {
        link("sample/acme-tools")
        app.waitUntil { text("You don’t have the project acme-tools.").isDisplayed() }
        capture("new-074")
    }
}
