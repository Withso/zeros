package build.zeros.core.turns

import build.zeros.core.turns.Entry.Call.Status
import build.zeros.core.turns.Step.Kind
import build.zeros.core.turns.Step.State
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** Says for each kind of call what the agent did. The input differs from agent to agent, so every name is tried. */
internal class CallReader(
    private val call: Entry.Call,
    isTurnRunning: Boolean,
) {
    private val input = call.input
    private val output by lazy { call.output() }
    private val state =
        when (call.status) {
            Status.Running -> if (isTurnRunning && !call.hasNoEnd) State.Running else State.Stopped
            Status.Completed -> State.Done
            Status.Failed -> stateOfFailed()
        }
    private val isRunning = state == State.Running
    private val title = call.title.oneLine()

    fun step(): Step {
        call.tasks()?.let { return step(Kind.Tasks).withTasks(it) }
        return when (call.kind) {
            "execute" -> command()
            "read" -> read()
            "edit" -> edit()
            "delete" -> step(Kind.Delete, call.path()?.fileName(), boxes = answer())
            "move" -> step(Kind.Move, moved()?.fileName(), boxes = answer())
            "search" -> search()
            "list" -> list()
            "web_search" -> webSearch()
            "fetch" -> webPage(input.words("url", "URL") ?: named("Fetching "))
            "mcp" -> if (title in OWN_PULL_REQUEST && call.rawInput == null) pullRequest() else tool()
            "skill" -> step(Kind.Skill, input.skill()?.removePrefix("/")?.oneLine(), boxes = answer())
            "task_create", "task_update" -> step(Kind.Tasks)
            "question" -> question()
            "compaction" -> madeRoom()
            "background_task" -> inBackground()
            PLAN -> plan()
            "tool_search" -> step(Kind.Other, title = "Looked for tools", boxes = answer())
            "budget_stop" -> step(Kind.Other, title = "Stopped at the spending limit")
            else -> other()
        }
    }

    private fun stateOfFailed(): State =
        when {
            output.ending in STOPPED -> State.Stopped
            output.exitCode == CHECKS_STILL_RUN && call.isLookAtChecks() -> State.Done
            else -> State.Failed
        }

    private fun step(
        kind: Kind,
        subject: String? = null,
        title: String? = null,
        state: State = this.state,
        result: Step.Result? = null,
        boxes: List<Box> = emptyList(),
    ) = Step(
        id = call.id,
        kind = kind,
        subject = subject?.takeIf { it.isNotBlank() },
        title = title?.takeIf { it.isNotBlank() },
        state = state,
        startedAt = call.at,
        endedAt = if (call.status == Status.Running) null else call.endedAt(),
        result = result,
        boxes = boxes,
    )

    private fun command(): Step {
        val command = input.command() ?: named("Running ")
        val subject = command?.lineSequence()?.firstOrNull { it.isNotBlank() }?.oneLine()
        val boxes = listOfNotNull(command?.let(Box::Command))
        if (call.permission == Step.Result.How.Allowed) {
            return step(Kind.Approval, subject, boxes = boxes + answer())
        }
        if (call.permission == Step.Result.How.Denied || wasDenied()) {
            return step(Kind.Approval, subject, null, State.Done, Step.Result.Reply(Step.Result.How.Denied), boxes)
        }
        val told = input.words("description")
        val seconds = input.plainCommand()?.let(::secondsOfSleep)
        val pullRequest = command?.takeIf { OPENS_PULL_REQUEST.containsMatchIn(it) }?.let { pullRequestNumber() }
        return when {
            pullRequest != null -> {
                step(Kind.PullRequest, result = Step.Result.Number("#$pullRequest"), boxes = boxes + answer())
            }

            told != null -> {
                step(Kind.Command, subject, inTense(told.asTitle(), isRunning), boxes = boxes + answer())
            }

            seconds != null -> {
                step(Kind.Wait, seconds.toString(), boxes = boxes + answer())
            }

            else -> {
                step(Kind.Command, subject, boxes = boxes + answer())
            }
        }
    }

    /** `gh pr create` prints the address of the new pull request. */
    private fun pullRequestNumber(): String? =
        if (state == State.Done) {
            PULL_REQUEST
                .findAll(output.text)
                .lastOrNull()
                ?.groupValues
                ?.get(1)
        } else {
            null
        }

    /** Older agents report a refusal directly. Command output can contain the same words. */
    private fun wasDenied(): Boolean =
        call.status == Status.Failed && (output.ending == "declined" || call.rawOutput.string in DENIALS)

    private fun read(): Step {
        val path = call.path() ?: named("Reading ", "Read ")?.takeIf { title != "Read image" }
        val pictures = call.pictures()
        val command = listOfNotNull(input.command()?.let(Box::Command))
        if (pictures.isEmpty() && !path.isPicture() && title != "Read image") {
            return step(Kind.Read, path?.fileName(), boxes = command + answer(::fileText))
        }
        val picture = Attachment(path?.fileName().orEmpty(), path.pictureType(), Attachment.Kind.Image, path = path)
        val seen =
            pictures
                .map { it.copy(name = picture.name, path = path) }
                .ifEmpty { listOfNotNull(picture.takeIf { path != null }) }
        return step(Kind.Picture, boxes = if (state == State.Failed) answer() else seen.map(Box::Picture))
    }

    private fun edit(): Step {
        val changes = call.fileChanges()
        val first = changes.first()
        val name = (first.path ?: named("Editing ", "Edit ", "Writing "))?.fileName()
        val boxes = if (state == State.Failed) answer() else changes.mapNotNull { it.box }
        if (changes.size == 1) return step(first.kind, name, null, state, first.size.takeIf { isDone() }, boxes)
        val sizes = changes.mapNotNull { it.size }
        return step(
            kind = Kind.Edit,
            title = inTense("Edit ${changes.size} files", isRunning),
            result = Step.Result.Lines(sizes.sumOf { it.added }, sizes.sumOf { it.removed }).takeIf { isDone() },
            boxes = boxes,
        )
    }

    private fun isDone() = state == State.Done

    private fun moved(): String? = input.words("destination", "to", "new_path", "newPath", "target") ?: call.path()

    private fun search(): Step {
        val pattern = input.words(*PATTERNS) ?: named("Grep ", "Glob ", "Searching for ", "Search ")
        val command = listOfNotNull(input.command()?.let(Box::Command))
        // The usual search programs end with 1 if they found nothing.
        val foundNothing = state == State.Failed && output.exitCode == 1 && output.text.isBlank()
        return if (foundNothing) {
            step(Kind.Search, pattern?.oneLine(), state = State.Done, boxes = command)
        } else {
            step(Kind.Search, pattern?.oneLine(), boxes = command + answer())
        }
    }

    private fun list(): Step {
        val path = input.words("path", "dir", "directory") ?: named("List ")
        val root = input.words("cwd")?.trimEnd('/')
        val place = if (path == null || path.length == 1) path else path.trimEnd('/').removePrefix("./")
        return step(
            kind = Kind.List,
            subject = place?.takeIf { it != "." && it != root }?.removePrefix("$root/")?.oneLine(),
            boxes = listOfNotNull(input.command()?.let(Box::Command)) + answer(),
        )
    }

    private fun webSearch(): Step {
        val action = input["action"].fields
        val page = action?.words("url")
        if (page != null) return webPage(page)
        val first = action?.get("queries").elements?.firstNotNullOfOrNull { it.string }
        val query = input.words("query", "q") ?: action?.words("query") ?: first ?: named("Searching ")
        return step(Kind.WebSearch, query?.oneLine(), boxes = answer())
    }

    private fun webPage(address: String?): Step {
        val host =
            address
                ?.let { HOST.find(it.trim()) }
                ?.groupValues
                ?.get(1)
                ?.removePrefix("www.")
        return step(
            kind = Kind.WebPage,
            subject = (host ?: address)?.oneLine(),
            boxes = listOfNotNull(address?.let(Box::Input)) + answer(),
        )
    }

    private fun tool(): Step {
        val service = call.serviceTool()
        val name = title.removePrefix("MCP ")
        if (service == null) {
            return step(
                Kind.Tool,
                title = inTense("Use $name", isRunning).takeIf { name.isNotEmpty() },
                boxes = asked(),
            )
        }
        val given = service.input.fields ?: JsonObject(emptyMap())
        val presenting = service.presenting
        return when {
            presenting != null -> {
                // What it was given and what it gave back is the whole chart, and no person reads that.
                val reason = if (state == State.Failed) answer() else emptyList()
                step(Kind.Tool, title = inTense(presenting, isRunning), boxes = reason)
            }

            service.isOwn && service.tool == "RunLocalCommand" -> {
                localCommand(given)
            }

            service.isOwn && service.tool == "NotifyUser" -> {
                step(Kind.Tool, title = inTense("Send you a message", isRunning), boxes = asked(service.input))
            }

            else -> {
                val app = input["appContext"].fields
                val own = given.words("title").takeIf { service.server in RUNS_CODE } ?: name.takeIf { ' ' in it }
                val said = own?.let { inTense(it.asTitle(), isRunning) }
                step(
                    kind = Kind.Tool,
                    title = said ?: service.said(app?.words("appName"), app?.words("actionName"), isRunning).oneLine(),
                    boxes = asked(service.input),
                )
            }
        }
    }

    /** A command on the computer of the person, from an agent that works in the cloud. */
    private fun localCommand(given: JsonObject): Step {
        val command = given.command()
        return step(
            kind = Kind.Command,
            subject = command?.oneLine(),
            title = given.words("description")?.let { inTense(it.asTitle(), isRunning) },
            boxes = listOfNotNull(command?.let(Box::Command)) + answer(),
        )
    }

    private fun pullRequest(): Step {
        val (how, number) = PULL_REQUEST_READY.find(output.text)?.destructured?.toList() ?: listOf(null, null)
        val title =
            when {
                how?.startsWith("Pushed") == true -> "Updated the pull request"

                // Nobody knows if there is one now.
                how == null && state != State.Running -> "Asked for a pull request"

                else -> null
            }
        return step(
            kind = Kind.PullRequest,
            title = title,
            result = number?.let { Step.Result.Number("#$it") },
            boxes = answer(),
        )
    }

    /** An agent's program calls a question that got an answer a failed call, so only the answer counts. */
    private fun question(): Step {
        val reply =
            call.rawOutput.fields
                ?.get("zerosQuestion")
                .fields
        val asked =
            input["questions"]
                .elements
                .orEmpty()
                .mapNotNull { it.string ?: it.fields?.words("question", "prompt", "title", "message") }
                .ifEmpty { listOfNotNull(input.words("question", "prompt", "message")) }
        val answers =
            reply
                ?.get("answers")
                .elements
                .orEmpty()
                .mapNotNull { it.fields?.toAnswer() }
        val how =
            when (reply?.get("outcome").string) {
                "answered" -> Step.Result.How.Answered
                "declined", "skipped" -> Step.Result.How.Skipped
                else -> null
            }
        val shown = answers.ifEmpty { asked.mapIndexed { index, it -> Answer(it, reply.summary(index, asked.size)) } }
        return step(
            kind = Kind.Question,
            subject = (asked.firstOrNull() ?: answers.firstOrNull()?.question)?.asIndirect(),
            state = if (how != null || state == State.Failed) State.Done else state,
            result = how?.let(Step.Result::Reply),
            boxes = if (shown.isEmpty()) emptyList() else listOf(Box.Answers(shown)),
        )
    }

    private fun JsonObject.toAnswer(): Answer? {
        val question = words("prompt") ?: return null
        return Answer(question, words("value")?.takeIf { it != "(no answer)" })
    }

    /** Older rows only have all answers in one line. With one question it is clear whose answer that is. */
    private fun JsonObject?.summary(
        index: Int,
        count: Int,
    ): String? = this?.words("summary")?.takeIf { index == 0 && count == 1 }

    private fun madeRoom(): Step {
        val reason = call.rawOutput.fields?.words("error")
        return step(Kind.MadeRoom, boxes = listOfNotNull(reason?.let(Box::Error)))
    }

    private fun inBackground(): Step {
        val command = input.command()
        val name = input.words("name", "description", "prompt")
        val result = call.rawOutput.fields
        val told = listOfNotNull(result?.words("error"), result?.words("summary")).distinct().joinToString("\n")
        return step(
            kind = if (command == null) Kind.Other else Kind.Command,
            subject = if (command == null) null else command.oneLine(),
            title = name?.let { inTense(it.asTitle(), isRunning) } ?: title.takeIf { command == null },
            boxes = listOfNotNull(command?.let(Box::Command)) + answer { told },
        )
    }

    private fun plan(): Step {
        val plan = input.words("plan")
        return step(
            kind = Kind.Other,
            title = if (plan == null) spokenTitle(title) else inTense("Make a plan", isRunning),
            state = if (plan != null && state == State.Failed) State.Done else state,
            boxes = if (plan == null) answer() else listOf(wordsOf(plan)),
        )
    }

    private fun other(): Step {
        val seconds = input["durationMs"].whole?.takeIf { input["type"].string == "sleep" }?.div(1000)
        return when {
            seconds != null -> {
                step(Kind.Wait, seconds.toString(), boxes = answer())
            }

            input["tool"].string == "wait" && input["receiverThreadIds"].elements != null -> {
                step(Kind.Wait, title = inTense("Wait for helpers", isRunning))
            }

            input.words("plan") != null -> {
                plan()
            }

            else -> {
                val told = if (title == "Monitor") input.words("description")?.asTitle() else null
                step(Kind.Other, title = told ?: spokenTitle(title), boxes = asked(input["arguments"] ?: call.rawInput))
            }
        }
    }

    /** The name of a tool as words: `TaskStop` is "Stopped a task". */
    private fun spokenTitle(name: String): String {
        val known = KNOWN_TOOLS[name]
        // A name with spaces was made for people.
        val words = name.takeIf { ' ' in it } ?: spoken(name.substringAfterLast('/'))
        return inTense(known ?: words.replaceFirstChar(Char::uppercaseChar), isRunning)
    }

    /** What a tool was asked and what it answered. */
    private fun asked(given: JsonElement? = call.rawInput): List<Box> {
        val asked = readableJson(given)?.let { Box.Input(it) }
        val pictures = call.pictures().map(Box::Picture)
        val answer = answer { output.text.ifBlank { readableJson(call.rawOutput).orEmpty() } }
        return listOfNotNull(asked) + pictures + answer
    }

    /** What came back: the reason if it failed, and nothing if there are no words. */
    private fun answer(text: () -> String = { output.text }): List<Box> {
        if (state != State.Failed) {
            return listOf(terminalText(text())).filter { it.isNotBlank() }.map(Box::Output)
        }
        val reason = terminalText(text().ifBlank { output.text })
        val parts = listOf(reason, howItEnded()).filter { it.isNotBlank() }
        return if (parts.isEmpty()) emptyList() else listOf(Box.Error(parts.joinToString("\n\n")))
    }

    /** "exit 1 after 9s". Empty if the program didn't say how it ended. */
    private fun howItEnded(): String {
        val code = output.exitCode ?: return ""
        val time = durationWords(output.duration ?: (call.endedAt() - call.at))
        return if (time == null) "exit $code" else "exit $code after $time"
    }

    /** The words of a file, without what the agent's program writes around them. */
    private fun fileText(): String {
        val text = output.text
        val lines = text.split('\n')
        val numbered = lines.map { NUMBERED.matchEntire(it)?.groupValues?.get(1) }
        if (numbered.first() == null) return text
        // Notes for the agent stand below the file.
        val end = lines.indexOfFirst { it.startsWith("<system-reminder>") }.takeIf { it > 0 } ?: lines.size
        val isNumbered = numbered.take(end).count { it != null } * 10 >= end * 6
        if (!isNumbered) return text
        return (0 until end).joinToString("\n") { numbered[it] ?: lines[it] }
    }

    /** What the title says behind one of [starts], for a call without an input. */
    private fun named(vararg starts: String): String? {
        if (isPlaceholder(title)) return null
        return starts.firstOrNull { title.startsWith(it) }?.let { title.removePrefix(it) }
    }
}

private fun Entry.Call.endedAt(): Long = maxOf(at, settledAt ?: updatedAt)

/** `gh pr checks` ends with 8 while the checks still run. That is an answer and no failure. */
private fun Entry.Call.isLookAtChecks(): Boolean {
    val words = input.plainCommand().orEmpty()
    return kind == "execute" &&
        words.size >= 3 &&
        words[0].fileName() == "gh" &&
        words[1] == "pr" &&
        words[2] == "checks"
}

private fun secondsOfSleep(words: List<String>): Long? {
    if (words.size != 2 || words[0].fileName() != "sleep") return null
    val (number, unit) = SLEEP.matchEntire(words[1])?.destructured ?: return null
    val seconds = number.toDoubleOrNull() ?: return null
    return (seconds * (SECONDS[unit] ?: 1)).toLong()
}

private fun String?.isPicture(): Boolean = this != null && extension() in PICTURE_TYPES

private fun String?.pictureType(): String = PICTURE_TYPES[this?.extension()] ?: "image/*"

private fun String.extension(): String = fileName().substringAfterLast('.', "").lowercase()

private val STOPPED = setOf("cancelled", "interrupted", "stopped")

/** Servers whose one tool runs code. The agent says in a title what the code is for. */
private val RUNS_CODE = setOf("node_repl", "cua_repl", "computer-use")

private val DENIALS =
    setOf("User denied this tool call.", "User denied this browser action.", "User denied this workflow.")

private val KNOWN_TOOLS =
    mapOf(
        "Monitor" to "Watch what a task prints",
        "TaskOutput" to "Read what a task printed",
        "BashOutput" to "Read what a task printed",
        "TaskStop" to "Stop a task",
        "KillShell" to "Stop a task",
        "KillBash" to "Stop a task",
        "TaskList" to "Read the task list",
        "TaskGet" to "Read a task",
        "SendMessage" to "Send a message to a helper",
        "Generating image" to "Make a picture",
    )

private val PICTURE_TYPES =
    mapOf(
        "png" to "image/png",
        "jpg" to "image/jpeg",
        "jpeg" to "image/jpeg",
        "gif" to "image/gif",
        "webp" to "image/webp",
        "heic" to "image/heic",
        "bmp" to "image/bmp",
    )

private val OPENS_PULL_REQUEST = Regex("(?:^|[;&|\\n(][ \\t]*)gh\\s+pr\\s+create\\b")
private val PULL_REQUEST = Regex("(?m)^https://github\\.com/[\\w.-]+/[\\w.-]+/pull/(\\d{1,9})\\s*$")

/** The tool that Zeros gives to an agent on another computer. A person's own tool with such a name has an input. */
private val OWN_PULL_REQUEST =
    setOf(
        "mcp__zeros__open_pull_request",
        "zeros:open_pull_request",
        "MCP open_pull_request",
        "zeros_open_pull_request",
    )

private val PULL_REQUEST_READY =
    Regex(
        "(?m)^(Opened pull request|Pushed\\. This branch already has pull request) #(\\d{1,9})" +
            "(?:, which now has these commits)?: https://github\\.com/",
    )

private val HOST = Regex("^(?:[a-zA-Z][a-zA-Z0-9+.-]*://)(?:[^/?#@]*@)?([^/?#:]+)")
private val SLEEP = Regex("(\\d{1,6}(?:\\.\\d{1,3})?)([smh]?)")
private val SECONDS = mapOf("m" to 60, "h" to 3600)
private val NUMBERED = Regex("\\s*\\d+[→\\t]([^\\n]*)")
private const val CHECKS_STILL_RUN = 8
