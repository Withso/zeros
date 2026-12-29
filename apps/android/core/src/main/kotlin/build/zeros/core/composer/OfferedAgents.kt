package build.zeros.core.composer

import build.zeros.core.CloudFailure
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** The agents of one workspace, read when its chat or their menu opens. Everything here runs on one thread. */
public class OfferedAgents(
    private val workspaceId: String,
    private val scope: CoroutineScope,
    private val read: suspend () -> AgentOptions,
) {
    public data class State(
        /** The last ones read. They stay when a later try fails. */
        val options: AgentOptions? = null,
        val isLoading: Boolean = false,
        /** Only the list is missing: a chat keeps its model and can still send. */
        val hasFailed: Boolean = false,
    ) {
        /** False while the phone doesn't know yet. */
        public val hasNone: Boolean get() = options?.offered?.isEmpty() == true
    }

    private val mutableState = MutableStateFlow(State())
    public val state: StateFlow<State> = mutableState.asStateFlow()

    /** Also "Try again". */
    public fun load() {
        if (state.value.isLoading) return
        mutableState.update { it.copy(isLoading = true, hasFailed = false) }
        scope.launch {
            val answer =
                try {
                    read().takeIf { it.workspaceId.equals(workspaceId, ignoreCase = true) }
                } catch (_: CloudFailure) {
                    null
                }
            mutableState.update {
                // Choices survive a failed refresh. A private reading needs its own confirmation.
                val previous = it.options
                val options =
                    answer ?: previous?.copy(agents = previous.agents.map { agent -> agent.copy(usage = null) })
                State(options, hasFailed = answer == null)
            }
        }
    }
}
