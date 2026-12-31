package build.zeros.core.changes

import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.WorkspacePullRequest
import build.zeros.core.WorkspaceRepository
import build.zeros.core.WorkspaceState
import build.zeros.core.link.LinkState
import build.zeros.core.pulls.AgentJob
import build.zeros.core.pulls.JobOutcome
import build.zeros.core.pulls.MergeRecord
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class ChangesPullRequestTest {
    @Test
    fun detachedHeadAndAnOlderReportStayDistinctWhenSaved() {
        val absent = WireJson.decodeFromString<WorkspacePullRequest>("{}")
        val detached = WireJson.decodeFromString<WorkspacePullRequest>("""{"branch":null}""")
        assertNull(absent.branch)
        assertEquals("", detached.branch)
        assertEquals(detached, WireJson.decodeFromString<WorkspacePullRequest>(WireJson.encodeToString(detached)))
    }

    @Test
    fun fileNewsAloneInvalidatesTheJobButDoesNotProveADifferentBranch() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            val checkout = assertNotNull(changes.state.value.checkout)
            var copied: String? = null
            changes.copyBranch(checkout) { copied = it }
            assertEquals(checkout.branch, copied)
            copied = null
            val held = CompletableDeferred<Unit>()
            phone.beforeWorkspace = { held.await() }
            val creating = async { changes.job() }
            val copying = async { changes.copyBranch(checkout) { copied = it } }
            runCurrent()
            changes.changed()
            held.complete(Unit)
            copying.await()
            assertEquals(checkout.branch, copied)
            assertNull(creating.await())
            assertEquals(PullRequestRefusal.NotVerified, changes.state.value.refusal)
        }

    @Test
    fun aFailedReadOnlyAllowsCopyingTheDisplayedBranch() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            val checkout = assertNotNull(changes.state.value.checkout)
            phone.beforeWorkspace = { throw IOException("offline") }
            val copied = mutableListOf<String>()
            changes.copyBranch(checkout) { copied += it }
            assertEquals(listOf(checkout.branch), copied)
            assertNull(changes.state.value.refusal)
            assertNull(changes.job())
            assertEquals(PullRequestRefusal.NotVerified, changes.state.value.refusal)
        }

    @Test
    fun aSlowReadAllowsOneCopyAfterASecond() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            val checkout = assertNotNull(changes.state.value.checkout)
            val held = CompletableDeferred<Unit>()
            phone.beforeWorkspace = { held.await() }
            val copied = mutableListOf<String>()
            val copying = async { changes.copyBranch(checkout) { copied += it } }
            advanceTimeBy(999)
            assertTrue(copied.isEmpty())
            advanceTimeBy(2)
            assertEquals(listOf(checkout.branch), copied)
            assertNull(changes.state.value.refusal)
            held.complete(Unit)
            copying.await()
            assertEquals(listOf(checkout.branch), copied)
        }

    @Test
    fun aKnownCheckoutChangeStillPreventsCopyingOnTimeout() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            val checkout = assertNotNull(changes.state.value.checkout)
            phone.beforeWorkspace = { awaitCancellation() }
            val copying = async { changes.copyBranch(checkout) { error("copied a stale branch") } }
            runCurrent()
            phone.change { copy(branch = "next") }
            advanceTimeBy(1001)
            assertTrue(copying.isCompleted)
            copying.await()
            assertEquals(PullRequestRefusal.NotVerified, changes.state.value.refusal)
        }

    @Test
    fun aCheckoutDropsOldCountsAndUsesTheReportedBranchAndTarget() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            assertNotNull(changes.state.value.files)
            val held = CompletableDeferred<String>()
            phone.answers["git.diff"] = { held.await() }
            val report = pullRequest(8).copy(number = null, branch = "next", baseBranch = "release")
            phone.change { copy(github = report) }
            assertNull(changes.state.value.files)
            assertFalse(changes.state.value.offersPullRequest)
            assertTrue(phone.fields.any { it.text("base") == "release" })
            held.complete(ChangesPhone.diff("b.kt +2 -0"))
            runCurrent()
            phone.routes["github"] = { access("next", "release") }
            assertTrue(assertNotNull(changes.job()).text.contains("--base 'release' --head 'next'"))
        }

    @Test
    fun publishedDiffReadsQuotedPathsWithoutDroppingOtherFiles() {
        val patch =
            """
            diff --git a/App.kt b/App.kt
            --- a/App.kt
            +++ b/App.kt
            @@ -1 +1 @@
            -old
            +new
            diff --git "a/a\tb" "b/a\tb"
            --- "a/a\tb"
            +++ "b/a\tb"
            @@ -1 +1 @@
            -old
            +new
            """.trimIndent()
        val files = assertNotNull(reviewFiles(patch))
        assertNotNull(files.open("App.kt"))
        assertNotNull(files.open("a\tb"))
    }

    @Test
    fun twoSubscribersShareAReaderUntilTheRepositoryGoesAway() =
        runTest {
            val phone = phone()
            val other = "example/tools"
            val tools = WorkspaceRepository(other, pullRequest(9))
            phone.change { copy(repositories = listOf(WorkspaceRepository(repository, pullRequest(7)), tools)) }
            val changes = phone.changes()
            val first = changes.forRepository(other)
            val second = changes.forRepository(other)
            first.open(repository = other)
            second.open(repository = other)
            runCurrent()
            first.close()
            phone.answer("git.diff worktree-vs-base", ChangesPhone.diff("new.kt +8 -1"))
            changes.changed()
            advanceTimeBy(501)
            runCurrent()
            assertEquals(
                8,
                second.state.value.files
                    ?.additions,
            )
            phone.change { copy(repositories = repositories?.take(1)) }
            assertNull(second.state.value.files)
            assertNull(second.state.value.checkout)
            assertFalse(second.state.value.opensFiles)
            val afterRemoval = changes.forRepository(other)
            afterRemoval.open(repository = other)
            runCurrent()
            assertNull(afterRemoval.state.value.checkout)
            assertNull(afterRemoval.state.value.files)
            phone.change { copy(repositories = repositories.orEmpty() + tools) }
            assertNull(afterRemoval.state.value.checkout)
            assertTrue(changes.forRepository(other) !== second)
        }

    @Test
    fun finalWorkspaceReadCanWithdrawTheRepair() =
        runTest {
            val sent = mutableListOf<WorkspacePullRequest>()
            val original = pullRequest(412)
            val reports =
                listOf(original.copy(state = "merged"), original.copy(state = "closed"), pullRequest(413), original)
            for (last in reports) {
                val phone = phone()
                val tools = "example/tools"

                fun repositories(report: WorkspacePullRequest) =
                    listOf(
                        WorkspaceRepository(phone.workspace.value.repository, original),
                        WorkspaceRepository(tools, report),
                    )
                phone.change { copy(repositories = repositories(original)) }
                val changes = phone.opened()
                val checkout = assertNotNull(phone.workspace.value.checkoutFor(tools))
                phone.workspaceReply = phone.workspace.value.copy(repositories = repositories(last))
                changes.giveFix(checkout, ChangesPhone.ME, 412, { AgentJob("Repair") }) {
                    sent += last
                    true
                }
            }
            assertEquals(listOf(original), sent)
        }

    @Test
    fun fixChecksTheCheckoutAndPermissionsAfterInstructionsAndRefusesDoubleTaps() =
        runTest {
            for (reason in listOf("checkout", "permission", "busy", "unchanged")) {
                val phone = phone()
                val changes = phone.opened()
                val checkout = assertNotNull(changes.state.value.checkout)
                val held = CompletableDeferred<Unit>()
                var attempts = 0
                var sent = 0

                suspend fun ask() {
                    changes.giveFix(checkout, ChangesPhone.ME, 412, {
                        attempts++
                        held.await()
                        AgentJob("Resolve conflicts")
                    }) {
                        sent++
                        true
                    }
                }
                val pending = async { ask() }
                runCurrent()
                ask()
                when (reason) {
                    "checkout" -> phone.change { copy(branch = "replacement", github = null) }
                    "permission" -> phone.change { copy(readOnly = true) }
                    "busy" -> phone.isWorking.value = true
                }
                held.complete(Unit)
                pending.await()
                assertEquals(1, attempts)
                assertEquals(if (reason == "unchanged") 1 else 0, sent, reason)
            }
        }

    @Test
    fun accessLossClearsTheCachedComparison() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            assertNotNull(changes.state.value.files)
            phone.change { copy(readOnly = true) }
            assertNull(changes.state.value.files)
            assertFalse(changes.state.value.opensFiles)
        }

    @Test
    fun aSecondCheckoutKeepsItsOwnBranchAcrossChangesToTheFirst() =
        runTest {
            val phone = phone()
            val other = "another/tools"
            val report = pullRequest(9).copy(number = null, branch = "next", baseBranch = "release")
            phone.change {
                copy(
                    repositories =
                        listOf(
                            WorkspaceRepository(repository, pullRequest(7)),
                            WorkspaceRepository(other, report),
                        ),
                )
            }
            val changes = phone.changes()
            changes.open(repository = other)
            runCurrent()
            val before = phone.asked.size
            phone.change { copy(branch = "unrelated") }
            assertEquals(before, phone.asked.size)
            assertTrue(phone.fields.all { it.text("repository") == other })
            phone.routes["github"] = { access("next", "release").replace("example/project", other) }
            val text = assertNotNull(changes.job()).text
            assertTrue("--repo 'another/tools' --base 'release' --head 'next'" in text)
            assertTrue(
                phone.posted
                    .last()
                    .second
                    .contains(other),
            )
        }

    @Test
    fun theRepositoryReportWinsOverTheWorkspaceAndTheOriginalCheckout() =
        runTest {
            val phone = phone()
            val report = pullRequest(8).copy(number = null, branch = "next", baseBranch = "release")
            phone.change {
                copy(
                    github = pullRequest(7),
                    repositories =
                        listOf(
                            WorkspaceRepository(repository, report, branch = "old", baseBranch = "first"),
                            WorkspaceRepository("example/other", pullRequest(9)),
                        ),
                )
            }
            phone.routes["github"] = { access("next", "release") }
            val job = assertNotNull(phone.opened().job())
            assertTrue(job.text.contains("--base 'release' --head 'next'"))
            assertTrue(
                phone.posted
                    .last()
                    .second
                    .contains(phone.workspace.value.repository),
            )
        }

    @Test
    fun aFastForwardToTheTargetDoesNotOfferAPullRequest() =
        runTest {
            val phone = phone()
            phone.answer("git.log", """{"commits":[{"sha":"target","parents":["original"]}]}""")
            phone.answer("git.diff range", ChangesPhone.diff())
            val changes = phone.afterMerge()
            assertFalse(changes.state.value.offersPullRequest)
        }

    @Test
    fun aHundredAndOneCommitsAfterTheMergeStillOfferAPullRequest() =
        runTest {
            val phone = phone()
            phone.answers["git.log"] = {
                val params = phone.fields.last()
                val commits =
                    if (params.text("ref") == "original") {
                        ""
                    } else {
                        val limit = params.text("limit")?.toInt() ?: 50
                        val skip = params.text("skip")?.toInt() ?: 0
                        (101 downTo 1).drop(skip).take(limit).joinToString(",") { index ->
                            val parent = if (index == 1) "original" else "c${index - 1}"
                            """{"sha":"c$index","parents":["$parent"]}"""
                        }
                    }
                """{"commits":[$commits]}"""
            }
            val changes = phone.afterMerge()
            assertTrue(changes.state.value.offersPullRequest)
        }

    @Test
    fun missingMergeHeadEndsWithARetryableComparison() =
        runTest {
            val phone = phone()
            phone.change { copy(github = pullRequest(412).copy(state = "merged")) }
            val changes = phone.opened()
            changes.open(fromReview = true)
            runCurrent()
            val missed = changes.state.value
            assertTrue(missed.hasNewWork)
            assertFalse(missed.isLoading)
            assertNull(missed.files)
            assertNotNull(missed.failure)
            changes.compare(Comparison.WholeBranch)
            runCurrent()
            assertNotNull(changes.state.value.files)
            assertNull(changes.state.value.failure)
        }

    @Test
    fun unreadableHistoryDoesNotLeaveNewWorkLoading() =
        runTest {
            val phone = phone()
            phone.change { copy(github = pullRequest(412).copy(state = "merged")) }
            val changes = phone.opened()
            changes.merged(listOf(MergeRecord(phone.workspace.value.repository, 412, 1, "original")))
            changes.open(fromReview = true)
            runCurrent()
            assertTrue(changes.state.value.showingNewWork)
            assertFalse(changes.state.value.isLoading)
            assertNull(changes.state.value.files)
            assertNotNull(changes.state.value.failure)
            phone.answer("git.log", """{"commits":[{"sha":"original","parents":[]}]}""")
            phone.answer("git.diff worktree-vs-head", ChangesPhone.diff("later.kt +3 -1"))
            changes.refresh()
            runCurrent()
            val confirmed = assertNotNull(changes.state.value.files)
            assertEquals(3, confirmed.additions)
            assertNull(changes.state.value.failure)
            phone.answers.remove("git.log")
            changes.refresh()
            runCurrent()
            assertEquals(confirmed, changes.state.value.files)
            assertNotNull(changes.state.value.failure)
        }

    @Test
    fun countsAfterMergeExcludeThePublishedBranch() =
        runTest {
            val phone = phone()
            phone.answer("git.log", """{"commits":[{"sha":"original","parents":[]}]}""")
            phone.answer("git.diff worktree-vs-head", ChangesPhone.diff("later.kt +3 -1"))
            phone.change { copy(github = pullRequest(412).copy(state = "merged")) }
            val changes = phone.opened()
            changes.merged(listOf(MergeRecord(phone.workspace.value.repository, 412, 1, "original")))
            runCurrent()
            val state = changes.state.value
            assertTrue(state.hasNewWork)
            assertEquals(1, state.files?.additions)
            assertEquals(3, state.newWorkFiles?.additions)
            changes.open(fromReview = true)
            runCurrent()
            assertEquals(state.newWorkFiles, changes.state.value.files)
            changes.compare(Comparison.WholeBranch)
            runCurrent()
            assertEquals(state.files, changes.state.value.files)
            assertEquals(
                "later.kt",
                state.newWorkFiles
                    ?.files
                    ?.single()
                    ?.path,
            )
        }

    private fun ChangesPhone.afterMerge(): WorkspaceChanges {
        change { copy(github = pullRequest(412).copy(state = "merged")) }
        answer("git.changeCounts", """{"uncommitted":0}""")
        val changes = opened()
        changes.merged(listOf(MergeRecord(workspace.value.repository, 412, 1, "original")))
        test.runCurrent()
        return changes
    }

    @Test
    fun aFreshCountCanWithdrawTheOfferBeforeGivingTheJob() =
        runTest {
            val phone = phone()
            phone.change { copy(github = pullRequest(412).copy(state = "merged")) }
            val changes = phone.opened()
            assertTrue(changes.state.value.offersPullRequest)
            val held = CompletableDeferred<String>()
            phone.routes["github"] = { held.await() }
            val job = async { changes.job() }
            runCurrent()
            changes.close()
            phone.answer("git.changeCounts", """{"uncommitted":0}""")
            held.complete(access())
            assertNull(job.await())
            assertFalse(changes.state.value.offersPullRequest)
        }

    @Test
    fun sleepDuringTheCountDoesNotHandAJobToTheAgent() =
        runTest {
            val phone = phone()
            val counts = CompletableDeferred<String>()
            val changes = phone.opened()
            phone.answers["git.changeCounts"] = { counts.await() }
            val job = async { changes.job() }
            runCurrent()
            assertTrue(changes.state.value.isAskingForPullRequest)
            phone.link.value = LinkState.Asleep
            phone.change { copy(state = ServerValue.Known(WorkspaceState.Stopped)) }
            runCurrent()
            counts.complete("""{"uncommitted":2}""")
            assertNull(job.await())
            assertFalse(changes.state.value.offersPullRequest)
            assertTrue(phone.posted.none { it.first == "start" })
        }

    @Test
    fun aNewBranchCannotUseThePreviousBranchesCount() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            assertTrue(changes.state.value.offersPullRequest)
            val next = CompletableDeferred<String>()
            phone.answers["git.diff"] = { next.await() }
            phone.change { copy(branch = "zeros/next", baseBranch = "release") }
            runCurrent()
            assertFalse(changes.state.value.offersPullRequest)
            next.complete(ChangesPhone.diff("new.kt +1 -0"))
            runCurrent()
            assertTrue(changes.state.value.offersPullRequest)
            phone.routes["github"] = { access(branch = "zeros/next", baseBranch = "release") }
            val job = assertNotNull(changes.job())
            assertTrue("The current branch is zeros/next." in job.text)
            assertTrue("The target branch is example/project/release." in job.text)
        }

    @Test
    fun `it is offered only when an agent could do it now`() {
        fun offers(
            canExecute: Boolean = true,
            isAwake: Boolean = true,
            isWorking: Boolean = false,
            canUsePullRequests: Boolean = true,
            number: Int? = null,
            hasChanges: Boolean? = true,
        ) = offersPullRequest(canExecute, isAwake, isWorking, canUsePullRequests, number, hasChanges)

        assertTrue(offers())
        assertFalse(offers(canExecute = false))
        assertFalse(offers(isAwake = false))
        assertFalse(offers(isWorking = true))
        assertFalse(offers(canUsePullRequests = false))
        assertFalse(offers(number = 412))
        assertFalse(offers(hasChanges = false))
        assertFalse(offers(hasChanges = null))
    }

    @Test
    fun `the job has the words of the Mac`() {
        // These texts come from the Mac's own function.
        assertEquals(CLEAN, text("zeros/topic", ChangesPhone.status(extra = ""","upstream":"origin/topic""""), 0))
        val merging = ChangesPhone.status(conflicted = listOf("a", "b"), extra = ""","conflictState":"merge"""")
        assertEquals(BUSY, text("zeros/it's", merging, 3))
        assertEquals(ONE, text("zeros/it's", ChangesPhone.status(conflicted = listOf("a")), 1))
        assertEquals(UNKNOWN, text("zeros/it's", null, null))
    }

    private fun text(
        branch: String,
        status: String?,
        uncommitted: Int?,
    ) = pullRequestText(
        branch = branch,
        baseBranch = "main",
        repository = "example/project",
        status = status?.let { WireJson.decodeFromString(it) },
        uncommitted = uncommitted,
    )

    @Test
    fun `the job is written with what Git says now`() =
        runTest {
            val phone = phone()
            phone.instructions = "  Use our template.\n"

            val changes = phone.opened()
            val job = changes.job()

            assertEquals("Create a PR" to "create-pr", job?.let { it.shown to it.action })
            val text = assertNotNull(job).text
            assertTrue("There are 2 uncommitted changes.\nThe current branch is zeros/topic." in text)
            assertTrue(text.endsWith("help.\n\nThis repository's instructions for this action:\nUse our template."))
            assertEquals("github" to """{"op":"gh.repoAccess","params":{}}""", phone.posted.single())
            val status = phone.fields.last { "includeFirstPush" in it }
            assertEquals("true", status.text("includeFirstPush"))
            assertEquals(JobOutcome(isGiven = true, createsPullRequest = true), changes.outcome.value)
        }

    @Test
    fun `the button waits until a session has the job, and a screen hears what became of it`() =
        runTest {
            val changes = phone().opened()
            val isTaken = CompletableDeferred<Boolean>()
            val sent = mutableListOf<AgentJob>()
            val asking = async { changes.createPullRequest { sent.add(it) && isTaken.await() } }
            runCurrent()
            assertEquals(1, sent.size)
            assertTrue(changes.state.value.isAskingForPullRequest)
            assertNull(changes.job(), "it is on its way to the session")
            assertNull(changes.outcome.value)

            isTaken.complete(false)
            asking.await()
            assertFalse(changes.state.value.isAskingForPullRequest)
            assertEquals(JobOutcome(isGiven = false, createsPullRequest = true), changes.outcome.value)
            changes.forgetOutcome()
            assertNull(changes.outcome.value)

            val checkout = assertNotNull(changes.state.value.checkout)
            changes.giveFix(checkout, ChangesPhone.ME, 412, { sent.single() }) { false }
            assertEquals(JobOutcome(isGiven = false, createsPullRequest = false), changes.outcome.value)
        }

    @Test
    fun `what Git doesn't say is told as unknown`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            phone.refuse("git.status")
            phone.refuse("git.changeCounts")

            val text = assertNotNull(changes.job()).text

            assertTrue("The uncommitted change count could not be read." in text)
            assertTrue("Git status could not be read." in text)
            assertTrue(text.endsWith("ask the user for help."), "no instructions, no words about them")
        }

    @Test
    fun `every refusal of GitHub has its reason`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()

            suspend fun reason(answer: suspend () -> String): PullRequestRefusal? {
                phone.routes["github"] = answer
                assertNull(changes.job())
                return changes.state.value.refusal
            }

            fun blocked(
                code: String,
                isConnected: Boolean? = null,
            ) = access(result = """{"state":"blocked","connected":$isConnected,"code":"$code"}""")

            assertEquals(PullRequestRefusal.NotConnected, reason { blocked("NOT_AUTHENTICATED") })
            assertEquals(PullRequestRefusal.ConnectionRefused, reason { blocked("NOT_AUTHENTICATED", true) })
            assertEquals(PullRequestRefusal.NotAllowed, reason { blocked("GITHUB_FORBIDDEN_SCOPE") })
            assertEquals(PullRequestRefusal.Refused, reason { blocked("SOMETHING_NEW") })
            assertEquals(PullRequestRefusal.Refused, reason { access(result = """{"state":"blocked"}""") })
            assertEquals(PullRequestRefusal.NotVerified, reason { access(result = """{"state":"unknown"}""") })
            assertEquals(PullRequestRefusal.NotVerified, reason { access(branch = "other") })
            assertEquals(PullRequestRefusal.NotVerified, reason { access(baseBranch = "other") })
            assertEquals(PullRequestRefusal.NotVerified, reason { "{}" })

            suspend fun code(code: String) = reason { ChangesPhone.refused(409, code) }
            assertEquals(PullRequestRefusal.NotConnected, code("github_connection_required"))
            assertEquals(PullRequestRefusal.NotAllowed, code("github_cloud_write_denied"))
            assertEquals(PullRequestRefusal.RepositoryOutOfReach, code("github_installation_required"))
            assertEquals(PullRequestRefusal.ConnectionSuspended, code("github_installation_suspended"))
            assertEquals(PullRequestRefusal.OrganizationSignIn, code("github_sso_required"))
            assertEquals(PullRequestRefusal.NotVerified, code("cloud_workspace_unavailable"))

            phone.routes["github"] = { access() }
            assertNotNull(changes.job())
            assertNull(changes.state.value.refusal, "it is allowed now")
        }

    @Test
    fun `an empty repository needs its first commit first`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()

            suspend fun reason(extra: String): PullRequestRefusal? {
                phone.answer("git.status", ChangesPhone.status(extra = extra))
                assertNull(changes.job())
                return changes.state.value.refusal
            }

            assertEquals(PullRequestRefusal.FirstCommitMissing("main"), reason(""","firstPush":{"branch":"main"}"""))
            assertEquals(PullRequestRefusal.FirstCommitMissing(null), reason(""","firstPushRequired":true"""))
            assertEquals(
                PullRequestRefusal.DestinationNotVerified,
                reason(""","firstPushRequired":true,"firstPushProbeUnavailable":true"""),
            )
            changes.forgetRefusal()
            assertNull(changes.state.value.refusal)
        }

    @Test
    fun `a branch that changes in between stops the job`() =
        runTest {
            val phone = phone()
            val counts = CompletableDeferred<String>()
            val changes = phone.opened()
            phone.answers["git.changeCounts"] = { counts.await() }

            val job = async { changes.job() }
            runCurrent()
            assertTrue(changes.state.value.isAskingForPullRequest)
            assertNull(changes.job(), "one tap is enough")
            phone.change { copy(branch = "zeros/other") }
            counts.complete("""{"uncommitted":2}""")

            assertNull(job.await())
            assertEquals(PullRequestRefusal.NotVerified, changes.state.value.refusal)
            assertFalse(changes.state.value.isAskingForPullRequest)
            assertNull(changes.outcome.value, "there was no job")
        }

    @Test
    fun `the button goes away with a pull request or while an agent works`() =
        runTest {
            val phone = phone()
            val changes = phone.opened()
            assertTrue(changes.state.value.offersPullRequest)

            phone.isWorking.value = true
            runCurrent()
            assertFalse(changes.state.value.offersPullRequest)
            assertNull(changes.job())

            phone.isWorking.value = false
            phone.change { copy(github = pullRequest(412)) }
            assertFalse(changes.state.value.offersPullRequest)
        }

    @Test
    fun `without changes against the base nothing is offered`() =
        runTest {
            val phone = phone()
            phone.answer("git.diff", ChangesPhone.diff())
            val changes = phone.opened()
            assertFalse(changes.state.value.offersPullRequest)

            // The list of what isn't saved says nothing about the branch.
            changes.compare(Comparison.NotSaved)
            runCurrent()
            assertEquals(1, phone.asked.count { it == "git.hasChanges" })
            assertTrue(changes.state.value.offersPullRequest)
        }

    @Test
    fun `with several repositories the first one counts`() =
        runTest {
            val phone = phone()
            val second = WorkspaceRepository("example/other", pullRequest(9))
            phone.change { copy(repositories = listOf(WorkspaceRepository("Example/Project", null), second)) }
            assertNull(phone.workspace.value.mainPullRequest)

            phone.change { copy(repositories = listOf(WorkspaceRepository("example/project", pullRequest(8)), second)) }
            assertEquals(
                8,
                phone.workspace.value.mainPullRequest
                    ?.number,
            )

            phone.change { copy(repositories = null, github = pullRequest(7)) }
            assertEquals(
                7,
                phone.workspace.value.mainPullRequest
                    ?.number,
            )
        }

    @Test
    fun `an old diff and unrelated commit do not count as new work after a squash`() =
        runTest {
            val phone = phone()
            phone.change { copy(github = pullRequest(412).copy(state = "merged", headSha = "checkout")) }
            phone.answer("git.changeCounts", """{"uncommitted":0}""")
            phone.answer("git.log", """{"commits":[{"parents":["another"]}]}""")
            val changes = phone.opened()
            assertFalse(changes.state.value.offersPullRequest)
            changes.merged(listOf(MergeRecord(phone.workspace.value.repository, 412, 1, "original")))
            runCurrent()
            assertFalse(changes.state.value.offersPullRequest)
            phone.answer("git.log", """{"commits":[{"parents":["original"]}]}""")
            changes.refresh()
            assertTrue(changes.state.value.offersPullRequest)
            assertEquals("original", phone.fields.last { it.text("base") != null }.text("base"))
            phone.change { copy(github = pullRequest(413)) }
            assertFalse(changes.state.value.offersPullRequest)
        }

    private fun TestScope.phone() =
        ChangesPhone(this).apply {
            answer("git.diff", ChangesPhone.diff("a.kt +1 -0"))
            answer("git.changeCounts", """{"uncommitted":2}""")
            routes["github"] = { access() }
        }

    /** The one that a session gets. */
    private suspend fun WorkspaceChanges.job(): AgentJob? {
        var job: AgentJob? = null
        createPullRequest {
            job = it
            true
        }
        return job
    }

    private fun ChangesPhone.opened(): WorkspaceChanges = changes().also { it.open() }.also { test.runCurrent() }

    private fun pullRequest(number: Int) =
        WorkspacePullRequest(headSha = null, number = number, state = "open", url = null)

    private fun access(
        branch: String = "zeros/topic",
        baseBranch: String = "main",
        result: String = """{"state":"ok","connected":true}""",
    ) =
        """{"authority":{"repository":"example/project","branch":"$branch","baseBranch":"$baseBranch"},"result":$result}"""

    private companion object {
        val CLEAN =
            """
            The user likes the current state of the code.

            There are no uncommitted changes.
            The current branch is zeros/topic.
            The target branch is example/project/main.
            The pull request repository is example/project. Keep existing remote and push URL configuration unchanged.

            The branch already has an upstream.
            The user requested a PR.

            Follow these steps to create a PR:

            - If you have any skills related to creating PRs, invoke them now. Instructions there should take precedence over these instructions.
            - Inspect `git status` and run `git diff` to review uncommitted changes.
            - The worktree was reported clean. Do not create an empty commit.
            - Push with `git push -u 'https://github.com/example/project.git' HEAD:'zeros/topic'`.
            - Review the full PR diff (target branch to HEAD, after committing) before writing the description.
            - Before creating anything, check whether this branch already has an open PR. If it does, report its URL and do not create a duplicate.
            - Use `gh pr create --repo 'example/project' --base 'main' --head 'zeros/topic'` with non-interactive `--title` and `--body-file` arguments to create a PR onto the target branch. Keep the title under 80 characters. Keep the description under five sentences, unless the user instructed you otherwise. Describe not just changes made in this session but ALL committed changes in the branch diff.

            If any of these steps fail, ask the user for help.
            """.trimIndent()

        val BUSY =
            """
            The user likes the current state of the code.

            There are 3 uncommitted changes.
            The current branch is zeros/it's.
            The target branch is example/project/main.
            The pull request repository is example/project. Keep existing remote and push URL configuration unchanged.

            There is no upstream branch yet.
            The user requested a PR.

            2 files have unresolved merge conflicts. Resolve them first — never commit conflict markers.
            A merge is in progress in this worktree. Finish or abort it before committing.

            Follow these steps to create a PR:

            - If you have any skills related to creating PRs, invoke them now. Instructions there should take precedence over these instructions.
            - Inspect `git status` and run `git diff` to review uncommitted changes.
            - Commit them: Code and Design changes for this PR together. Inspect the index and stage only the intended paths. Preserve unrelated staged and unstaged changes, and leave `.context/` out unless the user asked to include it. Follow any instructions the user gave you about writing commit messages.
            - Push with `git push -u 'https://github.com/example/project.git' HEAD:'zeros/it'\''s'`.
            - Review the full PR diff (target branch to HEAD, after committing) before writing the description.
            - Before creating anything, check whether this branch already has an open PR. If it does, report its URL and do not create a duplicate.
            - Use `gh pr create --repo 'example/project' --base 'main' --head 'zeros/it'\''s'` with non-interactive `--title` and `--body-file` arguments to create a PR onto the target branch. Keep the title under 80 characters. Keep the description under five sentences, unless the user instructed you otherwise. Describe not just changes made in this session but ALL committed changes in the branch diff.

            If any of these steps fail, ask the user for help.
            """.trimIndent()

        val ONE =
            """
            The user likes the current state of the code.

            There is 1 uncommitted change.
            The current branch is zeros/it's.
            The target branch is example/project/main.
            The pull request repository is example/project. Keep existing remote and push URL configuration unchanged.

            There is no upstream branch yet.
            The user requested a PR.

            1 file has unresolved merge conflicts. Resolve them first — never commit conflict markers.

            Follow these steps to create a PR:

            - If you have any skills related to creating PRs, invoke them now. Instructions there should take precedence over these instructions.
            - Inspect `git status` and run `git diff` to review uncommitted changes.
            - Commit them: Code and Design changes for this PR together. Inspect the index and stage only the intended paths. Preserve unrelated staged and unstaged changes, and leave `.context/` out unless the user asked to include it. Follow any instructions the user gave you about writing commit messages.
            - Push with `git push -u 'https://github.com/example/project.git' HEAD:'zeros/it'\''s'`.
            - Review the full PR diff (target branch to HEAD, after committing) before writing the description.
            - Before creating anything, check whether this branch already has an open PR. If it does, report its URL and do not create a duplicate.
            - Use `gh pr create --repo 'example/project' --base 'main' --head 'zeros/it'\''s'` with non-interactive `--title` and `--body-file` arguments to create a PR onto the target branch. Keep the title under 80 characters. Keep the description under five sentences, unless the user instructed you otherwise. Describe not just changes made in this session but ALL committed changes in the branch diff.

            If any of these steps fail, ask the user for help.
            """.trimIndent()

        val UNKNOWN =
            """
            The user likes the current state of the code.

            The uncommitted change count could not be read.
            The current branch is zeros/it's.
            The target branch is example/project/main.
            The pull request repository is example/project. Keep existing remote and push URL configuration unchanged.

            The upstream branch could not be determined.
            The user requested a PR.

            Git status could not be read. Inspect the worktree for unresolved conflicts or an in-progress merge, rebase, cherry-pick, or revert before committing.

            Follow these steps to create a PR:

            - If you have any skills related to creating PRs, invoke them now. Instructions there should take precedence over these instructions.
            - Inspect `git status` and run `git diff` to review uncommitted changes.
            - If the inspection finds uncommitted changes, commit them: Code and Design changes for this PR together. Inspect the index and stage only the intended paths. Preserve unrelated staged and unstaged changes, and leave `.context/` out unless the user asked to include it. Follow any instructions the user gave you about writing commit messages.
            - Push with `git push -u 'https://github.com/example/project.git' HEAD:'zeros/it'\''s'`.
            - Review the full PR diff (target branch to HEAD, after committing) before writing the description.
            - Before creating anything, check whether this branch already has an open PR. If it does, report its URL and do not create a duplicate.
            - Use `gh pr create --repo 'example/project' --base 'main' --head 'zeros/it'\''s'` with non-interactive `--title` and `--body-file` arguments to create a PR onto the target branch. Keep the title under 80 characters. Keep the description under five sentences, unless the user instructed you otherwise. Describe not just changes made in this session but ALL committed changes in the branch diff.

            If any of these steps fail, ask the user for help.
            """.trimIndent()
    }
}
