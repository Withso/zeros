package build.zeros.core.turns

import build.zeros.core.markdown.Block

/** One thing the agent did. It is a row in the sheet of its [Group]. */
public data class Step(
    val id: String,
    val kind: Kind,
    /** What [kind] is about: the name of a file, what was searched. Null if the agent didn't say. */
    val subject: String? = null,
    /** The whole name of the step in the agent's own words. It takes the place of [kind] and [subject]. */
    val title: String? = null,
    val state: State = State.Done,
    val startedAt: Long,
    val endedAt: Long? = null,
    val result: Result? = null,
    /** What the row unfolds. */
    val boxes: List<Box> = emptyList(),
) {
    /** Each one has its own sign and its own words. */
    public enum class Kind {
        /** "Thought about …" */
        Thought,
        Read,

        /** "Looked at a picture". */
        Picture,

        /** "Searched “…”", in the files. */
        Search,
        List,
        Edit,
        Write,
        Delete,
        Move,
        Command,

        /** "Searched the web for …" */
        WebSearch,

        /** "Read developer.apple.com". */
        WebPage,

        /** A tool of a connected service. Its name is in [title]. */
        Tool,

        /** "Used the skill …" */
        Skill,

        /** "Updated the task list". */
        Tasks,

        /** "Asked …", a question to the person. */
        Question,

        /** "Asked to run …", for permission. */
        Approval,
        MadeRoom,
        PullRequest,

        /** "Waited 30 seconds". [subject] is the number of seconds. */
        Wait,

        /** A message in between, when those are folded into the group. [subject] is its text on one line. */
        Said,

        /** Anything else, under the name the agent gave it. */
        Other,
    }

    public enum class State { Running, Done, Failed, Stopped }

    /** What stands at the right of the row. */
    public sealed interface Result {
        public data class Lines(
            val added: Int,
            val removed: Int,
        ) : Result

        public data class Progress(
            val done: Int,
            val of: Int,
        ) : Result

        public data class Number(
            val text: String,
        ) : Result

        public data class Reply(
            val how: How,
        ) : Result

        public enum class How { Answered, Skipped, Allowed, Denied }
    }
}

/** One part of what a step unfolds, with its own Copy. */
public sealed interface Box {
    public data class Command(
        val text: String,
    ) : Box

    /** What came back so far, colors and cursor movements taken out. */
    public data class Output(
        val text: String,
    ) : Box

    public data class Error(
        val text: String,
    ) : Box

    public data class Input(
        val text: String,
    ) : Box

    public data class Change(
        val path: String?,
        val lines: List<ChangedLine>,
        /** The preview above leaves out long lines and distant context. Open wide reads this patch. */
        val recorded: List<ChangedLine> = lines,
        val size: Step.Result.Lines = recorded.countChanges(),
        val isCut: Boolean = false,
    ) : Box

    /** Words, for example a thought or a message in between. */
    public data class Words(
        val text: String,
        val blocks: List<Block>,
    ) : Box

    public data class Tasks(
        val tasks: List<Task>,
    ) : Box

    public data class Answers(
        val answers: List<Answer>,
    ) : Box

    public data class Picture(
        val picture: Attachment,
    ) : Box
}

public data class ChangedLine(
    /** In the file as it is after the change, for a line that is gone in the file before it. Null if not known. */
    val number: Int?,
    val text: String,
    val kind: Kind = Kind.Same,
) {
    public enum class Kind {
        Same,
        Added,
        Removed,

        /** Lines between two places that are left out. */
        Gap,
    }
}

public data class Task(
    val text: String,
    val state: State,
) {
    public enum class State { Open, Running, Done }
}

public data class Answer(
    val question: String,
    val answer: String?,
)
