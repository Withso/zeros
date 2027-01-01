package build.zeros.android

import android.app.Activity
import android.app.Application.ActivityLifecycleCallbacks
import android.content.Intent
import android.content.pm.ActivityInfo
import android.os.Build
import android.os.Bundle
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.core.net.toUri
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry.getInstrumentation
import androidx.test.runner.lifecycle.ActivityLifecycleCallback
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import build.zeros.android.access.SignInAnswerActivity
import build.zeros.design.ZerosColors
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/** The app itself, on a phone where nobody is signed in. */
@RunWith(AndroidJUnit4::class)
class LaunchTest {
    @get:Rule
    val compose = createAndroidComposeRule<MainActivity>()

    private fun waitForTheWayIn() {
        compose.waitUntil(WAIT) { compose.onAllNodesWithText("Continue").fetchSemanticsNodes().isNotEmpty() }
    }

    @Test
    fun opensOnTheMarkAndTheWayIn() {
        waitForTheWayIn()
        compose.onNodeWithContentDescription("Zeros Alpha").assertIsDisplayed()

        val picture = compose.onRoot().captureToImage()
        assertEquals(ZerosColors.bg1, picture.toPixelMap()[0, picture.height / 2])
        Screenshots.save(picture.asAndroidBitmap(), "launch")
    }

    @Test
    fun createAndSignInHaveSeparateEntrances() {
        val links =
            listOf(
                "zeros-alpha://create?repo=sample/book",
                "zeros-alpha://create?repo=sample/book&other=read",
                "zeros-alpha://create?repo=sample/book&branch=-x",
                "zeros-alpha://create?repo=sample/book&prompt=" + "a".repeat(4001),
            )

        fun view(link: String) = Intent(Intent.ACTION_VIEW, link.toUri()).setPackage(app.packageName)

        fun handlers(link: String) =
            app.packageManager.queryIntentActivities(view(link), 0).map { it.activityInfo.name }
        val callback = "https://app-alpha.zeros.build/auth/android/callback"
        assertEquals(listOf(SignInAnswerActivity::class.java.name), handlers(callback))
        assertTrue(view(callback).isSignInAnswer(app.config))
        for (link in links) {
            assertEquals(listOf(CreateLinkActivity::class.java.name), handlers(link))
            assertFalse(view(link).isSignInAnswer(app.config))
        }
        for (other in listOf("zeros://create", "zeros-alpha://open", "zeros-alpha://invite", "zeros-alpha://auth")) {
            assertTrue(handlers(other).isEmpty())
            assertFalse(view(other).isSignInAnswer(app.config))
        }
    }

    @Test
    fun invalidLinksOnColdAndWarmLaunchDoNotAnswerSignIn() {
        val invalid =
            Intent(app, MainActivity::class.java)
                .setAction(Intent.ACTION_VIEW)
                .setData("zeros-alpha://create?repo=sample/book&branch=-x".toUri())
        withAnApp(invalid) { screen ->
            screen.onActivity {
                getInstrumentation().callActivityOnNewIntent(
                    it,
                    Intent(invalid).setData("zeros-alpha://create?repo=sample/book&extra=read".toUri()),
                )
            }
            screen.recreate()
            assertTrue(app.share.pending().isEmpty())
        }
    }

    @Test
    fun androidsOwnPartsAreDarkOnAPhoneInLightMode() {
        assertTrue(compose.activity.resources.configuration.isNightModeActive)
    }

    /** As after a change of the font size. */
    @Test
    fun theStartPlaysOnlyOnce() {
        waitForTheWayIn()
        compose.mainClock.autoAdvance = false
        compose.activityRule.scenario.recreate()
        compose.mainClock.advanceTimeBy(100)
        val button = compose.onNodeWithText("Continue").captureToImage().toPixelMap()
        assertEquals(ZerosColors.fg1, button[button.width / 2, 4])
    }

    @Test
    fun anAnswerNobodyWaitsForSaysNothing() {
        assumeTrue("Robolectric starts nothing", Build.FINGERPRINT != "robolectric")
        waitForTheWayIn()
        val screen = compose.activity
        val answer = "https://app-alpha.zeros.build/auth/android/callback?code=stray&state=stray".toUri()
        val answers = getInstrumentation().addMonitor(SignInAnswerActivity::class.java.name, null, false)
        try {
            screen.startActivity(Intent(Intent.ACTION_VIEW, answer, screen, SignInAnswerActivity::class.java))
            // It lies above the screen for a moment, and nothing of the screen can be read then.
            val above = checkNotNull(answers.waitForActivityWithTimeout(WAIT)) { "Android started nothing" }
            compose.waitUntil(WAIT) { above.isDestroyed }
            compose.onNodeWithText("Continue").assertIsEnabled()
            compose.onNodeWithText("Sign-in didn’t finish").assertDoesNotExist()
            assertFalse(screen.isFinishing)
        } finally {
            getInstrumentation().removeMonitor(answers)
        }
    }

    /** With another launch mode, a tap on the app's icon closes the sign-in page that is open above the screen. */
    @Test
    fun comingBackThroughTheIconKeepsTheSignInPage() {
        val screen = compose.activity
        val info = screen.packageManager.getActivityInfo(screen.componentName, 0)
        assertEquals(ActivityInfo.LAUNCH_MULTIPLE, info.launchMode)
    }

    /** As Android does it once something else than the icon gave the app its intent. */
    @Test
    fun anotherStartFromTheIconBringsBackWhatWasThere() {
        assumeTrue("Robolectric starts nothing", Build.FINGERPRINT != "robolectric")
        waitForTheWayIn()
        val screen = compose.activity
        val monitor = ActivityLifecycleMonitorRegistry.getInstance()
        val created = CompletableFuture<MainActivity>()
        // The original screen can resume before the test thread sees the second activity.
        val again =
            ActivityLifecycleCallback { activity, stage ->
                if (stage == Stage.CREATED && activity is MainActivity && activity !== screen) {
                    created.complete(activity)
                }
            }
        compose.runOnUiThread { monitor.addLifecycleCallback(again) }
        try {
            val icon = checkNotNull(screen.packageManager.getLaunchIntentForPackage(screen.packageName))
            screen.runOnUiThread { screen.startActivity(Intent(icon).setFlags(0)) }
            val second = created.get(WAIT, TimeUnit.MILLISECONDS)
            compose.waitUntil(WAIT) { second.isDestroyed }
            assertFalse(screen.isFinishing)
            compose.onNodeWithText("Continue").assertIsDisplayed()
        } finally {
            compose.runOnUiThread { monitor.removeLifecycleCallback(again) }
        }
    }

    @Test
    fun whatWasSharedIsStillThereAfterAndroidEndedTheApp() {
        withAnApp(share("Look at this")) { screen ->
            assertEquals("Look at this", shared)
            screen.recreate()
            assertEquals("Look at this", shared)
            // Once it has its chat, it doesn't come a second time.
            screen.onActivity { app.share.close() }
            screen.recreate()
            assertNull(app.share.waiting)
        }
    }

    /** Android starts the app again with what opened it first. */
    @Test
    fun whatWasSharedWithTheOpenAppIsStillThereToo() {
        withAnApp(share("The first one")) { screen ->
            screen.onActivity { app.share.close() }
            screen.onActivity { getInstrumentation().callActivityOnNewIntent(it, share("The second one")) }
            assertEquals("The second one", shared)
            screen.recreate()
            assertEquals("The second one", shared)
        }
    }

    /** Android ends an app that leaves more than it takes. More than twice this text can't even be shared with it. */
    @Test
    fun aWholeBookIsNotKept() {
        withAnApp(share("A long sentence. ".repeat(8_000))) {
            assertNotNull(app.share.sharing.look.value)
            assertNull(app.share.waiting)
        }
    }

    /** Not from the rule's own screen: Android closes that one for the next. */
    private val app get() = getInstrumentation().targetContext.applicationContext as ZerosApp

    private val shared get() = app.share.waiting?.getStringExtra(Intent.EXTRA_TEXT)

    private fun share(text: String) =
        Intent(app, MainActivity::class.java)
            .setAction(Intent.ACTION_SEND)
            .setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, text)

    /** Each time its screen is built again, Android has ended the app before. */
    private fun withAnApp(
        intent: Intent,
        work: (ActivityScenario<MainActivity>) -> Unit,
    ) {
        // A slow phone destroys the rule's own screen only when this one is up already.
        val before = compose.activity
        val end =
            object : ActivityLifecycleCallbacks {
                override fun onActivityDestroyed(activity: Activity) {
                    if (activity === before) return
                    app.share.close()
                    app.hasOpened = false
                }

                override fun onActivityCreated(
                    activity: Activity,
                    savedInstanceState: Bundle?,
                ) = Unit

                override fun onActivityStarted(activity: Activity) = Unit

                override fun onActivityResumed(activity: Activity) = Unit

                override fun onActivityPaused(activity: Activity) = Unit

                override fun onActivityStopped(activity: Activity) = Unit

                override fun onActivitySaveInstanceState(
                    activity: Activity,
                    outState: Bundle,
                ) = Unit
            }
        compose.mainClock.autoAdvance = false
        ActivityScenario.launch<MainActivity>(intent).use {
            app.registerActivityLifecycleCallbacks(end)
            try {
                work(it)
            } finally {
                app.unregisterActivityLifecycleCallbacks(end)
                app.share.close()
            }
        }
    }

    private companion object {
        const val WAIT = 10_000L
    }
}
