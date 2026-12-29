import { z } from 'zod';

/** What Claude's own tool can ask at once. A longer question or description is cut; more or longer choices have no form here. */
export const REMOTE_QUESTION_LIMITS = Object.freeze({ questions: 4, choices: 4, prompt: 4096, label: 256, description: 1024, answer: 4096 });
const limit = REMOTE_QUESTION_LIMITS;

/** Only for a session that announced `questions`. Every other one knows a single question, by its text. */
export const RemoteQuestionSchema = z.strictObject({
  prompt: z.string().max(limit.prompt),
  choices: z.array(z.strictObject({ label: z.string().min(1).max(limit.label), description: z.string().max(limit.description).optional() })).max(limit.choices),
  /** More than one choice may be picked. */
  several: z.boolean(),
  /** An own text may be the answer. */
  other: z.boolean(),
});
export type RemoteQuestion = z.infer<typeof RemoteQuestionSchema>;
export const RemoteQuestionsSchema = z.array(RemoteQuestionSchema).min(1).max(limit.questions);

/** One answer for each question, in their order. A choice is named by its place. */
export const RemoteQuestionAnswersSchema = z.array(z.strictObject({
  choices: z.array(z.int().min(0).max(limit.choices - 1)).max(limit.choices),
  text: z.string().max(limit.answer).optional(),
})).min(1).max(limit.questions);
export type RemoteQuestionAnswers = z.infer<typeof RemoteQuestionAnswersSchema>;

/** Text subject to the answer limit. Multi-select choices always travel separately, even to older hosts. */
export function remoteAnswerText(question: RemoteQuestion, { choices, text }: RemoteQuestionAnswers[number]): string {
  if (question.several) return text ?? "";
  const labels = choices.map(choice => question.choices[choice]?.label);
  return (text ? [...labels, text] : labels).join(", ");
}

/** Whether these answer every question, each only in a way it was offered. */
export function answersRemoteQuestions(questions: readonly RemoteQuestion[], answers: RemoteQuestionAnswers): boolean {
  return answers.length === questions.length && questions.every((question, place) => {
    const { choices, text } = answers[place]!, own = !!text?.trim();
    return new Set(choices).size === choices.length && choices.every(choice => choice < question.choices.length) &&
      (text === undefined || (own && question.other)) && (choices.length > 0 || own) && (question.several || choices.length <= 1) &&
      remoteAnswerText(question, answers[place]!).length <= limit.answer;
  });
}
