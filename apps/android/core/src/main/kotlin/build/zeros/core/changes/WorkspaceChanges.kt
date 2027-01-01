package build.zeros.core.changes

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Workspace
import build.zeros.core.chat.Transcript
import build.zeros.core.pulls.AgentJob
import build.zeros.core.pulls.JobOutcome
import build.zeros.core.pulls.MergeRecord
import build.zeros.core.pulls.pullRequestPlace
import build.zeros.core.rooms.SessionRights
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.CoroutineContext
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

public data class ChangesState(
    val comparison: Comparison,
    /** The ones that this person can choose now. */
    val comparisons: List<Comparison>,
    val wakefulness: Wakefulness,
    /** Null while nothing is known, which is never the same as none. */
    val files: ChangedFiles? = null,
    val isLoading: Boolean = false,
    /** Why the last read brought nothing new. [files] is then what was read before. */
    val failure: CloudFailure? = null,
    /** Whether a file of the list leads to its lines. */
    val opensFiles: Boolean = false,
    /** The one that is open. */
    val file: OpenFile? = null,
    val offersPullRequest: Boolean = false,
    val hasNewWork: Boolean = false,
    val showingNewWork: Boolean = false,
    /** Only the work since the merged head, if verified. Whole branch is a different comparison. */
    val newWorkFiles: ChangedFiles? = null,
    /** The job for the agent is being written, and no session has it yet. */
    val isAskingForPullRequest: Boolean = false,
    /** Why the last job was not written. */
    val refusal: PullRequestRefusal? = null,
    /** Published together with the list so copying its branch never reads a newer workspace. */
    val checkout: Checkout? = null,
    val pullRequestUrl: String? = null,
)

/** One changed file with its lines. */
public data class OpenFile(
    val file: ChangedFile,
    /** Its place in the list, from 1. Null once it is no longer in it. */
    val position: Int? = null,
    /** How many files the list has. */
    val count: Int = 0,
    /** The files above and below it. */
    val before: ChangedFile? = null,
    val next: ChangedFile? = null,
    /** Null while nothing is known. */
    val content: FileContent? = null,
    val failure: CloudFailure? = null,
    /** The original turn, even after the list behind it moves on. */
    val turn: TurnChanges? = null,
)

/**
 * What changed in one workspace, for the page that shows it. It reads only while that page is open. Everything here
 * runs on one thread, the one of [scope], so what a tap asks for is in the [state] a moment later.
 */
public class WorkspaceChanges(
    private val workspace: StateFlow<Workspace>,
    private val sleep: WorkspaceSleep,
    private val client: CloudClient,
    private val computer: WorkspaceComputer,
    /** An agent works in this workspace, so what it changes isn't finished. */
    private val isWorking: StateFlow<Boolean>,
    /** What the repository tells an agent that creates a pull request, if anything. */
    private val instructions: suspend (String) -> String?,
    private val scope: CoroutineScope,
    private val parsing: CoroutineContext = Dispatchers.Default,
) {
    private data class FileKey(
        val comparison: Comparison,
        val turnId: String?,
        val chatId: String?,
        val path: String,
        val mergedHead: String? = null,
    )

    private class ReadContent(
        val content: FileContent,
        val revision: Int,
    )

    /** A review can belong to another checkout. More and the transcript always open the primary one. */
    private var selected: String? = null
    private var repositoryOwner: String? = null
    private var subscribers = 0
    private var retired = false
    private val present: Boolean
        get() = !retired && selectedWorkspace(workspace.value) != null
    private val currentWorkspace: Workspace
        get() = selectedWorkspace(workspace.value) ?: workspace.value

    private fun selectedWorkspace(all: Workspace): Workspace? {
        val name = selected ?: return all
        val repos = all.repositories.orEmpty()
        if (repos.isEmpty()) return all.takeIf { name.equals(all.repository, true) }
        val one = repos.find { it.repository.equals(name, true) } ?: return null
        return all.copy(repository = one.repository, checkoutPath = one.checkoutPath, github = one.github)
    }

    private val git =
        WorkspaceGit(
            WorkspaceComputer { name, fields ->
                val owner = selectedWorkspace(workspace.value)
                if (owner == null || retired) throw CloudFailure(CloudFailure.Reason.Unreadable)
                computer.ask(name, fields.inRepository(owner.mainRepository))
            },
            workspace.value.id,
            parsing,
        )
    private val job = PullRequestJob(::currentWorkspace, git, client)

    private var isOpen = false
    private var turn: TurnChanges? = null
    private var followsLatest = true
    private var comparison = Comparison.WholeBranch

    private val lists = mutableMapOf<Comparison, ChangedFiles>()
    private val failures = mutableMapOf<Comparison, CloudFailure>()

    /** One read of everything on the screen, from its beginning to its end. */
    private var reading: Job? = null

    /** Something changed after [reading] began. */
    private var isStale = false

    /** Goes up whenever something may have changed. */
    private var revision = 0
    private var lastRefresh = 0

    /** The open file as the list named it last. */
    private var file: ChangedFile? = null

    /** The reader and its arrows stay on their original turn while the list behind them moves on. */
    private var fileTurn: TurnChanges? = null
    private val contents = LinkedHashMap<FileKey, ReadContent>()
    private var fileFailure: CloudFailure? = null
    private var readingFile: Job? = null

    /** What [readingFile] reads. */
    private var askedFile: FileKey? = null

    /** What the last read was about. */
    private var checkout = currentWorkspace.checkout
    private val baseBranch get() = checkout.baseBranch
    private var generation = 0L

    private suspend fun freshCheckout(): Checkout? {
        val owner = workspace.value
        return try {
            selectedWorkspace(client.workspace(owner.organizationId, owner.id))?.checkout
        } catch (_: CloudFailure) {
            null
        }
    }

    private fun stillShowing(expected: Checkout): Boolean =
        expected.branch.isNotBlank() && checkout == expected && sameCheckout()

    /** A checkout notification can arrive well before the home list has its updated report. */
    private suspend fun verified(
        expected: Checkout,
        began: Int,
    ): Boolean {
        if (began != revision || !stillShowing(expected)) return false
        val fresh = freshCheckout()
        return began == revision && stillShowing(expected) && fresh == expected
    }

    /** Copying the displayed name needs no connection. Only a known change overrides it. */
    private suspend fun canCopy(expected: Checkout): Boolean {
        if (!stillShowing(expected)) return false
        val fresh = withTimeoutOrNull(COPY_WAIT) { freshCheckout() }
        return stillShowing(expected) && (fresh == null || fresh == expected)
    }

    public suspend fun copyBranch(
        expected: Checkout,
        copy: (String) -> Unit,
    ): Unit =
        withContext(scope.coroutineContext.minusKey(Job)) {
            if (canCopy(expected)) {
                if (refusal == PullRequestRefusal.NotVerified) {
                    refusal = null
                    publish()
                }
                copy(expected.branch)
            } else {
                refusal = PullRequestRefusal.NotVerified
                publish()
            }
        }

    private fun sameCheckout(): Boolean = present && checkout == currentWorkspace.checkout

    private var wasAwake = false

    private data class AfterMerge(
        val repository: String,
        val branch: String,
        val number: Int,
        val head: String?,
    )

    private var records = emptyList<MergeRecord>()
    private var fromReview = false
    private var newWork: Pair<Comparison, ChangedFiles>? = null
    private var newWorkFailure: CloudFailure? = null
    private val showingNewWork get() = fromReview && comparison == Comparison.WholeBranch && hasNewWork
    private var hasNewWork = false
    private var afterMerge = currentMerge()
    private var hasChanges: Boolean? = null

    internal fun merged(items: List<MergeRecord>) {
        comparisonsByRepo.values.forEach { it.merged(items) }
        records = items
        surroundingsChanged()
    }

    private fun currentMerge(): AfterMerge? {
        val current = currentWorkspace.checkout
        val review = currentWorkspace.mainPullRequest ?: return null
        val number = review.number ?: return null
        val record = records.find { it.number == number && it.repository.equals(current.repository, ignoreCase = true) }
        if (review.state != "merged" && record == null) return null
        return AfterMerge(current.repository, current.branch, number, record?.headSha)
    }

    private var isAsking = false
    private var refusal: PullRequestRefusal? = null

    private val mutableState = MutableStateFlow(now())
    public val state: StateFlow<ChangesState> = mutableState.asStateFlow()

    private var mutableOutcome = MutableStateFlow<JobOutcome?>(null)
    private val comparisonsByRepo = mutableMapOf<String, WorkspaceChanges>()

    /** An offline session can still show a confirmed comparison without opening a new reader. */
    public fun cachedComparison(repository: String): ChangesState? =
        comparisonsByRepo[repository.lowercase()]?.state?.value

    /** Independent readers keep simultaneous repository comparisons from changing each other's checkout. */
    public fun forRepository(repository: String): WorkspaceChanges {
        val key = repository.lowercase()
        val registered = workspace.value.checkoutFor(repository) != null
        if (registered) comparisonsByRepo[key]?.let { return it }
        // A composition may still ask for a repository just removed from the workspace.
        val reader = WorkspaceChanges(workspace, sleep, client, computer, isWorking, instructions, scope, parsing)
        reader.selected = repository
        reader.repositoryOwner = repository
        reader.mutableOutcome = mutableOutcome
        if (registered) {
            reader.merged(records)
            comparisonsByRepo[key] = reader
        } else {
            reader.retire()
        }
        return reader
    }

    /**
     * What became of the last job for an agent, until a screen takes it with [forgetOutcome]. That can be another one
     * than the one with the button, because the phone was turned.
     */
    public val outcome: StateFlow<JobOutcome?> get() = mutableOutcome

    private val following =
        scope.launch {
            combine(workspace, sleep.state, isWorking) { _, _, _ -> }.collect { surroundingsChanged() }
        }

    private fun retire() {
        retired = true
        following.cancel()
        isOpen = false
        surroundingsChanged()
    }

    /**
     * The page opens, for the [turn] whose changes the person tapped if there is one. That turn is then what it shows
     * first, because its numbers are the ones that were tapped.
     */
    public fun open(
        turn: TurnChanges? = null,
        comparison: Comparison = if (turn == null) Comparison.WholeBranch else Comparison.ThisTurn,
        repository: String? = null,
        fromReview: Boolean = false,
    ): Unit =
        here {
            if (retired) return@here
            if (repositoryOwner != null) {
                subscribers++
                if (subscribers > 1) return@here
            }
            val wanted = repositoryOwner ?: repository
            if (selected != wanted) {
                selected = wanted
                isOpen = false
                surroundingsChanged()
            }
            this.fromReview = fromReview
            followsLatest = turn == null
            this.turn = turn
            isOpen = true
            refusal = null
            show(comparison.takeIf { it in comparisons } ?: comparisons.firstOrNull() ?: comparison)
        }

    /** An explicit turn tapped in the transcript always wins over the latest one. */
    public suspend fun latest(
        chatId: String,
        transcript: Transcript,
    ): Unit =
        withContext(scope.coroutineContext.minusKey(Job)) {
            if (!followsLatest) return@withContext
            val latest =
                withContext(parsing) {
                    transcript.latestOpening()?.let { turnChanges(chatId, it.id, it.payload) }
                }
            if (!followsLatest || turn == latest) return@withContext
            turn = latest
            if (comparison == Comparison.ThisTurn && fileTurn != null) {
                if (latest == null) {
                    comparison = Comparison.WholeBranch
                    read(restarts = true)
                }
                publish()
            } else if (comparison == Comparison.ThisTurn) {
                show(if (latest == null) Comparison.WholeBranch else Comparison.ThisTurn)
            } else {
                publish()
            }
        }

    /** The page is on screen again as it was left, because the phone was turned for example. */
    public fun reopen(repository: String? = null): Unit =
        here {
            if (repositoryOwner != null || retired || isOpen) return@here
            if (selected != repository) {
                selected = repository
                surroundingsChanged()
            }
            isOpen = true
            read(restarts = true)
            readFile()
        }

    /**
     * The page was left, and nothing is read any more. The [state] stays as it is, because the page is still seen while
     * it goes away, and opens with the same list the next time.
     */
    public fun close(): Unit =
        here {
            if (repositoryOwner != null && subscribers > 0 && --subscribers > 0) return@here
            isOpen = false
            reading?.cancel()
            readingFile?.cancel()
            contents.clear()
        }

    public fun compare(comparison: Comparison): Unit =
        here {
            if ((showingNewWork || comparison != this.comparison) && comparison in comparisons) {
                fromReview = false
                show(comparison)
            }
        }

    public fun openFile(file: ChangedFile): Unit =
        here {
            if (!hasGit) return@here
            if (this.file == null) {
                fileTurn = turn.takeIf { comparison == Comparison.ThisTurn }
                // A later observation can change the patch without changing the summary or its counts.
                if (fileTurn != null) contents.keys.removeAll { it.comparison == Comparison.ThisTurn }
            }
            this.file = file
            fileFailure = null
            readFile()
            publish()
        }

    /** Back to the list. */
    public fun closeFile(): Unit =
        here {
            file = null
            fileTurn = null
            readingFile?.cancel()
            publish()
        }

    /**
     * Reads what is on the screen again, and returns when it is there or could not be read. What changes after that is
     * read later, so files that change all the time don't hold it up.
     */
    public suspend fun refresh(): Unit =
        withContext(scope.coroutineContext.minusKey(Job)) {
            revision++
            lastRefresh = revision
            fileFailure = null
            read(restarts = true)
            awaitEnd { reading }
            awaitEnd { readingFile }
        }

    /** Waits for the end of a read. When another one takes its place before that, it waits for that one. */
    private suspend fun awaitEnd(read: () -> Job?) {
        do {
            val current = read() ?: return
            current.join()
        } while (current.isCancelled && read() !== current)
    }

    /** Files or branches of the workspace changed. Many changes in a row take one read after the other, not one each. */
    public fun changed(): Unit =
        here {
            comparisonsByRepo.values.forEach { it.changed() }
            revision++
            read(restarts = false)
        }

    /**
     * The link opened, and nobody told what changed before. A read that is going on asked nothing yet, because it waited
     * for the link: whatever was asked on the last one has failed.
     */
    internal fun connected(): Unit =
        here {
            comparisonsByRepo.values.forEach { it.connected() }
            revision++
            if (reading?.isActive != true) read(restarts = false)
        }

    /**
     * Writes what the agent is to do so that there is a pull request, and lets [give] send it to a session, which is
     * false if none took it. When there can be no job now, the state says why.
     */
    public suspend fun createPullRequest(
        expected: Checkout = checkout,
        give: suspend (AgentJob) -> Boolean,
    ): Unit =
        withContext(scope.coroutineContext.minusKey(Job)) {
            if (isAsking) return@withContext
            if (expected != checkout || expected.branch.isBlank() || !sameCheckout()) {
                refusal = PullRequestRefusal.NotVerified
                publish()
                return@withContext
            }
            if (!mutableState.value.offersPullRequest) return@withContext
            isAsking = true
            refusal = null
            publish()
            try {
                val began = generation
                val verifiedRevision = revision
                val repository = checkout.repository
                val result =
                    job.write({ instructions(repository) }) {
                        began == generation && verifiedRevision == revision && sameCheckout() && mayOffer(hasChanges)
                    }
                refusal = result.refusal
                val request = result.job ?: return@withContext
                // Verification can outlive the Changes page. Check again even when its file watcher has stopped.
                val merged = afterMerge
                val fresh =
                    try {
                        if (merged == null) git.hasChanges() else git.hasWorkAfter(merged.head, baseBranch)
                    } catch (_: CloudFailure) {
                        if (began == generation && sameCheckout()) refusal = PullRequestRefusal.NotVerified
                        return@withContext
                    }
                if (began != generation || !sameCheckout()) {
                    refusal = PullRequestRefusal.NotVerified
                    return@withContext
                }
                if (merged == null) hasChanges = fresh else hasNewWork = fresh
                if (!fresh || !mayOffer(hasChanges)) return@withContext
                if (!verified(expected, verifiedRevision) || began != generation || !mayOffer(hasChanges)) {
                    refusal = PullRequestRefusal.NotVerified
                    return@withContext
                }
                mutableOutcome.value = JobOutcome(give(request), createsPullRequest = true)
            } finally {
                isAsking = false
                publish()
            }
        }

    private var preparingFix = false

    /** The job may outlive the sheet. Verify the workspace again after loading repository instructions. */
    public suspend fun giveFix(
        expected: Checkout,
        viewerId: String,
        reviewNumber: Int,
        prepare: suspend () -> AgentJob?,
        send: suspend (AgentJob) -> Boolean,
    ) {
        if (preparingFix) return
        preparingFix = true
        try {
            val owner = workspace.value

            fun accepts(current: Workspace): Boolean {
                val report = current.pullRequestPlace(expected.repository)?.known
                if (report != null && (report.number != reviewNumber || report.state !in setOf("ready", "open"))) {
                    return false
                }
                if (report == null && owner.pullRequestPlace(expected.repository)?.known != null) return false
                return current.id == owner.id && current.organizationId == owner.organizationId &&
                    current.checkoutFor(expected.repository) == expected && !isWorking.value &&
                    SessionRights.of(current, viewerId).mayWrite
            }
            val request = if (accepts(owner)) prepare() else null
            val refreshed =
                if (request != null) {
                    try {
                        client.workspace(owner.organizationId, owner.id)
                    } catch (_: CloudFailure) {
                        null
                    }
                } else {
                    null
                }
            val given =
                request != null && refreshed != null && accepts(refreshed) &&
                    accepts(workspace.value) && send(request)
            mutableOutcome.value = JobOutcome(given, createsPullRequest = false)
        } finally {
            preparingFix = false
        }
    }

    /** A screen has shown it. */
    public fun forgetOutcome() {
        mutableOutcome.value = null
    }

    /** The person has read why there was no pull request. */
    public fun forgetRefusal(): Unit =
        here {
            refusal = null
            publish()
        }

    private fun here(work: () -> Unit) {
        scope.launch { work() }
    }

    private val isAwake: Boolean get() = sleep.state.value == Wakefulness.Awake

    /** Comparing files needs the computer of the workspace. What a turn changed is written in the session. */
    private val comparisons: List<Comparison>
        get() =
            listOfNotNull(
                Comparison.ThisTurn.takeIf { turn != null },
                Comparison.WholeBranch.takeIf { hasGit },
                Comparison.NotSaved.takeIf { hasGit },
            )

    private val hasGit: Boolean
        get() =
            present && sleep.state.value != Wakefulness.Closed && workspace.value.capabilities.git

    private fun show(comparison: Comparison) {
        this.comparison = comparison
        file = null
        fileTurn = null
        // It is read again now, so nobody knows yet that it fails.
        failures -= comparison
        publish()
        read(restarts = true)
    }

    private fun surroundingsChanged() {
        comparisonsByRepo.keys.toList().forEach { name ->
            if (workspace.value.checkoutFor(name) == null) comparisonsByRepo.remove(name)?.retire()
        }
        val same = sameCheckout() && hasGit
        val merge = if (present) currentMerge() else null
        val isSame = same && wasAwake == isAwake && merge == afterMerge
        // A visible cached list cannot authorize a new job after sleep or a checkout change.
        if (!isSame) {
            generation++
            hasNewWork = false
            newWorkFailure = null
            newWork = null
            hasChanges = null
        }
        afterMerge = merge
        val next = currentWorkspace.checkout
        wasAwake = isAwake
        if (!same) {
            // A new target changes the lines of the same file. Another checkout can have a different file there.
            if (fileTurn == null) {
                file =
                    if (hasGit && checkout.copy(baseBranch = next.baseBranch) == next) file?.withoutCounts() else null
            }
            fileFailure = null
            if (refusal != PullRequestRefusal.NotVerified) refusal = null
            lists.clear()
            failures.clear()
            contents.clear()
        }
        checkout = next
        if (comparison !in comparisons) comparisons.firstOrNull()?.let { comparison = it }
        publish()
        if (isSame) return
        revision++
        read(restarts = true)
    }

    private fun read(restarts: Boolean) {
        if (restarts) {
            reading?.cancel()
            readingFile?.cancel()
        }
        if (!isOpen || !isAwake || !hasGit) return
        if (reading?.isActive == true) {
            isStale = true
            return
        }
        val next =
            scope.launch {
                if (!restarts) delay(PAUSE)
                isStale = false
                readAll()
            }
        reading = next
        next.invokeOnCompletion { end ->
            if (reading !== next) return@invokeOnCompletion
            if (end == null && isStale) read(restarts = false)
            publish()
        }
        publish()
    }

    private suspend fun readAll() {
        val asked = comparison
        if (asked != Comparison.ThisTurn) {
            try {
                keep(
                    asked,
                    git.files(asked, baseBranch) { names ->
                        // An old list with numbers says more than a new one without.
                        if (asked !in lists) keep(asked, names)
                    },
                )
                failures -= asked
            } catch (failure: CloudFailure) {
                failures[asked] = failure
            }
        }
        val merged = afterMerge
        if (merged != null) {
            try {
                hasNewWork = git.hasWorkAfter(merged.head, baseBranch)
                // Never substitute the ordinary branch diff for work after a squash.
                newWork =
                    if (hasNewWork) {
                        merged.head?.let { git.newWorkFiles(it) }
                            ?: throw CloudFailure(CloudFailure.Reason.Unreadable)
                    } else {
                        null
                    }
                newWorkFailure = null
            } catch (failure: CloudFailure) {
                newWorkFailure = failure
            }
        } else if (asked != Comparison.WholeBranch && mayOffer(hasChanges = true)) {
            // Without an answer the button stays as it was.
            hasChanges =
                try {
                    git.hasChanges()
                } catch (_: CloudFailure) {
                    hasChanges
                }
        }
        if (showingNewWork) {
            file = file?.let { open -> newWork?.second?.files?.find { it.path == open.path } }
        }
        readFile()
        publish()
    }

    private fun keep(
        asked: Comparison,
        files: ChangedFiles,
    ) {
        lists[asked] = files
        if (asked == Comparison.WholeBranch) hasChanges = files.files.isNotEmpty()
        if (fileTurn == null && !showingNewWork) {
            file = file?.let { open -> files.files.find { it.path == open.path } ?: open.withoutCounts() }
        }
        publish()
    }

    private fun ChangedFile.withoutCounts() = copy(additions = null, deletions = null)

    private fun readFile() {
        val key = file?.let(::key)
        // It goes on to its end, else a file that changes all the time never gets there.
        if (key != null && key == askedFile && readingFile?.isActive == true) return
        readingFile?.cancel()
        val file = file ?: return
        if (key == null || file.tooLarge) return
        val known = contents[key]
        // Ordinary checkout changes do not invalidate a historical patch while it is open.
        val since = if (key.comparison == Comparison.ThisTurn) lastRefresh else revision
        val isNew = known != null && known.revision >= since
        if (!isAwake || isNew) return
        askedFile = key
        val began = revision
        val next =
            scope.launch {
                try {
                    val content = git.content(file, key.comparison, key.mergedHead ?: baseBranch, fileTurn)
                    contents -= key
                    contents[key] = ReadContent(content, began)
                    if (contents.size > MAX_CONTENTS) contents -= contents.keys.first()
                    fileFailure = null
                } catch (failure: CloudFailure) {
                    fileFailure = failure
                }
                publish()
            }
        readingFile = next
        next.invokeOnCompletion { end ->
            // The list is read again as well while something is new, and leads to the file by itself.
            val isLast = end == null && readingFile === next && reading?.isActive != true
            if (isLast && began != revision) readFile()
        }
    }

    private fun key(file: ChangedFile): FileKey {
        val pinned = fileTurn
        return if (showingNewWork) {
            FileKey(newWork?.first ?: comparison, null, null, file.path, afterMerge?.head)
        } else if (pinned == null) {
            FileKey(comparison, null, null, file.path)
        } else {
            FileKey(Comparison.ThisTurn, pinned.turnId, pinned.chatId, file.path)
        }
    }

    private fun mayOffer(hasChanges: Boolean?): Boolean =
        offersPullRequest(
            canExecute = hasGit,
            isAwake = isAwake,
            isWorking = isWorking.value,
            canUsePullRequests = workspace.value.capabilities.githubPullRequests == 1,
            number =
                currentWorkspace.mainPullRequest
                    ?.number
                    .takeUnless { afterMerge != null && hasNewWork },
            hasChanges = if (afterMerge != null) hasNewWork else hasChanges,
        )

    private fun publish() {
        mutableState.value = now()
    }

    private fun now(): ChangesState {
        val files =
            when {
                showingNewWork -> newWork?.second
                comparison == Comparison.ThisTurn -> turn?.files
                else -> lists[comparison]
            }
        return ChangesState(
            comparison = comparison,
            comparisons = comparisons,
            wakefulness = sleep.state.value,
            files = files,
            isLoading = comparison != Comparison.ThisTurn && reading?.isActive == true,
            failure = if (showingNewWork) newWorkFailure else failures[comparison],
            opensFiles = hasGit,
            file = file?.let { open(it, (fileTurn?.files ?: files)?.files.orEmpty()) },
            offersPullRequest = mayOffer(hasChanges),
            hasNewWork = afterMerge != null && hasNewWork,
            newWorkFiles = newWork?.second.takeIf { hasNewWork },
            showingNewWork = showingNewWork,
            isAskingForPullRequest = isAsking,
            refusal = refusal,
            checkout = checkout.takeIf { present },
            pullRequestUrl = currentWorkspace.mainPullRequest?.url.takeIf { present },
        )
    }

    private fun open(
        file: ChangedFile,
        files: List<ChangedFile>,
    ): OpenFile {
        val index = files.indexOfFirst { it.path == file.path }
        return OpenFile(
            file = file,
            position = (index + 1).takeIf { it > 0 },
            count = files.size,
            before = files.getOrNull(index - 1),
            next = files.getOrNull(index + 1).takeIf { index >= 0 },
            content = if (file.tooLarge) FileContent.TooLarge(null) else contents[key(file)]?.content,
            failure = fileFailure,
            turn = fileTurn,
        )
    }

    private companion object {
        /** An agent that writes many files causes one change after the other. */
        val PAUSE: Duration = 500.milliseconds
        val COPY_WAIT: Duration = 1.seconds
        const val MAX_CONTENTS = 8
    }
}
