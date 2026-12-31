package build.zeros.composer.over

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.composer.AgentLook
import build.zeros.composer.AgentPage
import build.zeros.composer.ComposerActions
import build.zeros.composer.ComposerState
import build.zeros.composer.FirstMessage
import build.zeros.composer.Over
import build.zeros.composer.R
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.AgentNames
import build.zeros.core.composer.AgentOptions
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosMenu
import build.zeros.design.ZerosMenuBack
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLine
import build.zeros.design.ZerosMenuRole
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosType

@Composable
internal fun AgentMenu(
    look: AgentLook,
    state: ComposerState,
    actions: ComposerActions,
) {
    val menu = state.over as? Over.Agent
    val page = menu?.page
    val isOpen = page != null
    LaunchedEffect(isOpen) { if (isOpen) actions.loadAgents() }
    val names =
        mapOf(
            AgentPage.Models to stringResource(R.string.composer_model),
            AgentPage.Agents to stringResource(R.string.composer_agent),
            AgentPage.Efforts to stringResource(R.string.composer_effort),
            AgentPage.Mode to stringResource(R.string.composer_mode),
        )
    val back = stringResource(R.string.composer_back)
    val onPage: (AgentPage?) -> Unit = { state.over = it?.let { next -> menu?.copy(page = next) } }

    fun choose(choice: AgentChoice) {
        state.over = null
        actions.choose(choice)
    }
    ZerosMenu(
        page = page,
        name = { names.getValue(it) },
        onPage = onPage,
        parent = { if (it == AgentPage.Models) null else AgentPage.Models },
        anchor = (actions as? FirstMessage)?.anchor ?: state.agentMenu,
    ) { shown ->
        if (shown != AgentPage.Models) ZerosMenuBack(names.getValue(shown), back) { onPage(AgentPage.Models) }
        when (shown) {
            AgentPage.Models -> {
                ModelPage(look, onPage, { choice ->
                    if (menu != null && state.over === menu) {
                        choose(choice)
                        if (choice.model != look.choice?.model) menu.onModel?.invoke(choice)
                    }
                }, actions)
            }

            AgentPage.Agents -> {
                AgentsPage(look, ::choose, actions)
            }

            AgentPage.Efforts -> {
                EffortPage(look, ::choose)
            }

            AgentPage.Mode -> {
                ModeRows(look, state, actions)
            }
        }
    }
}

@Composable
private fun ModelPage(
    look: AgentLook,
    onPage: (AgentPage?) -> Unit,
    onChoose: (AgentChoice) -> Unit,
    actions: ComposerActions,
) {
    val options = look.offered.options
    val choice = look.choice
    val agent = choice?.let { options?.agent(it) }
    ZerosMenuItem(
        choice?.let { AgentNames.agent(it.agent, agent?.name ?: it.agent) }
            ?: stringResource(R.string.composer_no_agent),
        { onPage(AgentPage.Agents) },
        icon = R.drawable.ic_composer_agent,
        role = ZerosMenuRole.Opens,
    )
    ZerosMenuLine()
    val models = agent?.models.orEmpty()
    if (models.isEmpty() && look.offered.hasFailed) {
        NotLoaded(actions)
    } else if (models.isEmpty() && choice != null) {
        // The list is on its way. Until then the menu has the one that the chat runs with.
        ZerosMenuItem(AgentNames.model(choice.model), {}, role = ZerosMenuRole.Choice(true))
    }
    for (model in models) {
        ZerosMenuItem(
            AgentNames.model(model.label, agent?.name.orEmpty()),
            { options?.choice(choice?.copy(model = model.id), choice?.agent)?.let(onChoose) },
            role = ZerosMenuRole.Choice(model.id == choice?.model),
        )
    }
    val effort = choice?.effort
    if (choice != null && (look.showsMode || effort != null || look.isFast != null)) ZerosMenuLine()
    if (effort != null) {
        ZerosMenuItem(
            stringResource(R.string.composer_effort),
            { onPage(AgentPage.Efforts) },
            icon = R.drawable.ic_composer_effort,
            role = ZerosMenuRole.Opens,
            value = if (look.showsEffortValue) AgentNames.effort(effort, choice.agent) else null,
        )
    }
    if (choice != null && look.showsMode) {
        ZerosMenuItem(
            stringResource(if (choice.isPlan) R.string.composer_plan else R.string.composer_full_access),
            { onPage(AgentPage.Mode) },
            icon = if (choice.isPlan) R.drawable.ic_composer_plan else R.drawable.ic_composer_full_access,
            role = ZerosMenuRole.Opens,
        )
    }
    look.isFast?.let { isFast ->
        ZerosMenuItem(
            stringResource(R.string.composer_fast),
            { actions.chooseFast(!isFast) },
            icon = R.drawable.ic_composer_fast,
            role = ZerosMenuRole.Switch(isFast, isDrawn = true),
        )
    }
}

/** The list isn't there, and can be asked for once more. */
@Composable
private fun NotLoaded(actions: ComposerActions) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(start = 16.dp, top = 4.dp, end = 8.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            stringResource(R.string.composer_models_failed),
            Modifier.weight(1f).padding(end = 16.dp),
            ZerosColors.fg2,
            style = ZerosType.text,
        )
        ZerosSmallButton(stringResource(R.string.composer_try_again), actions::loadAgents, height = 32.dp)
    }
}

/** A chat that has begun keeps its agent, so another one starts a new chat. */
@Composable
private fun AgentsPage(
    look: AgentLook,
    onChoose: (AgentChoice) -> Unit,
    actions: ComposerActions,
) {
    val current = look.choice?.agent
    val options = look.offered.options
    if (options == null) {
        // Until the list is there, the page has the one that the chat runs with.
        if (current != null) {
            ZerosMenuItem(
                AgentNames.agent(current, current),
                {},
                icon = R.drawable.ic_composer_agent,
                role = ZerosMenuRole.Choice(true),
            )
        }
        if (look.offered.hasFailed) NotLoaded(actions)
        return
    }
    for (agent in options.offered.sortedBy { it.id != "claude" }) {
        val isCurrent = agent.id == current
        ZerosMenuItem(
            AgentNames.agent(agent.id, agent.name),
            { options.changed(look.choice, agent)?.let(onChoose) },
            icon = R.drawable.ic_composer_agent,
            role = ZerosMenuRole.Choice(isCurrent),
            note = if (look.keeps == null || isCurrent) null else stringResource(R.string.composer_agent_new_chat),
        )
    }
    for (agent in options.notSetUp.sortedBy { it.id != "claude" }) {
        ZerosMenuItem(
            AgentNames.agent(agent.id, agent.name),
            {},
            icon = R.drawable.ic_composer_agent,
            role = ZerosMenuRole.Choice(false),
            isEnabled = false,
            note = stringResource(R.string.composer_agent_not_set_up),
        )
    }
}

/** The mode stays, everything else is the new agent's own. */
private fun AgentOptions.changed(
    choice: AgentChoice?,
    agent: AgentOptions.Agent,
): AgentChoice? {
    if (choice?.agent == agent.id) return choice
    val mode = choice?.permissionMode ?: defaultPermissionMode
    return choice(AgentChoice(agent.id, agent.defaultModel.orEmpty(), permissionMode = mode), agent.id)
}

@Composable
private fun EffortPage(
    look: AgentLook,
    onChoose: (AgentChoice) -> Unit,
) {
    val choice = look.choice ?: return
    val levels =
        look.offered.options
            ?.model(choice)
            ?.effortLevels ?: listOfNotNull(choice.effort)
    for (effort in levels) {
        ZerosMenuItem(
            AgentNames.effort(effort, choice.agent),
            { onChoose(choice.copy(effort = effort)) },
            role = ZerosMenuRole.Choice(effort == choice.effort),
        )
    }
}

@Composable
internal fun ModeMenu(
    look: AgentLook,
    state: ComposerState,
    actions: ComposerActions,
) {
    val name = stringResource(R.string.composer_mode)
    ZerosMenu(
        page = Over.Mode.takeIf { state.over == Over.Mode },
        name = { name },
        onPage = { state.over = it },
        anchor = state.modeMenu,
    ) { ModeRows(look, state, actions) }
}

@Composable
private fun ModeRows(
    look: AgentLook,
    state: ComposerState,
    actions: ComposerActions,
) {
    val choice = look.choice ?: return

    fun choose(isPlan: Boolean) {
        state.over = null
        if (isPlan != choice.isPlan) actions.choosePlan(isPlan)
    }
    ZerosMenuItem(
        stringResource(R.string.composer_full_access),
        { choose(false) },
        icon = R.drawable.ic_composer_full_access,
        role = ZerosMenuRole.Choice(!choice.isPlan),
        note = stringResource(R.string.composer_full_access_note),
    )
    ZerosMenuItem(
        stringResource(R.string.composer_plan),
        { choose(true) },
        icon = R.drawable.ic_composer_plan,
        role = ZerosMenuRole.Choice(choice.isPlan),
        note = stringResource(R.string.composer_plan_note),
    )
}
