package build.zeros.android.session.workspace

import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.core.home.Connection
import build.zeros.core.rooms.ClosedRoom
import build.zeros.core.rooms.DetailsProgress
import build.zeros.core.rooms.RoomsState
import build.zeros.core.rooms.SessionNotices
import build.zeros.core.rooms.SessionRights
import build.zeros.core.rooms.SetupRun
import build.zeros.core.rooms.SetupState
import build.zeros.design.ZerosMenu
import build.zeros.session.SessionMark
import build.zeros.session.workspace.DetailsActions
import build.zeros.session.workspace.DetailsSheet
import build.zeros.session.workspace.SessionNoticeActions
import build.zeros.session.workspace.SetupCard
import build.zeros.session.workspace.SetupOutputActions
import build.zeros.session.workspace.SetupOutputSheet
import build.zeros.session.workspace.ShareMenu
import build.zeros.session.workspace.YourMessagesSheet
import build.zeros.session.workspace.sessionNotice
import build.zeros.session.workspace.shareMenuName
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.runner.RunWith

/** Draws the notices, the setup, the details, the messages and the share menu under the numbers of the design. */
@RunWith(AndroidJUnit4::class)
class DetailsFramesTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()

    @get:Rule
    val rules: RuleChain = RuleChain.outerRule(compose).around(DetailsLanguage(compose))

    private val stage by lazy { WorkspaceStage(compose) }

    private fun frame(
        name: String,
        content: @Composable () -> Unit,
    ) {
        stage.show(content)
        stage.save(name)
    }

    private fun notice(
        name: String,
        connection: Connection = Connection.Live,
        isMissed: Boolean = false,
        rights: SessionRights = DetailsSamples.rights,
        closed: ClosedRoom? = null,
        chat: String = "Working rows",
        mark: SessionMark? = null,
        canWrite: Boolean = true,
    ) = frame(name) {
        val scope = rememberCoroutineScope()
        val shown =
            sessionNotice(
                SessionNotices(scope),
                RoomsState(justClosed = closed),
                connection,
                isMissed,
                rights,
                SessionNoticeActions({}, {}, {}, {}),
            )
        DetailsSession(chat = chat, mark = mark, canWrite = canWrite, notice = shown)
    }

    @Test
    fun offline() = notice("129", Connection.Offline)

    @Test
    fun reconnecting() = notice("130", Connection.Reconnecting, mark = SessionMark.Working)

    @Test
    fun notUpToDate() = notice("131", isMissed = true)

    @Test
    fun viewOnly() = notice("132", rights = DetailsSamples.rights.copy(isViewOnly = true), canWrite = false)

    @Test
    fun asleep() = frame("133") { DetailsSession(isAsleep = true) }

    @Test
    fun archived() = notice("134", rights = DetailsSamples.rights.copy(isArchived = true), canWrite = false)

    @Test
    fun chatClosed() = notice("142", closed = ClosedRoom("chat", null), chat = "Easing on the desktop")

    @Test
    fun chatWithALongNameClosed() =
        notice("153", closed = ClosedRoom("chat", DetailsSamples.LONG_NAME), chat = "Easing on the desktop")

    private fun setup(
        name: String,
        state: SetupState,
        mark: SessionMark? = null,
    ) = frame(name) {
        DetailsSession(
            mark = mark,
            above = { SetupCard(state, {}, {}, DetailsSamples.Above, DetailsSamples.CLOCK) },
        )
    }

    @Test
    fun setupRuns() = setup("135", DetailsSamples.setupState(SetupRun.State.Running), SessionMark.Working)

    @Test
    fun setupFailed() = setup("136", DetailsSamples.setupState(SetupRun.State.Failed))

    private fun over(
        name: String,
        content: @Composable () -> Unit,
    ) = frame(name) { DetailsSession(isCovered = true, over = content) }

    @Test
    fun setupOutput() =
        over("136-output") {
            SetupOutputSheet(
                DetailsSamples.setupState(SetupRun.State.Failed, output = DetailsSamples.failedOutput),
                SetupOutputActions({}, {}, {}, {}),
                onClose = {},
                clock = DetailsSamples.CLOCK,
            )
        }

    @Test
    fun details() =
        over("143") {
            DetailsSheet(
                DetailsSamples.details(),
                maker = null,
                isWorking = false,
                progress = DetailsProgress(),
                actions = DetailsActions({}, {}, {}, {}, { true }),
                onClose = {},
                clock = DetailsSamples.CLOCK,
            )
        }

    @Test
    fun yourMessages() =
        over("144") {
            YourMessagesSheet(DetailsSamples.written, {}, {}, onClose = {}, clock = DetailsSamples.CLOCK)
        }

    @Test
    fun copyOrShare() =
        over("145") {
            ZerosMenu(page = Unit, name = { shareMenuName() }, onPage = {}, hasChecks = { false }) {
                ShareMenu({}, {}, {}, {}, {})
            }
        }
}
