export const githubDeclined = {
  code: "github-declined",
  message: "You chose not to use this GitHub repository. Nothing was pushed or fetched.",
} as const;

/** Whether the person's own computers use GitHub, through the account's GitHub App. */
export interface MachineGithub { enabled: boolean; connected: boolean; login: string | null }

/** `lasting`: that computer keeps the yes for its programs, as a person's own one does. */
export const githubQuestionText = (machine: string, repository: string, project: string, lasting = false) => ({
  message: `Use GitHub on ${machine}?`,
  detail: `${repository} on ${machine}\n\n` + (lasting
    ? `Your agents and terminals there can use ${project} on GitHub as you, until you stop it in Settings › GitHub.`
    : `When you push or fetch there, ${machine} gets access to ${project} as you, for up to 10 minutes.`),
  buttons: ["Allow", "Cancel"],
});
