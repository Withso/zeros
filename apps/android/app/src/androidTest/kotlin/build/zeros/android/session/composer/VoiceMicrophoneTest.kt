package build.zeros.android.session.composer

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.core.app.ActivityOptionsCompat
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.composer.voice.Dictation
import build.zeros.composer.voice.DictationProblem
import build.zeros.composer.voice.DictationState
import build.zeros.composer.voice.Heard
import build.zeros.composer.voice.Microphone
import build.zeros.composer.voice.rememberMicrophone
import build.zeros.composer.voice.words
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The right to the microphone, and leaving: frames 75 and 80. */
@RunWith(AndroidJUnit4::class)
class VoiceMicrophoneTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val ears = FakeEars()
    private val scope = MainScope()
    private val written = mutableListOf<String>()
    private val dictation = Dictation(ears, scope, written::add)
    private val asked = mutableListOf<Any?>()
    private var answer = false
    private lateinit var microphone: Microphone

    private val phone =
        object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(
                requestCode: Int,
                contract: ActivityResultContract<I, O>,
                input: I,
                options: ActivityOptionsCompat?,
            ) {
                asked += input
                dispatchResult(requestCode, answer)
            }
        }

    @Before
    fun show() {
        val permission = rule.activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
        assumeTrue("a person said yes before", permission == PackageManager.PERMISSION_DENIED)
        val owner =
            object : ActivityResultRegistryOwner {
                override val activityResultRegistry = phone
            }
        rule.setContent {
            CompositionLocalProvider(LocalActivityResultRegistryOwner provides owner) {
                microphone = rememberMicrophone(dictation)
            }
        }
    }

    @After
    fun finish() = scope.cancel()

    private fun waitUntil(isThere: () -> Boolean) =
        rule.waitUntil(timeoutMillis = 20_000) {
            rule.waitForIdle()
            isThere()
        }

    private fun tap() {
        rule.runOnUiThread { microphone.tap() }
        rule.waitForIdle()
    }

    @Test
    fun androidAsksAfterTheFirstTapAndThenItListensAtOnce() {
        answer = true
        rule.waitForIdle()
        assertEquals("never before the tap", emptyList<Any>(), asked)
        tap()
        assertEquals(listOf<Any>(Manifest.permission.RECORD_AUDIO), asked)
        assertTrue(dictation.state.value is DictationState.On)
    }

    @Test
    fun afterTheLastNoTheCardLeadsToTheSettings() {
        tap()
        assertEquals(DictationState.Off(DictationProblem.MicrophoneOff), dictation.state.value)
        val words = DictationProblem.MicrophoneOff.words
        assertEquals("Microphone is off", rule.activity.getString(words.title))
        assertEquals("Settings", rule.activity.getString(words.action!!))
    }

    @Test
    fun whoeverLeavesTheAppKeepsTheWords() {
        answer = true
        tap()
        rule.runOnUiThread { ears.hear(Heard.Ready, Heard.Words("And the rows", isSure = false)) }
        waitUntil { (dictation.state.value as? DictationState.On)?.guess == "And the rows" }
        rule.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        waitUntil { dictation.state.value is DictationState.Off }
        assertEquals(listOf("And the rows"), written)
    }
}
