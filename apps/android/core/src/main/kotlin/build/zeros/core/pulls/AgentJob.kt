package build.zeros.core.pulls

/** A message that a button writes for the person, such as the one behind "Create PR". */
public data class AgentJob(
    /** What the agent reads. */
    val text: String,
    /** What stands in the chat instead, where that is shorter. */
    val shown: String? = null,
    /** The name the server knows this button by, where it has one. */
    val action: String? = null,
)

/** What became of a job. */
public data class JobOutcome(
    /** False if no session took it, so nobody works on it. */
    val isGiven: Boolean,
    /** The one of "Create PR", so the page with that button is done with. */
    val createsPullRequest: Boolean,
)
