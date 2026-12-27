package build.zeros.android.session.composer

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import build.zeros.composer.over.CompactLook
import build.zeros.composer.over.ContextLook
import build.zeros.composer.over.ContextSheet
import build.zeros.composer.over.ToolsSheet
import build.zeros.core.composer.ChatTools
import build.zeros.core.composer.ConnectedTool
import build.zeros.core.composer.ContextUse
import build.zeros.core.composer.PlanLimits
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset

/** The sheets of a chat's menu over an open session, and what was asked for in them. */
internal class OpenedSheets(
    val screen: ComposerScreen,
) {
    val done = mutableListOf<String>()

    /** How big the letters are, if not as in the drawings. */
    var letters by mutableStateOf<Float?>(null)
    private var isOpen by mutableStateOf(true)

    fun tools(
        state: ChatTools.State = ChatTools.State(sampleTools),
        canSignIn: Boolean = true,
    ) {
        val signIn: (ConnectedTool) -> Unit = { done += "sign in ${it.id}" }
        open {
            ToolsSheet(
                isOpen = isOpen,
                state = state,
                onSwitch = { tool, isOn -> done += "switch ${tool.id} $isOn" },
                onTryAgain = { done += "try again" },
                onClose = { isOpen = false },
                onSignIn = signIn.takeIf { canSignIn },
            )
        }
    }

    fun context(look: ContextLook = sampleContext): Unit =
        open { ContextSheet(isOpen, look, { done += "compact" }, { isOpen = false }, CLOCK) }

    private fun open(sheet: @Composable () -> Unit) {
        screen.sheet = {
            val density = LocalDensity.current
            val letters = Density(density.density, letters ?: density.fontScale)
            CompositionLocalProvider(LocalDensity provides letters, content = sheet)
        }
        screen.settle()
    }

    companion object {
        /** A Thursday. */
        val NOW: Instant = Instant.parse("2026-01-01T12:00:00Z")
        private val CLOCK: Clock = Clock.fixed(NOW, ZoneOffset.UTC)

        val sampleTools =
            listOf(
                ConnectedTool("linear", "Linear", ConnectedTool.State.Connected, 12, canSwitch = true),
                ConnectedTool("figma", "Figma", ConnectedTool.State.SignIn, canSwitch = true),
                ConnectedTool("sentry", "Sentry", ConnectedTool.State.Connected, 8, isOn = false, canSwitch = true),
                ConnectedTool("browser", "Browser", ConnectedTool.State.BuiltIn, canSwitch = true),
            )

        val sampleContext =
            ContextLook(
                use = ContextUse(124_000, 200_000),
                compact = CompactLook.Ready,
                plan =
                    PlanLimits(
                        "Claude Max",
                        listOf(
                            PlanLimits.Limit(PlanLimits.Kind.FiveHours, .78f, NOW + Duration.ofHours(4)),
                            PlanLimits.Limit(PlanLimits.Kind.Week, .31f, NOW + Duration.ofDays(4)),
                        ),
                    ),
            )
    }
}
