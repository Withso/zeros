package build.zeros.core.pulls

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.SavedReads
import build.zeros.core.ServerValue
import build.zeros.core.auth.AccountKey
import build.zeros.core.changes.Checkout
import build.zeros.core.changes.ReviewFiles
import build.zeros.core.changes.ReviewSnapshot
import build.zeros.core.known
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Clock
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds
import build.zeros.core.changes.reviewFiles as parseReviewFiles

public data class PullRequestPageState(
    /** Null while nothing is known. Without checks and reviews, it is only what the workspace itself tells. */
    val pull: PullRequestDetails? = null,
    val isLoading: Boolean = false,
    /** Why the last read of the pull request itself brought nothing. */
    val failure: PullRequestFailure? = null,
    /** Something here is from before the last read. */
    val isMissed: Boolean = false,
    /** This person may only look at the workspace, and the server tells them nothing more about it than [pull]. */
    val isViewOnly: Boolean = false,
    val isMerging: Boolean = false,
    val markingReady: Boolean = false,
    val readyFailed: Boolean = false,
    val filesVersion: Long = 0,
    /** Of the last try to merge. It stays until the page is closed. */
    val mergeFailure: MergeFailure? = null,
)

private val PullRequestPageState.accessLost: Boolean
    get() = failure == PullRequestFailure.NoConnection || failure == PullRequestFailure.NoAccess

private val PullRequestPageState.canAct: Boolean
    get() = !isViewOnly && !isMissed && !isLoading && failure == null

private fun PullRequestPageState.offers(
    method: MergeMethod,
    saw: PullRequestRevision,
): Boolean {
    val ways = pull?.merge as? MergeOffer.Ways ?: return false
    return pull.gap == null && !pull.inMergeQueue && ways.revision == saw &&
        (method == ways.usual || method in ways.others)
}

public enum class PullRequestFailure {
    /** A successful branch lookup returned no pull request. */
    NotFound,

    /** The person has to connect GitHub again. */
    NoConnection,

    /** The person's GitHub account doesn't see it. */
    NoAccess,

    /** No answer, or none that helps. */
    Missed,
}

/** One pull request of a workspace as this phone knows it. Everything here runs on the one thread of [scope]. */
public class PullRequestPage internal constructor(
    private val place: PullRequestPlace,
    isViewOnly: Boolean,
    account: AccountKey,
    client: CloudClient,
    saved: SavedReads,
    private val scope: CoroutineScope,
    private val clock: Clock = Clock.systemUTC(),
    /** Null where only GitHub is asked. */
    private val local: LocalBranch? = null,
    private val history: MergeHistory? = null,
) {
    /** What came of one question. */
    private class Answer<out T>(
        val value: T? = null,
        val failure: CloudFailure? = null,
    )

    /** One look at everything. */
    private class Round(
        val pull: Answer<GithubReply<GithubPull>>,
        val checks: Answer<GithubReply<GithubChecks>>,
        val reviews: Answer<GithubReply<List<GithubReview>>>,
        val commits: Answer<GithubReply<List<PullCommit>>>? = null,
        val inline: Answer<GithubReply<GithubInlineReview>>? = null,
        val sameHead: Boolean = true,
    )

    private val mutableState =
        MutableStateFlow(
            PullRequestPageState(place.details(), isLoading = !isViewOnly, isViewOnly = isViewOnly),
        )
    public val state: StateFlow<PullRequestPageState> = mutableState.asStateFlow()

    private val github = Github(client, place.workspace, place.askedRepository)
    private val choice = MergeChoice(account, saved, scope, clock)

    private var number = place.known?.number
    private var pull: GithubReply<GithubPull>? = null
    private var checks: GithubChecks? = null
    private var publishedFiles: ReviewFiles? = null
    private var commits: List<PullCommit>? = null
    private var reviews: List<GithubReview>? = null
    private var inline: GithubInlineReview? = null
    private var comments: PullComments? = null

    /** What was last sure about these commits. It stays while GitHub works it out again, which it does all the time. */
    private var certain: Pair<PullRequestRevision, PullRequestStanding>? = null

    private var reading: Job? = null
    private val rounds = MutableStateFlow(0)

    /** How many reads failed, one after the other, and whether the server answered the last one at all. */
    private var failures = 0
    private var wasAnswered = true

    /** How often these commits were read early, because GitHub was still working on them. */
    private var early: Pair<PullRequestRevision, Int>? = null

    /** Counts writes from here. An answer to a question from before the last one is out of date. */
    private var writes = 0

    /** Keeps the page up to date until it is cancelled. The app calls it while the page is on screen. */
    public suspend fun stayCurrent(onFirstRead: () -> Unit = {}) {
        withContext(scope.coroutineContext.minusKey(Job)) {
            launch { local?.follow { publish(state.value.failure, state.value.isMissed) } }
            refresh()
            onFirstRead()
            follow()
        }
    }

    /** The page was closed, so the next time it says nothing of the last try to merge. */
    public fun close() {
        mutableState.update { it.copy(mergeFailure = null, readyFailed = false) }
    }

    /** One look from the chat. Only opening the review starts reading comments, checks and local changes. */
    public suspend fun refreshMerge() {
        withContext(scope.coroutineContext.minusKey(Job)) {
            val asked = number ?: return@withContext
            if (state.value.isViewOnly || state.value.pull?.mergedAt != null || summaryLock.isLocked) return@withContext
            val before = summaryCheckout
            val answer = ask { github.pull(asked) }.value ?: return@withContext
            ensureActive()
            if (before != summaryCheckout) return@withContext
            if (number != asked || !answer.result.isMerged || state.value.isViewOnly) return@withContext
            accept(answer)
            publish(failure = null, isMissed = false)
        }
    }

    // A page may survive a checkout move. Keep only the last confirmed read, with the checkout it was for.
    private val summaryLock = Mutex()
    private var summaryCheckout: Checkout? = null
    private var publishedCheckout: Checkout? = null
    private val lastSummary = MutableStateFlow<ReviewSnapshot?>(null)
    public val summary: StateFlow<ReviewSnapshot?> = lastSummary.asStateFlow()

    /** Only while visible. Never open the review, change its selection or ask the computer to wake. */
    public suspend fun followSummary(
        expected: PullRequestPlace,
        checkout: Checkout,
    ) {
        val requested = expected.known?.number ?: return
        if (expected.workspace != place.workspace || !expected.repository.equals(place.repository, true) ||
            expected.isOneOfSeveral != place.isOneOfSeveral || checkout.repository != expected.repository
        ) {
            return
        }
        withContext(scope.coroutineContext.minusKey(Job)) {
            summaryLock.withLock {
                while (number == requested && !state.value.isViewOnly) {
                    // A write can outlive the popup. Let it publish to its own checkout first.
                    state.first { !it.isMerging && !it.markingReady }
                    reading?.join()
                    ensureActive()
                    if (number != requested || state.value.isViewOnly) break
                    summaryCheckout = checkout
                    val pause = readSummary(checkout, requested) ?: break
                    delay(pause)
                }
            }
        }
    }

    private suspend fun readSummary(
        checkout: Checkout,
        requested: Int,
    ): Duration? {
        val before = writes to rounds.value

        fun stale(): Boolean =
            before != writes to rounds.value || reading?.isActive == true ||
                number != requested || state.value.isViewOnly

        var result = ask { github.pull(requested) }
        // Checks have no commit in their reply. Bracket them with the same revision, retrying a push once.
        repeat(2) {
            currentCoroutineContext().ensureActive()
            if (stale()) return null
            val found = result.value
            if (found == null) {
                return if (result.failure?.let(::endsSummary) == true) null else EVERYTHING
            }
            if (!found.authorityCurrent || !found.matches(checkout)) {
                // The workspace will start a new reader when it reports the replacement checkout.
                clearSummary()
                return null
            }
            val prior = lastSummary.value
            if (prior != null && (prior.checkout != checkout || prior.details.revision != found.revision)) {
                // Even if the next read fails, the earlier verdict is no longer about this head.
                clearSummary()
            }
            if (found.result.isOver) {
                rememberSummary(checkout, found, null)
                return null
            }
            val tests = ask { github.checks(requested) }
            currentCoroutineContext().ensureActive()
            if (stale()) return null
            if (tests.failure?.let(::endsSummary) == true) return null
            val response = tests.value
            if (response != null && (!response.authorityCurrent || response.authority != found.authority)) {
                clearSummary()
                return EVERYTHING
            }
            val checks = response?.result
            if (checks == null) {
                rememberSummary(checkout, found, null)
                return EVERYTHING
            }
            result = ask { github.pull(requested) }
            currentCoroutineContext().ensureActive()
            if (stale()) return null
            val after = result.value
            if (after == null) {
                return if (result.failure?.let(::endsSummary) == true) null else EVERYTHING
            }
            if (!after.authorityCurrent || !after.matches(checkout)) {
                clearSummary()
                return null
            }
            if (after.authority == found.authority && after.revision == found.revision) {
                rememberSummary(checkout, after, checks)
                return when {
                    after.result.isOver -> null
                    checks.partial != null || !CheckTally(checks).hasRunning -> EVERYTHING
                    else -> SUMMARY_CHECKS
                }
            }
            clearSummary()
        }
        return EVERYTHING
    }

    private fun endsSummary(failure: CloudFailure): Boolean {
        val gone = failure.status == 404 && failure.code == GONE
        val changed = failure.code == OTHER_PULL_REQUEST || failure.code == "github_authorization_changed"
        if (!gone && !changed) return lostAccess(failure)
        // We can no longer use this snapshot. This says nothing about the review itself.
        clearSummary()
        return true
    }

    private fun clearSummary() {
        publishedCheckout = null
        lastSummary.value = null
    }

    private fun GithubReply<GithubPull>.matches(checkout: Checkout): Boolean =
        result.state.known != null && repositoryName.equals(checkout.repository, true) &&
            result.headBranch == checkout.branch && result.baseBranch == checkout.baseBranch

    private fun rememberSummary(
        checkout: Checkout,
        found: GithubReply<GithubPull>,
        checks: GithubChecks?,
    ) {
        val previous = lastSummary.value?.takeIf { it.checkout == checkout }?.details
        if (previous?.status == PullStatus.Merged) return
        val same = previous?.takeIf { it.revision == found.revision }
        val known = same?.takeUnless { it.status == PullStatus.Draft }?.standing
        val status = standing(found.result, checks) ?: known ?: PullRequestStanding.Open
        val details = place.details(found, checks, null, status, null, same?.gap)
        // A missed check does not undo a change to Draft reported by the pull itself.
        val shown =
            if (checks == null && same != null && status == same.standing && !found.result.isOver) {
                details.copy(checks = same.checks, gap = same.gap)
            } else {
                details
            }
        publishedCheckout = null
        lastSummary.value = ReviewSnapshot(checkout, shown)
        if (found.result.isMerged) history?.observed(place.repository, found.result)
    }

    /** Reads everything again, from after this call on. */
    public suspend fun refresh() {
        withContext(scope.coroutineContext.minusKey(Job)) {
            if (state.value.isViewOnly) return@withContext
            var before = reading
            before?.join()
            while (!state.value.isViewOnly) {
                val next = reading
                if (next == null || next === before) {
                    reading = launch { read() }
                    break
                }
                // Joining also returns when the other caller stops, so survivors must share a replacement.
                next.join()
                if (!next.isCancelled) break
                before = next
            }
        }
    }

    /**
     * Merges what the person [saw]. If anything was pushed since, nothing is merged and the page shows it. This goes on
     * when the page is left.
     */
    public fun merge(
        method: MergeMethod,
        saw: PullRequestRevision,
    ) {
        val current = state.value
        if (current.isMerging) return
        if (!current.canAct) {
            // A lost merge receipt can only be investigated by reading again.
            if (current.mergeFailure == MergeFailure.Unknown && !current.isLoading) scope.launch { refresh() }
            return
        }
        if (current.pull?.revision != saw) {
            mutableState.update { it.copy(mergeFailure = MergeFailure.Changed) }
            return
        }
        if (!current.offers(method, saw)) return
        mutableState.update { it.copy(isMerging = true, mergeFailure = null) }
        scope.launch {
            try {
                val failure = tryToMerge(method, saw)
                mutableState.update { it.copy(isMerging = failure != null, mergeFailure = failure) }
                refresh()
            } finally {
                mutableState.update { it.copy(isMerging = false) }
            }
        }
    }

    public fun markReady(saw: PullRequestRevision) {
        val seen = pull ?: return
        val current = state.value
        if (!current.canAct || current.markingReady || current.pull?.canMarkReady != true ||
            seen.revision != saw
        ) {
            return
        }
        mutableState.update { it.copy(markingReady = true, readyFailed = false) }
        scope.launch {
            try {
                if (!state.value.canAct || pull !== seen) return@launch
                val receipt = ask { github.markReady(seen) }
                writes++
                receipt.failure?.let(::lostAccess)
                if (receipt.value?.authorityCurrent == false) forget(PullRequestFailure.Missed)
                receipt.value
                    ?.takeIf { it.authorityCurrent && it.authority == seen.authority && pull?.revision == saw }
                    ?.let {
                        // Ready changes the draft flag on the pre-write review. Its mergeability can still say draft.
                        certain = null
                        val ready = it.result
                        if (ready.mergeableState.equals("draft", true)) {
                            accept(GithubReply(it.authority, ready.copy(mergeableState = "unknown")))
                        } else {
                            accept(it)
                        }
                        publish(null, false)
                    }
                refresh()
                mutableState.update {
                    it.copy(readyFailed = receipt.failure != null && it.pull?.standing == PullRequestStanding.Draft)
                }
            } finally {
                mutableState.update { it.copy(markingReady = false) }
            }
        }
    }

    public suspend fun reviewFiles(saw: PullRequestRevision): ReviewFiles? {
        val seen = pull?.takeIf { it.revision == saw } ?: return null
        if (state.value.isViewOnly || state.value.accessLost) return null
        val version = state.value.filesVersion
        publishedFiles?.let { return it }
        val reply = ask { github.diff(saw.number) }
        if (pull?.authority != seen.authority || pull?.revision != saw) return null
        if (reply.failure?.let(::lostAccess) == true) return null
        val answer = reply.value ?: return null
        if (answer.authority != seen.authority || answer.result.headSha != saw.head ||
            answer.result.baseSha != saw.base
        ) {
            return null
        }
        val files = withContext(Dispatchers.Default) { parseReviewFiles(answer.result.patch) }
        if (pull?.revision != saw || pull?.authority != answer.authority ||
            state.value.filesVersion != version
        ) {
            return null
        }
        publishedFiles = files
        return files
    }

    public suspend fun conflicts(revision: PullRequestRevision): ConflictFiles? {
        val shown = state.value
        if (shown.isViewOnly || shown.pull?.revision != revision || !shown.pull.hasConflicts) return null
        return ask { local?.conflicts(revision) }.value
    }

    /** The last lines of a check that has a log. */
    public suspend fun log(check: PullRequestCheck): CheckLog {
        val number = number ?: return CheckLog.Missed
        val id = check.logId ?: return CheckLog.Missed
        val seen = pull ?: return CheckLog.Missed
        if (state.value.isViewOnly || state.value.accessLost) return CheckLog.Missed
        val version = state.value.filesVersion
        val reply = ask { github.log(number, id) }
        if (reply.failure?.let(::lostAccess) == true) return CheckLog.Missed
        val answer = reply.value ?: return CheckLog.Missed
        if (!answer.authorityCurrent || answer.authority != seen.authority) return CheckLog.Missed
        val raw = answer.result.log ?: return CheckLog.TooLong
        val lines = withContext(Dispatchers.Default) { checkLog(raw, answer.result.truncated) }
        if (pull?.authority != seen.authority || pull?.revision != seen.revision ||
            state.value.filesVersion != version || state.value.isViewOnly || state.value.accessLost
        ) {
            return CheckLog.Missed
        }
        return lines
    }

    private suspend fun follow(): Nothing {
        var sinceAll = Duration.ZERO
        while (true) {
            if (state.value.isViewOnly) awaitCancellation()
            val count = rounds.value
            val pause = pause(sinceAll)
            if (withTimeoutOrNull(pause) { rounds.first { it != count } } != null) {
                sinceAll = Duration.ZERO
                continue
            }
            sinceAll += pause
            if (hasRunning && failures == 0 && sinceAll < EVERYTHING) {
                if (!lastCheckEnded()) continue
            }
            refresh()
            sinceAll = Duration.ZERO
        }
    }

    /** How long until the next read, unless somebody asks before. */
    private fun pause(sinceAll: Duration): Duration {
        val pull = pull
        return when {
            failures > 0 && !wasAnswered -> SOON.doubled(failures, EVERYTHING)
            failures > 0 -> EVERYTHING.doubled(failures, RARELY)
            pull == null -> RARELY
            pull.result.isMerged -> Duration.INFINITE
            pull.result.isOver -> EVERYTHING
            hasRunning -> minOf(if (checks?.partial == null) CHECKS else PARTIAL_CHECKS, EVERYTHING - sinceAll)
            else -> pauseWhileUndecided(pull) ?: EVERYTHING
        }
    }

    private fun pauseWhileUndecided(pull: GithubReply<GithubPull>): Duration? {
        if (standing(pull.result, checks) != null) return null
        val times = early?.takeIf { it.first == pull.revision }?.second ?: 0
        if (times == EARLY_READS) return null
        early = pull.revision to times + 1
        return SOON.doubled(times + 1, EVERYTHING)
    }

    private val hasRunning: Boolean get() = checks?.let { CheckTally(it).hasRunning } == true

    private suspend fun read() {
        mutableState.update { it.copy(isLoading = true) }
        try {
            choice.restore()
            val before = writes
            var answer = ask { look(before) }
            if (answer.refusal?.code == OTHER_PULL_REQUEST) {
                // The branch is another one, or has another pull request.
                number = null
                answer = ask { look(before) }
            }
            if (writes != before) return
            count(answer.failure ?: answer.value?.failure)
            val round = answer.value
            val refusal = answer.refusal
            when {
                refusal != null && lostAccess(refusal) -> Unit
                refusal?.code == GONE -> forget(PullRequestFailure.Missed)
                round != null -> take(round)
                refusal != null -> publish(refusal.shown, isMissed = pull != null)
                else -> forget()
            }
        } finally {
            mutableState.update { it.copy(isLoading = false) }
            rounds.value++
        }
    }

    /** Null where there is no pull request. */
    private suspend fun look(before: Int): Round? {
        val number = number ?: github.find()?.number ?: return null
        this.number = number
        return coroutineScope {
            // Checks and commits carry no revision, so start them only after learning the head.
            val reviews = async { ask { github.reviews(number) } }
            val inline = async { ask { github.inlineReview(number) } }
            val local = async { readLocal() }
            val pull = ask { github.pull(number) }
            val checks = async { ask { github.checks(number) } }
            val commits = async { ask { github.commits(number) } }
            // The first time, the page doesn't wait for the rest.
            if (this@PullRequestPage.pull == null && pull.value != null && writes == before) {
                accept(pull.value)
                publish(failure = null, isMissed = false)
            }
            val tested = checks.await()
            val history = commits.await()
            // Neither endpoint echoes a head. One final read covers both responses, even when inline reviews are slow.
            val last = if (pull.value == null || writes != before) pull else ask { github.pull(number) }
            val same = pull.value?.revision == last.value?.revision && pull.value?.authority == last.value?.authority
            local.await()
            val timeline = reviews.await()
            if (!inline.isCompleted && last.value != null && writes == before) {
                take(Round(last, tested, timeline, history, sameHead = same))
            }
            Round(last, tested, timeline, history, inline.await(), same)
        }
    }

    /** What is over is merged or not, whatever lies in the workspace. */
    private suspend fun readLocal() {
        if (pull?.result?.isOver != true) local?.read()
    }

    /** An access refusal on any of the parallel reads takes priority over the others' cached results. */
    private fun lostAccess(failure: CloudFailure): Boolean {
        when {
            failure.code == VIEW_ONLY -> {
                onlyShow()
            }

            failure.needsConnection || failure.hasNoAccess -> {
                clearSummary()
                clearComments()
                publish(failure.shown, isMissed = pull != null)
            }

            else -> {
                return false
            }
        }
        return true
    }

    private fun take(round: Round) {
        val failures =
            listOfNotNull(round.commits?.failure, round.reviews.failure, round.inline?.failure, round.checks.failure)
        if (failures.any { lostAccess(it) }) return
        val isPullMissed = round.pull.failure != null && pull != null
        round.pull.value?.let(::accept)
        if (!round.sameHead) {
            publish(round.pull.failure?.shown, isMissed = true)
            return
        }
        val areChecksMissed =
            (round.checks.failure != null && checks != null) ||
                (round.checks.value != null && round.checks.value.authority != pull?.authority)
        val areReviewsMissed = round.reviews.failure != null && reviews != null
        // The branch can have another pull request that couldn't be read. Then the page still shows the last one.
        if (pull == null || pull?.result?.number == number) {
            val current = pull
            if (current != null && round.pull.value?.revision == current.revision) {
                round.checks.value
                    ?.takeIf { it.authority == current.authority }
                    ?.let { checks = it.result }
                round.commits
                    ?.value
                    ?.takeIf { it.authority == current.authority }
                    ?.let { commits = it.result }
                val timeline =
                    round.reviews.value
                        ?.takeIf { it.authority == current.authority }
                        ?.result
                val lines =
                    round.inline
                        ?.value
                        ?.takeIf { it.authority == current.authority }
                        ?.result
                val matching =
                    lines?.takeIf {
                        it.headSha == current.result.headSha &&
                            it.baseSha == current.result.baseSha
                    }
                if ((timeline != null && timeline != reviews) || (matching != null && matching != inline)) {
                    reviews = timeline ?: reviews
                    inline = matching ?: inline
                    comments =
                        comments(place.repository, current.result.number, reviews, inline, current.repositoryName)
                }
            }
        }
        val areLinesMissed = round.inline?.failure != null && inline != null
        publish(
            round.pull.failure?.shown,
            round.commits?.failure != null || isPullMissed || areChecksMissed || areReviewsMissed || areLinesMissed,
        )
    }

    /** Why the pull request itself wasn't read. */
    private val Answer<Round?>.refusal: CloudFailure? get() = failure ?: value?.pull?.failure

    private val Round.failure: CloudFailure? get() = pull.failure ?: checks.failure ?: reviews.failure

    /** When the last check ends the full refresh verifies the head, so no separate poll is needed. */
    private suspend fun lastCheckEnded(): Boolean {
        val number = number ?: return false
        val seen = pull ?: return false
        val before = writes to rounds.value

        fun stale() = before != writes to rounds.value || seen !== pull || state.value.isLoading
        if (stale()) return false
        val answer = ask { github.checks(number) }
        if (stale()) return false
        if (answer.failure?.let(::lostAccess) == true) return false
        val tested = answer.value?.takeIf { it.authority == seen.authority }
        if (tested == null) {
            count(answer.failure)
            publish(state.value.failure, isMissed = true)
            return false
        }
        if (!CheckTally(tested.result).hasRunning) return true
        val last = ask { github.pull(number) }
        if (stale()) return false
        count(last.failure)
        if (last.failure?.let(::lostAccess) == true) return false
        val current = last.value
        val same = current?.revision == seen.revision && current.authority == seen.authority
        current?.let(::accept)
        if (same) checks = tested.result
        publish(last.failure?.shown ?: state.value.failure, isMissed = !same)
        return false
    }

    private fun count(failure: CloudFailure?) {
        failures = if (failure == null) 0 else failures + 1
        wasAnswered = failure == null || failure.status != null
    }

    private fun accept(next: GithubReply<GithubPull>) {
        publishedCheckout = summaryCheckout?.takeIf { next.matches(it) }
        val last = pull?.result
        val new = next.result
        if (new.isMerged) history?.observed(place.repository, new)
        if (pull?.revision != next.revision || pull?.authority != next.authority) {
            checks = null
            certain = null
        }
        if (last?.number != new.number || pull?.authority != next.authority) {
            clearComments()
        } else if (last.headSha != new.headSha || last.baseSha != new.baseSha) {
            publishedFiles = null
            commits = null
            inline = null
            comments = comments(place.repository, new.number, reviews, null, next.repositoryName)
        }
        // GitHub can be a moment behind its own merge, and nothing takes a merge back.
        val isBehind = last?.isMerged == true && last.number == new.number && !new.isMerged
        pull =
            if (isBehind) GithubReply(next.authority, new.copy(state = last.state, mergedAt = last.mergedAt)) else next
    }

    /** From now on the person may only look, and then the server tells no more than the workspace itself does. */
    private fun onlyShow() {
        clearSummary()
        pull = null
        checks = null
        clearComments()
        mutableState.update {
            val pull =
                it.pull?.copy(
                    commits = null,
                    description = null,
                    author = null,
                    canMarkReady = false,
                    checks = null,
                    reviews = null,
                    comments = null,
                    merge = null,
                    gap = null,
                    fix = null,
                )
            it.copy(pull = pull, isViewOnly = true, isMissed = false, failure = null)
        }
    }

    private fun clearComments() {
        mutableState.update { it.copy(filesVersion = it.filesVersion + 1) }
        publishedFiles = null
        commits = null
        reviews = null
        inline = null
        comments = null
    }

    private fun forget(reason: PullRequestFailure = PullRequestFailure.NotFound) {
        clearSummary()
        number = null
        pull = null
        checks = null
        clearComments()
        mutableState.update { it.copy(pull = null, failure = reason, isMissed = false) }
    }

    private fun publish(
        failure: PullRequestFailure?,
        isMissed: Boolean,
    ) {
        val details =
            pull?.let { reply ->
                standing(reply.result, checks)?.let { certain = reply.revision to it }
                val standing = certain?.takeIf { it.first == reply.revision }?.second ?: PullRequestStanding.Open
                place
                    .details(
                        reply,
                        checks,
                        reviews,
                        standing,
                        choice.method,
                        local?.gap,
                    ).copy(comments = comments, commits = commits)
            }
        val checkout = publishedCheckout
        if (checkout != null && checkout == summaryCheckout && details != null && failure == null) {
            val old = lastSummary.value?.takeIf { it.checkout == checkout }?.details
            if (old?.status != PullStatus.Merged || details.status == PullStatus.Merged) {
                lastSummary.value =
                    ReviewSnapshot(checkout, details.copy(comments = null, commits = null, reviews = null))
            }
        }
        mutableState.update {
            it.copy(
                pull = details ?: it.pull,
                failure = failure,
                isMissed = isMissed,
                // Whatever was said about a merge, now it is one.
                mergeFailure = it.mergeFailure.takeUnless { details?.standing == PullRequestStanding.Merged },
            )
        }
    }

    private suspend fun tryToMerge(
        method: MergeMethod,
        saw: PullRequestRevision,
    ): MergeFailure? {
        val number = number ?: return MergeFailure.NotMerged
        val seen = pull ?: return MergeFailure.Changed
        val look = ask { github.pull(number) }
        val now = look.value ?: return look.failure?.mergeFailure
        if (!state.value.canAct || !state.value.offers(method, saw)) return MergeFailure.Blocked
        accept(now)
        publish(failure = null, isMissed = state.value.isMissed)
        when {
            now.result.isMerged -> return null
            now.connection != saw.connection -> return MergeFailure.OtherConnection
            now.revision != saw || now.authority != seen.authority -> return MergeFailure.Changed
            !state.value.offers(method, saw) -> return MergeFailure.Blocked
        }
        val receipt = ask { github.merge(now, method) }
        val failure = receipt.failure
        writes++
        if (receipt.value?.authorityCurrent == false) {
            forget(PullRequestFailure.Missed)
            return null
        }
        // Whatever was sure before, GitHub just looked at it again.
        certain = null
        return when {
            failure == null -> {
                choice.remember(method)
                val merged =
                    now.result.copy(
                        state = ServerValue.Known(GithubPullState.Merged),
                        mergedAt = clock.millis(),
                    )
                accept(GithubReply(now.authority, merged))
                publish(failure = null, isMissed = false)
                null
            }

            failure.saysNo -> {
                // Another page or another phone can have merged it a moment before.
                if (lookAgain(number)?.isMerged == true) null else failure.mergeFailure
            }

            else -> {
                lookAfterwards(number)
            }
        }
    }

    /** The answer was lost, so the server may have merged it, or still be about to. It is never asked to do it twice. */
    private suspend fun lookAfterwards(number: Int): MergeFailure? {
        var last: GithubPull? = null
        for (pause in AFTERWARDS) {
            delay(pause)
            last = lookAgain(number)
            if (last?.isMerged == true) return null
        }
        // Only at the end is it sure that nothing comes any more.
        return if (last == null) MergeFailure.Unknown else MergeFailure.NotMerged
    }

    private suspend fun lookAgain(number: Int): GithubPull? {
        val now = ask { github.pull(number) }.value ?: return null
        accept(now)
        publish(failure = null, isMissed = state.value.isMissed)
        return now.result
    }

    private inline fun <T> ask(question: () -> T): Answer<T> =
        try {
            Answer(question())
        } catch (failure: CloudFailure) {
            Answer(failure = failure)
        }

    private companion object {
        const val OTHER_PULL_REQUEST = "github_pr_identity_changed"
        const val GONE = "not_found"
        const val EARLY_READS = 3

        val SUMMARY_CHECKS: Duration = 30.seconds

        val SOON: Duration = 5.seconds
        val CHECKS: Duration = 12.seconds
        val PARTIAL_CHECKS: Duration = 30.seconds
        val EVERYTHING: Duration = 60.seconds
        val RARELY: Duration = 5.minutes

        val AFTERWARDS: List<Duration> = listOf(Duration.ZERO, 3.seconds, 10.seconds, 20.seconds)
    }
}

private val GithubReply<GithubPull>.repositoryName: String?
    get() =
        runCatching { java.net.URI(result.url).path }.getOrNull()?.let {
            Regex("^/([^/]+/[^/]+)/pull/[0-9]+(?:/|$)").find(it)?.groupValues?.get(1)
        } ?: (authority["repository"] as? kotlinx.serialization.json.JsonPrimitive)?.content

private const val VIEW_ONLY = "workspace_read_only"

/** Twice as long each time, up to [longest]. */
private fun Duration.doubled(
    times: Int,
    longest: Duration,
): Duration = minOf(this * (1 shl (times - 1).coerceAtMost(8)), longest)

internal val CloudFailure.needsConnection: Boolean
    get() =
        code in
            setOf(
                "github_connection_required",
                "github_authorization_required",
                "github_authorization_expired",
                "github_reconnect_required",
                "github_app_access_required",
                "github_installation_required",
                "github_installation_suspended",
                "github_sso_required",
            )

private val CloudFailure.hasNoAccess: Boolean
    get() =
        code in setOf("github_cloud_access_denied", "github_cloud_write_denied", "github_repository_unavailable")

private val CloudFailure.shown: PullRequestFailure
    get() =
        when {
            needsConnection -> PullRequestFailure.NoConnection
            hasNoAccess -> PullRequestFailure.NoAccess
            else -> PullRequestFailure.Missed
        }

/** Nothing was merged. Too many requests are turned away before anything happens. */
private val CloudFailure.saysNo: Boolean get() = reason == CloudFailure.Reason.Refused || status == 429

private val CloudFailure.mergeFailure: MergeFailure
    get() =
        when {
            needsConnection -> MergeFailure.NoConnection
            hasNoAccess || code == VIEW_ONLY -> MergeFailure.NoPermission
            code == "github_pr_changed" -> MergeFailure.Changed
            code == "github_authorization_changed" -> MergeFailure.OtherConnection
            code == "github_merge_blocked" || code == "github_invalid_operation" -> MergeFailure.Blocked
            else -> MergeFailure.NotMerged
        }
