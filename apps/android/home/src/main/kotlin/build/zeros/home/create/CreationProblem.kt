package build.zeros.home.create

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.ParagraphStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import build.zeros.core.Organization
import build.zeros.core.composer.AgentNames
import build.zeros.core.create.CreateProblem
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.home.R

/** Why the server makes no workspace, where there is more to say than that. [repository] is what GitHub keeps closed. */
@Composable
public fun creationRefusal(
    problem: CreateProblem?,
    organization: Organization,
    repository: String?,
): String? =
    when (problem) {
        CreateProblem.CloudOff -> stringResource(R.string.home_cloud_off)
        CreateProblem.Hold -> stringResource(R.string.creating_hold, organization.name)
        CreateProblem.Pro -> stringResource(R.string.creating_pro)
        CreateProblem.GitHub -> stringResource(R.string.creating_github)
        CreateProblem.GitHubExpired -> stringResource(R.string.creating_expired).replace('\n', ' ')
        CreateProblem.Sso -> stringResource(R.string.creating_sso)
        CreateProblem.NoAccess -> repository?.let { stringResource(R.string.creating_access, it) }
        else -> null
    }

@Composable
internal fun SessionEditor.CreationProblem(organization: Organization) {
    val saved = state
    val current = problem(organization)
    // What stands in the way now is newer than why the last request was refused.
    val problem = current?.takeUnless { it == CreateProblem.Building } ?: refused ?: current
    val project = draft.project
    val message =
        when (problem) {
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

            CreateProblem.GitHubExpired -> {
                ExpiredConnection()
                return
            }

            else -> {
                val refusal = creationRefusal(problem, organization, deniedRepository ?: project?.name)
                when {
                    refusal != null -> {
                        refusal
                    }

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

@Composable
private fun ExpiredConnection() {
    val sentences = stringResource(R.string.creating_expired)
    val message = sentences.replace('\n', ' ')
    val style = ZerosType.text.copy(lineBreak = LineBreak.Heading, textAlign = TextAlign.Center)
    BoxWithConstraints(Modifier.fillMaxWidth().padding(12.dp)) {
        val width = rememberTextMeasurer().measure(message, style, maxLines = 1).size.width
        val text =
            buildAnnotatedString {
                append(message)
                val split = sentences.indexOf('\n')
                if (split >= 0 && width > constraints.maxWidth) {
                    addStyle(ParagraphStyle(), split + 1, length)
                }
            }
        Text(text, Modifier.fillMaxWidth(), color = ZerosColors.fg2, style = style)
    }
}
