import type { QuestionRequest, QuestionResponse } from "@zeros/protocol/agent-events";
import { answersRemoteQuestions, REMOTE_QUESTION_LIMITS as LIMIT, type RemoteQuestion } from "@zeros/protocol/remote-questions";
import type { HostAnswerResponse } from "./adapter";
import { boundRemoteText, REMOTE_PROMPT_LIMITS } from "./operation-params";

/** Why a question can't be shown to the person it is for. */
export type UnshownQuestion = "secret" | "form" | "older";
export const UNSHOWN_QUESTIONS: Readonly<Record<UnshownQuestion, string>> = {
  secret: "The agent asked for something secret, which Zeros doesn't pass on.",
  form: "The agent asked something that Zeros can't show here.",
  older: "The agent asked several questions. Update Zeros to answer them.",
};

/** A request's questions with their choices, or null for a form that has rules of its own, or more than fits. */
function asked({ questions, allowDecline }: QuestionRequest): RemoteQuestion[] | null {
  if (allowDecline || !questions.length || questions.length > LIMIT.questions) return null;
  const shown: RemoteQuestion[] = [];
  for (const { prompt, options, multiSelect, allowOther, presentation } of questions) {
    if (presentation || options.length > LIMIT.choices ||
        options.some(({ label, exclusive, externalAction }) => exclusive || externalAction || !label.trim() || label.trim().length > LIMIT.label)) return null;
    shown.push({
      prompt: boundRemoteText(prompt.trim(), LIMIT.prompt), several: multiSelect ?? options.length > 0, other: allowOther || !options.length,
      choices: options.map(({ label, description }) => ({ label: label.trim(), ...(description?.trim() && { description: boundRemoteText(description.trim(), LIMIT.description) }) })),
    });
  }
  return shown;
}

/** What a person elsewhere is shown: one question as text for every app, and with the choices for an app that knows them. */
export function shownQuestion(request: QuestionRequest): { prompt: string; questions?: RemoteQuestion[] } | Exclude<UnshownQuestion, "older"> {
  if (request.questions.some(question => question.secret)) return "secret";
  const questions = asked(request);
  if (!request.questions.length || (request.questions.length > 1 && !questions)) return "form";
  const prompt = request.questions.map(({ prompt, options }) => {
    const choices = options.map(option => option.label.trim()).filter(Boolean);
    return [prompt.trim(), ...(choices.length ? [`Choices: ${choices.join(", ")}`] : [])].join("\n");
  }).join("\n\n");
  return { prompt: boundRemoteText(prompt, REMOTE_PROMPT_LIMITS.prompt), ...(questions && { questions }) };
}

/** Everything a question would show, uncut, for the look at what may leave this computer. */
export const questionTexts = ({ questions }: QuestionRequest): string[] =>
  questions.flatMap(({ prompt, header, options }) => [prompt, header ?? "", ...options.flatMap(({ label, description }) => [label, description ?? ""])]).filter(Boolean);

const DISMISSED: QuestionResponse = { outcome: { outcome: "dismissed" } };

/** A person's answer as the agent's own program takes it. */
export function questionResponse(request: QuestionRequest, response: HostAnswerResponse): QuestionResponse {
  if ("unanswerable" in response) return { outcome: { outcome: "dismissed", unanswerable: true } };
  if ("answers" in response) {
    const questions = asked(request);
    if (!questions || !answersRemoteQuestions(questions, response.answers)) return DISMISSED;
    return { outcome: { outcome: "answered", answers: request.questions.map(({ id, options }, place) => {
      const { choices, text } = response.answers[place]!;
      return { questionId: id, selectedOptionIds: choices.map(choice => options[choice]!.id), ...(text !== undefined && { freeText: text.trim() }) };
    }) } };
  }
  return "text" in response && request.questions.length === 1 ? questionAnswer(request, response.text) : DISMISSED;
}

/** A text answer to one question: the choice it names, else free text where the question takes it, else dismissed. */
export function questionAnswer(request: QuestionRequest, text: string): QuestionResponse {
  const question = request.questions[0];
  if (!question) return DISMISSED;
  const wanted = text.trim().toLowerCase();
  const option = question.options.find(choice => choice.label.trim().toLowerCase() === wanted);
  if (option) return { outcome: { outcome: "answered", answers: [{ questionId: question.id, selectedOptionIds: [option.id] }] } };
  if ((question.allowOther || !question.options.length) && wanted)
    return { outcome: { outcome: "answered", answers: [{ questionId: question.id, selectedOptionIds: [], freeText: text.trim() }] } };
  return DISMISSED;
}
