import { DEFAULT_SESSION_ID } from "../events/types.ts";
import type { PiQuestionBroker } from "../herdr/question-broker.ts";
import { isNoReply } from "../inbox/store.ts";
import { formatQuestionAnswer, parseOptionReply, type QuestionRecord } from "../questions/store.ts";
import type { AgentService } from "../service.ts";
import type { ChannelHandlers, QuestionAnswerEvent } from "./types.ts";

export interface QuestionAnswerHandlerDeps {
  readonly service: Pick<AgentService, "questions" | "events" | "submit" | "waitForReply">;
  readonly broker: Pick<PiQuestionBroker, "ownsQuestion" | "handleQuestionAnswered"> | null;
  readonly whenBusy: Parameters<AgentService["submit"]>[2];
  /** Delivers the assistant's reply to an answer that started a turn. */
  readonly sendReply: (
    chatId: string,
    text: string,
    entryId: NonNullable<Awaited<ReturnType<AgentService["waitForReply"]>>>["answerId"],
  ) => Promise<void>;
}

/**
 * Answers open questions from a chat channel that asks one thing at a time. A grouped question is
 * collected member by member and resolved only once every member has an answer.
 */
export function createQuestionAnswerHandler(
  deps: QuestionAnswerHandlerDeps,
): NonNullable<ChannelHandlers["onQuestionAnswer"]> {
  const { service, broker } = deps;

  const expired = (question: QuestionRecord): string => {
    service.events.emitDurable(
      {
        type: "question.resolved",
        sessionId: question.sessionId,
        questionId: question.id,
        status: "expired",
      },
      question.sessionId,
    );
    return "Question expired.";
  };

  /** A reply to an options-only question is taken whole or not at all. */
  const rejectUnrecognized = (
    questionId: string,
    note: string,
    allowText: boolean,
  ): string | null => {
    if (allowText || !note) return null;
    // An expired question goes on to the store, which closes it and says so.
    if (!service.questions.listOpen().some((open) => open.id === questionId)) return null;
    // Code points, so the cut cannot leave half an emoji behind.
    const chars = Array.from(note);
    const shown = chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : note;
    return `Not recorded. Unrecognized: ${shown}. Reply with its option numbers.`;
  };

  const parseReply = (event: QuestionAnswerEvent, options: QuestionRecord["options"]) => {
    if (event.text !== undefined) return parseOptionReply(event.text, options);
    const option = options[event.optionIndex ?? -1];
    return option ? { optionIds: [option.id], note: "" } : null;
  };

  return async (event) => {
    const question = service.questions.get(event.questionId);
    if (event.text !== undefined && question?.state !== "open") return null;
    if (!question || question.sessionId !== DEFAULT_SESSION_ID) return "Question not found.";
    const resolvedBy = `telegram:${event.actorId}`;
    const messageId = `msg_tg_q_${Date.now().toString(36)}`;
    const answerInput = {
      sessionId: DEFAULT_SESSION_ID,
      answerMessageId: messageId,
      resolvedBy,
    };

    let answerResult: ReturnType<typeof service.questions.answer>;
    if (question.items) {
      const member = event.member ?? -1;
      const item = question.items[member];
      const reply = parseReply(event, item?.options ?? []);
      if (!reply) return "Invalid option.";
      // A stale prompt goes on to the store too, which asks the pending member again.
      const rejected =
        item &&
        member === question.draftAnswers.length &&
        rejectUnrecognized(question.id, reply.note, item.allowText);
      if (rejected) return rejected;
      const draft = service.questions.draftAnswer(question.id, member, {
        optionIds: reply.optionIds,
        // A reply naming no option is the user's own text, kept as typed.
        text: reply.optionIds.length > 0 ? reply.note : (event.text ?? ""),
      });
      if (!draft.ok) {
        if (draft.error === "expired") return expired(draft.question);
        if (draft.error === "already_closed") return `Question already ${draft.state}.`;
        if (draft.error === "already_recorded") {
          // Ask the pending member again: its prompt may never have been delivered.
          const current = service.questions.get(question.id);
          return current ? { outcome: "Already recorded.", next: current } : "Already recorded.";
        }
        if (draft.error === "invalid_answers") {
          return reply.optionIds.length > 1
            ? "Pick one option."
            : "Reply to the question with its option numbers.";
        }
        return "Could not answer question.";
      }
      if (draft.question.draftAnswers.length < question.items.length) {
        return { outcome: `Recorded: ${draft.answerText}`, next: draft.question };
      }
      answerResult = service.questions.answer(question.id, {
        ...answerInput,
        answers: draft.question.draftAnswers,
      });
    } else {
      const reply = parseReply(event, question.options);
      if (!reply) return "Invalid option.";
      const rejected = rejectUnrecognized(question.id, reply.note, question.allowText);
      if (rejected) return rejected;
      answerResult = service.questions.answer(question.id, {
        ...answerInput,
        optionIds: reply.optionIds,
        text: reply.note,
      });
    }

    if (!answerResult.ok) {
      if (answerResult.error === "expired") return expired(answerResult.question);
      if (answerResult.error === "already_closed") {
        return `Question already ${answerResult.state}.`;
      }
      if (answerResult.error === "option_required") {
        return "Reply to the question with its option numbers.";
      }
      return "Could not answer question.";
    }

    const { answers, answerText, matchedOptions, note } = answerResult;
    const optionIds = matchedOptions.map((opt) => opt.id);
    service.events.emitDurable(
      {
        type: "message.created",
        messageId,
        role: "user",
        origin: "user",
        channel: "telegram",
        disposition: "started",
        replyTo: question.id,
        ...(optionIds.length > 0 ? { optionIds } : {}),
        ...(answers ? { answers: [...answers] } : {}),
        parts: [{ type: "text", text: answerText }],
      },
      DEFAULT_SESSION_ID,
    );
    const isBrokerOwned = broker?.ownsQuestion(question.id) === true;
    service.events.emitDurable(
      {
        type: "question.resolved",
        sessionId: DEFAULT_SESSION_ID,
        questionId: question.id,
        status: "answered",
        answerMessageId: messageId,
        resolvedBy,
      },
      DEFAULT_SESSION_ID,
    );
    if (isBrokerOwned) {
      await broker.handleQuestionAnswered(question.id, {
        optionIds,
        text: note,
        ...(answers ? { answers } : {}),
        resolvedBy,
      });
      return `Answered: ${answerText}`;
    }

    const submission = await service.submit(
      `tg:q:${messageId}`,
      formatQuestionAnswer(question.id, matchedOptions, answerText),
      deps.whenBusy,
      { conversational: true },
    );
    void service
      .waitForReply(submission, { explainFailure: true })
      .then(async (reply) => {
        if (reply?.text && !isNoReply(reply.text)) {
          await deps.sendReply(event.chatId, reply.text, reply.answerId);
        }
      })
      .catch(() => {});

    return `Answered: ${answerText}`;
  };
}
