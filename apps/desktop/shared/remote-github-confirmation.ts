export const githubDeclined = {
  code: "github-declined",
  message: "You chose not to use this GitHub repository. Nothing was pushed or fetched.",
} as const;

export const githubQuestionText = (machine: string, repository: string, project: string) => ({
  message: `Use GitHub on ${machine}?`,
  detail: `${repository} on ${machine}\n\nWhen you push or fetch there, ${machine} gets access to ${project} as you, for up to 10 minutes.`,
  buttons: ["Allow", "Cancel"],
});
