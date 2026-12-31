package build.zeros.home.create

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import build.zeros.core.Organization
import build.zeros.core.composer.AgentNames
import build.zeros.core.create.CreateProblem
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.home.R

@Composable
internal fun SessionEditor.CreationProblem(organization: Organization) {
    val saved = state
    val problem = problem(organization)
    val project = draft.project
    val message =
        when (problem) {
            CreateProblem.CloudOff -> {
                stringResource(R.string.home_cloud_off)
            }

            CreateProblem.Hold -> {
                stringResource(R.string.creating_hold, organization.name)
            }

            CreateProblem.Pro -> {
                stringResource(R.string.creating_pro)
            }

            CreateProblem.NoAgents -> {
                stringResource(R.string.creating_agents)
            }

            CreateProblem.Agent -> {
                val name =
                    AgentNames.agent(
                        draft.field.choice
                            ?.agent
                            .orEmpty(),
                    )
                Line(
                    stringResource(R.string.creating_agent, name, organization.name),
                    stringResource(R.string.create_another),
                ) {
                    field?.models()
                }
                return
            }

            CreateProblem.Build -> {
                stringResource(R.string.creating_build)
            }

            CreateProblem.AskAdmin -> {
                stringResource(R.string.creating_admin)
            }

            CreateProblem.GitHub -> {
                stringResource(R.string.creating_github)
            }

            CreateProblem.GitHubExpired -> {
                stringResource(R.string.creating_expired)
            }

            CreateProblem.Sso -> {
                stringResource(R.string.creating_sso)
            }

            CreateProblem.NoAccess -> {
                val name = deniedRepository ?: project?.name ?: return
                stringResource(R.string.creating_access, name)
            }

            else -> {
                when {
                    saved?.problem != null -> {
                        Text(
                            stringResource(R.string.creating_failed),
                            Modifier.fillMaxWidth().padding(12.dp),
                            color = ZerosColors.redText,
                            textAlign = TextAlign.Center,
                            style = ZerosType.text,
                        )
                        return
                    }

                    projects?.projects?.isEmpty() == true -> {
                        stringResource(R.string.create_first)
                    }

                    problem == CreateProblem.Building -> {
                        stringResource(R.string.creating_building, project?.name.orEmpty())
                    }

                    else -> {
                        OriginLine()
                        return
                    }
                }
            }
        }
    Line(message)
}
