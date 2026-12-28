package build.zeros.android.home

import android.content.BroadcastReceiver
import android.content.ContextWrapper
import android.content.Intent
import android.content.IntentFilter
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleCloud
import build.zeros.android.cloud.SamplePhone
import build.zeros.design.ZerosTheme
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AccountLifetimeTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun finishingAsSoonAsHomeAppearsLeavesNoClockReceiverOnTheActivity() {
        val dispatcher = StandardTestDispatcher(compose.mainClock.scheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        try {
            val cloud = SampleCloud { scope }
            val phone = SamplePhone(cloud, scope, dispatcher, compose.activity)
            var registeredOnActivity = false
            val activity =
                object : ContextWrapper(compose.activity) {
                    override fun registerReceiver(
                        receiver: BroadcastReceiver?,
                        filter: IntentFilter,
                    ): Intent? {
                        if (filter.hasAction(Intent.ACTION_TIME_CHANGED)) registeredOnActivity = true
                        return ContextCompat.registerReceiver(
                            baseContext,
                            receiver,
                            filter,
                            ContextCompat.RECEIVER_NOT_EXPORTED,
                        )
                    }
                }
            phone.start()
            compose.setContent {
                CompositionLocalProvider(LocalContext provides activity) {
                    ZerosTheme { phone.Screen() }
                }
            }
            compose.onNodeWithText(cloud.running.name).assertExists()
            val scenario = compose.activityRule.scenario
            scenario.close()
            assertEquals(Lifecycle.State.DESTROYED, scenario.state)
            assertFalse(registeredOnActivity)
        } finally {
            scope.cancel()
        }
    }
}
