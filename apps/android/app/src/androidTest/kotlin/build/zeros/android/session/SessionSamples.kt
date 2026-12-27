package build.zeros.android.session

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosCard
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.session.SessionTitle

/** The session that every frame of the design shows, and stand-ins for the parts that a test is not about. */
internal object SessionSamples {
    val title = SessionTitle("iOS native redesign", "zeros · Working rows")
    const val ASKED = "The working rows still jump when a step is added. Can you find out why and fix it?"
    const val ANSWERED =
        "The row gets its height from the text, and the text comes one frame later. I gave the row its height first."

    @Composable
    fun Messages(modifier: Modifier = Modifier) {
        Column(modifier.fillMaxSize(), Arrangement.spacedBy(14.dp, Alignment.Bottom)) {
            Text(
                ASKED,
                Modifier.fillMaxWidth().padding(start = 48.dp),
                ZerosColors.fg1,
                style = ZerosType.body,
            )
            Text(ANSWERED, color = ZerosColors.fg1, style = ZerosType.body)
        }
    }

    @Composable
    fun Field() {
        ZerosCard(padding = 0.dp) {
            Box(Modifier.fillMaxWidth().height(48.dp).padding(horizontal = 16.dp), Alignment.CenterStart) {
                Text("Send follow up", color = ZerosColors.fg3, style = ZerosType.body)
            }
        }
    }
}
