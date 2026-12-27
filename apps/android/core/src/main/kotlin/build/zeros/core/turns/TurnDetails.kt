package build.zeros.core.turns

/** Null for a turn that hasn't ended. [begunAt] is for a server that doesn't say when it began. */
internal fun Entry.Summary.details(begunAt: Long?): Details? {
    val finishedAt = endedAt ?: return null
    val begun = startedAt ?: begunAt ?: finishedAt
    return Details(
        finishedAt = finishedAt,
        workedFor = maxOf(0, finishedAt - begun),
        model = model?.takeIf { it.isNotBlank() }?.let(Names::model),
        effort = effort?.takeIf { it.isNotBlank() }?.let { Names.effort(it, agent) },
        read = usage?.read(agent),
        readFromMemory = usage?.cacheRead?.valid,
        written = usage?.output?.valid,
        cost = usage?.knownCost(agent),
        isCostEstimated = usage?.knownCost(agent) != null && (usage.costKind == ESTIMATED || agent.isAgent("claude")),
    )
}

/** Older records left what came from the cache out of the input, except those of Codex. */
private fun Entry.Usage.read(agent: String?): Long? {
    val read = input?.valid ?: return null
    if (accountingVersion == 1 || agent.isAgent("codex")) return read
    return read + (cacheRead?.valid ?: 0) + (cacheWrite?.valid ?: 0)
}

/** Older records counted wrong, and Codex names no price itself. */
private fun Entry.Usage.knownCost(agent: String?): Double? {
    val isKnown = accountingVersion == 1 && (!agent.isAgent("codex") || costKind == ESTIMATED)
    return cost?.takeIf { isKnown && it.isFinite() && it >= 0 }
}

private val Long.valid: Long? get() = takeIf { it >= 0 }

private const val ESTIMATED = "estimated"
