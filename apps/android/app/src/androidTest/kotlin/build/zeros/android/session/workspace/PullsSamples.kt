package build.zeros.android.session.workspace

import android.content.res.Configuration
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import build.zeros.core.ServerValue
import build.zeros.core.pulls.CheckLog
import build.zeros.core.pulls.CheckLogLine
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.MergeMethod
import build.zeros.core.pulls.MergeOffer
import build.zeros.core.pulls.PullRequestCheck
import build.zeros.core.pulls.PullRequestChecks
import build.zeros.core.pulls.PullRequestDetails
import build.zeros.core.pulls.PullRequestFix
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.core.pulls.PullRequestReview
import build.zeros.core.pulls.PullRequestRevision
import build.zeros.core.pulls.PullRequestStanding
import build.zeros.core.pulls.ReviewVerdict
import build.zeros.session.workspace.PullRequestActions
import build.zeros.session.workspace.PullRequestPage
import java.time.Instant

/** The pull request of the drawings. */
internal object PullsSamples {
    val NOW: Instant = Instant.parse("2026-12-26T10:00:00Z")
    val REVISION =
        PullRequestRevision(412, head = "head", baseBranch = "main", base = "base", connection = "connection")
    const val URL = "https://github.com/withso/zeros/pull/412"
    const val CHECK_URL = "https://ci.example.com/1"

    fun check(
        name: String,
        seconds: Long,
        outcome: CheckOutcome = CheckOutcome.Passed,
        url: String? = null,
        reason: String? = null,
        log: Long? = null,
    ) = PullRequestCheck(
        name = name,
        outcome = outcome,
        startedAt = NOW.minusSeconds(seconds),
        endedAt = NOW.takeIf { outcome != CheckOutcome.Running },
        url = url,
        reason = reason,
        logId = log,
    )

    val unitTests = check("Unit tests", 48)
    val lint = check("Lint", 9)
    val secrets = check("Secrets", 6)
    val failed = check("Simulator UI", 192, CheckOutcome.Failed, CHECK_URL, "2 of 51 tests failed.", log = 1)
    val build = check("Android build", 242)

    private fun review(verdict: ReviewVerdict?) = PullRequestReview("Maya", verdict?.let { ServerValue.Known(it) })

    fun pull(
        standing: PullRequestStanding,
        checks: List<PullRequestCheck> = listOf(unitTests, lint, secrets, build),
        reviews: List<PullRequestReview> = emptyList(),
    ) = PullRequestDetails(
        number = 412,
        repository = "withso/zeros",
        standing = standing,
        title = "Working rows use the run stream",
        url = URL,
        branch = "run-stream",
        base = "main",
        changedFiles = 5,
        additions = 149,
        deletions = 105,
        checks = PullRequestChecks(checks),
        reviews = reviews,
    )

    val open =
        pull(
            PullRequestStanding.Open,
            listOf(
                unitTests,
                lint,
                secrets,
                check("Simulator UI", 124, CheckOutcome.Running),
                check("Android build", 100, CheckOutcome.Running),
            ),
            listOf(review(null)),
        )

    val needsAttention =
        pull(PullRequestStanding.NeedsAttention, listOf(failed, unitTests, lint, secrets, build)).copy(
            hasConflicts = true,
            fix = PullRequestFix(412, "run-stream", "main", hasConflicts = true, listOf(failed)),
        )

    val ready =
        pull(
            PullRequestStanding.ReadyToMerge,
            listOf(check("Types", 31), unitTests, lint, secrets, build),
            listOf(review(ReviewVerdict.Approved)),
        ).copy(
            merge = MergeOffer.Ways(MergeMethod.Squash, listOf(MergeMethod.Rebase, MergeMethod.Commit), REVISION),
        )

    /** What the workspace itself knows, before any answer. */
    val known =
        PullRequestDetails(
            number = 412,
            repository = "withso/zeros",
            standing = PullRequestStanding.Open,
            title = "Working rows use the run stream",
            url = URL,
            branch = "run-stream",
            base = "main",
        )

    val log =
        CheckLog.Lines(
            listOf(
                CheckLogLine("Test Suite 'WorkingRowsUITests' started"),
                CheckLogLine("Test Case 'testRowMovesWithTheRun' passed (3.104 seconds)"),
                CheckLogLine("Warning: Old Node", CheckLogLine.Tone.Warning),
                CheckLogLine("Test Case 'testRowStopsAtTheEnd' failed (12.870 seconds)"),
                CheckLogLine("Error: Process completed with exit code 65.", CheckLogLine.Tone.Error),
            ),
        )
}

/** Stands for the session around the page and writes down what it is asked for. */
internal class FakePulls : PullRequestActions {
    var state by mutableStateOf(PullRequestPageState())
    var now: Instant = PullsSamples.NOW
    var conflictingFiles by mutableStateOf<List<String>?>(null)
    var isAgentWorking by mutableStateOf(false)

    val calls = mutableListOf<String>()
    var onRefresh: suspend () -> Unit = {}
    var onLog: suspend () -> CheckLog = { PullsSamples.log }

    fun show(pull: PullRequestDetails) {
        state = PullRequestPageState(pull)
    }

    @Composable
    fun Page() {
        PullRequestPage(
            state = state,
            actions = this,
            conflictingFiles = conflictingFiles,
            isAgentWorking = isAgentWorking,
            now = { now },
        )
    }

    override fun back() {
        calls += "back"
    }

    override fun open(url: String) {
        calls += "open $url"
    }

    override fun openChanges() {
        calls += "changes"
    }

    override suspend fun refresh() {
        calls += "refresh"
        onRefresh()
    }

    override suspend fun log(check: PullRequestCheck): CheckLog {
        calls += "log ${check.name}"
        return onLog()
    }

    override fun merge(
        method: MergeMethod,
        saw: PullRequestRevision,
    ) {
        calls += "merge $method ${saw.head}"
    }

    override fun fix(fix: PullRequestFix) {
        calls += "fix ${fix.job().action}"
    }

    override fun merged() {
        calls += "merged"
    }
}

/** Windows over the page take the size of their text from the phone and not from the page. */
internal fun AndroidComposeTestRule<*, out ComponentActivity>.useTextSize(scale: Float) {
    runOnUiThread {
        val resources = activity.resources
        val configuration = Configuration(resources.configuration).apply { fontScale = scale }
        @Suppress("DEPRECATION")
        resources.updateConfiguration(configuration, resources.displayMetrics)
    }
}

/** The other tests share the texts and sizes of the app with this one. */
internal fun AndroidComposeTestRule<*, out ComponentActivity>.useTextSizeOfThePhone() {
    useTextSize(Settings.System.getFloat(activity.contentResolver, Settings.System.FONT_SCALE, 1f))
}
