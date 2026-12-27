package build.zeros.core.turns

import build.zeros.core.turns.Turning.Change
import build.zeros.core.turns.Turning.Mode

/** What a call changed for the whole chat. Null if that is worth no line. */
internal fun Entry.Call.change(): Change? =
    when (kind) {
        HARNESS_SWITCH -> switched()
        "model_switch" -> input.words("toModel")?.takeIf { input["scope"].string == "session" }?.let(::toModel)
        PLAN -> Change.PlanApproved(mode = null).takeIf { isApprovedPlan }
        else -> null
    }

internal fun Entry.Switch.change(): Change? =
    to.mode?.takeIf { !isByPerson && from != to && axis != "tier" }?.let { Change.ToMode(it) }

private fun Entry.Call.switched(): Change? {
    val agent = input.words("toAgentId")
    val model = input.words("toModel")
    return when {
        input["harnessChanged"].flag == true && agent != null -> Change.ToAgent(Names.agent(agent))

        // Not what the person chose, but what the agent runs with.
        "toModeId" in input -> input["toModeId"].string?.mode?.let { Change.ToMode(it) }

        model != null -> toModel(model)

        else -> null
    }
}

private fun toModel(id: String) = Change.ToModel(Names.model(id))

private val Entry.Call.isApprovedPlan: Boolean
    get() =
        status == Entry.Call.Status.Completed &&
            input.words("plan") != null &&
            rawOutput.fields?.get("zerosInputDismissal") == null

/** The ids of all agents. The other modes are between these two, and no line names them. */
private val String.mode: Mode?
    get() =
        when (this) {
            "plan", "read-only" -> Mode.Plan
            "bypass", "bypassPermissions", "danger", "full-access", "agent" -> Mode.FullAccess
            else -> null
        }

internal const val HARNESS_SWITCH = "harness_switch"

/** Adjacent runs can reveal a switch made on another device. A different effort or context size is the same model. */
internal fun Entry.Summary.changeFrom(before: Entry.Summary?): Change? {
    if (before == null || (agent == before.agent && model == before.model)) return null
    val was = before.agent?.takeIf { it.isNotBlank() }?.let(Names::agent)
    val now = agent?.takeIf { it.isNotBlank() }?.let(Names::agent)
    if (now != null && was != null && now != was) return Change.ToAgent(now)
    val oldModel = before.model?.knownModel ?: return null
    val newModel = model?.knownModel ?: return null
    return Change.ToModel(newModel).takeIf { newModel != oldModel }
}

private val String.knownModel: String? get() = takeUnless { it.isBlank() || it == "default" }?.let(Names::model)
