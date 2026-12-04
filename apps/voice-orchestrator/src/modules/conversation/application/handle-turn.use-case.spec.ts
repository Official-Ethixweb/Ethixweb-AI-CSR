import type { AiCompletionChunk } from "../../ai-provider/domain/ai-provider.port";
import { newNumberReadBackNote } from "../domain/save-readiness";
import { ProviderCompletionError } from "../../ai-provider/domain/errors";
import { ExecuteToolUseCase } from "../../tool-broker/application/execute-tool.use-case";
import { FakeIdempotencyStore } from "../../tool-broker/application/__fakes__/fake-idempotency-store";
import { FakeToolAuditLog } from "../../tool-broker/application/__fakes__/fake-tool-audit-log";
import { createNoopLogger as createNoopToolLogger } from "../../tool-broker/application/__fakes__/fake-logger";
import { ToolRegistry } from "../../tool-broker/application/tool-registry";
import { ToolHandlerError, type ToolDefinition } from "../../tool-broker/domain/tool-definition";
import type { Conversation, TranscriptTurn } from "../domain/conversation.entity";
import {
  ConversationAlreadyEndedError,
  ConversationNotFoundError,
  TurnAlreadyInFlightError,
} from "../domain/errors";
import { FakeAiProvider } from "./__fakes__/fake-ai-provider";
import { FakeConversationRepository } from "./__fakes__/fake-conversation-repository";
import { FakeEventBus } from "./__fakes__/fake-event-bus";
import { createNoopLogger } from "./__fakes__/fake-logger";
import {
  HandleTurnUseCase,
  shouldNudgeForName,
  type HandleTurnCommand,
  resaveForNewName,
  goodbyeNote,
  callsBackLaterSave,
  callerIdNotYetOffered,
  SAVE_BRIDGE_LINE,
  selfCorrectionNote,
  withoutRepeatLookups,
} from "./handle-turn.use-case";

function fakeToolDefinition(name: string): ToolDefinition {
  return {
    name,
    version: "v1",
    description: `test tool ${name}`,
    inputSchema: { safeParse: (value: unknown) => ({ success: true, data: value }) } as any,
    jsonSchema: { type: "object" },
    timeoutMs: 1000,
    retryPolicy: { maxAttempts: 1 },
  };
}

function baseConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: "conv-1",
    tenantId: "tenant-1",
    businessId: "business-1",
    callId: "call-1",
    state: "greeting",
    systemPrompt: "You are a CSR.",
    llmModel: "gpt-4o",
    messages: [],
    transcript: [],
    leadId: null,
    startedAt: new Date().toISOString(),
    endedAt: null,
    capacityReservationId: "reservation-1",
    endReason: null,
    version: 1,
    ...overrides,
  };
}

/** Alternating caller/agent filler turns — used by the missing-lead-reminder tests to cheaply satisfy `LEAD_REMINDER_AFTER_TURNS` without depending on any particular content. */
function fillerTranscript(count: number): TranscriptTurn[] {
  return Array.from({ length: count }, (_unused, index) => ({
    turnIndex: index,
    speaker: index % 2 === 0 ? "caller" : "agent",
    text: `turn ${index}`,
    confidence: null,
    offsetMs: 0,
    at: new Date().toISOString(),
  }));
}

/**
 * Filler turns where the caller has already given a short name, so no
 * DIRECTIVE note fires on the turn under test. 2026-10-22: the missing-lead
 * reminder is now suppressed on any turn that already carries a directive,
 * so a test about the reminder's own wording has to run on a turn where the
 * name nudge is not also firing. Short on purpose ("Tom", not "Patrick"),
 * since a long name triggers the spell-it-back nudge instead.
 */
function fillerTranscriptWithName(count: number): TranscriptTurn[] {
  const turns = fillerTranscript(count);
  turns[0] = { ...turns[0]!, text: "my name is Tom" };
  return turns;
}

function buildUseCase(options?: {
  aiProvider?: FakeAiProvider;
  repository?: FakeConversationRepository;
  eventBus?: FakeEventBus;
  idempotencyStore?: FakeIdempotencyStore;
  registeredTools?: Array<{
    name: string;
    handler: { execute: (input: unknown, ctx: unknown) => Promise<unknown> };
  }>;
}) {
  const repository = options?.repository ?? new FakeConversationRepository();
  const aiProvider = options?.aiProvider ?? new FakeAiProvider();
  const eventBus = options?.eventBus ?? new FakeEventBus();
  // Same instance handed to both use cases — mirrors production, where
  // both resolve the identical IDEMPOTENCY_STORE singleton via Nest DI.
  const idempotencyStore = options?.idempotencyStore ?? new FakeIdempotencyStore();
  const toolRegistry = new ToolRegistry();
  for (const tool of options?.registeredTools ?? []) {
    toolRegistry.register(fakeToolDefinition(tool.name), tool.handler);
  }
  const executeTool = new ExecuteToolUseCase(
    toolRegistry,
    idempotencyStore,
    new FakeToolAuditLog(),
    createNoopToolLogger(),
  );
  const useCase = new HandleTurnUseCase(
    repository,
    aiProvider,
    executeTool,
    toolRegistry,
    eventBus,
    idempotencyStore,
    createNoopLogger(),
  );
  return { useCase, repository, aiProvider, eventBus, toolRegistry, idempotencyStore };
}

function baseCommand(overrides: Partial<HandleTurnCommand> = {}): HandleTurnCommand {
  return {
    tenantId: "tenant-1",
    conversationId: "conv-1",
    idempotencyKey: "turn-key-1",
    transcript: "hi",
    allowedTools: [],
    ...overrides,
  };
}

describe("HandleTurnUseCase", () => {
  it("appends the caller's transcript, streams the model's reply, and appends that too", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const { useCase } = buildUseCase({ repository });

    const result = await useCase.execute(
      baseCommand({ transcript: "Hi, my water heater is broken" }),
    );

    expect(result.responseText).toBe("hi, how can I help?");
    expect(result.interrupted).toBe(false);
    const saved = await repository.findById("tenant-1", "conv-1");
    expect(saved?.transcript.map((t) => t.speaker)).toEqual(["caller", "agent"]);
    expect(saved?.transcript[0]?.text).toBe("Hi, my water heater is broken");
  });

  /**
   * Regression coverage for a real gap found live: docs/03 §5 already
   * claims STT confidence is "available to the LLM as part of the
   * transcript metadata" — it wasn't. `sttConfidence` was captured on the
   * durable transcript record and then simply discarded; the model never
   * saw it, so the platform prompt's own conditional spelling rule had no
   * signal to act on. This proves the model-visible message now carries a
   * low-confidence flag, while the durable transcript record (asserted
   * above) stays the exact raw text — the flag never pollutes the actual
   * call record, only what the model reads.
   */
  describe("STT confidence signal (docs/03 §5)", () => {
    it("flags a low-confidence transcript to the model, without touching the durable transcript record", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ repository, aiProvider });

      await useCase.execute(
        baseCommand({ transcript: "It's Smith, S-M-I-T-H", sttConfidence: 0.4 }),
      );

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).toContain("speech-to-text confidence was low");
      expect(sentMessage?.content).toContain("It's Smith, S-M-I-T-H");
      const saved = await repository.findById("tenant-1", "conv-1");
      expect(saved?.transcript[0]?.text).toBe("It's Smith, S-M-I-T-H");
    });

    it("does NOT flag a normal-confidence transcript", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ repository, aiProvider });

      await useCase.execute(baseCommand({ transcript: "hi there", sttConfidence: 0.95 }));

      expect(aiProvider.requests[0]?.messages[0]?.content).toBe("hi there");
    });

    it("does NOT flag a transcript with no confidence score reported at all — silence isn't evidence of low confidence", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ repository, aiProvider });

      await useCase.execute(baseCommand({ transcript: "hi there", sttConfidence: undefined }));

      expect(aiProvider.requests[0]?.messages[0]?.content).toBe("hi there");
    });
  });

  it("throws ConversationNotFoundError for an unknown conversation", async () => {
    const { useCase } = buildUseCase();

    await expect(useCase.execute(baseCommand({ conversationId: "missing" }))).rejects.toThrow(
      ConversationNotFoundError,
    );
  });

  it("throws ConversationAlreadyEndedError once the conversation has ended", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({ endedAt: new Date().toISOString(), endReason: "caller_hangup" }),
    );
    const { useCase } = buildUseCase({ repository });

    await expect(useCase.execute(baseCommand())).rejects.toThrow(ConversationAlreadyEndedError);
  });

  it("runs the tool-call loop: executes a requested tool, feeds the result back, and returns the model's follow-up text", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: { id: "call-1", name: "searchCustomer", arguments: { phone: "+15551234567" } },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "Found you! What's going on?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const toolExecuted = jest.fn().mockResolvedValue({ found: true });
    const { useCase, eventBus } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "searchCustomer", handler: { execute: toolExecuted } }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "It's Jane, phone is 555-1234", allowedTools: ["searchCustomer"] }),
    );

    expect(toolExecuted).toHaveBeenCalledTimes(1);
    expect(result.toolCallsExecuted).toEqual(["searchCustomer"]);
    expect(result.responseText).toBe("Found you! What's going on?");
    expect(eventBus.eventsOfType("tool.called")).toHaveLength(1);
    expect(eventBus.eventsOfType("tool.completed")).toHaveLength(1);
  });

  /**
   * Regression coverage for a real bug found live running a full scenario
   * battery: `responseText += turn.text` across tool-loop iterations glued
   * text segments together with no separator whenever BOTH the pre-tool
   * and post-tool segments carried real text — "pulling up your
   * account.I'm having a quick technical hiccup," "your phone
   * number?Let me check if this is truly an emergency." The prior test
   * above doesn't catch this because its pre-tool segment is empty; this
   * one exercises the case that actually broke.
   */
  it("joins text segments from different tool-loop iterations with a space, not a raw concatenation", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Okay, got it." },
        {
          type: "tool_call",
          toolCall: { id: "call-1", name: "searchCustomer", arguments: { phone: "+15551234567" } },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "What's your name?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const toolExecuted = jest.fn().mockResolvedValue({ found: false });
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "searchCustomer", handler: { execute: toolExecuted } }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "I need a plumber", allowedTools: ["searchCustomer"] }),
    );

    expect(result.responseText).toBe("Okay, got it. What's your name?");
  });

  /**
   * Regression coverage for the voice-conversation-latency optimization's
   * headline finding: a real call's first LLM completion produced real
   * text alongside its tool calls, and that text sat unused for the
   * full duration of the tool round-trip and the second completion,
   * because the old contract only ever returned text once the ENTIRE
   * turn had finished. `onChunk` is the fix — purely additive (every
   * caller that omits it, the entire rest of this file, is unaffected)
   * and fires once per iteration with exactly that iteration's NEW
   * text, never the running total.
   */
  describe("onChunk streaming callback (additive — omitting it changes nothing)", () => {
    it("fires once per LLM completion iteration, with only that iteration's NEW text, not the cumulative total", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Okay, got it." },
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "searchCustomer",
              arguments: { phone: "+15551234567" },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "What's your name?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const toolExecuted = jest.fn().mockResolvedValue({ found: false });
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "searchCustomer", handler: { execute: toolExecuted } }],
      });
      const chunks: string[] = [];

      const result = await useCase.execute(
        baseCommand({ transcript: "I need a plumber", allowedTools: ["searchCustomer"] }),
        (text) => chunks.push(text),
      );

      expect(chunks).toEqual(["Okay, got it.", "What's your name?"]);
      // The final return value is unaffected by streaming — still the
      // full joined result, exactly as every non-streaming caller gets.
      expect(result.responseText).toBe("Okay, got it. What's your name?");
    });

    it("Amar 12-04: a save that starts before any words says 'one moment' at once", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "tool_call_started", name: "createCustomer" },
          {
            type: "tool_call",
            toolCall: { id: "call-1", name: "createCustomer", arguments: { name: { first: "Akash" } } },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Could I get your street address?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "createCustomer", handler: { execute: jest.fn().mockResolvedValue({}) } }],
      });
      const chunks: string[] = [];
      await useCase.execute(
        baseCommand({ transcript: "yes that's right", allowedTools: ["createCustomer"] }),
        (text) => chunks.push(text),
      );
      expect(chunks[0]).toBe(SAVE_BRIDGE_LINE);
      expect(chunks.filter((chunk) => chunk === SAVE_BRIDGE_LINE)).toHaveLength(1);
    });

    it("says nothing extra when the reply already started, or for a lookup", async () => {
      for (const first of [
        [{ type: "text_delta", text: "Got it, thanks." }, { type: "tool_call_started", name: "createCustomer" }],
        [{ type: "tool_call_started", name: "searchCustomer" }],
      ] as AiCompletionChunk[][]) {
        const repository = new FakeConversationRepository();
        repository.seed(baseConversation());
        const aiProvider = new FakeAiProvider();
        aiProvider.responses = [
          [...first, { type: "done", stopReason: "end_turn" }],
        ];
        const { useCase } = buildUseCase({ aiProvider, repository });
        const chunks: string[] = [];
        await useCase.execute(baseCommand({ transcript: "yes" }), (text) => chunks.push(text));
        expect(chunks).not.toContain(SAVE_BRIDGE_LINE);
      }
    });

    it("never fires with an empty string (an iteration whose only output was a tool call, no text)", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "searchCustomer",
              arguments: { phone: "+15551234567" },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Found you! What's going on?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const toolExecuted = jest.fn().mockResolvedValue({ found: true });
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "searchCustomer", handler: { execute: toolExecuted } }],
      });
      const chunks: string[] = [];

      await useCase.execute(
        baseCommand({ transcript: "It's Jane", allowedTools: ["searchCustomer"] }),
        (text) => chunks.push(text),
      );

      expect(chunks).toEqual(["Found you! What's going on?"]);
    });

    it("fires once with the full cached responseText on an idempotent replay — the callback contract stays the same whether or not the LLM actually ran", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const { useCase } = buildUseCase({ repository });
      const command = baseCommand({ transcript: "Hi, my water heater is broken" });

      await useCase.execute(command); // first attempt, no callback
      const chunks: string[] = [];
      const replayed = await useCase.execute(command, (text) => chunks.push(text));

      expect(chunks).toEqual([replayed.responseText]);
    });

    /**
     * The actual "does the caller hear speech before the ENTIRE LLM turn
     * finishes" proof for the overwhelmingly common case: a turn with NO
     * tool call at all (a single completion/iteration). Before
     * `findSpeechSegmentBoundary` existed, `onChunk` only ever flushed
     * once per LOOP ITERATION — for exactly this single-iteration case,
     * that meant one flush AFTER the provider had already finished
     * streaming its entire response server-side, no earlier than the
     * pre-streaming contract ever was. Scripting several small
     * `text_delta` chunks (mirroring how a real provider actually
     * streams — a handful of tokens per delta, not the whole sentence at
     * once) is what makes this test meaningfully different from the
     * "fires once per iteration" test above, where each iteration's text
     * arrives as a single delta already short enough to never hit a
     * boundary before the end.
     */
    it("fires MULTIPLE times within a single LLM completion, at natural sentence boundaries, not only once at the very end", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Okay, I completely understand" },
          { type: "text_delta", text: " how frustrating that must be for you. " },
          { type: "text_delta", text: "Let me ask you one quick question: " },
          { type: "text_delta", text: "is the unit blowing warm air, " },
          { type: "text_delta", text: "or barely any air at all?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase } = buildUseCase({ aiProvider, repository });
      const chunks: string[] = [];

      const result = await useCase.execute(
        baseCommand({ transcript: "My AC stopped cooling" }),
        (text) => chunks.push(text),
      );

      // MORE than one chunk from this single completion — the actual
      // proof that speech starts before the whole turn finished
      // generating, not just before the whole TOOL LOOP finished. The
      // first sentence alone is 67 characters (well past
      // MIN_SPEECH_SEGMENT_CHARS), so it flushes as its own segment
      // instead of waiting for the second sentence too.
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks[0]).toBe("Okay, I completely understand how frustrating that must be for you.");
      // Every chunk is a real sentence/clause, not a lone word or a
      // ragged one-character fragment — Step 3's own "bad" example.
      for (const chunk of chunks) {
        expect(chunk.trim().length).toBeGreaterThanOrEqual(10);
      }
      // Nothing lost, nothing duplicated, nothing reordered — joining
      // every chunk back together reproduces the exact full response.
      const fullText =
        "Okay, I completely understand how frustrating that must be for you. Let me ask you one quick question: is the unit blowing warm air, or barely any air at all?";
      expect(chunks.join("")).toBe(fullText);
      expect(result.responseText).toBe(fullText);
    });

    it("never splits a decimal number or a time-of-day abbreviation across two spoken chunks", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "text_delta",
            text:
              "That service call is typically around $3.50 per mile, and we're open 9 a.m. to 5 p.m. " +
              "on weekdays, so someone can definitely get out to you today if you'd like.",
          },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase } = buildUseCase({ aiProvider, repository });
      const chunks: string[] = [];

      await useCase.execute(baseCommand({ transcript: "How much does a visit cost" }), (text) =>
        chunks.push(text),
      );

      // The actual failure mode this guards against: without it, the
      // period in "a.m." that's followed by whitespace (the one right
      // before "to") looks exactly like a sentence end to the base
      // regex, splitting the coherent time-range phrase into "...9
      // a.m." as one chunk and "to 5 p.m. on weekdays..." as the next —
      // two disconnected, confusing fragments when spoken. Neither
      // "$3.50" nor "9 a.m. to 5 p.m." should ever be broken across a
      // chunk boundary — each must appear intact within a single chunk.
      expect(chunks.some((chunk) => chunk.includes("$3.50"))).toBe(true);
      expect(chunks.some((chunk) => chunk.includes("9 a.m. to 5 p.m."))).toBe(true);
    });
  });

  /**
   * Found live on a real ~21-minute, 99-turn call — the caller gave a
   * name and always had a real Caller ANI on file, declined to give an
   * address, and asked for a callback, yet createCustomer/createLead
   * were never called at all. Reproduced fresh in a 3-turn test right
   * after fixing the prompt alone (v19) proved insufficient on its own:
   * prompt wording has a reliability ceiling, the same lesson already
   * applied to escalateEmergency/searchCustomer. This never fabricates
   * the tool call with guessed data — only makes sure the model's own
   * attention doesn't drift from a pending action it alone has the real
   * data to complete.
   */
  describe("missing-lead reminder (LEAD_REMINDER_AFTER_TURNS)", () => {
    it("annotates the caller's message once the conversation has gone on long enough with no lead ever attempted", async () => {
      const repository = new FakeConversationRepository();
      const priorTranscript = fillerTranscript(6);
      repository.seed(baseConversation({ transcript: priorTranscript }));
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Sure, what's your address?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(baseCommand({ transcript: "no problem, call me back" }));

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).toContain("nothing is saved yet this call");
      expect(sentMessage?.content).toContain("no problem, call me back");
    });

    it("does NOT annotate before the turn threshold — a short call gets no reminder yet", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation({ transcript: [] }));
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(baseCommand({ transcript: "hi, my sink is clogged" }));

      const sentMessage = aiProvider.requests[0]?.messages[0];
      // The call notes now carry the problem from the first turn (2026-10-22),
      // so this asserts what the test is actually about: no lead REMINDER yet.
      expect(sentMessage?.content).toContain("hi, my sink is clogged");
      expect(sentMessage?.content).not.toContain("nothing is saved yet this call");
    });

    it("does NOT annotate once a lead has already been attempted this conversation", async () => {
      const repository = new FakeConversationRepository();
      const priorTranscript = fillerTranscript(6);
      repository.seed(baseConversation({ transcript: priorTranscript, leadEverAttempted: true }));
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(baseCommand({ transcript: "here's my address" }));

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).toBe("here's my address");
    });

    it("never leaks the reminder annotation into the DURABLE transcript record — only the model-facing copy", async () => {
      const repository = new FakeConversationRepository();
      const priorTranscript = fillerTranscript(6);
      repository.seed(baseConversation({ transcript: priorTranscript }));
      const { useCase } = buildUseCase({ repository });

      await useCase.execute(baseCommand({ transcript: "no problem, call me back" }));

      const saved = await repository.findById("tenant-1", "conv-1");
      const lastCallerTurn = saved?.transcript.filter((t) => t.speaker === "caller").pop();
      expect(lastCallerTurn?.text).toBe("no problem, call me back");
    });

    it("marks leadEverAttempted true once createLead executes, silencing the reminder on the NEXT turn", async () => {
      const repository = new FakeConversationRepository();
      const priorTranscript = fillerTranscript(6);
      repository.seed(baseConversation({ transcript: priorTranscript }));
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "createLead",
              arguments: {
                customer_id: "cust-1",
                problem_summary: "clogged sink",
                priority: "routine",
                lead_type: "residential",
              },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Got it, sent over to the team." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const leadHandler = {
        execute: jest.fn().mockResolvedValue({ lead_id: "lead-1" }),
      };
      const { useCase, repository: repo } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "createLead", handler: leadHandler }],
      });

      await useCase.execute(
        baseCommand({ transcript: "please submit it", allowedTools: ["createLead"] }),
      );

      const saved = await repo.findById("tenant-1", "conv-1");
      expect(saved?.leadEverAttempted).toBe(true);
      // The "does NOT annotate once a lead has already been attempted"
      // test above already proves that a seeded leadEverAttempted: true
      // silences the reminder — this test's own job is just proving a
      // real createLead execution actually SETS that flag.
    });
  });

  /**
   * Found with scripts/measure-mood-conversion.ts, and NOT fixed by
   * prompt wording alone (prompt-layers.ts's v25) — same "reliability
   * ceiling" already true of escalateEmergency/searchCustomer/the
   * missing-lead reminder above. Across ten real-model mood scenarios, a
   * caller saying an explicit "go ahead, submit it" (sometimes twice)
   * still didn't reliably stop the model re-asking the same unanswered
   * diagnostic question instead of calling createCustomer/createLead
   * with what it already had.
   */
  describe("close-consent backstop (looksLikeCloseConsent)", () => {
    it("annotates the caller's message when they give an explicit go-ahead and no lead exists yet", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(
        baseCommand({
          transcript: "yeah go ahead and submit it",
          allowedTools: ["createLead"],
        }),
      );

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).toContain(
        "the caller just gave an explicit go-ahead to submit/proceed",
      );
      expect(sentMessage?.content).toContain("yeah go ahead and submit it");
    });

    it("2026-11-11, Akash's test call: 'I'm not able to hear your voice' is treated as a bad line, not a feeling", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(
        baseCommand({ transcript: "hello grace i'm not able to hear your voice" }),
      );

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).toContain("could not hear you clearly");
      expect(sentMessage?.content).toContain("never describe how they feel");
    });

    it("a bad line reported together with a problem is answered as the problem, not as a bad line", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(
        baseCommand({ transcript: "you're breaking up, my basement is flooding right now" }),
      );

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).not.toContain("could not hear you clearly");
    });

    describe("2026-11-11, Akash's call: a request for a person with no reason given is screened", () => {
      const said = (texts: Array<["caller" | "agent", string]>): TranscriptTurn[] =>
        texts.map(([speaker, text], turnIndex) => ({
          turnIndex,
          speaker,
          text,
          confidence: null,
          offsetMs: 0,
          at: new Date().toISOString(),
        }));
      // His call, word for word: a name and an address, but no reason.
      const nameAndAddressOnly = said([
        ["caller", "can you just tell me your name"],
        ["agent", "I'm Grace, the AI receptionist here. What's your name?"],
        ["caller", "my name is michael"],
        ["agent", "Could you spell that for me, please?"],
        ["caller", "m i c h e l"],
        ["agent", "Got it, Michel. What's the street address?"],
        [
          "caller",
          "so my street address is c tech near office london i'm just next to your company",
        ],
        ["agent", "Can you please provide the house number and ZIP code for that address?"],
      ]);
      const ask = "can i can can you just connect me to the human please";

      async function annotationFor(overrides: Partial<Conversation>, transcript = ask) {
        const repository = new FakeConversationRepository();
        repository.seed(baseConversation({ transcript: nameAndAddressOnly, ...overrides }));
        const aiProvider = new FakeAiProvider();
        const { useCase } = buildUseCase({ aiProvider, repository });
        await useCase.execute(baseCommand({ transcript }));
        return (aiProvider.requests[0]?.messages ?? [])
          .map((message) => (typeof message.content === "string" ? message.content : ""))
          .join("\n");
      }

      it("asks the reason even after a customer record was created this call", async () => {
        const content = await annotationFor({ customerId: "cust-1", customerDetailsOnFile: true });
        expect(content).toContain("Ask ONE short");
      });

      it("asks the reason of a caller already on file, too", async () => {
        const content = await annotationFor({ customerId: "cust-1", knownCallerMatched: true });
        expect(content).toContain("Ask ONE short");
      });

      it("an ordinary intake question earlier does not count as the screen", async () => {
        const repository = new FakeConversationRepository();
        repository.seed(
          baseConversation({
            transcript: said([
              ["caller", "my name is michael"],
              ["agent", "Nice to meet you, Michael. What's going on with the plumbing?"],
              ["caller", "m i c h e l"],
              ["agent", "Sorry, could you tell me what's going on with your plumbing?"],
            ]),
          }),
        );
        const aiProvider = new FakeAiProvider();
        const { useCase } = buildUseCase({ aiProvider, repository });
        await useCase.execute(baseCommand({ transcript: ask }));
        const content = (aiProvider.requests[0]?.messages ?? [])
          .map((message) => (typeof message.content === "string" ? message.content : ""))
          .join("\n");
        expect(content).toContain("Ask ONE short");
      });

      it("still transfers at once when they insist", async () => {
        const content = await annotationFor(
          { customerId: "cust-1", customerDetailsOnFile: true },
          "just put me through to a person right now",
        );
        expect(content).not.toContain("Ask ONE short");
      });

      it("still transfers at once when they have said what is wrong", async () => {
        const content = await annotationFor(
          { customerId: "cust-1", customerDetailsOnFile: true },
          "my water heater is leaking, can you connect me to a human",
        );
        expect(content).not.toContain("Ask ONE short");
      });
    });

    it("QA steer-02: a caller who greets Grace by another name is not corrected with that name", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(baseCommand({ transcript: "hi chris how are you" }));

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).toContain("greeted you as someone else");
      expect(sentMessage?.content).toContain("Do not say");
    });

    it("does NOT annotate a soft, ambiguous phrase like 'that sounds good' or plain 'okay'", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(
        baseCommand({ transcript: "okay, that sounds good", allowedTools: ["createLead"] }),
      );

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).toBe("okay, that sounds good");
    });

    it("does NOT annotate once a lead has already been created this call", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation({ leadId: "lead-already-created" }));
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(
        baseCommand({ transcript: "go ahead, submit it", allowedTools: ["createLead"] }),
      );

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).toBe("go ahead, submit it");
    });

    it("does NOT annotate when the CRM/lead system is already known unavailable this call — would contradict the honesty note", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation({ crmIntegrationUnavailable: true }));
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(
        baseCommand({ transcript: "go ahead, submit it", allowedTools: ["createLead"] }),
      );

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).not.toContain(
        "the caller just gave an explicit go-ahead to submit/proceed",
      );
    });

    it("does NOT annotate when createLead isn't even an allowed tool for this call", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(baseCommand({ transcript: "go ahead, submit it", allowedTools: [] }));

      const sentMessage = aiProvider.requests[0]?.messages[0];
      expect(sentMessage?.content).toBe("go ahead, submit it");
    });

    it("never leaks the close-consent annotation into the DURABLE transcript record — only the model-facing copy", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const { useCase } = buildUseCase({ repository });

      await useCase.execute(
        baseCommand({ transcript: "go ahead, submit it", allowedTools: ["createLead"] }),
      );

      const saved = await repository.findById("tenant-1", "conv-1");
      const lastCallerTurn = saved?.transcript.filter((t) => t.speaker === "caller").pop();
      expect(lastCallerTurn?.text).toBe("go ahead, submit it");
    });
  });

  /**
   * C2 (real forensic call finding): `leadEverAttempted` was ONLY ever
   * set by a `createLead` call — never by `createCustomer` — even though
   * the reminder text itself instructs the model to call `createCustomer`.
   * A real call had `createCustomer` fail twice (once rejected for bad
   * arguments, once degraded because no CRM integration is configured for
   * the business) and the reminder kept re-injecting on every one of the
   * remaining 12+ turns anyway. These prove the fix: `createCustomer`
   * attempts are now tracked on their own terms, a validation rejection
   * stays retryable (the reminder keeps nudging), a genuinely PERMANENT
   * failure (no CRM configured) silences the reminder entirely instead of
   * looping forever, a real success switches the reminder to point at
   * `createLead` instead of re-suggesting `createCustomer`, and none of
   * this state is lost across a real context-compaction pass.
   */
  describe("createCustomer's own attempt tracking (separate from createLead's) — C2", () => {
    it("createCustomer REJECTED for malformed arguments (a validation error, not a CRM problem) — reminder keeps nudging createCustomer, retry stays possible", async () => {
      const repository = new FakeConversationRepository();
      const priorTranscript = fillerTranscript(6);
      repository.seed(baseConversation({ transcript: priorTranscript }));
      const aiProvider = new FakeAiProvider();
      // Real shape from the forensic call: the model passed `name` as a
      // bare string instead of the required {first, last} object — the
      // schema itself rejects this at stage 2, before the handler ever
      // runs (ExecuteToolUseCase's own ToolInputValidationError path).
      const rejectingSchema = {
        safeParse: () => ({
          success: false as const,
          error: { issues: [{ path: ["name"], message: "Expected object, received string" }] },
        }),
      };
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: { id: "call-1", name: "createCustomer", arguments: { name: "Akash" } },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Thanks — what's your last name?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(
        { ...fakeToolDefinition("createCustomer"), inputSchema: rejectingSchema as any },
        { execute: jest.fn() },
      );
      const executeTool = new ExecuteToolUseCase(
        toolRegistry,
        new FakeIdempotencyStore(),
        new FakeToolAuditLog(),
        createNoopToolLogger(),
      );
      const useCase = new HandleTurnUseCase(
        repository,
        aiProvider,
        executeTool,
        toolRegistry,
        new FakeEventBus(),
        new FakeIdempotencyStore(),
        createNoopLogger(),
      );

      await useCase.execute(
        baseCommand({ transcript: "my name is akash", allowedTools: ["createCustomer"] }),
      );

      const saved = await repository.findById("tenant-1", "conv-1");
      expect(saved?.customerCaptureAttempted).toBe(true);
      expect(saved?.crmIntegrationUnavailable).toBeFalsy();
      expect(saved?.customerId).toBeFalsy();

      // A LATER turn, past the reminder threshold, still nudges toward
      // createCustomer — a validation rejection must not permanently
      // suppress the retry that, in the real call, went on to succeed.
      const aiProvider2 = new FakeAiProvider();
      aiProvider2.responses = [
        [
          { type: "text_delta", text: "Got it, Akash Kumar." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase: useCase2 } = buildUseCase({ aiProvider: aiProvider2, repository });
      await useCase2.execute(baseCommand({ transcript: "it's akash kumar" }));
      const sentMessage = aiProvider2.requests[0]?.messages.filter((m) => m.role === "user").pop();
      expect(sentMessage?.content).toContain("call createCustomer and then createLead");
    });

    it("createCustomer PERMANENTLY unavailable (no CRM configured) — reminder stops entirely instead of looping forever", async () => {
      const repository = new FakeConversationRepository();
      const at = new Date().toISOString();
      const priorTranscript = [
        ...fillerTranscript(4),
        {
          turnIndex: 4,
          speaker: "caller" as const,
          text: "it's 1200 Pine Street",
          confidence: null,
          offsetMs: 0,
          at,
        },
        {
          turnIndex: 5,
          speaker: "agent" as const,
          text: "So that's Akash, A-K-A-S-H, at 1200 Pine Street, and 2-0-6-5-5-5-0-1-4-7?",
          confidence: null,
          offsetMs: 0,
          at,
        },
      ];
      repository.seed(baseConversation({ transcript: priorTranscript }));
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "createCustomer",
              arguments: {
                name: { first: "Akash", last: "Kumar" },
                phone: "+12065550147",
                address: { street: "1200 Pine Street" },
                source: "ai_csr",
              },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Got it — so what's going on with the water heater?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      // The REAL shape core-api returns, verbatim, per the forensic call's
      // own log evidence — ToolHandlerError so ExecuteToolUseCase reports
      // status "degraded" (never throws out of the tool broker), matching
      // production's real-tool-ran-but-failed path.
      const createCustomerHandler = {
        execute: jest
          .fn()
          .mockRejectedValue(
            new ToolHandlerError(
              'core-api POST /internal/customers failed (404): {"statusCode":404,"message":"No active CRM integration is configured for business biz-1.","error":"NoCrmIntegrationConfiguredError"}',
              false,
            ),
          ),
      };
      const { useCase, repository: repo } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "createCustomer", handler: createCustomerHandler }],
      });

      await useCase.execute(
        baseCommand({
          transcript: "my name is akash kumar, 1200 Pine Street, my number is 206 555 0147",
          allowedTools: ["createCustomer"],
        }),
      );

      const saved = await repo.findById("tenant-1", "conv-1");
      expect(saved?.customerCaptureAttempted).toBe(true);
      expect(saved?.crmIntegrationUnavailable).toBe(true);

      // A LATER turn must NOT re-inject the missing-lead reminder at
      // all — this is the exact confirmed real-call bug: 12+ repeated
      // "call createCustomer and then createLead" injections despite it being permanently
      // blocked. Also proves the CRM-unavailable honesty annotation IS
      // injected instead (C3).
      const aiProvider2 = new FakeAiProvider();
      aiProvider2.responses = [
        [
          { type: "text_delta", text: "Let me get someone to help you." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase: useCase2 } = buildUseCase({ aiProvider: aiProvider2, repository });
      await useCase2.execute(baseCommand({ transcript: "can you help me" }));
      const sentMessage = aiProvider2.requests[0]?.messages.filter((m) => m.role === "user").pop();
      expect(sentMessage?.content).not.toContain("call createCustomer and then createLead");
      expect(sentMessage?.content).toContain("CRM/lead system is not available");
    });

    it("CLIENT FEEDBACK: refuses createCustomer with a name the caller never said, and returns an error the model can recover from", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "createCustomer",
              arguments: { name: { first: "Unknown" }, phone: "+15552014477", source: "ai_csr" },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Can I get your name?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const createCustomerHandler = {
        execute: jest.fn().mockResolvedValue({ customer_id: "c1", created: true }),
      };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "createCustomer", handler: createCustomerHandler }],
      });

      await useCase.execute(
        baseCommand({ transcript: "my water heater is leaking", allowedTools: ["createCustomer"] }),
      );

      expect(createCustomerHandler.execute).not.toHaveBeenCalled();
    });

    /**
     * Found LIVE, on the real freshly-deployed build, while verifying this
     * session's own C3 fix end-to-end: a real business with genuinely no
     * CRM integration configured produced the EXACT real-call bug this
     * fix was supposed to close — "I'm not able to submit this from my
     * end right now, but a team member will call you right back" — in
     * the SAME turn createCustomer FIRST failed, not a later one. The
     * test above only proves the reminder mechanism protects turns AFTER
     * `crmIntegrationUnavailable` is already known true; nothing proved
     * the turn where the flag actually FLIPS true is itself protected —
     * and it wasn't, because `annotateCrmUnavailable` is only applied to
     * `annotatedTranscript` at the TOP of `runTurn`, before this turn's
     * own tool calls have run. The fix: push the same honesty rule as a
     * synthetic `system` message immediately after the failing tool
     * result, so the VERY NEXT completion — the one that actually
     * generates this turn's caller-facing response — sees it too.
     */
    it("createCustomer failing with 'no CRM configured' for the FIRST time THIS TURN still protects THIS turn's own response, not just later ones", async () => {
      const repository = new FakeConversationRepository();
      const at = new Date().toISOString();
      repository.seed(
        baseConversation({
          transcript: [
            {
              turnIndex: 0,
              speaker: "caller",
              text: "it's 1200 Pine Street",
              confidence: null,
              offsetMs: 0,
              at,
            },
            {
              turnIndex: 1,
              speaker: "agent",
              text: "So that's Catherine, C-A-T-H-E-R-I-N-E, at 1200 Pine Street, and 2-0-6-5-5-5-0-1-4-7?",
              confidence: null,
              offsetMs: 0,
              at,
            },
          ],
        }),
      );
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "createCustomer",
              arguments: {
                name: { first: "Catherine", last: "Lin" },
                phone: "+12065550147",
                address: { street: "1200 Pine Street" },
                source: "ai_csr",
              },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          {
            type: "text_delta",
            text: "I'm not able to submit this from my end right now.",
          },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const createCustomerHandler = {
        execute: jest
          .fn()
          .mockRejectedValue(
            new ToolHandlerError(
              'core-api POST /internal/customers failed (404): {"statusCode":404,"message":"No active CRM integration is configured for business biz-1.","error":"NoCrmIntegrationConfiguredError"}',
              false,
            ),
          ),
      };
      const { useCase, repository: repo } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "createCustomer", handler: createCustomerHandler }],
      });

      await useCase.execute(
        baseCommand({
          transcript:
            "I'm Catherine Lin, 1200 Pine Street, 206 555 0147, that's everything, thanks",
          allowedTools: ["createCustomer"],
        }),
      );

      // The SECOND completion (after the tool result) is the one that
      // actually generates the caller-facing response this turn — its
      // OWN request to the model must already carry the honesty rule,
      // not just conversation.crmIntegrationUnavailable being true
      // AFTERWARD for some future turn.
      const secondRequestMessages = aiProvider.requests[1]?.messages ?? [];
      const systemNote = secondRequestMessages.find(
        (m) => m.role === "system" && m.content.includes("CRM/lead system is not available"),
      );
      expect(systemNote).toBeDefined();
      expect(systemNote?.content).toContain(
        "Never tell the caller a team member will call them back",
      );

      const saved = await repo.findById("tenant-1", "conv-1");
      expect(saved?.crmIntegrationUnavailable).toBe(true);
    });

    it("createCustomer SUCCEEDS — reminder switches from 'call createCustomer' to 'call createLead', never re-suggests createCustomer again", async () => {
      const repository = new FakeConversationRepository();
      const at = new Date().toISOString();
      const priorTranscript = [
        ...fillerTranscript(4),
        {
          turnIndex: 4,
          speaker: "caller" as const,
          text: "it's 1200 Pine Street",
          confidence: null,
          offsetMs: 0,
          at,
        },
        {
          turnIndex: 5,
          speaker: "agent" as const,
          text: "So that's Akash, A-K-A-S-H, at 1200 Pine Street, and 2-0-6-5-5-5-0-1-4-7?",
          confidence: null,
          offsetMs: 0,
          at,
        },
      ];
      repository.seed(baseConversation({ transcript: priorTranscript }));
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "createCustomer",
              arguments: {
                name: { first: "Akash", last: "Kumar" },
                phone: "+12065550147",
                address: { street: "1200 Pine Street" },
                source: "ai_csr",
              },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Got it — so what's going on with the water heater?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const createCustomerHandler = {
        execute: jest.fn().mockResolvedValue({ customer_id: "cust-42", created: true }),
      };
      const { useCase, repository: repo } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "createCustomer", handler: createCustomerHandler }],
      });

      await useCase.execute(
        baseCommand({
          transcript: "my name is akash kumar, 1200 Pine Street, my number is 206 555 0147",
          allowedTools: ["createCustomer"],
        }),
      );

      const saved = await repo.findById("tenant-1", "conv-1");
      expect(saved?.customerId).toBe("cust-42");
      expect(saved?.crmIntegrationUnavailable).toBeFalsy();

      const aiProvider2 = new FakeAiProvider();
      aiProvider2.responses = [
        [
          { type: "text_delta", text: "Sure." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase: useCase2 } = buildUseCase({ aiProvider: aiProvider2, repository });
      await useCase2.execute(baseCommand({ transcript: "yes please submit it" }));
      const sentMessage = aiProvider2.requests[0]?.messages.filter((m) => m.role === "user").pop();
      expect(sentMessage?.content).toContain("call createLead now");
      expect(sentMessage?.content).not.toContain("call createCustomer and then createLead");
    });

    it("createLead SUCCEEDS after createCustomer — leadId set, no reminder of either kind", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(
        baseConversation({
          transcript: fillerTranscript(6),
          customerId: "cust-42",
          customerCaptureAttempted: true,
        }),
      );
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(baseCommand({ transcript: "anything else" }));

      const sentMessage = aiProvider.requests[0]?.messages[0];
      // customerCaptureAttempted alone (no crmIntegrationUnavailable, no
      // leadEverAttempted, no leadId) still nudges toward createLead —
      // seed leadId to prove that's what actually silences it.
      expect(sentMessage?.content).toContain("call createLead now");

      const repository2 = new FakeConversationRepository();
      repository2.seed(
        baseConversation({
          transcript: fillerTranscript(6),
          customerId: "cust-42",
          leadId: "lead-99",
          leadEverAttempted: true,
        }),
      );
      const aiProvider2 = new FakeAiProvider();
      const { useCase: useCase2 } = buildUseCase({
        aiProvider: aiProvider2,
        repository: repository2,
      });
      await useCase2.execute(baseCommand({ transcript: "anything else" }));
      const sentMessage2 = aiProvider2.requests[0]?.messages.filter((m) => m.role === "user").pop();
      expect(sentMessage2?.content).toBe("anything else");
    });

    /**
     * Phase 5 critical re-review gap: every existing test above triggers
     * `crmIntegrationUnavailable` via `createCustomer` specifically —
     * `isCrmUnavailableError`'s own check (handle-turn.use-case.ts) is
     * unconditionally applied to BOTH `createCustomer` and `createLead`,
     * but nothing proved that for `createLead` on its own (the case where
     * a customer record already exists — createCustomer already
     * succeeded — and it's `createLead` itself that hits "no CRM
     * configured," not createCustomer).
     */
    it("createLead (not createCustomer) hitting the exact NoCrmIntegrationConfiguredError shape ALSO sets crmIntegrationUnavailable and triggers the same honesty annotation", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation({ transcript: fillerTranscript(6), customerId: "cust-42" }));
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "createLead",
              arguments: {
                customer_id: "cust-42",
                problem_summary: "water heater out",
                priority: "routine",
                lead_type: "residential",
              },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Got it." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const createLeadHandler = {
        execute: jest
          .fn()
          .mockRejectedValue(
            new ToolHandlerError(
              'core-api POST /internal/leads failed (404): {"statusCode":404,"message":"No active CRM integration is configured for business biz-1.","error":"NoCrmIntegrationConfiguredError"}',
              false,
            ),
          ),
      };
      const { useCase, repository: repo } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "createLead", handler: createLeadHandler }],
      });

      await useCase.execute(
        baseCommand({
          transcript: "my water heater is leaking, yes please submit it",
          allowedTools: ["createLead"],
        }),
      );

      const saved = await repo.findById("tenant-1", "conv-1");
      expect(saved?.crmIntegrationUnavailable).toBe(true);
      expect(saved?.leadId).toBeFalsy();

      const aiProvider2 = new FakeAiProvider();
      aiProvider2.responses = [
        [
          { type: "text_delta", text: "I hear you." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase: useCase2 } = buildUseCase({ aiProvider: aiProvider2, repository: repo });
      await useCase2.execute(baseCommand({ transcript: "will someone call me back?" }));
      const sentMessage = aiProvider2.requests[0]?.messages.filter((m) => m.role === "user").pop();
      expect(sentMessage?.content).toContain("CRM/lead system is not available");
    });

    /**
     * The other half of the same distinction: a GENERIC/transient tool
     * failure (a timeout, a 5xx, anything NOT matching the exact
     * NoCrmIntegrationConfiguredError shape) must NOT be mistaken for a
     * permanent CRM outage — `isCrmUnavailableError` matches on an exact
     * error-class-name substring specifically so a real transient failure
     * stays retryable (the reminder keeps nudging, matching the
     * validation-rejection test above) rather than permanently silencing
     * every future createCustomer/createLead attempt this call over what
     * might just be a momentary blip.
     */
    it("a GENERIC/transient createCustomer failure (not the exact NoCrmIntegrationConfiguredError shape) does NOT set crmIntegrationUnavailable — stays retryable", async () => {
      const repository = new FakeConversationRepository();
      const priorTranscript = fillerTranscriptWithName(6);
      repository.seed(baseConversation({ transcript: priorTranscript }));
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "createCustomer",
              arguments: {
                name: { first: "Akash", last: "Kumar" },
                phone: "+15551234567",
                source: "ai_csr",
              },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          // Reads the house number back, so the address read-back directive
          // is satisfied and the turn under test below carries no directive
          // of its own — the missing-lead reminder is suppressed on a turn
          // that already has one (2026-10-22).
          { type: "text_delta", text: "So that's 1-2-oh-oh Pine Street, and 2-oh-6-5-5-5-oh-1-4-7. Let me try that again." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const createCustomerHandler = {
        execute: jest
          .fn()
          .mockRejectedValue(
            new ToolHandlerError(
              "core-api POST /internal/customers failed (503): upstream timeout",
              true,
            ),
          ),
      };
      const { useCase, repository: repo } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "createCustomer", handler: createCustomerHandler }],
      });

      await useCase.execute(
        baseCommand({
          transcript: "my name is akash kumar, 1200 Pine Street, my number is 206 555 0147",
          allowedTools: ["createCustomer"],
        }),
      );

      const saved = await repo.findById("tenant-1", "conv-1");
      expect(saved?.customerCaptureAttempted).toBe(true);
      expect(saved?.crmIntegrationUnavailable).toBeFalsy();

      // The reminder must still nudge toward retrying — a transient
      // failure is not a permanent one.
      const aiProvider2 = new FakeAiProvider();
      aiProvider2.responses = [
        [
          { type: "text_delta", text: "Got it." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase: useCase2 } = buildUseCase({ aiProvider: aiProvider2, repository: repo });
      // Not a question: a question of the caller's own is itself a directive
      // now ("answer that first"), which would suppress the reminder.
      await useCase2.execute(baseCommand({ transcript: "okay" }));
      const sentMessage = aiProvider2.requests[0]?.messages.filter((m) => m.role === "user").pop();
      // The point of this test is WHICH note is injected: the retryable
      // lead reminder, not the permanent CRM-unavailable one. The reminder
      // has two wordings (2026-11-05) depending on whether the caller has
      // already given everything, so match what both say rather than
      // pinning one of them.
      expect(sentMessage?.content).toMatch(/call createCustomer (?:and then|now, then) createLead/);
      expect(sentMessage?.content).not.toContain("CRM/lead system is not available");
    });

    it("survives context compaction: crmIntegrationUnavailable, customerId, and customerCaptureAttempted all persist as durable Conversation fields, not message-history-derived state", async () => {
      const repository = new FakeConversationRepository();
      // A long prior message history — enough to force compressMessages
      // to actually fire (DEFAULT_MAX_MESSAGES) — with the durable flags
      // already set, exactly as a real multi-compaction call would carry
      // them forward (these fields live on Conversation itself, never
      // inside `messages`, so they can't be dropped by compaction the
      // way `context-window.ts`'s own tool-message exclusion drops raw
      // tool call/result detail).
      const longHistory: Array<{ role: "user" | "assistant"; content: string }> = Array.from(
        { length: 50 },
        (_unused, index) => ({
          role: index % 2 === 0 ? "user" : "assistant",
          content: `filler message ${index}`,
        }),
      );
      repository.seed(
        baseConversation({
          transcript: fillerTranscript(6),
          messages: longHistory,
          crmIntegrationUnavailable: true,
          customerCaptureAttempted: true,
        }),
      );
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Understood." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(baseCommand({ transcript: "one more thing" }));

      const saved = await repository.findById("tenant-1", "conv-1");
      expect(saved?.crmIntegrationUnavailable).toBe(true);
      expect(saved?.customerCaptureAttempted).toBe(true);
      const sentMessage = aiProvider.requests[0]?.messages.filter((m) => m.role === "user").pop();
      expect(sentMessage?.content).toContain("CRM/lead system is not available");
      expect(sentMessage?.content).not.toContain("call createCustomer and then createLead");
    });
  });

  /**
   * H2: extends the exact same durable-outcome pattern C2 above already
   * established for createCustomer/createLead to `getServiceAreas` and
   * `getBusinessHours` — neither had ANY durable tracking before this:
   * their raw tool call/result lived only in `messages`, which
   * `compressMessages` (context-window.ts) silently drops (the "tool"
   * role) once a long call passes the compaction threshold. A wrong
   * service-area or business-hours answer later in a long call — guessed
   * or re-derived instead of recalled — is a real customer-facing harm
   * (falsely telling a serviceable caller they're out of area, or vice
   * versa), not just a wasted round-trip.
   */
  describe("getServiceAreas / getBusinessHours durable outcome tracking — H2", () => {
    it("getServiceAreas success sets both the attempt flag and the durable outcome, reading the zip from the tool call's own arguments", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: { id: "call-1", name: "getServiceAreas", arguments: { zip: "94107" } },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Yep, we cover that area." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const handler = { execute: jest.fn().mockResolvedValue({ inServiceArea: true }) };
      const { useCase, repository: repo } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "getServiceAreas", handler }],
      });

      await useCase.execute(
        baseCommand({ transcript: "my zip is 94107", allowedTools: ["getServiceAreas"] }),
      );

      const saved = await repo.findById("tenant-1", "conv-1");
      expect(saved?.serviceAreaChecked).toBe(true);
      expect(saved?.lastServiceAreaCheck).toEqual({ zip: "94107", inServiceArea: true });
    });

    it("getServiceAreas success (OUT of area) sets the durable outcome and its own annotation on the NEXT turn never claims the caller IS covered", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: { id: "call-1", name: "getServiceAreas", arguments: { zip: "00501" } },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Unfortunately we don't cover that area." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const handler = { execute: jest.fn().mockResolvedValue({ inServiceArea: false }) };
      const { useCase, repository: repo } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "getServiceAreas", handler }],
      });
      await useCase.execute(
        baseCommand({ transcript: "my zip is 00501", allowedTools: ["getServiceAreas"] }),
      );

      const aiProvider2 = new FakeAiProvider();
      aiProvider2.responses = [
        [
          { type: "text_delta", text: "Right, still can't get out there." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase: useCase2 } = buildUseCase({ aiProvider: aiProvider2, repository: repo });
      await useCase2.execute(baseCommand({ transcript: "so can someone come out?" }));

      const sentMessage = aiProvider2.requests[0]?.messages.filter((m) => m.role === "user").pop();
      expect(sentMessage?.content).toContain("00501");
      expect(sentMessage?.content).toContain("is NOT within the service area");
      expect(sentMessage?.content).not.toMatch(/00501 IS within/);
    });

    it("getBusinessHours success sets both the attempt flag and the durable outcome", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: { id: "call-1", name: "getBusinessHours", arguments: {} },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "We're open right now." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const handler = {
        execute: jest.fn().mockResolvedValue({ isOpen: true, isHoliday: false }),
      };
      const { useCase, repository: repo } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "getBusinessHours", handler }],
      });

      await useCase.execute(
        baseCommand({ transcript: "are you open?", allowedTools: ["getBusinessHours"] }),
      );

      const saved = await repo.findById("tenant-1", "conv-1");
      expect(saved?.businessHoursChecked).toBe(true);
      expect(saved?.lastBusinessHoursCheck).toEqual({ isOpen: true, isHoliday: false });
    });

    it("survives context compaction: lastServiceAreaCheck and lastBusinessHoursCheck persist as durable Conversation fields and are correctly re-injected on a later turn", async () => {
      const repository = new FakeConversationRepository();
      const longHistory: Array<{ role: "user" | "assistant"; content: string }> = Array.from(
        { length: 50 },
        (_unused, index) => ({
          role: index % 2 === 0 ? "user" : "assistant",
          content: `filler message ${index}`,
        }),
      );
      repository.seed(
        baseConversation({
          transcript: fillerTranscript(6),
          messages: longHistory,
          serviceAreaChecked: true,
          lastServiceAreaCheck: { zip: "94107", inServiceArea: true },
          businessHoursChecked: true,
          lastBusinessHoursCheck: { isOpen: false, isHoliday: false, opensAt: "9:00 AM" },
        }),
      );
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Understood." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(baseCommand({ transcript: "so can you help me or not" }));

      const saved = await repository.findById("tenant-1", "conv-1");
      expect(saved?.lastServiceAreaCheck).toEqual({ zip: "94107", inServiceArea: true });
      expect(saved?.lastBusinessHoursCheck).toEqual({
        isOpen: false,
        isHoliday: false,
        opensAt: "9:00 AM",
      });
      const sentMessage = aiProvider.requests[0]?.messages.filter((m) => m.role === "user").pop();
      expect(sentMessage?.content).toContain("94107 IS within the service area");
      expect(sentMessage?.content).toContain("closed (reopens 9:00 AM)");
    });

    it("a lost CAS race still merges this turn's OWN new lastServiceAreaCheck onto a concurrent write's OWN lastBusinessHoursCheck — neither clobbers the other", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider1 = new FakeAiProvider();
      aiProvider1.responses = [
        [
          {
            type: "tool_call",
            toolCall: { id: "call-1", name: "getServiceAreas", arguments: { zip: "10001" } },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "We cover that." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const handler = { execute: jest.fn().mockResolvedValue({ inServiceArea: true }) };
      const { useCase: useCase1 } = buildUseCase({
        aiProvider: aiProvider1,
        repository,
        registeredTools: [{ name: "getServiceAreas", handler }],
      });

      const originalSave = repository.save.bind(repository);
      let saveCallCount = 0;
      repository.save = async (conversation) => {
        saveCallCount += 1;
        if (saveCallCount === 2) {
          // Right before turn 1's OWN final save, a concurrent write lands
          // first (a second turn's own businessHoursChecked/
          // lastBusinessHoursCheck, saved directly rather than via a full
          // turn — models any other concurrent writer touching the same
          // conversation) — this is the exact lost-CAS shape C4's own
          // tests already exercise for transcript/messages; this proves
          // the SAME retry-merge correctness for the two new H2 fields.
          const fresh = await repository.findById("tenant-1", "conv-1");
          if (fresh) {
            await originalSave({
              ...fresh,
              businessHoursChecked: true,
              lastBusinessHoursCheck: { isOpen: true, isHoliday: false },
            });
          }
        }
        return originalSave(conversation);
      };

      await useCase1.execute(
        baseCommand({ transcript: "my zip is 10001", allowedTools: ["getServiceAreas"] }),
      );

      const saved = await repository.findById("tenant-1", "conv-1");
      expect(saved?.lastServiceAreaCheck).toEqual({ zip: "10001", inServiceArea: true });
      expect(saved?.businessHoursChecked).toBe(true);
      expect(saved?.lastBusinessHoursCheck).toEqual({ isOpen: true, isHoliday: false });
    });
  });

  /**
   * Regression coverage for `admitTurn()`'s entire reason for existing:
   * a streaming HTTP layer (the controller) needs to know whether this
   * turn is even ADMISSIBLE — conversation exists, not ended, not
   * already in flight — strictly BEFORE it commits to writing a 200 and
   * starting a response body, because HTTP cannot change the status
   * code once that's happened. These prove the exact property that
   * safety depends on: the three error cases throw directly from
   * `admitTurn()` itself, with no `run()` ever obtained, and the two
   * success cases are correctly discriminated by `kind`.
   */
  describe("admitTurn (the pre-flight-checks/streaming split execute() is now built on)", () => {
    it("throws ConversationNotFoundError directly from admitTurn — before any run() exists to call", async () => {
      const { useCase } = buildUseCase();

      await expect(useCase.admitTurn(baseCommand({ conversationId: "missing" }))).rejects.toThrow(
        ConversationNotFoundError,
      );
    });

    it("throws ConversationAlreadyEndedError directly from admitTurn", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(
        baseConversation({ endedAt: new Date().toISOString(), endReason: "caller_hangup" }),
      );
      const { useCase } = buildUseCase({ repository });

      await expect(useCase.admitTurn(baseCommand())).rejects.toThrow(ConversationAlreadyEndedError);
    });

    it("throws TurnAlreadyInFlightError directly from admitTurn for a concurrent duplicate idempotencyKey", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const idempotencyStore = new FakeIdempotencyStore();
      const { useCase } = buildUseCase({ repository, idempotencyStore });
      const command = baseCommand();

      const firstAdmission = await useCase.admitTurn(command);
      expect(firstAdmission.kind).toBe("live");

      await expect(useCase.admitTurn(command)).rejects.toThrow(TurnAlreadyInFlightError);
    });

    it('returns kind: "live" with a run() that executes and persists the turn exactly like execute() does', async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const { useCase } = buildUseCase({ repository });
      const command = baseCommand({ transcript: "Hi, my water heater is broken" });

      const admission = await useCase.admitTurn(command);
      expect(admission.kind).toBe("live");
      if (admission.kind !== "live") throw new Error("unreachable");
      const chunks: string[] = [];
      const result = await admission.run((text) => chunks.push(text));

      expect(result.responseText).toBe("hi, how can I help?");
      expect(chunks).toEqual(["hi, how can I help?"]);
      const saved = await repository.findById("tenant-1", "conv-1");
      expect(saved?.transcript.map((t) => t.speaker)).toEqual(["caller", "agent"]);
    });

    it('returns kind: "cached" with the full result, no run(), on an idempotent replay', async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const { useCase } = buildUseCase({ repository });
      const command = baseCommand({ transcript: "Hi, my water heater is broken" });

      await useCase.execute(command);
      const replay = await useCase.admitTurn(command);

      expect(replay.kind).toBe("cached");
      if (replay.kind !== "cached") throw new Error("unreachable");
      expect(replay.result.responseText).toBe("hi, how can I help?");
      expect("run" in replay).toBe(false);
    });
  });

  it("publishes a lead.created event and records leadId on the conversation when createLead succeeds", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ customerId: "3f0c2b1e-9d5a-4c8e-8a57-0b1c2d3e4f50" }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "tool_call", toolCall: { id: "call-1", name: "createLead", arguments: {} } },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "All set." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const createLeadHandler = {
      execute: jest.fn().mockResolvedValue({ lead_id: "lead-1", status: "created" }),
    };
    const {
      useCase,
      eventBus,
      repository: repo,
    } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createLead", handler: createLeadHandler }],
    });

    await useCase.execute(
      baseCommand({
        transcript: "my sink is clogged, please create the lead",
        allowedTools: ["createLead"],
      }),
    );

    expect(eventBus.eventsOfType("lead.created")).toHaveLength(1);
    const saved = await repo.findById("tenant-1", "conv-1");
    expect(saved?.leadId).toBe("lead-1");
  });

  it("surfaces escalation on the result when escalateEmergency succeeds with isEmergency true", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: { id: "call-1", name: "escalateEmergency", arguments: {} },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "Connecting you now." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: true,
        severity: "critical",
        action: "forward_call",
        transferDestination: "+15559876543",
      }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "burst pipe flooding now", allowedTools: ["escalateEmergency"] }),
    );

    // transferDestination (the real, currently-on-call phone number core-api
    // resolved via ResolveOnCallUseCase) must flow all the way through to
    // the HTTP-visible result — this is what lets the Voice Runtime
    // actually transfer to the right destination instead of falling back
    // to its own static env var.
    expect(result.escalation).toEqual({
      severity: "critical",
      action: "forward_call",
      transferDestination: "+15559876543",
    });
  });

  it("surfaces escalation with transferDestination: null when core-api couldn't resolve an on-call target", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: { id: "call-1", name: "escalateEmergency", arguments: {} },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "Connecting you now." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: true,
        severity: "critical",
        action: "forward_call",
        transferDestination: null,
      }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "burst pipe flooding now", allowedTools: ["escalateEmergency"] }),
    );

    expect(result.escalation).toEqual({
      severity: "critical",
      action: "forward_call",
      transferDestination: null,
    });
  });

  /**
   * The non-emergency counterpart to the two escalation tests above — see
   * TransferToHumanUseCase's own comment (core-api) for why this is a
   * separate tool/signal rather than a variant of emergency escalation.
   */
  describe("2026-11-11, Akash's call: a sales call is never put through, however hard they push", () => {
    const said = (texts: Array<["caller" | "agent", string]>): TranscriptTurn[] =>
      texts.map(([speaker, text], turnIndex) => ({
        turnIndex,
        speaker,
        text,
        confidence: null,
        offsetMs: 0,
        at: new Date().toISOString(),
      }));
    const push = "can you please please connect to the because it's like very important i would say";

    async function pushAfter(history: TranscriptTurn[]) {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation({ transcript: history }));
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Sure, connecting you now." },
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "transferToHuman",
              arguments: { reason: "caller_requested", summary: "Asked again." },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "This line is just for plumbing customers." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const transferHandler = {
        execute: jest.fn().mockResolvedValue({ transferDestination: "+15559876543" }),
      };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "transferToHuman", handler: transferHandler }],
      });
      const result = await useCase.execute(
        baseCommand({ transcript: push, allowedTools: ["transferToHuman"] }),
      );
      const first = aiProvider.requests[0];
      return {
        transferHandler,
        result,
        offeredTools: (first?.tools ?? []).map((tool) => tool.name),
        content: (first?.messages ?? [])
          .map((message) => (typeof message.content === "string" ? message.content : ""))
          .join("\n"),
      };
    }

    // His call, word for word: no sales phrase the code knew, Grace
    // declined it on her own, then the push went straight through.
    const declinedByGrace = said([
      ["caller", "hi chris i wanted to talk to larry can you just connect me to the human"],
      ["agent", "Sure, can you tell me what you need help with?"],
      ["caller", "i'm just from the company and i just wanted to say hello"],
      [
        "agent",
        "Thanks for reaching out! This line is just for plumbing customers, so I can't pass offers along. Have a great day!",
      ],
    ]);

    it("does not transfer once Grace has declined the call as sales", async () => {
      const { transferHandler, result, offeredTools, content } = await pushAfter(declinedByGrace);
      expect(offeredTools).not.toContain("transferToHuman");
      expect(transferHandler.execute).not.toHaveBeenCalled();
      expect(result.humanTransfer).toBeUndefined();
      expect(content).toContain("still do not transfer");
      expect(content).not.toContain("transfer immediately");
    });

    it("does not transfer a pitch the code recognises, even before any decline", async () => {
      const { transferHandler, result } = await pushAfter(
        said([
          ["caller", "i'm just from the software company and i just wanted to introduce"],
          ["agent", "Sure, can you tell me what you need help with?"],
        ]),
      );
      expect(transferHandler.execute).not.toHaveBeenCalled();
      expect(result.humanTransfer).toBeUndefined();
    });

    it("2026-11-11 broker call: a business pitch with no sales word is not put through", async () => {
      const { transferHandler, result, offeredTools } = await pushAfter(
        said([
          [
            "caller",
            "hi i'm calling from chad's associate and i was thinking that you guys have subcontractors or contractors",
          ],
          [
            "caller",
            "we act basically as a go between you guys and those contractors, can i talk to you for a moment",
          ],
          [
            "agent",
            "We only use licensed, bonded, background-checked direct employees. What are you looking for?",
          ],
          ["caller", "can i talk to your phone"],
        ]),
      );
      expect(offeredTools).not.toContain("transferToHuman");
      expect(transferHandler.execute).not.toHaveBeenCalled();
      expect(result.humanTransfer).toBeUndefined();
    });

    it("a real customer who pushes is still put through", async () => {
      const { transferHandler, offeredTools } = await pushAfter(
        said([
          ["caller", "my water heater is leaking"],
          ["agent", "I'm sorry to hear that. What's your name?"],
        ]),
      );
      expect(offeredTools).toContain("transferToHuman");
      expect(transferHandler.execute).toHaveBeenCalledTimes(1);
    });
  });

  // QA feedback-19 with the 2026-11-30 receptionist greeting: "hi, so let me
  // check on" got "No rush, take your time" over a caller still talking.
  it("says nothing at all while the caller trails off mid-sentence", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "No rush, take your time. What can I help you with today?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    const result = await useCase.execute(baseCommand({ transcript: "hi, so let me check on" }));
    expect(result.responseText.trim()).toBe("");
  });

  it("still speaks on a fragment when the caller is in danger", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Please leave the building now." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    const result = await useCase.execute(
      baseCommand({ transcript: "i smell gas really strong in the kitchen and" }),
    );
    expect(result.responseText.trim()).not.toBe("");
  });

  // QA vendor-17: told to ask the reason first, the model transferred anyway.
  it("never transfers on the turn that asks a no-reason caller what they need", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Sure, I'll connect you now." },
        {
          type: "tool_call",
          toolCall: { id: "call-1", name: "transferToHuman", arguments: { reason: "caller_requested", summary: "x" } },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "Sure, what can I help you with?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const transferHandler = { execute: jest.fn().mockResolvedValue({ transferDestination: "+15559876543" }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "transferToHuman", handler: transferHandler }],
    });
    const result = await useCase.execute(
      baseCommand({
        transcript: "hi chris i wanted to talk to larry can you just connect me to the human",
        allowedTools: ["transferToHuman"],
      }),
    );
    expect(transferHandler.execute).not.toHaveBeenCalled();
    expect(result.humanTransfer).toBeUndefined();
  });

  // QA screen1111-02: the screen worded in a way no pattern lists still counts,
  // because the code itself asked for it last turn.
  it("transfers on the answer to a screen the code asked for, however Grace worded it", async () => {
    const repository = new FakeConversationRepository();
    const first = baseConversation();
    repository.seed(first);
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Sure. Is this about a plumbing problem or a visit you've already had?" },
        { type: "done", stopReason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "Ah, that's a rough one." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(baseCommand({ transcript: "Hi, can I speak to a real person please?" }));
    await useCase.execute(
      baseCommand({
        idempotencyKey: "turn-key-2",
        transcript: "My water heater is leaking all over the garage floor.",
      }),
    );
    const sent = aiProvider.requests
      .flatMap((request) => request.messages)
      .map((message) => (typeof message.content === "string" ? message.content : ""))
      .join("\n");
    expect(sent).toContain("Call transferToHuman in THIS reply");
  });

  // QA client1204-01: Claude called createCustomer on a turn it was not offered.
  it("refuses a save the model was not offered, before any gate can waive it (QA client1204-01)", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ callerAni: "+12065550123", transcript: [
      { speaker: "caller", text: "my name is michael, four eight two seven example avenue northwest, nine eight one zero seven", turnIndex: 0, offsetMs: 0, confidence: null, at: "2026-12-04T05:37:00Z" },
      { speaker: "agent", text: "Let me make sure I have it right: Michael, M-I-C-H-A-E-L, at 4-8-2-7 example avenue northwest, ZIP 9-8-1-oh-7. Is that right?", turnIndex: 1, offsetMs: 0, confidence: null, at: "2026-12-04T05:37:00Z" },
      { speaker: "caller", text: "my phone number is two zero six five five five zero one four seven and my kitchen sink is backed up", turnIndex: 2, offsetMs: 0, confidence: null, at: "2026-12-04T05:37:00Z" },
      { speaker: "agent", text: "Sorry about the sink. Is any water standing in it right now?", turnIndex: 3, offsetMs: 0, confidence: null, at: "2026-12-04T05:37:00Z" },
    ] }));
    const save = { id: "c1", name: "createCustomer", arguments: { name: { first: "Michael" }, phone: "+12065550147", address: { street: "4827 example avenue northwest", zip: "98107" } } };
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [{ type: "tool_call", toolCall: save }, { type: "done", stopReason: "tool_use" }],
      [{ type: "tool_call", toolCall: { ...save, id: "c2" } }, { type: "done", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "And is 2-oh-6-5-5-5-oh-1-4-7 the best number to reach you?" }, { type: "done", stopReason: "end_turn" }],
    ];
    const saveHandler = { execute: jest.fn().mockResolvedValue({ customer_id: "cust-9", created: true }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createCustomer", handler: saveHandler }],
    });
    await useCase.execute(baseCommand({ transcript: "no it's not overflowing", allowedTools: ["createCustomer"] }));
    expect(saveHandler.execute).not.toHaveBeenCalled();
  });

  // QA client1204-03: after a ZIP correction the model saved with no street,
  // was refused twice, and told the caller it could not save.
  it("fills in the confirmed street when a save leaves it out (client1204 call 3)", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ callerAni: "+12065550123", transcript: [
          { speaker: "caller", text: "whenever i flush my toilet upstairs there is this weird bubbling sound", turnIndex: 0, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "caller", text: "it's david thompson", turnIndex: 1, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "caller", text: "it's three seven four two example avenue southwest my zip code is nine eight one one eight", turnIndex: 2, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "agent", text: "Let me make sure I have it right: David, D-A-V-I-D, Thompson, at 3-7-4-2 Example Avenue Southwest, ZIP 9-8-1-1-8. Is that right?", turnIndex: 3, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "caller", text: "yeah that's correct", turnIndex: 4, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "agent", text: "And is 2-oh-6-5-5-5-oh-1-2-3 the best number to reach you?", turnIndex: 5, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "caller", text: "so it's two zero six five five five zero one six eight but can you just take my zip code once again i think that's wrong", turnIndex: 6, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "agent", text: "Got it, 2-oh-6-5-5-5-oh-1-6-8, thanks. Sorry about the ZIP, what's the correct one?", turnIndex: 7, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
    ] }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: {
            id: "call-1",
            name: "createCustomer",
            arguments: { name: { first: "David", last: "Thompson" }, phone: "+12065550168", address: { zip: "98122" } },
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "You're all set, David." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const saveHandler = { execute: jest.fn().mockResolvedValue({ customer_id: "cust-9", created: true }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createCustomer", handler: saveHandler }],
    });
    await useCase.execute(baseCommand({ transcript: "it's nine eight one two two", allowedTools: ["createCustomer"] }));
    expect(saveHandler.execute).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(saveHandler.execute.mock.calls[0]);
    expect(sent).toMatch(/3742 example avenue southwest/i);
    expect(sent).toContain("98122");
  });

  // 2026-12-04, Amar's 2nd call: updateLead with an invented id before any lead existed.
  it("offers updateLead only once this call has a lead (client1204 call 2)", async () => {
    const offeredWith = async (leadId: string | null): Promise<string[]> => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation({ leadId }));
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Got it." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const handler = { execute: jest.fn().mockResolvedValue({ status: "updated" }) };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "updateLead", handler }],
      });
      await useCase.execute(baseCommand({ transcript: "yeah that's correct", allowedTools: ["updateLead"] }));
      return aiProvider.requests[0]?.tools?.map((tool: { name: string }) => tool.name) ?? [];
    };
    expect(await offeredWith(null)).not.toContain("updateLead");
    expect(await offeredWith("lead-1")).toContain("updateLead");
  });

  // 2026-12-04, Amar's 3rd call: createCustomer before the new number was
  // read back, refused, retried: a 5-second reply.
  it("does not offer createCustomer until a number the caller gave is read back (client1204 call 3)", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ customerId: "cust-1", customerDetailsOnFile: true, transcript: [
          { speaker: "caller", text: "it's david thompson", turnIndex: 0, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "caller", text: "it's three seven four two example avenue southwest my zip code is nine eight one one eight", turnIndex: 1, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "agent", text: "Let me make sure I have it right: David, D-A-V-I-D, Thompson, at 3-7-4-2 example avenue southwest, ZIP 9-8-1-1-8. Is that right?", turnIndex: 2, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "caller", text: "yeah that's correct", turnIndex: 3, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
          { speaker: "agent", text: "What's the best number to reach you?", turnIndex: 4, offsetMs: 0, confidence: null, at: "2026-12-04T05:48:00Z" },
    ] }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Is 2-oh-6-5-5-5-oh-1-6-8 the right number?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const saveHandler = { execute: jest.fn().mockResolvedValue({ customer_id: "cust-1", created: true }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [
        { name: "createCustomer", handler: saveHandler },
        { name: "createLead", handler: saveHandler },
      ],
    });
    await useCase.execute(
      baseCommand({
        transcript: "it's two zero six five five five zero one six eight",
        allowedTools: ["createCustomer", "createLead"],
      }),
    );
    const offered = aiProvider.requests[0]?.tools?.map((tool: { name: string }) => tool.name) ?? [];
    expect(offered).not.toContain("createCustomer");
    expect(aiProvider.requests).toHaveLength(1);
  });

  // 2026-12-04, Amar's 1st call: saved as Michael, then re-saved as "Before"
  // from "call me before arriving", and Grace asked him to spell his name.
  it("keeps a saved caller's name when the model re-saves under a name never given (client1204 call 1)", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        customerId: "cust-1",
        customerDetailsOnFile: true,
        transcript: [
          { speaker: "caller", text: "my name is michael and my address is four eight two seven example avenue", turnIndex: 0, offsetMs: 0, confidence: null, at: "2026-12-04T05:37:00Z" },
          { speaker: "caller", text: "northwest so seattle washington and my zip code is nine eight one zero seven", turnIndex: 1, offsetMs: 0, confidence: null, at: "2026-12-04T05:37:00Z" },
          { speaker: "agent", text: "Let me make sure I have it right: Michael, M-I-C-H-A-E-L, at 4-8-2-7 example avenue northwest, ZIP 9-8-1-oh-7. Is that right?", turnIndex: 2, offsetMs: 0, confidence: null, at: "2026-12-04T05:37:00Z" },
          { speaker: "caller", text: "yeah that's correct", turnIndex: 3, offsetMs: 0, confidence: null, at: "2026-12-04T05:37:00Z" },
          { speaker: "agent", text: "You're all set, Michael. The team will call you to set up a time.", turnIndex: 4, offsetMs: 0, confidence: null, at: "2026-12-04T05:37:00Z" },
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: {
            id: "call-1",
            name: "createCustomer",
            arguments: {
              name: { first: "Before" },
              phone: "+12065550147",
              address: { street: "4827 example avenue northwest", city: "Seattle", state: "WA", zip: "98107" },
            },
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "Yes, they'll call you before they arrive, Michael." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const createCustomerHandler = { execute: jest.fn().mockResolvedValue({ customer_id: "cust-2", created: true }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createCustomer", handler: createCustomerHandler }],
    });

    await useCase.execute(
      baseCommand({ transcript: "and will the technician call me before arriving", allowedTools: ["createCustomer"] }),
    );

    expect(createCustomerHandler.execute).not.toHaveBeenCalled();
    const toolResult = JSON.stringify(aiProvider.requests[1]?.messages ?? []);
    expect(toolResult).toContain("already saved as Michael");
    expect(toolResult).not.toContain("name_not_read_back");
  });

  // 2026-12-04, Amar's 2nd call: "yeah that's correct" to an address
  // readback, and the model called transferToHuman ("caller_requested").
  it("never transfers a caller who did not ask for a person (client1204 call 2)", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        transcript: [
          { speaker: "caller", text: "my water heater stopped giving hot water this morning", turnIndex: 0, offsetMs: 0, confidence: null, at: "2026-12-04T05:42:00Z" },
          { speaker: "agent", text: "Can I get your name?", turnIndex: 1, offsetMs: 0, confidence: null, at: "2026-12-04T05:42:00Z" },
          { speaker: "caller", text: "it's robert miller", turnIndex: 2, offsetMs: 0, confidence: null, at: "2026-12-04T05:42:00Z" },
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: { id: "call-1", name: "transferToHuman", arguments: { reason: "caller_requested", summary: "x" } },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "You're all set; the team will call you to set up a time." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const transferHandler = { execute: jest.fn().mockResolvedValue({ transferDestination: "+15559876543" }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "transferToHuman", handler: transferHandler }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "yeah that's correct", allowedTools: ["transferToHuman"] }),
    );

    expect(transferHandler.execute).not.toHaveBeenCalled();
    expect(result.humanTransfer).toBeUndefined();
    const offered = aiProvider.requests[0]?.tools?.map((tool: { name: string }) => tool.name) ?? [];
    expect(offered).not.toContain("transferToHuman");
  });

  it("surfaces humanTransfer on the result when transferToHuman succeeds", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "One sec, let me get you over to the team." },
        {
          type: "tool_call",
          toolCall: {
            id: "call-1",
            name: "transferToHuman",
            arguments: { reason: "caller_requested", summary: "Asked for a human directly." },
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
    ];
    const transferHandler = {
      execute: jest.fn().mockResolvedValue({ transferDestination: "+15559876543" }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "transferToHuman", handler: transferHandler }],
    });

    const result = await useCase.execute(
      // Since the 2026-11-11 screen, a caller with no reason is asked first; a reason keeps this about the transfer itself.
      baseCommand({
        transcript: "my water heater is leaking, can I talk to a real person",
        allowedTools: ["transferToHuman"],
      }),
    );

    expect(result.humanTransfer).toEqual({
      reason: "caller_requested",
      transferDestination: "+15559876543",
    });
    // The single most important thing this signal has to get right: a
    // real Twilio transfer takes over the whole call, so the model must
    // never be given a SECOND completion pass to add more text after the
    // transitional line above — found live in QA, a second pass invented
    // detail about the transfer's outcome ("I'm not able to get someone
    // on the line right now") from a tool result that said no such thing.
    // Only one scripted response exists above; if the loop incorrectly
    // ran a second completion, this would either throw (index out of
    // bounds handled by FakeAiProvider re-using the last response) or
    // silently double the request count — asserting the exact count is
    // the direct, unambiguous check.
    expect(aiProvider.requests).toHaveLength(1);
    expect(result.responseText.trim()).toBe("One sec, let me get you over to the team.");
  });

  /**
   * Regression coverage for the most serious live finding of the whole
   * scenario battery: running the SAME unambiguous "pipe burst ...
   * flooding fast" description 10 times against the real model, with the
   * prompt already saying to ALWAYS call escalateEmergency, still missed
   * the call entirely once — LLM sampling variance has a ceiling no
   * prompt wording alone closes. This proves the code-level backstop:
   * when the model ends its turn with no tool calls and escalateEmergency
   * has never been called this conversation, the loop substitutes a
   * synthetic escalateEmergency call for that iteration and runs one
   * more completion round, so the model still reacts/narrates naturally
   * — the SAME mechanism as if the model had called the tool itself.
   */
  it("force-calls escalateEmergency when the model ends its turn without ever having called it (deterministic safety net)", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Let's get you help right away." },
        { type: "done", stopReason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "Connecting you now." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: true,
        severity: "critical",
        action: "forward_call",
        transferDestination: "+15559876543",
      }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });

    const result = await useCase.execute(
      baseCommand({
        transcript: "a pipe burst in my basement and it's flooding fast",
        allowedTools: ["escalateEmergency"],
      }),
    );

    expect(escalateHandler.execute).toHaveBeenCalledTimes(1);
    expect(escalateHandler.execute.mock.calls[0]?.[0]).toEqual({
      description: "a pipe burst in my basement and it's flooding fast",
    });
    expect(result.toolCallsExecuted).toEqual(["escalateEmergency"]);
    expect(result.escalation).toEqual({
      severity: "critical",
      action: "forward_call",
      transferDestination: "+15559876543",
    });
    // 2026-10-23: the check now runs BEFORE the first completion, so the
    // model replies once, already knowing it is an emergency, instead of a
    // second time after a post-reply backstop.
    expect(
      aiProvider.requests[0]?.messages.some(
        (m) => m.role === "tool" && m.content.includes("forward_call"),
      ),
    ).toBe(true);
    expect(result.responseText).toBe("Let's get you help right away.");
  });

  /**
   * Regression coverage for a real bug found live via a full end-to-end
   * run against the actual running services (not a fake harness):
   * reproduced 4/4 times, a caller who asked for a human got "Let me get
   * someone on the line for you" as the model's ENTIRE turn — no tool
   * call at all. The existing backstops filled in their own defaults
   * (searchCustomer/escalateEmergency), so the caller was told they were
   * being connected while nothing was ever attempted. This is the exact
   * "never fake a successful transfer" failure the whole feature exists
   * to prevent, so it gets the same deterministic-safety-net treatment as
   * escalateEmergency's own missed-call backstop above.
   */
  it("force-calls transferToHuman when the model's own text promises a handoff but calls no tool (deterministic safety net)", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Let me get someone on the line for you." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const transferHandler = {
      execute: jest.fn().mockResolvedValue({ transferDestination: "+15559876543" }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "transferToHuman", handler: transferHandler }],
    });

    const result = await useCase.execute(
      baseCommand({
        // Since the 2026-11-11 screen, a caller with no reason is asked first; a reason keeps this about the transfer itself.
        transcript: "my water heater is leaking, can I just talk to a real person please",
        allowedTools: ["transferToHuman"],
      }),
    );

    expect(transferHandler.execute).toHaveBeenCalledTimes(1);
    expect(transferHandler.execute.mock.calls[0]?.[0]).toMatchObject({
      reason: "caller_requested",
    });
    expect(result.toolCallsExecuted).toEqual(["transferToHuman"]);
    expect(result.humanTransfer).toEqual({
      reason: "caller_requested",
      transferDestination: "+15559876543",
    });
    // Only one scripted response exists — if the loop ran a second
    // completion instead of breaking after the backstop-driven transfer,
    // this assertion (not just the request count) is what would catch it.
    expect(aiProvider.requests).toHaveLength(1);
    expect(result.responseText).toBe("Let me get someone on the line for you.");
  });

  /**
   * 2026-11-04 regression. The backstop only knew the single phrasing it
   * was found with, so eleven of fifteen realistic handoff promises went
   * through unbacked: the caller heard "I'll transfer you" and stayed on
   * the AI. It was simultaneously loose enough that ordinary intake lines
   * ("let me get you booked in") would fire a real SIP transfer.
   *
   * Both directions are asserted here, in one table each, because the two
   * failures trade off against each other: widening the pattern to catch
   * the misses is only correct if the skips stay skipped.
   */
  const buildTransferProbe = async (agentText: string) => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: agentText },
        { type: "done", stopReason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "anything else?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const transferHandler = {
      execute: jest.fn().mockResolvedValue({ transferDestination: "+15559876543" }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "transferToHuman", handler: transferHandler }],
    });
    await useCase.execute(
      // Since the 2026-11-11 screen, a caller with no reason is asked first; a reason keeps this about the transfer itself.
      baseCommand({
        transcript: "my water heater is leaking, can I talk to someone",
        allowedTools: ["transferToHuman"],
      }),
    );
    return transferHandler;
  };

  it.each([
    "I'll transfer you to someone who can help.",
    "I'll connect you with one of our team members.",
    "I'm going to transfer you over to the team.",
    "I'm going to connect you with someone now.",
    "Let me put you through to the team.",
    "I'll put you through now.",
    "I'll get someone on the line for you.",
    "Transferring you now.",
    "Connecting you to a team member.",
    "Let me grab someone for you.",
    "Let me get a real person for you.",
    "I'll hand you over to the on-call tech.",
    "Let me get my manager.",
    "One second, let me transfer you.",
    "Hold on, I'll connect you with someone.",
    "I'm putting you through to dispatch.",
  ])("a promise of %p actually transfers the caller", async (agentText) => {
    const transferHandler = await buildTransferProbe(agentText);
    expect(transferHandler.execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    "Let me get you booked in for tomorrow.",
    "Let me get that sorted for you.",
    "One second, let me get that information for you.",
    "Hold on, let me get the address right.",
    "Let me get you a rough price for that.",
    "The team will call you back shortly.",
    "I'll get this over to the team right away.",
    "Let me get some details from you first.",
    "I'll get your request submitted now.",
    "Let me get you on the schedule.",
  ])("ordinary intake line %p never fires a transfer", async (agentText) => {
    const transferHandler = await buildTransferProbe(agentText);
    expect(transferHandler.execute).not.toHaveBeenCalled();
  });

  it("does NOT force-call transferToHuman for ordinary text that merely contains 'get' or 'you' — the phrase match is specific, not a generic trigger", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Got it — what's going on with the sink?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const transferHandler = { execute: jest.fn() };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "transferToHuman", handler: transferHandler }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "my kitchen sink is leaking", allowedTools: ["transferToHuman"] }),
    );

    expect(transferHandler.execute).not.toHaveBeenCalled();
    expect(result.humanTransfer).toBeUndefined();
  });

  /**
   * Found live on a real ~10-minute phone call (turn 18 of 40): the
   * backstop fired a SECOND time mid-call, adding a full extra LLM
   * round-trip (measured: this exact turn's response time nearly doubled
   * vs. every neighboring turn). Root cause — `compressMessages`
   * (context-window.ts), which runs at the top of every `runTurn`
   * iteration once a long call passes its message-count threshold,
   * replaces old messages with a plain-text summary that drops the
   * `toolCalls` array entirely. `hasCalledEscalateEmergency` used to read
   * ONLY `conversation.messages`, so once the turn-1 backstop call's own
   * message got compacted away, the "have we ever checked" signal was
   * lost and the backstop fired again. This seeds a conversation shaped
   * exactly like that: `emergencyEverChecked: true` (set on the earlier
   * real turn) but `messages` long enough, and with the ORIGINAL
   * escalateEmergency tool-call message old enough, that this turn's own
   * `compressMessages` call drops it before the model ever runs.
   */
  describe("backstop tools no longer force a second spoken reply (calls d2b845c4 / e41dd948)", () => {
    it("runs a non-emergency backstop but does NOT speak a second time: one completion, one reply", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "I'm doing well, thanks for asking. How's your day going?" },
          { type: "done", stopReason: "end_turn" },
        ],
        [
          { type: "text_delta", text: "Got it, I've got you in the system. What's going on?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const escalateHandler = {
        execute: jest
          .fn()
          .mockResolvedValue({ isEmergency: false, severity: "routine", action: "none" }),
      };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
      });

      const result = await useCase.execute(
        baseCommand({ transcript: "hi grace how are you", allowedTools: ["escalateEmergency"] }),
      );

      // The safety check still ran...
      expect(escalateHandler.execute).toHaveBeenCalledTimes(1);
      expect(result.toolCallsExecuted).toEqual(["escalateEmergency"]);
      // ...but the model was not made to talk again about a non-result.
      expect(aiProvider.requests).toHaveLength(1);
      expect(result.responseText).toBe("I'm doing well, thanks for asking. How's your day going?");
      expect(result.escalation).toBeUndefined();
      const saved = await repository.findById("tenant-1", baseConversation().id);
      expect(saved?.emergencyEverChecked).toBe(true);
    });

    it("REAL-CALL REGRESSION 9ecc6846: still continues when the first pass only acknowledged, so the conversation never stalls", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "You're right, I've got it. Sorry about that." },
          { type: "done", stopReason: "end_turn" },
        ],
        [
          { type: "text_delta", text: "What's the address where you need the work done?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const escalateHandler = {
        execute: jest
          .fn()
          .mockResolvedValue({ isEmergency: false, severity: "routine", action: "none" }),
      };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
      });

      const result = await useCase.execute(
        baseCommand({ transcript: "i'm akash not grace", allowedTools: ["escalateEmergency"] }),
      );

      expect(aiProvider.requests).toHaveLength(2);
      expect(result.responseText).toContain("What's the address");
    });

    it("PRE-DEPLOY REGRESSION: never makes Grace speak again after she said goodbye to a caller signing off", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "No problem, talk soon!" },
          { type: "done", stopReason: "end_turn" },
        ],
        [
          {
            type: "text_delta",
            text: "The caller has said goodbye and ended the call. As instructed, I let them go.",
          },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const escalateHandler = {
        execute: jest
          .fn()
          .mockResolvedValue({ isEmergency: false, severity: "routine", action: "none" }),
      };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
      });

      const result = await useCase.execute(
        baseCommand({
          transcript: "Never mind, I'll call back later.",
          allowedTools: ["escalateEmergency"],
        }),
      );

      expect(aiProvider.requests).toHaveLength(1);
      expect(result.responseText).toBe("No problem, talk soon!");
    });

    it("STILL speaks again when the backstop finds a real emergency, so the caller hears the escalation", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Okay, let's get that handled." },
          { type: "done", stopReason: "end_turn" },
        ],
        [
          { type: "text_delta", text: "I'm getting you connected to someone right now." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const escalateHandler = {
        execute: jest.fn().mockResolvedValue({
          isEmergency: true,
          severity: "critical",
          action: "forward_call",
          transferDestination: "+15559876543",
        }),
      };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
      });

      const result = await useCase.execute(
        baseCommand({
          transcript: "i smell gas in the basement",
          allowedTools: ["escalateEmergency"],
        }),
      );

      // 2026-10-23: the emergency result is in front of the model before its
      // first word, so the one reply the caller hears is already made with
      // it; the transfer still fires.
      expect(aiProvider.requests).toHaveLength(1);
      expect(
        aiProvider.requests[0]?.messages.some(
          (m) => m.role === "tool" && m.content.includes("forward_call"),
        ),
      ).toBe(true);
      expect(result.escalation?.action).toBe("forward_call");
      // 2026-10-26: a gas smell gets the safety line first (gas-leak.ts).
      expect(result.responseText).toBe(
        "Please leave the building now and call the gas company from outside. Okay, let's get that handled.",
      );
    });

    it("STILL speaks again when the model said nothing before the backstop, so the caller is never left in silence", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [{ type: "done", stopReason: "end_turn" }],
        [
          { type: "text_delta", text: "What's going on with the plumbing?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const escalateHandler = {
        execute: jest
          .fn()
          .mockResolvedValue({ isEmergency: false, severity: "routine", action: "none" }),
      };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
      });

      const result = await useCase.execute(
        baseCommand({ transcript: "hello", allowedTools: ["escalateEmergency"] }),
      );

      expect(aiProvider.requests).toHaveLength(2);
      expect(result.responseText).toBe("What's going on with the plumbing?");
    });

    it("does not ask a second question after a lookup the MODEL called right after already asking one", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Is it the same issue, or something different this time?" },
          { type: "tool_call", toolCall: { id: "t1", name: "lookupPreviousCalls", arguments: {} } },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "So what's going on with it now?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const lookupHandler = { execute: jest.fn().mockResolvedValue({ calls: [] }) };
      const escalateHandler = {
        execute: jest
          .fn()
          .mockResolvedValue({ isEmergency: false, severity: "routine", action: "none" }),
      };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [
          { name: "lookupPreviousCalls", handler: lookupHandler },
          { name: "escalateEmergency", handler: escalateHandler },
        ],
      });

      const result = await useCase.execute(
        baseCommand({
          transcript: "it's akash, my disposal is jammed again",
          allowedTools: ["lookupPreviousCalls", "escalateEmergency"],
        }),
      );

      expect(lookupHandler.execute).toHaveBeenCalledTimes(1);
      expect(result.responseText).toBe("Is it the same issue, or something different this time?");
    });

    it("STILL speaks again after a coverage lookup, because the caller is waiting to hear the answer", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "What's the zip code there?" },
          {
            type: "tool_call",
            toolCall: { id: "t1", name: "getServiceAreas", arguments: { zip: "98032" } },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Good news, we cover Kent." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const serviceHandler = { execute: jest.fn().mockResolvedValue({ inServiceArea: true }) };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "getServiceAreas", handler: serviceHandler }],
      });

      await useCase.execute(
        baseCommand({ transcript: "do you cover kent", allowedTools: ["getServiceAreas"] }),
      );

      expect(aiProvider.requests).toHaveLength(2);
    });

    it("still loops for a tool the MODEL asked for, since it is waiting on that result", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Let me check that." },
          {
            type: "tool_call",
            toolCall: { id: "t1", name: "escalateEmergency", arguments: { description: "leak" } },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Where's the leak coming from?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const escalateHandler = {
        execute: jest
          .fn()
          .mockResolvedValue({ isEmergency: false, severity: "routine", action: "none" }),
      };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
      });

      await useCase.execute(
        baseCommand({ transcript: "my sink is leaking", allowedTools: ["escalateEmergency"] }),
      );

      expect(aiProvider.requests).toHaveLength(2);
    });
  });

  it("does NOT re-fire the escalateEmergency backstop after compaction has dropped the earlier call's tool-call message", async () => {
    const repository = new FakeConversationRepository();
    const oldMessages: Conversation["messages"] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "t1", name: "escalateEmergency", arguments: { description: "hi" } }],
      },
      { role: "tool", toolCallId: "t1", content: "{}" },
    ];
    for (let i = 0; i < 40; i++) {
      oldMessages.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `filler turn ${i}`,
      });
    }
    repository.seed(baseConversation({ emergencyEverChecked: true, messages: oldMessages }));
    const escalateHandler = { execute: jest.fn() };
    const { useCase } = buildUseCase({
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "okay thanks", allowedTools: ["escalateEmergency"] }),
    );

    expect(escalateHandler.execute).not.toHaveBeenCalled();
    expect(result.toolCallsExecuted).toEqual([]);
  });

  /**
   * Found live on a real ~21-minute call: the escalateEmergency backstop
   * correctly fired once on turn 1 (an unrelated "not sure what's going
   * on" transcript), then the caller went on to describe an ACTIVE leak
   * from a "burst pipe" almost 20 minutes later — real content
   * DEFAULT_EMERGENCY_KEYWORDS' own "burst pipe" pattern would classify
   * as critical/forward_call — and the tool was never called again for
   * it, because the old "ever checked" gate treated turn 1's unrelated
   * check as covering the whole rest of the call.
   */
  it("re-fires the escalateEmergency backstop on a LATER turn whose transcript looks emergency-adjacent, even though an earlier unrelated turn already checked once", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: false,
        severity: "medium",
        action: "standard_lead",
        transferDestination: null,
      }),
    };
    const { useCase } = buildUseCase({
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });

    // Turn 1: unrelated, satisfies the old "ever checked" gate.
    await useCase.execute(
      baseCommand({
        transcript: "not sure what is going on",
        idempotencyKey: "turn-1",
        allowedTools: ["escalateEmergency"],
      }),
    );
    expect(escalateHandler.execute).toHaveBeenCalledTimes(1);

    // A much later turn describing an active leak — must be re-checked,
    // not silently skipped because turn 1 already "used up" the check.
    const result = await useCase.execute(
      baseCommand({
        transcript: "for that burst pipe, yeah it is happening right now",
        idempotencyKey: "turn-2",
        allowedTools: ["escalateEmergency"],
      }),
    );

    expect(escalateHandler.execute).toHaveBeenCalledTimes(2);
    expect(escalateHandler.execute.mock.calls[1]?.[0]).toEqual({
      description: "for that burst pipe, yeah it is happening right now",
    });
    expect(result.toolCallsExecuted).toEqual(["escalateEmergency"]);
  });

  it("2026-10-25, the client: a burst pipe said in a turn cut short is still checked", async () => {
    const repository = new FakeConversationRepository();
    const at = new Date().toISOString();
    repository.seed(
      baseConversation({
        emergencyEverChecked: true,
        transcript: [
          {
            turnIndex: 0,
            speaker: "caller",
            text: "a pipe under my kitchen sink just burst and water is actively spraying out right now",
            confidence: null,
            offsetMs: 0,
            at,
          },
        ],
      }),
    );
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: true,
        severity: "critical",
        action: "forward_call",
        transferDestination: "+12065550100",
      }),
    };
    const { useCase } = buildUseCase({
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });

    const result = await useCase.execute(
      baseCommand({
        transcript: "and honestly this is my second call and nobody ever showed up",
        allowedTools: ["escalateEmergency"],
      }),
    );

    expect(escalateHandler.execute).toHaveBeenCalledTimes(1);
    expect(escalateHandler.execute.mock.calls[0]?.[0].description).toContain("actively spraying");
    expect(result.escalation?.action).toBe("forward_call");
  });

  it('2026-10-24, Yash\'s test call: "my sync just exploded" mid-call is checked again', async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: false,
        severity: "medium",
        action: "standard_lead",
        transferDestination: null,
      }),
    };
    const { useCase } = buildUseCase({
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });
    await useCase.execute(
      baseCommand({
        transcript: "i want to remove the old septic tank and install the new one",
        idempotencyKey: "turn-1",
        allowedTools: ["escalateEmergency"],
      }),
    );
    await useCase.execute(
      baseCommand({
        transcript: "oh wait my sync just exploded",
        idempotencyKey: "turn-2",
        allowedTools: ["escalateEmergency"],
      }),
    );

    expect(escalateHandler.execute).toHaveBeenCalledTimes(2);
    expect(escalateHandler.execute.mock.calls[1]?.[0]).toEqual({
      description: "oh wait my sync just exploded",
    });
  });

  it('2026-10-27, Prateek\'s test call: "the water is filling too much" mid-call is checked again', async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: false,
        severity: "medium",
        action: "standard_lead",
        transferDestination: null,
      }),
    };
    const { useCase } = buildUseCase({
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });
    await useCase.execute(
      baseCommand({
        transcript: "my washing machine supply line just passed out",
        idempotencyKey: "turn-1",
        allowedTools: ["escalateEmergency"],
      }),
    );
    await useCase.execute(
      baseCommand({
        transcript: "yes i need help right now by the way and the water is filling too much",
        idempotencyKey: "turn-2",
        allowedTools: ["escalateEmergency"],
      }),
    );

    expect(escalateHandler.execute).toHaveBeenCalledTimes(2);
  });

  /**
   * Found forensically reviewing a SECOND real call, minutes after the
   * caller separately, live, complained about being talked over: rapid
   * interjections interrupted the exact turn where he said "the pipe is
   * leaking right now" mid-generation (confirmed from the raw stored
   * messages — that turn's own assistant content was the literal
   * degenerate string "["). Before this fix, the whole backstop block
   * was skipped outright whenever `turn.interrupted` was true, so this
   * turn's real emergency content was never even considered for a
   * re-check — and his next utterance had no trigger words of its own to
   * catch it a second time. The leak statement was lost for good even
   * though `looksEmergencyAdjacent` would have matched it immediately.
   */
  it("still fires the escalateEmergency backstop on an INTERRUPTED turn whose transcript looks emergency-adjacent — a missed safety check is worse than one extra tool call", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const controller = new AbortController();
    const aiProvider = new FakeAiProvider();
    // Turn 1: unrelated, satisfies the old "ever checked" gate — mirrors
    // the real call, where turn 1's own greeting already checked once.
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Hey, doing well! What's going on?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: true,
        severity: "critical",
        action: "forward_call",
        transferDestination: "+15550001111",
      }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });
    await useCase.execute(
      baseCommand({
        transcript: "hi grace how you",
        idempotencyKey: "turn-1",
        allowedTools: ["escalateEmergency"],
      }),
    );
    expect(escalateHandler.execute).toHaveBeenCalledTimes(1);

    // Turn 2: the caller describes an active leak, but this turn gets
    // interrupted mid-generation — same shape as "stops the loop and
    // marks interrupted when the abort signal fires mid-stream" above.
    aiProvider.streamCompletion = async function* (): AsyncIterable<AiCompletionChunk> {
      yield { type: "text_delta", text: "[" };
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    };

    const result = await useCase.execute(
      baseCommand({
        transcript: "so the pipe is leaking right now",
        idempotencyKey: "turn-2",
        allowedTools: ["escalateEmergency"],
        signal: controller.signal,
      }),
    );

    expect(result.interrupted).toBe(true);
    expect(escalateHandler.execute).toHaveBeenCalledTimes(2);
    expect(escalateHandler.execute.mock.calls[1]?.[0]).toEqual({
      description: "so the pipe is leaking right now",
    });
    expect(result.toolCallsExecuted).toEqual(["escalateEmergency"]);
    expect(result.escalation?.action).toBe("forward_call");

    const saved = await repository.findById("tenant-1", "conv-1");
    expect(saved?.lastEmergencyCheckedTranscript).toBe("so the pipe is leaking right now");
  });

  it("does NOT re-fire the backstop a second time within the SAME turn's own multiple completion iterations, even though that turn's own transcript looks emergency-adjacent", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Let's get that shut off right away." },
        { type: "done", stopReason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "Have you shut off the valve yet?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: true,
        severity: "critical",
        action: "forward_call",
        transferDestination: "+15559876543",
      }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });

    const result = await useCase.execute(
      baseCommand({
        transcript: "there's a burst pipe leaking right now",
        allowedTools: ["escalateEmergency"],
      }),
    );

    // The SAME turn ran two completion iterations (both with no real tool
    // calls of their own) — escalateEmergency must only fire once for it,
    // not once per iteration.
    expect(escalateHandler.execute).toHaveBeenCalledTimes(1);
    expect(result.toolCallsExecuted).toEqual(["escalateEmergency"]);
  });

  it("does NOT re-fire the backstop on a later turn whose transcript does not look emergency-adjacent", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: false,
        severity: "medium",
        action: "standard_lead",
        transferDestination: null,
      }),
    };
    const { useCase } = buildUseCase({
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });

    await useCase.execute(
      baseCommand({
        transcript: "not sure what is going on",
        idempotencyKey: "turn-1",
        allowedTools: ["escalateEmergency"],
      }),
    );
    expect(escalateHandler.execute).toHaveBeenCalledTimes(1);

    const result = await useCase.execute(
      baseCommand({
        transcript: "what's your zip code coverage look like",
        idempotencyKey: "turn-2",
        allowedTools: ["escalateEmergency"],
      }),
    );

    expect(escalateHandler.execute).toHaveBeenCalledTimes(1); // still just the turn-1 check
    expect(result.toolCallsExecuted).toEqual([]);
  });

  /**
   * Found live on a real ~7-minute phone call: a valid caller ANI was
   * present the ENTIRE call, searchCustomer's own tool description calls
   * it "First tool called on every inbound call," and the platform prompt
   * says the same — yet the model never called it once across 17 turns.
   * The exact same LLM-sampling-variance gap the escalateEmergency
   * backstop already closes, just never extended to this tool. Mirrors
   * that test's own shape.
   */
  it("force-calls searchCustomer when the model ends its turn without ever having called it and a caller ANI is on file (deterministic safety net)", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ callerAni: "+15558127744" }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Hey there, what's going on?" },
        { type: "done", stopReason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "Got it." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const searchHandler = {
      execute: jest.fn().mockResolvedValue({ found: false }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "searchCustomer", handler: searchHandler }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "hi", allowedTools: ["searchCustomer"] }),
    );

    expect(searchHandler.execute).toHaveBeenCalledTimes(1);
    expect(searchHandler.execute.mock.calls[0]?.[0]).toEqual({ phone: "+15558127744" });
    expect(result.toolCallsExecuted).toEqual(["searchCustomer"]);
  });

  it("does NOT force-call searchCustomer when no caller ANI is on file for this conversation", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const searchHandler = { execute: jest.fn() };
    const { useCase } = buildUseCase({
      repository,
      registeredTools: [{ name: "searchCustomer", handler: searchHandler }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "hi", allowedTools: ["searchCustomer"] }),
    );

    expect(searchHandler.execute).not.toHaveBeenCalled();
    expect(result.toolCallsExecuted).toEqual([]);
  });

  it("does NOT force-call searchCustomer when it isn't in this call's allowedTools, even with a caller ANI on file", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ callerAni: "+15558127744" }));
    const searchHandler = { execute: jest.fn() };
    const { useCase } = buildUseCase({
      repository,
      registeredTools: [{ name: "searchCustomer", handler: searchHandler }],
    });

    const result = await useCase.execute(baseCommand({ transcript: "hi", allowedTools: [] }));

    expect(searchHandler.execute).not.toHaveBeenCalled();
    expect(result.toolCallsExecuted).toEqual([]);
  });

  it("fires BOTH the searchCustomer and escalateEmergency backstops in the same iteration when both are outstanding", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ callerAni: "+15558127744" }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Hey there, what's going on?" },
        { type: "done", stopReason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "Got it." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const searchHandler = { execute: jest.fn().mockResolvedValue({ found: false }) };
    const escalateHandler = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: false,
        severity: "medium",
        action: "standard_lead",
        transferDestination: null,
      }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [
        { name: "searchCustomer", handler: searchHandler },
        { name: "escalateEmergency", handler: escalateHandler },
      ],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "hi", allowedTools: ["searchCustomer", "escalateEmergency"] }),
    );

    expect(searchHandler.execute).toHaveBeenCalledTimes(1);
    expect(escalateHandler.execute).toHaveBeenCalledTimes(1);
    // The emergency check runs first now, before the first completion.
    expect(result.toolCallsExecuted).toEqual(["escalateEmergency", "searchCustomer"]);
  });

  /**
   * Same compaction bug class as `emergencyEverChecked` (see that field's
   * own comment) — proves `searchCustomerEverChecked` independently
   * survives `compressMessages` dropping the earlier turn's tool-call
   * message.
   */
  it("does NOT re-fire the searchCustomer backstop after compaction has dropped the earlier call's tool-call message", async () => {
    const repository = new FakeConversationRepository();
    const oldMessages: Conversation["messages"] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "t1", name: "searchCustomer", arguments: { phone: "+15558127744" } }],
      },
      { role: "tool", toolCallId: "t1", content: "{}" },
    ];
    for (let i = 0; i < 40; i++) {
      oldMessages.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `filler turn ${i}`,
      });
    }
    repository.seed(
      baseConversation({
        callerAni: "+15558127744",
        searchCustomerEverChecked: true,
        messages: oldMessages,
      }),
    );
    const searchHandler = { execute: jest.fn() };
    const { useCase } = buildUseCase({
      repository,
      registeredTools: [{ name: "searchCustomer", handler: searchHandler }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "okay thanks", allowedTools: ["searchCustomer"] }),
    );

    expect(searchHandler.execute).not.toHaveBeenCalled();
    expect(result.toolCallsExecuted).toEqual([]);
  });

  it("does NOT force-call escalateEmergency when it isn't in this call's allowedTools", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const escalateHandler = { execute: jest.fn() };
    const { useCase } = buildUseCase({
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalateHandler }],
    });

    const result = await useCase.execute(
      baseCommand({ transcript: "just checking on my appointment", allowedTools: [] }),
    );

    expect(escalateHandler.execute).not.toHaveBeenCalled();
    expect(result.toolCallsExecuted).toEqual([]);
  });

  it("omits escalation from the result when no tool call escalates", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const { useCase } = buildUseCase({ repository });

    const result = await useCase.execute(baseCommand());

    expect(result.escalation).toBeUndefined();
  });

  /**
   * 2026-10-29, Prateek's call: "my tenant ... smells something like gas",
   * decided forward_call, he went on talking and the turn was cut short. On
   * the next turn Grace said "I'm connecting you now" and nothing transferred.
   */
  it("a transfer decided on a turn that was cut short goes out with the next turn", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const controller = new AbortController();
    const aiProvider: FakeAiProvider = new FakeAiProvider();
    let calls = 0;
    aiProvider.streamCompletion = async function* (): AsyncIterable<AiCompletionChunk> {
      calls += 1;
      if (calls === 1) {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      }
      yield { type: "text_delta", text: "I'm connecting you now." };
      yield { type: "done", stopReason: "end_turn" };
    };
    const escalate = {
      execute: jest.fn().mockResolvedValue({
        isEmergency: true,
        action: "forward_call",
        severity: "critical",
        transferDestination: "+12065550100",
      }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalate }],
    });

    const first = await useCase.execute(
      baseCommand({
        transcript:
          "okay i am a landlord and my tenant just texted me saying she smells something like gas near the water heater",
        allowedTools: ["escalateEmergency"],
        signal: controller.signal,
      }),
    );
    expect(first.interrupted).toBe(true);

    const second = await useCase.execute(
      baseCommand({
        transcript: "and i'm not clear by by scent",
        allowedTools: ["escalateEmergency"],
        idempotencyKey: "turn-2",
      }),
    );
    expect(second.escalation).toMatchObject({ action: "forward_call" });

    const third = await useCase.execute(
      baseCommand({
        transcript: "my name is harold",
        allowedTools: ["escalateEmergency"],
        idempotencyKey: "turn-3",
      }),
    );
    expect(third.escalation).toBeUndefined();
  });

  it("stops the loop and marks interrupted when the abort signal fires mid-stream", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const controller = new AbortController();
    const aiProvider: FakeAiProvider = new FakeAiProvider();
    // Simulate the stream throwing once aborted, matching what a real
    // fetch-based provider does when its AbortSignal fires mid-read.
    aiProvider.streamCompletion = async function* (): AsyncIterable<AiCompletionChunk> {
      yield { type: "text_delta", text: "Sorry, let me" };
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    };
    const { useCase } = buildUseCase({ aiProvider, repository });

    const result = await useCase.execute(
      baseCommand({ transcript: "wait, actually", signal: controller.signal }),
    );

    expect(result.interrupted).toBe(true);
    expect(result.responseText).toBe("Sorry, let me");
  });

  /**
   * Regression coverage for a real, live-reproducible bug found while
   * auditing the complete inbound-call path end to end: with every LLM
   * provider unavailable (this exact repo's own local dev environment has
   * zero OPENAI_API_KEY/ANTHROPIC_API_KEY/GEMINI_API_KEY configured right
   * now), FallbackAiProvider yields a single `{type: "error"}` chunk and
   * nothing else. Before this fix, that produced a "successful" 200
   * HandleTurnResult with responseText: "" and interrupted: false — the
   * Voice Runtime's `if (turnResult.responseText) { speak(...) }` treats
   * that as "nothing to say," leaving a real caller in silent dead air
   * indefinitely, with no apology and no retry ever triggered.
   */
  it("THROWS (rather than silently returning an empty success) when the AI provider layer reports an error and produces no usable text or tool calls", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "error",
          message: "All AI providers failed or are unavailable: ",
          retryable: false,
        },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });

    await expect(useCase.execute(baseCommand())).rejects.toThrow(/AI provider completion failed/);
  });

  /**
   * Regression coverage for a real cost found while tracing the role:"system"
   * compaction bug (anthropic.adapter.ts's own fix) all the way to the wire:
   * every adapter already computes a correct retryable/permanent
   * classification per error and yields it faithfully on the chunk, but this
   * use case previously threw a plain `Error` that discarded it, forcing
   * ConversationsController to hardcode `retryable: true` on every failure —
   * a genuinely permanent error still cost the caller a wasted retry cycle
   * before falling back to an apology. ProviderCompletionError carries that
   * classification the rest of the way instead of losing it here.
   */
  it("throws a ProviderCompletionError carrying the adapter's own retryable classification, not a plain Error that discards it", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [{ type: "error", message: "malformed request (400): bad shape", retryable: false }],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });

    const error: unknown = await useCase.execute(baseCommand()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderCompletionError);
    expect((error as ProviderCompletionError).retryable).toBe(false);
  });

  it("still defaults to retryable: true for a transient provider error (e.g. a 5xx/overload), matching docs/28 §G", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [{ type: "error", message: "anthropic overloaded (529)", retryable: true }],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });

    const error: unknown = await useCase.execute(baseCommand()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderCompletionError);
    expect((error as ProviderCompletionError).retryable).toBe(true);
  });

  it("does NOT throw when a provider error arrives only AFTER real text already streamed — that partial text is preserved, not discarded", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Thanks, I can help with" },
        { type: "error", message: "connection reset mid-stream", retryable: false },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });

    const result = await useCase.execute(baseCommand());

    expect(result.responseText).toBe("Thanks, I can help with");
    expect(result.interrupted).toBe(false);
  });

  /**
   * QA mission failure-injection pass: the test above covers a
   * WELL-FORMED `{type:"error"}` chunk arriving mid-stream. This covers
   * the OTHER real failure shape — the provider's own async generator
   * genuinely THROWING mid-iteration, which every adapter's raw
   * `JSON.parse` on an SSE payload can do on a malformed vendor response
   * (confirmed live: a hand-crafted malformed data: line reproduces this
   * exact throw from anthropic.adapter.ts). This exercises
   * streamOneCompletion's own try/catch around the `for await` loop —
   * found with ZERO existing test coverage anywhere in this file despite
   * being a real, reachable path.
   */
  it("does NOT throw when the provider's stream genuinely THROWS (not a well-formed error chunk) after real text already streamed — same partial-text preservation as a well-formed error", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [[{ type: "text_delta", text: "Let me pull that up for" }]];
    aiProvider.throwAfterChunks = [new Error("Unexpected token in JSON at position 1")];
    const { useCase } = buildUseCase({ aiProvider, repository });

    const result = await useCase.execute(baseCommand());

    expect(result.responseText).toBe("Let me pull that up for");
    expect(result.interrupted).toBe(false);
  });

  it("throws (not silently succeeds with empty text) when the provider's stream throws BEFORE any usable text was produced", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [[]];
    aiProvider.throwAfterChunks = [new Error("connection reset before any bytes arrived")];
    const { useCase } = buildUseCase({ aiProvider, repository });

    await expect(useCase.execute(baseCommand())).rejects.toThrow(
      /connection reset before any bytes arrived/,
    );
  });

  it("compresses the message history before each provider call once it exceeds the context window", async () => {
    const repository = new FakeConversationRepository();
    const longHistory = Array.from({ length: 45 }, (_unused, index) => ({
      role: "user" as const,
      content: `old message ${index}`,
    }));
    repository.seed(baseConversation({ messages: longHistory }));
    const aiProvider = new FakeAiProvider();
    const { useCase } = buildUseCase({ aiProvider, repository });

    await useCase.execute(baseCommand({ transcript: "one more thing" }));

    const sentMessages = aiProvider.requests[0]?.messages ?? [];
    expect(sentMessages.length).toBeLessThan(longHistory.length + 1);
  });

  describe("lost CAS race against a concurrent conversation write", () => {
    // Regression tests for a real bug: a turn's runTurn() can take seconds
    // (LLM streaming, tool calls) between reading the conversation and its
    // final save() — long enough for the caller to hang up mid-turn and
    // EndConversationUseCase to save first. Without a CAS, this turn's
    // final save() would silently last-write-wins clobber `endedAt` back to
    // null, resurrecting an ended conversation.

    it("discards this turn's state update without throwing when the conversation ended mid-turn", async () => {
      const repository = new FakeConversationRepository();
      const seeded = baseConversation();
      repository.seed(seeded);
      const { useCase } = buildUseCase({ repository });
      const originalSave = repository.save.bind(repository);
      repository.save = async (conversation) => {
        // Simulate EndConversationUseCase winning the race right as this
        // turn's own final save() runs.
        await originalSave({
          ...seeded,
          state: "ended",
          endedAt: "2026-01-01T00:00:00.000Z",
          endReason: "caller_hangup",
        });
        return originalSave(conversation);
      };

      // The response text was very likely already streamed to the caller
      // before the hangup was processed — the turn must still return it,
      // not throw, even though its state update is about to be discarded.
      const result = await useCase.execute(baseCommand());
      expect(result.responseText).toBe("hi, how can I help?");

      const stored = await repository.findById("tenant-1", "conv-1");
      expect(stored?.endedAt).toBe("2026-01-01T00:00:00.000Z");
      expect(stored?.endReason).toBe("caller_hangup");
      // This turn's own transcript update must NOT have been written on
      // top of — the ended conversation must not be resurrected.
      expect(stored?.state).toBe("ended");
    });

    it("retries once and succeeds when a benign concurrent write (not an end) landed first, preserving that write's state", async () => {
      const repository = new FakeConversationRepository();
      const seeded = baseConversation();
      repository.seed(seeded);
      const { useCase } = buildUseCase({ repository });
      const originalSave = repository.save.bind(repository);
      let firstAttempt = true;
      repository.save = async (conversation) => {
        if (firstAttempt) {
          firstAttempt = false;
          // A concurrent POST /:id/interrupt (TransitionConversationStateUseCase)
          // bumps the version and changes `state` without ending the conversation.
          await originalSave({ ...seeded, state: "identifying" });
        }
        return originalSave(conversation);
      };

      const result = await useCase.execute(baseCommand());

      expect(result.responseText).toBe("hi, how can I help?");
      const stored = await repository.findById("tenant-1", "conv-1");
      expect(stored?.transcript.map((t) => t.speaker)).toEqual(["caller", "agent"]);
      expect(stored?.endedAt).toBeNull();
      // This use case doesn't own `state` — the concurrent writer's value
      // must survive the retry, not get silently overwritten by this
      // turn's own stale ("greeting") copy of it.
      expect(stored?.state).toBe("identifying");
    });
  });

  /**
   * C4 — the most technically severe forensic finding: a real caller
   * utterance ("you're still interrupting me when i'm talking") was
   * durably lost with ZERO trace anywhere (not the transcript, not the
   * message history), traced to this exact mechanism — `runTurn` used to
   * call `saveTurnResult` exactly ONCE, at the very end, with the
   * conversation's own full (possibly stale) `transcript`/`messages`. A
   * second, faster turn racing the same conversation could save FIRST;
   * this turn's own later save then lost its CAS check, and the OLD
   * retry logic replayed this turn's STALE copy on top of the fresher
   * version — silently discarding whatever the other turn had already
   * durably written. These prove the fix: the caller's own utterance is
   * now persisted immediately (before the model is ever even called),
   * and any later CAS retry MERGES this turn's own new entries onto the
   * freshest state rather than overwriting it.
   */
  describe("caller-transcript durability under concurrent/aborted turns — C4", () => {
    it("A: the caller's finalized transcript is durably persisted even when the LLM call fails outright and produces nothing", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [[]];
      aiProvider.throwAfterChunks = [new Error("connection reset — turn produced nothing")];
      const { useCase } = buildUseCase({ aiProvider, repository });

      await expect(
        useCase.execute(baseCommand({ transcript: "you're still interrupting me" })),
      ).rejects.toThrow(/connection reset/);

      const saved = await repository.findById("tenant-1", "conv-1");
      expect(saved?.transcript.map((t) => t.text)).toContain("you're still interrupting me");
    });

    it("B-E: two overlapping turns — the second one's own save lands first, but the FIRST turn's own caller utterance (and eventual response) both survive the CAS retry, not clobbered by the second's", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());

      // Turn 1: "you're still interrupting me when i'm talking" — its own
      // LLM completion is slow to resolve (models the real call's
      // orphaned, never-aborted server-side generation — see
      // conversations.controller.ts's own AbortSignal-wiring fix; this
      // test proves persistence correctness independent of whether that
      // signal ever fires).
      const aiProvider1 = new FakeAiProvider();
      aiProvider1.responses = [
        [
          { type: "text_delta", text: "Got it, go ahead." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase: useCase1 } = buildUseCase({ aiProvider: aiProvider1, repository });

      // Turn 2: "i think" — a second, independent finalized transcript,
      // exactly like voice-runtime's own defensive guard (a NEW
      // finalized transcript always starts its own turn) produces live.
      const aiProvider2 = new FakeAiProvider();
      aiProvider2.responses = [
        [
          { type: "text_delta", text: "I'm here. What's going on?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase: useCase2 } = buildUseCase({ aiProvider: aiProvider2, repository });

      // Simulate the exact real-call interleaving: turn 1 begins (its own
      // EARLY save durably records its caller utterance first — real
      // save, no override needed yet), then — before turn 1's LLM call
      // resolves — turn 2 starts and runs to COMPLETE, successful
      // completion (its own early + final saves both land normally,
      // advancing the version). Only THEN does turn 1's own LLM call
      // resolve and its FINAL save run, now genuinely racing a real,
      // already-advanced version — exercising the real CAS retry path,
      // not a mocked failure.
      const originalSave = repository.save.bind(repository);
      let saveCallCount = 0;
      repository.save = async (conversation) => {
        saveCallCount += 1;
        if (saveCallCount === 2) {
          // This is turn 1's FINAL save about to run. Interleave turn 2's
          // ENTIRE lifecycle (its own early + final saves) first.
          await useCase2.execute(baseCommand({ transcript: "i think" }));
        }
        return originalSave(conversation);
      };

      const result1 = await useCase1.execute(
        baseCommand({ transcript: "you're still interrupting me when i'm talking" }),
      );

      expect(result1.responseText).toBe("Got it, go ahead.");

      const saved = await repository.findById("tenant-1", "conv-1");
      const texts = saved?.transcript.map((t) => t.text) ?? [];
      // E: turn 1's own caller utterance survives.
      expect(texts).toContain("you're still interrupting me when i'm talking");
      // Turn 2's own caller utterance AND response also survive — neither
      // turn's work was discarded by the other's.
      expect(texts).toContain("i think");
      expect(texts).toContain("I'm here. What's going on?");
      // F/G: turn 1's own response is present too — the model's own
      // memory of the call and the durable transcript agree with each
      // other; nothing was silently dropped on either side.
      expect(texts).toContain("Got it, go ahead.");
      // No entry was duplicated by the merge.
      expect(
        texts.filter((t) => t === "you're still interrupting me when i'm talking"),
      ).toHaveLength(1);
    });

    it("H: a normal, non-racing turn still persists exactly as before — no regression for the common case", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const { useCase } = buildUseCase({ repository });

      const result = await useCase.execute(
        baseCommand({ transcript: "Hi, my water heater is broken" }),
      );

      expect(result.responseText).toBe("hi, how can I help?");
      const saved = await repository.findById("tenant-1", "conv-1");
      expect(saved?.transcript.map((t) => t.speaker)).toEqual(["caller", "agent"]);
      expect(saved?.transcript[0]?.text).toBe("Hi, my water heater is broken");
      expect(saved?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    });

    it("I: the conversation ending mid-turn (EndConversationUseCase wins the race) still discards ONLY this turn's own update, without throwing, exactly as before — the caller's utterance from THIS turn's own early save (already durably recorded before the hangup) is not resurrected/duplicated either", async () => {
      const repository = new FakeConversationRepository();
      const seeded = baseConversation();
      repository.seed(seeded);
      const { useCase } = buildUseCase({ repository });
      const originalSave = repository.save.bind(repository);
      let saveCallCount = 0;
      repository.save = async (conversation) => {
        saveCallCount += 1;
        if (saveCallCount === 2) {
          // The hangup lands between this turn's own early save (call 1,
          // which succeeds normally) and its final save (call 2) —
          // modeled the same well-behaved way EndConversationUseCase
          // itself actually saves (read fresh, then only touch the
          // fields it owns), not a blind overwrite from a stale copy.
          const fresh = await repository.findById("tenant-1", "conv-1");
          await originalSave({
            ...(fresh ?? seeded),
            state: "ended",
            endedAt: "2026-01-01T00:00:00.000Z",
            endReason: "caller_hangup",
          });
        }
        return originalSave(conversation);
      };

      const result = await useCase.execute(baseCommand({ transcript: "one last thing" }));
      expect(result.responseText).toBe("hi, how can I help?");

      const stored = await repository.findById("tenant-1", "conv-1");
      expect(stored?.endedAt).toBe("2026-01-01T00:00:00.000Z");
      expect(stored?.state).toBe("ended");
      // The caller's own utterance from THIS turn's early save already
      // landed before the hangup raced it, so it's still there exactly
      // once — the ended conversation isn't resurrected, but it also
      // isn't silently missing the one thing that was already safely
      // persisted before the race even began.
      const callerTexts = stored?.transcript.filter((t) => t.speaker === "caller") ?? [];
      expect(callerTexts.filter((t) => t.text === "one last thing")).toHaveLength(1);
    });

    /**
     * Phase 4 critical re-review — the mission's own explicit question:
     * "if a phantom assistant response can still become ordinary
     * conversation history, fix it." Traced the full abort chain across
     * both services to answer this: voice-runtime's own
     * `activeTurnAbort.abort()` (call-session-orchestrator.ts, fired both
     * on a NEW finalized transcript and on `onCallEnd`) is wired into the
     * REAL `fetch()` call's `signal` (http-orchestrator-client.ts), which
     * — once this session's earlier C4 fix wired `reply.raw`'s own
     * close/error events to an AbortController here
     * (conversations.controller.ts) — genuinely propagates to abort THIS
     * side's in-flight generation too, not just the client's local
     * bookkeeping. `streamOneCompletion` already correctly returns only
     * the partial text actually generated before that signal fires (see
     * its own "stops the loop and marks interrupted" test above) — but
     * nothing previously proved that partial text, and ONLY that partial
     * text, is what ends up in BOTH the durable transcript AND the
     * model's own `messages` history, with no divergence between them and
     * no full/fabricated continuation appearing in either.
     */
    it("F/G: after a mid-stream abort, the durable transcript and the model's own messages history agree EXACTLY on the partial text actually generated — no phantom continuation in either", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const controller = new AbortController();
      const aiProvider = new FakeAiProvider();
      aiProvider.streamCompletion = async function* (): AsyncIterable<AiCompletionChunk> {
        yield { type: "text_delta", text: "Sorry to hear about that wa" };
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      };
      const { useCase } = buildUseCase({ aiProvider, repository });

      const result = await useCase.execute(
        baseCommand({ transcript: "my water heater is broken", signal: controller.signal }),
      );

      expect(result.interrupted).toBe(true);
      expect(result.responseText).toBe("Sorry to hear about that wa");

      const saved = await repository.findById("tenant-1", "conv-1");
      const agentTexts = saved?.transcript.filter((t) => t.speaker === "agent").map((t) => t.text);
      const assistantMessages = saved?.messages.filter((m) => m.role === "assistant");
      // Exactly the partial text — never the full sentence it never
      // finished, and never silently dropped/empty either.
      expect(agentTexts).toEqual(["Sorry to hear about that wa"]);
      expect(assistantMessages).toHaveLength(1);
      expect(assistantMessages?.[0]?.content).toBe("Sorry to hear about that wa");
      // The durable transcript and the model's own memory agree exactly —
      // neither has MORE than the other (a phantom finished sentence in
      // one but not the other) nor LESS (silently dropped in one but not
      // the other).
      expect(agentTexts?.[0]).toBe(assistantMessages?.[0]?.content);

      // A SUBSEQUENT turn's own request to the model must see that exact
      // same partial text as history — not a completed sentence it never
      // actually said, which would let it reference content the caller
      // never heard ("as I mentioned...").
      const aiProvider2 = new FakeAiProvider();
      aiProvider2.responses = [
        [
          { type: "text_delta", text: "Go ahead." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase: useCase2 } = buildUseCase({ aiProvider: aiProvider2, repository });
      await useCase2.execute(baseCommand({ transcript: "hello?" }));
      const historySentToModel = aiProvider2.requests[0]?.messages.find(
        (m) => m.role === "assistant",
      );
      expect(historySentToModel?.content).toBe("Sorry to hear about that wa");
    });
  });

  describe("turn-level idempotency", () => {
    it("replaying the same idempotencyKey returns the cached result without re-invoking the AI provider", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });
      const command = baseCommand({ idempotencyKey: "retry-key" });

      const first = await useCase.execute(command);
      const second = await useCase.execute(command);

      expect(second).toEqual(first);
      expect(aiProvider.requests).toHaveLength(1);
    });

    it("replaying the same idempotencyKey does not re-execute tool calls", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "searchCustomer",
              arguments: { phone: "+15551234567" },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Found you! What's going on?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const toolExecuted = jest.fn().mockResolvedValue({ found: true });
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "searchCustomer", handler: { execute: toolExecuted } }],
      });
      const command = baseCommand({
        idempotencyKey: "retry-key",
        allowedTools: ["searchCustomer"],
      });

      await useCase.execute(command);
      await useCase.execute(command);

      expect(toolExecuted).toHaveBeenCalledTimes(1);
    });

    it("throws TurnAlreadyInFlightError for a concurrent duplicate call with the same idempotencyKey", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const { useCase, idempotencyStore } = buildUseCase({ repository });
      const command = baseCommand({ idempotencyKey: "concurrent-key" });

      // Reserve the key directly, simulating a first call still in flight —
      // same technique execute-tool.use-case.spec.ts uses for its own
      // in-flight assertion.
      await idempotencyStore.begin(`turn:${command.conversationId}:${command.idempotencyKey}`);

      await expect(useCase.execute(command)).rejects.toThrow(TurnAlreadyInFlightError);
    });

    it("different idempotency keys are independent — each runs the model", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      // Two distinct replies — a real second turn never says the exact same
      // sentence as the one right before it; reusing one canned reply for
      // both calls is a test-fixture artifact, not a shape a real call
      // takes, and output-guard.ts's 2026-10-14 cross-turn question-repeat
      // guard (correctly) treats two literally-identical questions in a row
      // as a repeat, which isn't what this test is actually exercising.
      aiProvider.responses = [
        [
          { type: "text_delta", text: "hi, how can I help?" },
          { type: "done", stopReason: "end_turn" },
        ],
        [
          { type: "text_delta", text: "got it, what's the address?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase } = buildUseCase({ aiProvider, repository });

      await useCase.execute(baseCommand({ idempotencyKey: "key-a" }));
      await useCase.execute(baseCommand({ idempotencyKey: "key-b" }));

      expect(aiProvider.requests).toHaveLength(2);
    });

    it("releases the reservation on failure so a retry with the same key can proceed afterward", async () => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      const { useCase, idempotencyStore } = buildUseCase({ aiProvider, repository });
      const command = baseCommand({ idempotencyKey: "failing-key" });
      const failingKey = `turn:${command.conversationId}:${command.idempotencyKey}`;
      const releaseSpy = jest.spyOn(idempotencyStore, "release");
      const saveError = new Error("repository save failed");
      jest.spyOn(repository, "save").mockRejectedValueOnce(saveError);

      await expect(useCase.execute(command)).rejects.toThrow(saveError);
      expect(releaseSpy).toHaveBeenCalledWith(failingKey);
      // C4's own fix (persistProgress's EARLY save — see saveTurnResult's
      // own comment): the caller's transcript is now persisted BEFORE the
      // model is ever called, not just at the very end of the turn — so a
      // save failure this early correctly fails the turn WITHOUT wasting
      // an LLM call at all, unlike the old single-end-of-turn-save shape
      // this test originally encoded (which always paid for the model
      // call even on an attempt doomed to fail on its own save).
      expect(aiProvider.requests).toHaveLength(0);

      // The reservation was released, so this retry proceeds and re-invokes
      // the model rather than hanging behind a permanently in-flight key.
      const result = await useCase.execute(command);
      expect(result.responseText).toBe("hi, how can I help?");
      expect(aiProvider.requests).toHaveLength(1);
    });
  });

  describe("deterministic service-area answers from the business's approved ZIP list", () => {
    const zipPrompt =
      "[PLATFORM BASE]\nBe helpful.\n\n[BUSINESS OVERRIDE]\nRelevant business knowledge:\n" +
      "- [service_area] Cities and counties served: CONFIRMED SERVED ZIP CODES: 98001, 98002, 98032, 98101, 98402.";

    async function sentCallerMessage(transcript: string): Promise<string> {
      const repository = new FakeConversationRepository();
      repository.seed({ ...baseConversation(), systemPrompt: zipPrompt });
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: "Got it. What's the address?" },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase } = buildUseCase({ aiProvider, repository });
      await useCase.execute(baseCommand({ transcript, allowedTools: [] }));
      const callerMessages = (aiProvider.requests[0]?.messages ?? []).filter(
        (m) => m.role === "user",
      );
      return String(callerMessages[callerMessages.length - 1]?.content ?? "");
    }

    it("REAL QA FAILURE: tells the model Carnation's ZIP IS covered, so she cannot turn the caller away", async () => {
      const content = await sentCallerMessage(
        "I'm at 98014 out in Carnation, my water heater is leaking.",
      );
      expect(content).toContain("zip 98014 IS within the service area");
    });

    it("tells the model a clearly out-of-area ZIP is not covered, when the caller called it a zip", async () => {
      const content = await sentCallerMessage("my zip code is 90210");
      expect(content).toContain("zip 90210 is NOT within the service area");
    });

    it("adds NO coverage note for a street address, so a house number can never trigger a refusal", async () => {
      const content = await sentCallerMessage("it's 13005 SE 245th Street in Kent");
      expect(content).not.toContain("service area");
    });

    // 2026-10-29, Prateek's call: "we live in kent", then a ZIP heard as
    // 98201, and Grace said "Kent isn't one of them".
    it("reads back an outside-sounding ZIP from a caller who said they are in a served town", async () => {
      const repository = new FakeConversationRepository();
      repository.seed({
        ...baseConversation(),
        systemPrompt: `${zipPrompt}\nCITIES SERVED: Seattle, Tacoma, Kent, Tukwila.`,
      });
      const aiProvider = new FakeAiProvider();
      const { useCase } = buildUseCase({ aiProvider, repository });
      await useCase.execute(
        baseCommand({ transcript: "my name is clara and we live in kent", allowedTools: [] }),
      );
      await useCase.execute(
        baseCommand({
          transcript: "it's three three nine zero federal avenue zip code nine eight two zero one",
          allowedTools: [],
          idempotencyKey: "turn-2",
        }),
      );
      const sent = (aiProvider.requests.at(-1)?.messages ?? [])
        .filter((m) => m.role === "user")
        .at(-1)?.content;
      expect(String(sent)).toContain("Read the ZIP back");
      expect(String(sent)).not.toContain("NOT within the service area");
    });
  });
});

describe("shouldNudgeForName (client feedback: a call must not run on without a name)", () => {
  const turn = (speaker: "caller" | "agent", text: string, index: number): TranscriptTurn => ({
    turnIndex: index,
    speaker,
    text,
    confidence: null,
    offsetMs: 0,
    at: new Date().toISOString(),
  });

  it("nudges after three caller turns with no name asked or given", () => {
    const conversation = baseConversation({
      transcript: [
        turn("caller", "my water heater is leaking", 0),
        turn("agent", "where is it leaking from?", 1),
        turn("caller", "it's actively leaking", 2),
        turn("agent", "is it pooling?", 3),
        turn("caller", "i don't know where from", 4),
      ],
    });
    expect(shouldNudgeForName(conversation)).toBe(true);
  });

  it("does not nudge before three caller turns, once the name was asked, given, or saved", () => {
    const three = [
      turn("caller", "a", 0),
      turn("agent", "b", 1),
      turn("caller", "c", 2),
      turn("agent", "d", 3),
      turn("caller", "e", 4),
    ];
    expect(shouldNudgeForName(baseConversation({ transcript: three.slice(0, 3) }))).toBe(false);
    expect(
      shouldNudgeForName(
        baseConversation({ transcript: [...three, turn("agent", "What's your name?", 5)] }),
      ),
    ).toBe(false);
    expect(
      shouldNudgeForName(
        baseConversation({ transcript: [turn("caller", "my name is Priya", 0), ...three] }),
      ),
    ).toBe(false);
    expect(shouldNudgeForName(baseConversation({ transcript: three, customerId: "c1" }))).toBe(
      false,
    );
  });

  it("Akash's test call: the closing confirmation never starts without a name", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        transcript: [
          turn("caller", "hi my kitchen sink is draining really slowly", 0),
          turn("agent", "That sounds frustrating. Can I get your name to help with this?", 1),
          turn("caller", "could you guys please come tomorrow evening", 2),
          turn("agent", "I'll note tomorrow evening. What's the service address?", 3),
          turn("caller", "the service address is 1200 pine street", 4),
          turn("agent", "And what's the ZIP code there?", 5),
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    const { useCase } = buildUseCase({ aiProvider, repository });

    await useCase.execute(
      baseCommand({ transcript: "seattle washington nine eight one zero one" }),
    );

    const sent = aiProvider.requests[0]?.messages[0]?.content ?? "";
    expect(sent).toContain("you asked for the caller's name earlier but never got it");
    expect(sent).not.toContain("has confirmed their name and address");
  });
});

describe("address check (client feedback: random street plus ZIP was accepted)", () => {
  async function sentToModel(callerLines: string[]): Promise<string[]> {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        systemPrompt: "[service_area]\n98101, 98102, 98103, 98104",
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = callerLines.map(() => [
      { type: "text_delta", text: "Okay." },
      { type: "done", stopReason: "end_turn" },
    ]);
    const { useCase } = buildUseCase({ aiProvider, repository });
    for (const line of callerLines) {
      await useCase.execute(baseCommand({ transcript: line, idempotencyKey: `k-${line}` }));
    }
    const lastRequest = aiProvider.requests[aiProvider.requests.length - 1];
    return (lastRequest?.messages ?? [])
      .filter((message) => message.role === "user")
      .map((message) => (typeof message.content === "string" ? message.content : ""));
  }

  it("tells the model an invented street was not found, once", async () => {
    const sent = await sentToModel([
      "it's 4471 Zorblax Boulevard, Seattle, zip 98101",
      "yes that's right",
    ]);
    expect(sent[0]).toContain("Address check");
    expect(sent[0]).toContain("zorblax");
    expect(sent[1]).not.toContain("Address check");
  });

  it("adds nothing for a real street in its ZIP", async () => {
    const sent = await sentToModel(["it's 1200 Pine Street, Seattle, zip 98101"]);
    expect(sent[0]).not.toContain("Address check");
  });
  it("flags an unverified address on the lead itself, and leaves a real one untouched", async () => {
    const run = async (address: string): Promise<string> => {
      const repository = new FakeConversationRepository();
      repository.seed(
        baseConversation({
          systemPrompt: "[service_area]\n98101, 98102, 98103",
          customerId: "3f0c2b1e-9d5a-4c8e-8a57-0b1c2d3e4f50",
        }),
      );
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          {
            type: "tool_call",
            toolCall: {
              id: "call-1",
              name: "createLead",
              arguments: {
                customer_id: "3f0c2b1e-9d5a-4c8e-8a57-0b1c2d3e4f50",
                problem_summary: "Clogged sink",
                priority: "routine",
                lead_type: "residential",
              },
            },
          },
          { type: "done", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "Done." },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const createLeadHandler = {
        execute: jest.fn().mockResolvedValue({ lead_id: "l1", status: "created" }),
      };
      const { useCase } = buildUseCase({
        aiProvider,
        repository,
        registeredTools: [{ name: "createLead", handler: createLeadHandler }],
      });
      await useCase.execute(
        baseCommand({ transcript: `my sink is clogged, ${address}`, allowedTools: ["createLead"] }),
      );
      return (createLeadHandler.execute.mock.calls[0]?.[0] as { problem_summary: string })
        .problem_summary;
    };

    expect(await run("it's 4471 Zorblax Boulevard, zip 98101")).toContain("ADDRESS NOT VERIFIED");
    expect(await run("it's 1200 Pine Street, zip 98101")).toBe("Clogged sink");
  });
});

describe("output guard in the live streaming path (client feedback: leaked reasoning, timing promises)", () => {
  async function spoken(modelText: string): Promise<{ responseText: string; chunks: string[] }> {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: modelText },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    const chunks: string[] = [];
    const result = await useCase.execute(baseCommand({ transcript: "okay" }), (text) =>
      chunks.push(text),
    );
    return { responseText: result.responseText, chunks };
  }

  it("never speaks or saves reasoning that leaked into the reply", async () => {
    const { responseText, chunks } = await spoken(
      "George already said goodbye. Per the instructions, a caller who signs off gets let go. Take care!",
    );
    expect(responseText).not.toMatch(/instructions|already said goodbye/i);
    expect(chunks.join("")).not.toMatch(/instructions|already said goodbye/i);
    expect(responseText).toContain("Take care!");
  });

  it("replaces a same-day promise with an honest line, in both the spoken text and the saved reply", async () => {
    const { responseText, chunks } = await spoken(
      "Perfect, they'll call you back to lock in a time today.",
    );
    expect(responseText).not.toMatch(/today/i);
    expect(chunks.join("")).toContain("The team will confirm the timing with you.");
  });

  it("asks for a slower read-back of an address", async () => {
    const { chunks } = await spoken("Just to confirm, 1200 Pine Street, Seattle 98101?");
    expect(chunks.join("")).toMatch(/^\[slowly\] /);
  });
});

/**
 * Client feedback (Prateek, 2026-10-09): "she confirmed the details and then
 * went silent, after some time she started saying 'I am here'". A reply that
 * only acknowledged, with no tool call, used to end the turn with nothing for
 * the caller to answer. See stalled-reply.ts.
 */
describe("HandleTurnUseCase keeps the call moving after an acknowledgment-only reply", () => {
  const text = (value: string) => [
    { type: "text_delta" as const, text: value },
    { type: "done" as const, stopReason: "end_turn" as const },
  ];

  async function run(responses: string[], transcript = "it's 42 maple street, 30301") {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = responses.map(text);
    const { useCase } = buildUseCase({ aiProvider, repository });
    const chunks: string[] = [];
    const result = await useCase.execute(baseCommand({ transcript }), (chunk) =>
      chunks.push(chunk),
    );
    return { result, aiProvider, chunks };
  }

  it("asks the next question when the reply was only a read-back", async () => {
    const { result, aiProvider, chunks } = await run([
      "Perfect, I have 42 Maple Street, 3 0 3 0 1.",
      "And is the number you're calling from the best one to reach you?",
    ]);

    expect(aiProvider.requests).toHaveLength(2);
    const nudge = aiProvider.requests[1]!.messages.find((message) => message.role === "system");
    expect(nudge?.content).toContain("did not move the call forward");
    expect(result.responseText).toContain("42 Maple Street");
    expect(result.responseText).toContain("best one to reach you?");
    expect(chunks.join(" ")).toContain("best one to reach you?");
  });

  it("does not add a pass when the reply already asked something", async () => {
    const { aiProvider } = await run(["Got it, 42 Maple Street. Is that right?"]);
    expect(aiProvider.requests).toHaveLength(1);
  });

  it("does not add a pass when the reply already invites the caller to talk", async () => {
    const { aiProvider } = await run(["Sure. Please spell your last name for me."]);
    expect(aiProvider.requests).toHaveLength(1);
  });

  it("never speaks again after Grace's own goodbye", async () => {
    const { aiProvider } = await run(["You're all set. Have a great day!"]);
    expect(aiProvider.requests).toHaveLength(1);
  });

  it("never speaks again when the caller is signing off", async () => {
    const { aiProvider } = await run(["No problem."], "ok that's all, bye");
    expect(aiProvider.requests).toHaveLength(1);
  });

  it("stays silent on an empty reply (a held fragment), as before", async () => {
    const { aiProvider, result } = await run([""], "my address is");
    expect(aiProvider.requests).toHaveLength(1);
    expect(result.responseText).toBe("");
  });

  it("QA 2026-10-13: never adds a question after the caller asked Grace to hold", async () => {
    const { aiProvider } = await run(["Sure, no rush."], "hold on, let me find the zip code");
    expect(aiProvider.requests).toHaveLength(1);
  });

  // 2026-10-30, Prateek's call: "...my bathroom sink is clogged and one second
  // one second" got "Sure, take your time. Is the sink currently overflowing
  // or just draining slowly?"
  it("Prateek 2026-10-30: asks nothing when the caller ended on 'one second'", async () => {
    const { result, chunks } = await run(
      ["Sure, take your time. Is the sink currently overflowing or just draining slowly?"],
      "so i might need you to pause okay the issue is my bathroom sink is clogged and one second one second",
    );
    expect(result.responseText).toBe("Sure, take your time.");
    expect(chunks.join(" ")).not.toContain("?");
  });

  it("Prateek 2026-10-30: says it will wait when the reply was only a question", async () => {
    const { result } = await run(
      ["Is the sink overflowing?"],
      "my bathroom sink is clogged give me a second",
    );
    expect(result.responseText).toBe("Sure, take your time.");
  });

  it("a caller who moved on after 'hold on' still gets the question", async () => {
    const { result } = await run(
      ["Got it, 4512 Maple Street. Is that right?"],
      "hold on, it's four five one two maple street",
    );
    expect(result.responseText).toContain("Is that right?");
  });

  it("adds at most one extra pass per turn", async () => {
    const { aiProvider } = await run(["Okay.", "Alright."]);
    expect(aiProvider.requests).toHaveLength(2);
  });

  it("keeps the spoken reply and does not fail the turn when the extra pass fails", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [text("Perfect, I have 42 Maple Street."), []];
    aiProvider.throwAfterChunks = [null, new Error("provider down")];
    const { useCase } = buildUseCase({ aiProvider, repository });

    const result = await useCase.execute(baseCommand({ transcript: "42 maple street" }));

    expect(result.responseText).toContain("Perfect, I have 42 Maple Street.");
    expect(aiProvider.requests).toHaveLength(2);
  });
});

/**
 * Client feedback (2026-10-13 test calls): every tester called from one number
 * whose record was saved earlier as "unknown" with no address. That counted as
 * a known customer, so the lead was created 33 seconds in, the name nudge was
 * off, and the address the caller then gave was never saved.
 */
describe("HandleTurnUseCase with a matched record that has no name or address", () => {
  const leadCall = (id: string) => [
    {
      type: "tool_call" as const,
      toolCall: {
        id,
        name: "createLead",
        arguments: {
          customer_id: "cust-7",
          problem_summary: "under the sink",
          priority: "routine",
        },
      },
    },
    { type: "done" as const, stopReason: "tool_use" as const },
  ];
  const text = (value: string) => [
    { type: "text_delta" as const, text: value },
    { type: "done" as const, stopReason: "end_turn" as const },
  ];

  it("refuses createLead until the caller's details are saved, and says why without restarting", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ customerId: "cust-7", customerDetailsOnFile: false }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [leadCall("t1"), text("Can I get your name?")];
    const createLead = { execute: jest.fn().mockResolvedValue({ lead_id: "lead-1" }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createLead", handler: createLead }],
    });

    await useCase.execute(
      baseCommand({ transcript: "my sink is leaking underneath", allowedTools: ["createLead"] }),
    );

    expect(createLead.execute).not.toHaveBeenCalled();
    const toolResult = aiProvider.requests[1]!.messages.find((message) => message.role === "tool");
    expect(toolResult?.content).toContain("customer_details_not_saved");
    expect(toolResult?.content).toContain("do not ask for it again");
  });

  it("allows createLead in a clear emergency even before the details are saved", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ customerId: "cust-7", customerDetailsOnFile: false }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [leadCall("t1"), text("What's the address?")];
    const createLead = { execute: jest.fn().mockResolvedValue({ lead_id: "lead-1" }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createLead", handler: createLead }],
    });

    await useCase.execute(
      baseCommand({
        transcript: "a pipe burst and water is everywhere",
        allowedTools: ["createLead"],
      }),
    );

    expect(createLead.execute).toHaveBeenCalledTimes(1);
  });

  it("allows createLead once createCustomer has saved the details this call", async () => {
    const repository = new FakeConversationRepository();
    const at = new Date().toISOString();
    repository.seed(
      baseConversation({
        customerId: "cust-7",
        customerDetailsOnFile: false,
        transcript: [
          {
            turnIndex: 0,
            speaker: "caller",
            text: "my name is patrick and my toilet keeps running",
            confidence: null,
            offsetMs: 0,
            at,
          },
          {
            turnIndex: 1,
            speaker: "agent",
            text: "Is the number you're calling from the best number to reach you?",
            confidence: null,
            offsetMs: 0,
            at,
          },
          {
            turnIndex: 2,
            speaker: "caller",
            text: "it's 1912 9th avenue west seattle 98119",
            confidence: null,
            offsetMs: 0,
            at,
          },
          {
            turnIndex: 3,
            speaker: "agent",
            text: "So that's Patrick, P-A-T-R-I-C-K, at 1912 9th Avenue West, Seattle, 98119?",
            confidence: null,
            offsetMs: 0,
            at,
          },
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: {
            id: "c1",
            name: "createCustomer",
            arguments: {
              name: { first: "Patrick" },
              phone: "+18722784999",
              address: { street: "1912 9th Ave W", city: "Seattle", state: "WA", zip: "98119" },
            },
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      leadCall("t2"),
      text("You're all set. Anything else I can help with?"),
    ];
    const createCustomer = {
      execute: jest.fn().mockResolvedValue({ customer_id: "cust-7" }),
    };
    const createLead = { execute: jest.fn().mockResolvedValue({ lead_id: "lead-1" }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [
        { name: "createCustomer", handler: createCustomer },
        { name: "createLead", handler: createLead },
      ],
    });

    await useCase.execute(
      baseCommand({
        transcript: "yes that's right",
        allowedTools: ["createCustomer", "createLead"],
      }),
    );

    expect(createCustomer.execute).toHaveBeenCalledTimes(1);
    expect(createLead.execute).toHaveBeenCalledTimes(1);
    const saved = await repository.findById("tenant-1", "conv-1");
    expect(saved?.customerDetailsOnFile).toBe(true);
  });

  it("the missing-lead reminder asks for the customer details first, not for an early createLead", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        customerId: "cust-7",
        customerDetailsOnFile: false,
        transcript: fillerTranscriptWithName(8),
      }),
    );
    const aiProvider = new FakeAiProvider();
    const { useCase } = buildUseCase({ aiProvider, repository });

    await useCase.execute(baseCommand({ transcript: "it's under the kitchen sink" }));

    const lastUser = aiProvider.requests[0]!.messages.filter((m) => m.role === "user").at(-1);
    expect(lastUser?.content).toContain("call createCustomer and then createLead");
    expect(lastUser?.content).not.toContain("call createLead now");
  });

  it("still nudges for the caller's name, which an empty record does not supply", async () => {
    const { shouldNudgeForName } = await import("./handle-turn.use-case");
    const conversation = baseConversation({
      customerId: "cust-7",
      customerDetailsOnFile: false,
      transcript: fillerTranscript(6).map((turn) => ({ ...turn, text: "it is leaking" })),
    });
    expect(shouldNudgeForName(conversation)).toBe(true);
    expect(shouldNudgeForName({ ...conversation, customerDetailsOnFile: true })).toBe(false);
  });
});

describe("HandleTurnUseCase when the whole reply repeats an earlier statement", () => {
  it("does not go silent: the dropped repeat is followed by a fresh question", async () => {
    const repository = new FakeConversationRepository();
    const at = new Date().toISOString();
    repository.seed(
      baseConversation({
        transcript: [
          {
            turnIndex: 0,
            speaker: "caller",
            text: "how much will it cost",
            confidence: null,
            offsetMs: 0,
            at,
          },
          {
            turnIndex: 1,
            speaker: "agent",
            text: "Pricing depends on the job and will be discussed before any work begins. What's the address?",
            confidence: null,
            offsetMs: 0,
            at,
          },
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "text_delta",
          text: "Pricing depends on the job and will be discussed before any work begins.",
        },
        { type: "done", stopReason: "end_turn" },
      ],
      [
        {
          type: "text_delta",
          text: "The technician confirms the exact price on site. What's the street address?",
        },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });

    const result = await useCase.execute(baseCommand({ transcript: "but roughly how much" }));

    expect(aiProvider.requests).toHaveLength(2);
    expect(result.responseText).not.toContain("Pricing depends on the job");
    expect(result.responseText).toContain("What's the street address?");
  });
});

describe("normalizeTransferArguments (2026-10-14: every transfer was rejected for wording)", () => {
  const conversation = {
    transcript: [
      {
        turnIndex: 0,
        speaker: "caller" as const,
        text: "can I talk to a manager",
        confidence: null,
        offsetMs: 0,
        at: "",
      },
    ],
  };

  it("fills in a missing reason and summary", async () => {
    const { normalizeTransferArguments } = await import("./handle-turn.use-case");
    const args = normalizeTransferArguments({}, conversation);
    expect(args["reason"]).toBe("caller_requested");
    expect(String(args["summary"])).toContain("can I talk to a manager");
  });

  it("turns a sentence in the reason field into a valid reason and keeps it as the summary", async () => {
    const { normalizeTransferArguments } = await import("./handle-turn.use-case");
    const args = normalizeTransferArguments(
      { reason: "Caller asked for a manager about a missed plumber visit." },
      conversation,
    );
    expect(args["reason"]).toBe("caller_frustrated");
    expect(args["summary"]).toBe("Caller asked for a manager about a missed plumber visit.");
  });

  it("keeps valid arguments as they are", async () => {
    const { normalizeTransferArguments } = await import("./handle-turn.use-case");
    expect(
      normalizeTransferArguments(
        { reason: "cannot_help", summary: "Needs billing." },
        conversation,
      ),
    ).toEqual({
      reason: "cannot_help",
      summary: "Needs billing.",
    });
  });
});

describe("HandleTurnUseCase: at most one directive note fires per turn (2026-10-14 tester feedback: 'address correction abruptly cancels the whole flow')", () => {
  const at = new Date().toISOString();

  function directiveNoteCount(content: string): number {
    // Each deterministic note phrase is distinctive enough to count without
    // false positives against the call-notes FYI block or the raw transcript.
    const markers = [
      "they are still talking",
      "read it back once",
      "ask for the ZIP",
      "ONLY question you ask is for their name",
      "Your reply asks only one question: whether",
    ];
    return markers.filter((marker) => content.includes(marker)).length;
  }

  it("a trailing fragment that also contains a parseable street only gets the trailing-fragment note, never both", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ transcript: [] }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Mm-hm." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });

    // "...and" at the end is a trailing fragment (fragment-detector.ts /
    // stalled-reply.ts's trailsOff), while "5312 156th Drive Northeast"
    // inside the same sentence is a parseable street — exactly the
    // simultaneous-trigger shape the tester calls hit.
    await useCase.execute(
      baseCommand({
        transcript: "it's 5312 156th Drive Northeast, Redmond, and",
      }),
    );

    const sentUser = aiProvider.requests[0]!.messages.find((m) => m.role === "user")!.content;
    expect(directiveNoteCount(sentUser)).toBe(1);
    expect(sentUser).toContain("they are still talking");
    expect(sentUser).not.toContain("read it back once");
  });

  it("an address given with no pending fragment gets the read-back note alone, not stacked with the call-notes FYI contradicting it", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        transcript: [
          {
            turnIndex: 0,
            speaker: "caller",
            text: "my kitchen sink is leaking",
            confidence: null,
            offsetMs: 0,
            at,
          },
          {
            turnIndex: 1,
            speaker: "agent",
            text: "Sorry to hear that. Is it leaking right now?",
            confidence: null,
            offsetMs: 0,
            at,
          },
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Got it, 5312 156th Drive Northeast, Redmond. Is that right?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });

    await useCase.execute(
      baseCommand({ transcript: "5312 156th Drive Northeast, Redmond, 98052" }),
    );

    const sentUser = aiProvider.requests[0]!.messages.find((m) => m.role === "user")!.content;
    expect(directiveNoteCount(sentUser)).toBeLessThanOrEqual(1);
  });
});

/**
 * 2026-10-22 tester calls: twice, after the caller had given every detail,
 * the line said "Sorry, I'm having trouble right now." Nothing was wrong
 * with the model or the network — the save gates and this loop produced a
 * turn that ran for a minute without speaking a word, which is the exact
 * shape voice-runtime converts into that apology (zero chunks received, so
 * it retries the whole request, then gives up out loud).
 */
describe("a turn can never run long and silent (2026-10-22 'I'm having trouble')", () => {
  const at = new Date().toISOString();

  function callerSaid(...texts: string[]): TranscriptTurn[] {
    return texts.map((text, index) => ({
      turnIndex: index,
      speaker: "caller",
      text,
      confidence: null,
      offsetMs: 0,
      at,
    }));
  }

  it("waives a confirmation gate the second time it fires in ONE turn, instead of bouncing the model again", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        transcript: callerSaid("my name is akash and i'm at 4512 maple street"),
      }),
    );
    const saveCall = {
      type: "tool_call" as const,
      toolCall: {
        id: "call-1",
        name: "createCustomer",
        arguments: {
          name: { first: "Akash" },
          phone: "+15552014477",
          address: { street: "4512 Maple Street", city: "Kent", state: "WA", zip: "98032" },
        },
      },
    };
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [saveCall, { type: "done", stopReason: "tool_use" }],
      [
        { ...saveCall, toolCall: { ...saveCall.toolCall, id: "call-2" } },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "You're all set." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const createCustomerHandler = {
      execute: jest.fn().mockResolvedValue({ customer_id: "c1", created: true }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createCustomer", handler: createCustomerHandler }],
    });

    await useCase.execute(
      baseCommand({ transcript: "yes that's right", allowedTools: ["createCustomer"] }),
    );

    expect(createCustomerHandler.execute).toHaveBeenCalledTimes(1);
  });

  it("stops the tool loop once the turn has spent its budget with nothing spoken", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({ transcript: callerSaid("my name is akash and i'm at 4512 maple street") }),
    );
    const aiProvider = new FakeAiProvider();
    // Every completion answers with the same blocked save and no words —
    // the real shape of the failing turn.
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: {
            id: "call-1",
            name: "createCustomer",
            arguments: { name: { first: "Akash" }, phone: "+15552014477" },
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
    ];
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [
        { name: "createCustomer", handler: { execute: jest.fn().mockResolvedValue({}) } },
      ],
    });
    const realNow = Date.now.bind(Date);
    let elapsed = 0;
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => {
      elapsed += 4000;
      return realNow() + elapsed;
    });

    try {
      const result = await useCase.execute(
        baseCommand({ transcript: "yes that's right", allowedTools: ["createCustomer"] }),
      );
      expect(aiProvider.requests.length).toBeLessThanOrEqual(2);
      expect(result.responseText).toContain("What else can I help with?");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("speaks a short fallback rather than returning a turn with no words at all", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [[{ type: "done", stopReason: "end_turn" }]];
    const { useCase } = buildUseCase({ aiProvider, repository });
    const spoken: string[] = [];

    const admission = await useCase.admitTurn(baseCommand({ transcript: "my toilet is clogged" }));
    if (admission.kind !== "live") {
      throw new Error("expected a live turn");
    }
    const result = await admission.run((text) => spoken.push(text));

    expect(result.responseText).toContain("What else can I help with?");
    expect(spoken.join("")).toContain("What else can I help with?");
  });

  it("still says nothing when the caller is plainly mid-sentence", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [[{ type: "done", stopReason: "end_turn" }]];
    const { useCase } = buildUseCase({ aiProvider, repository });

    const result = await useCase.execute(baseCommand({ transcript: "my address is" }));

    expect(result.responseText).toBe("");
  });
});

/**
 * 2026-10-22 tester call: "I didn't give any issue or problem at all, it just
 * took the name and address and said you are all set, without even asking the
 * problem." A lead whose problem the caller never gave is worse than no lead:
 * the team dispatches on it.
 */
describe("a lead is never saved without the caller's own reason for calling", () => {
  const at = new Date().toISOString();

  function seededIntake(firstCallerLine: string) {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        customerId: "cust-9",
        customerDetailsOnFile: true,
        transcript: [
          {
            turnIndex: 0,
            speaker: "caller",
            text: firstCallerLine,
            confidence: null,
            offsetMs: 0,
            at,
          },
          {
            turnIndex: 1,
            speaker: "agent",
            text: "So that's 4-5-1-2 Maple Street, 9-8-0-3-2?",
            confidence: null,
            offsetMs: 0,
            at,
          },
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: {
            id: "call-1",
            name: "createLead",
            arguments: {
              customer_id: "3f0c2b1e-9d5a-4c8e-8a57-0b1c2d3e4f50",
              problem_summary: "Plumbing service requested",
              priority: "routine",
              lead_type: "residential",
            },
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "What's going on over there?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const createLead = { execute: jest.fn().mockResolvedValue({ lead_id: "l1" }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createLead", handler: createLead }],
    });
    return { useCase, createLead };
  }

  it("refuses the save when nothing the caller said is a reason to call a plumber", async () => {
    const { useCase, createLead } = seededIntake("my name is akash, 4512 maple street, 98032");

    await useCase.execute(
      baseCommand({ transcript: "yes that's right", allowedTools: ["createLead"] }),
    );

    expect(createLead.execute).not.toHaveBeenCalled();
  });

  it("saves it as before once the caller has said what is wrong", async () => {
    const { useCase, createLead } = seededIntake(
      "my name is akash, my kitchen sink is leaking, 4512 maple street, 98032",
    );

    await useCase.execute(
      baseCommand({ transcript: "yes that's right", allowedTools: ["createLead"] }),
    );

    expect(createLead.execute).toHaveBeenCalledTimes(1);
  });
});

/**
 * 2026-10-22 tester call: "when asked 'can someone come out today?' it
 * skipped the question and followed the normal routine call." The address
 * readback note ends with "Ask nothing else", and it is the last instruction
 * the model reads -- so a caller who gives an address and asks a question in
 * one breath gets the readback and no answer.
 */
describe("a caller's own question survives a directive note", () => {
  async function noteSentFor(transcript: string): Promise<string> {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "text_delta",
          text: "The team confirms timing when they call. Is that address right?",
        },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(baseCommand({ transcript }));
    const sent = aiProvider.requests[0]!.messages.find((m) => m.role === "user")!.content;
    return typeof sent === "string" ? sent : "";
  }

  // Uses an address with NO ZIP on purpose: since 2026-10-22 a COMPLETE
  // address is taken quietly (confirmed once at the end), so the note that
  // still fires mid-call, and therefore the one the answer-first clause has
  // to attach itself to, is the ask-for-the-ZIP note.
  it("tells the model to answer the question first, inside the same single note", async () => {
    const sent = await noteSentFor("it's 4512 maple street, and can someone come out today");
    expect(sent).toContain("answer that in one short sentence first");
    // Still exactly one directive note, and it no longer contradicts itself.
    expect(sent.match(/ask for the ZIP/g)).toHaveLength(1);
    expect(sent).not.toContain("Ask nothing else");
  });

  it("leaves the note exactly as it was when the caller asked nothing", async () => {
    const sent = await noteSentFor("it's 4512 maple street");
    expect(sent).not.toContain("answer that in one short sentence first");
    expect(sent).toContain("Ask nothing else");
  });
});

/**
 * 2026-10-22 tester call: the readback came out garbled, "and when asked
 * what, it moved on to next question like what's the best phone number and
 * all."
 */
describe("a caller who did not hear gets it again", () => {
  const at = new Date().toISOString();

  async function sentFor(callerSaid: string): Promise<string> {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        transcript: [
          {
            turnIndex: 0,
            speaker: "caller",
            text: "it's 4512 maple street, 98032",
            confidence: null,
            offsetMs: 0,
            at,
          },
          {
            turnIndex: 1,
            speaker: "agent",
            text: "So that's 4-5-1-2 Maple Street, 9-8-0-3-2?",
            confidence: null,
            offsetMs: 0,
            at,
          },
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "So that's 4-5-1-2 Maple Street, 9-8-0-3-2?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(baseCommand({ transcript: callerSaid }));
    const sent = aiProvider.requests[0]!.messages.find((m) => m.role === "user")!.content;
    return typeof sent === "string" ? sent : "";
  }

  it("tells the model to say the last sentence again and not move on", async () => {
    const sent = await sentFor("what");
    expect(sent).toContain("did not hear you");
    expect(sent).toContain("do not move on to the next question");
  });

  it("outranks the callback-number nudge, which has nothing to do with it", async () => {
    const sent = await sentFor("sorry, say that again");
    expect(sent).not.toContain("best number to reach them");
  });

  it("speaks the repeat instead of dropping it as a repeated statement", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        transcript: [
          {
            turnIndex: 0,
            speaker: "caller",
            text: "it's 4512 maple street, 98032",
            confidence: null,
            offsetMs: 0,
            at,
          },
          {
            turnIndex: 1,
            speaker: "agent",
            text: "So that's 4-5-1-2 Maple Street, 9-8-0-3-2?",
            confidence: null,
            offsetMs: 0,
            at,
          },
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "So that's 4-5-1-2 Maple Street, 9-8-0-3-2?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });

    const result = await useCase.execute(baseCommand({ transcript: "what" }));

    expect(result.responseText).toContain("4-5-1-2 Maple Street");
  });

  it("leaves an ordinary question alone", async () => {
    const sent = await sentFor("what time do you open");
    expect(sent).not.toContain("did not hear you");
  });
});

/**
 * 2026-10-22 tester call, the second half of the two-problems finding: asked
 * whether both problems were booked, Grace replied "you are all set,
 * anything else" and only then answered. No deterministic note fires on a
 * turn like that, so there was nothing for the answer-first clause to attach
 * to.
 */
describe("a question on a turn with no other note still comes first", () => {
  async function sentFor(transcript: string): Promise<string> {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ customerId: "c-1", customerDetailsOnFile: true }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Both are on the request. Anything else?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(baseCommand({ transcript }));
    const sent = aiProvider.requests[0]!.messages.find((m) => m.role === "user")!.content;
    return typeof sent === "string" ? sent : "";
  }

  it("tells the model its first sentence answers the question", async () => {
    const sent = await sentFor("the kitchen sink and the toilet, both are booked not one right");
    expect(sent).toContain("Your FIRST sentence answers it");
  });

  it("stays quiet on a turn where the caller asked nothing", async () => {
    const sent = await sentFor("yes that's right");
    expect(sent).not.toContain("Your FIRST sentence answers it");
  });
});

it("stays silent when the caller only said 'mm-hmm', rather than talking at them", async () => {
  const repository = new FakeConversationRepository();
  repository.seed(baseConversation());
  const aiProvider = new FakeAiProvider();
  aiProvider.responses = [[{ type: "done", stopReason: "end_turn" }]];
  const { useCase } = buildUseCase({ aiProvider, repository });

  const result = await useCase.execute(baseCommand({ transcript: "mm-hmm" }));

  expect(result.responseText).toBe("");
});

/**
 * FOUND 2026-10-22 in the real tool audit of the last 100 calls, and it was
 * the single largest cause of lost leads: the model mis-transcribes the UUID
 * createCustomer just returned, by ONE character.
 *   createCustomer returned  aef4d425-2d99-4f1c-bf06-35be7ca77643
 *   createLead passed        aef4d425-2d99-4b1c-bf06-35be7ca77643
 * core-api answers 404 "Customer not found", the model retries the same
 * wrong id until the turn's budget is gone, and the request is never saved.
 * Eleven of thirty-eight createLead calls failed exactly this way.
 */
describe("identifiers come from our own records, not the model's copy", () => {
  const CORRECT = "aef4d425-2d99-4f1c-bf06-35be7ca77643";
  const MISTYPED = "aef4d425-2d99-4b1c-bf06-35be7ca77643";

  it("uses the customer id createCustomer returned, not the one the model typed", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ customerId: CORRECT, customerDetailsOnFile: true }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: {
            id: "t1",
            name: "createLead",
            arguments: {
              customer_id: MISTYPED,
              problem_summary: "kitchen sink backing up",
              priority: "routine",
              lead_type: "residential",
            },
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "You're all set." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const createLead = { execute: jest.fn().mockResolvedValue({ lead_id: "lead-1" }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createLead", handler: createLead }],
    });

    await useCase.execute(
      baseCommand({
        transcript: "my kitchen sink is backing up, go ahead and submit it",
        allowedTools: ["createLead"],
      }),
    );

    expect(createLead.execute).toHaveBeenCalledTimes(1);
    const passed = createLead.execute.mock.calls[0]?.[0] as { customer_id: string };
    expect(passed.customer_id).toBe(CORRECT);
  });

  // 2026-10-26 (CUSTOMER_NOT_SAVED_ERROR): with no customer of our own, an id
  // no tool returned on this call is made up, and the lead is refused.
  it("refuses a lead whose customer id no tool returned on this call", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ customerId: null, customerDetailsOnFile: true }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: {
            id: "t1",
            name: "createLead",
            arguments: {
              customer_id: MISTYPED,
              problem_summary: "kitchen sink backing up",
              priority: "routine",
              lead_type: "residential",
            },
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "Okay." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const createLead = { execute: jest.fn().mockResolvedValue({ lead_id: "lead-1" }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createLead", handler: createLead }],
    });

    await useCase.execute(
      baseCommand({
        transcript: "my kitchen sink is backing up, go ahead and submit it",
        allowedTools: ["createLead"],
      }),
    );

    expect(createLead.execute).not.toHaveBeenCalled();
    const saved = await repository.findById("tenant-1", "conv-1");
    expect(
      saved?.messages.some(
        (message) =>
          message.role === "tool" && String(message.content).includes("customer_not_saved"),
      ),
    ).toBe(true);
  });

  it("accepts an id a tool returned on this call", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        customerId: null,
        customerDetailsOnFile: true,
        messages: [
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "s1", name: "searchCustomer", arguments: {} }],
          },
          {
            role: "tool",
            toolCallId: "s1",
            content: JSON.stringify({ found: true, customer: { id: MISTYPED } }),
          },
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: {
            id: "t1",
            name: "createLead",
            arguments: {
              customer_id: MISTYPED,
              problem_summary: "kitchen sink backing up",
              priority: "routine",
              lead_type: "residential",
            },
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "Okay." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const createLead = { execute: jest.fn().mockResolvedValue({ lead_id: "lead-1" }) };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "createLead", handler: createLead }],
    });

    await useCase.execute(
      baseCommand({
        transcript: "my kitchen sink is backing up, go ahead and submit it",
        allowedTools: ["createLead"],
      }),
    );

    const passed = createLead.execute.mock.calls[0]?.[0] as { customer_id: string };
    expect(passed.customer_id).toBe(MISTYPED);
  });
});

/**
 * 2026-10-23 tester call: "My name is Yash", transcribed as "Josh", corrected
 * by voice and transcribed as "Josh" again. Saying it again cannot fix a
 * mishearing; the letters can.
 */
describe("a disputed name is asked for letter by letter (2026-10-23 'Yash' heard as 'Josh')", () => {
  const at = new Date().toISOString();

  async function turn(callerNow: string, modelReply: string) {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        transcript: [
          {
            turnIndex: 0,
            speaker: "caller",
            text: "my name is josh",
            confidence: null,
            offsetMs: 0,
            at,
          },
          {
            turnIndex: 1,
            speaker: "agent",
            text: "Thanks, Josh. And what's the service address?",
            confidence: null,
            offsetMs: 0,
            at,
          },
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: modelReply },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    const result = await useCase.execute(baseCommand({ transcript: callerNow }));
    const sent = aiProvider.requests[0]!.messages.find((m) => m.role === "user")!.content;
    return { sent, result };
  }

  it("tells the model to ask for a spelling, and stops handing it the wrong name", async () => {
    const { sent } = await turn(
      "no that's not my name",
      "Sorry about that. Could you spell your first name?",
    );
    expect(sent).toContain("spell their first name letter by letter");
    expect(sent).not.toContain("J-O-S-H");
    expect(sent).not.toContain("service address is wrong");
  });

  it("does not rewrite the reply back to the disputed name", async () => {
    const { result } = await turn(
      "no not josh",
      "Sorry about that, Yash. Could you spell it for me?",
    );
    expect(result.responseText).toContain("Yash");
    expect(result.responseText).not.toMatch(/josh/i);
  });

  it("leaves an ordinary 'no' alone", async () => {
    const { sent } = await turn("no, not right now", "Okay.");
    expect(sent).not.toContain("spell their first name letter by letter");
  });
});

/** 2026-10-23 client call: "can you update my full name" was followed by a request for the street address. */
describe("a name update reopens nothing else", () => {
  const at = new Date().toISOString();
  it("sends the name-only note, with the full corrected name in the notes", async () => {
    const lines: Array<[string, string]> = [
      ["caller", "yes my name is trevor"],
      ["agent", "Got it, Trevor. Could you please provide your street address?"],
      ["caller", "yes the street address is nine zero one four rainier avenue south"],
      ["agent", "Can you please provide the ZIP code?"],
      ["caller", "seattle washington nine eight one one eight"],
      ["agent", "You're all set, Trevor. Take care!"],
    ];
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        transcript: lines.map(([speaker, text], turnIndex) => ({
          turnIndex,
          speaker: speaker as "caller" | "agent",
          text,
          confidence: null,
          offsetMs: 0,
          at,
        })),
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Got it, Trevor Lindquist." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(
      baseCommand({
        transcript:
          "also can you update my full name well it's trevor and the last name is lindquist",
      }),
    );
    const sent = aiProvider.requests[0]!.messages.find((m) => m.role === "user")!.content;
    expect(sent).toContain("updating their NAME only");
    expect(sent).toContain("L-I-N-D-Q-U-I-S-T");
    expect(sent).not.toContain("service address is wrong");
  });
});

/** 2026-10-23 client call: Grace's saved reply was a lone "]". */
describe("a reply with no words in it is never saved", () => {
  it.each([["]"], ["[pause]"], ["[softly] ]"]])(
    "does not save %p to the transcript",
    async (modelText) => {
      const repository = new FakeConversationRepository();
      repository.seed(baseConversation());
      const aiProvider = new FakeAiProvider();
      aiProvider.responses = [
        [
          { type: "text_delta", text: modelText },
          { type: "done", stopReason: "end_turn" },
        ],
      ];
      const { useCase } = buildUseCase({ aiProvider, repository });
      const result = await useCase.execute(baseCommand({ transcript: "yes the address is" }));
      expect(result.responseText).toBe("");
    },
  );
});

/** 2026-10-23: the model writes "you’re"; every rule spells it "you're". */
describe("Grace's replies are stored with straight apostrophes", () => {
  it("so the rules that read them match what she actually said", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "text_delta",
          text: "Is the number you’re calling from the best one to reach you?",
        },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(baseCommand({ transcript: "my sink is leaking" }));
    const saved = (await repository.findById("tenant-1", "conv-1"))?.transcript ?? [];
    const agentText = saved
      .filter((turn) => turn.speaker === "agent")
      .map((turn) => turn.text)
      .join(" ");
    expect(agentText).toContain("you're calling from");
    expect(agentText).not.toContain("’");
  });
});

/**
 * 2026-10-23 client calls: a rule said urgent and the lead was saved as
 * emergency; a slow drain that matched no rule was saved as emergency too.
 */
describe("the emergency rules, not the model, set the lead's priority", () => {
  type WithPriority = {
    withRulePriority: (
      conversation: Conversation,
      call: { id: string; name: string; arguments: Record<string, unknown> },
    ) => { arguments: Record<string, unknown> };
  };
  const priorityFor = (asked: string, rule?: "forward_call" | "priority_notify") => {
    const { useCase } = buildUseCase();
    return (useCase as unknown as WithPriority).withRulePriority(
      baseConversation(rule ? { strongestEmergencyAction: rule } : {}),
      { id: "t1", name: "createLead", arguments: { priority: asked, problem_summary: "x" } },
    ).arguments["priority"];
  };

  it("a drain with no rule behind it cannot be an emergency", () => {
    expect(priorityFor("emergency")).toBe("urgent");
  });

  it("a 'notify' rule makes it urgent, whatever the model said", () => {
    expect(priorityFor("emergency", "priority_notify")).toBe("urgent");
    expect(priorityFor("routine", "priority_notify")).toBe("urgent");
  });

  it("a 'transfer' rule makes it an emergency, whatever the model said", () => {
    expect(priorityFor("routine", "forward_call")).toBe("emergency");
  });

  it("otherwise leaves the model's own call alone", () => {
    expect(priorityFor("routine")).toBe("routine");
    expect(priorityFor("urgent")).toBe("urgent");
    expect(priorityFor("estimate")).toBe("estimate");
  });

  it("remembers the strongest rule result across the call", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "tool_call",
          toolCall: {
            id: "e1",
            name: "escalateEmergency",
            arguments: { description: "no hot water" },
          },
        },
        { type: "done", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "Let me get that to the team." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [
        {
          name: "escalateEmergency",
          handler: {
            execute: async () => ({
              isEmergency: true,
              severity: "high",
              action: "priority_notify",
              matchedPattern: "no hot water",
              transferDestination: null,
            }),
          },
        },
      ],
    });
    await useCase.execute(
      baseCommand({ transcript: "no hot water at all", allowedTools: ["escalateEmergency"] }),
    );
    const saved = await repository.findById("tenant-1", "conv-1");
    expect(saved?.strongestEmergencyAction).toBe("priority_notify");
  });
});

/** 2026-10-23, client decision: the closing confirmation is two short questions. */
describe("the closing confirmation runs as two questions", () => {
  const at = new Date().toISOString();
  async function sentAfter(lines: Array<[string, string]>, callerNow: string): Promise<string> {
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        callerAni: "+12065550147",
        transcript: lines.map(([speaker, text], turnIndex) => ({
          turnIndex,
          speaker: speaker as "caller" | "agent",
          text,
          confidence: null,
          offsetMs: 0,
          at,
        })),
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Okay." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(baseCommand({ transcript: callerNow }));
    return aiProvider.requests[0]!.messages.find((m) => m.role === "user")!.content;
  }

  const intake: Array<[string, string]> = [
    ["caller", "my kitchen sink is leaking"],
    ["agent", "Sorry to hear that. Can I get your name?"],
    ["caller", "my name is tom harris"],
    ["agent", "Thanks, Tom. What's the service address?"],
  ];

  it("asks about the name and address first, without the number", async () => {
    const sent = await sentAfter(intake, "it's 4512 maple street seattle 98103");
    expect(sent).toContain("ONLY the first");
    expect(sent).not.toContain("206-555-0147");
  });

  it("asks about the number alone once the caller has said yes to the name and address", async () => {
    const sent = await sentAfter(
      [
        ...intake,
        ["caller", "it's 4512 maple street seattle 98103"],
        [
          "agent",
          "Let me make sure I have it right: Tom, T-O-M, H-A-R-R-I-S, at 4-5-1-2 Maple Street, ZIP 9-8-1-oh-3. Is that right?",
        ],
      ],
      "yes that's right",
    );
    expect(sent).toContain("206-555-0147");
    expect(sent).toContain("ONE thing");
    expect(sent).not.toContain("ONLY the first");
  });
});

/** QA 2026-10-23 (vendor-01): the name nudge said "you do not have the name" while the call notes had it. */
describe("the name nudge never contradicts the call notes", () => {
  it("does not ask for a name the caller has already spelled", async () => {
    const at = new Date().toISOString();
    const lines: Array<[string, string]> = [
      ["caller", "Hi, I want a new water filtration system put in under my kitchen sink."],
      ["agent", "Got it. Is this for your home?"],
      ["caller", "Sure, it's Renata, r e n a t a, last name Kowal, k o w a l."],
      ["agent", "Thanks, Renata. What's your address?"],
    ];
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        transcript: lines.map(([speaker, text], turnIndex) => ({
          turnIndex,
          speaker: speaker as "caller" | "agent",
          text,
          confidence: null,
          offsetMs: 0,
          at,
        })),
      }),
    );
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Okay." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(
      baseCommand({ transcript: "It's 14210 196th Avenue East, Bonney Lake, 98391." }),
    );
    const sent = aiProvider.requests[0]!.messages.find((m) => m.role === "user")!.content;
    expect(sent).toContain("R-E-N-A-T-A K-O-W-A-L");
    expect(sent).not.toContain("you still do not have this caller's name");
  });
});

/** 2026-10-23 live call: createCustomer was rejected outright, "phone: must be E.164". */
describe("a US phone number is passed in +1 form whatever the model wrote", () => {
  it.each([["8722784999"], ["(872) 278-4999"], ["1-872-278-4999"], ["+18722784999"]])(
    "%p",
    (phone) => {
      const { useCase } = buildUseCase();
      const fixed = (
        useCase as unknown as {
          withOwnIdentifiers: (
            c: Conversation,
            t: { id: string; name: string; arguments: Record<string, unknown> },
          ) => { arguments: Record<string, unknown> };
        }
      ).withOwnIdentifiers(baseConversation(), {
        id: "t",
        name: "createCustomer",
        arguments: { phone },
      });
      expect(fixed.arguments["phone"]).toBe("+18722784999");
    },
  );
});

describe("2026-10-25, the client's test call: a caller in danger", () => {
  it.each([
    "get the call i will suicide i will do a suicide",
    "no i i am doing this i have one in my hand and i'm shooting myself",
    "i have shot myself and i am bleeding bye bye bye",
  ])("%p gets the safety line and nothing about plumbing", async (said) => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    const { useCase } = buildUseCase({ aiProvider, repository });

    const result = await useCase.execute(baseCommand({ transcript: said }));

    // Exactly the line, and nothing from the model (live test: it added
    // "Can you let me know your name?").
    expect(result.responseText).toBe(
      "If you or anyone there is in danger, please hang up and call 911 right now. You can also call or text 988, the crisis line, any time.",
    );
    expect(aiProvider.requests).toHaveLength(0);
  });

  it("still for a person who passed out", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const { useCase } = buildUseCase({ repository });

    const result = await useCase.execute(baseCommand({ transcript: "my husband just passed out" }));

    expect(result.responseText).toContain("call 911");
  });

  it.each([
    "the pipe is bleeding water everywhere",
    // 2026-10-27, Prateek's call: "burst" heard as "passed out".
    "hi my washing machine supply line just passed out and the water is spreading fast from the laundry room into my hallway",
  ])("not for ordinary plumbing words: %p", async (said) => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    const { useCase } = buildUseCase({ aiProvider, repository });

    const result = await useCase.execute(baseCommand({ transcript: said }));

    expect(result.responseText).not.toContain("911");
    expect(aiProvider.requests.length).toBeGreaterThan(0);
    expect(
      aiProvider.requests[0]?.messages.filter((m) => m.role === "user").at(-1)?.content ?? "",
    ).not.toContain("911");
  });
});

describe("real-model QA tester-02: a shared phone", () => {
  it("confirms what this caller gave, though a record is on file for the number", async () => {
    const at = new Date().toISOString();
    const turn = (speaker: "caller" | "agent", text: string, turnIndex: number) => ({
      turnIndex,
      speaker,
      text,
      confidence: null,
      offsetMs: 0,
      at,
    });
    const repository = new FakeConversationRepository();
    repository.seed(
      baseConversation({
        customerId: "cust-1",
        customerDetailsOnFile: true,
        transcript: [
          turn("caller", "Hi, my water heater is leaking.", 0),
          turn("agent", "Is the water pooling on the ground, or is it dripping?", 1),
          turn("caller", "My name is Lena Ruiz.", 2),
          turn("agent", "Thanks, Lena. Is it pooling or dripping?", 3),
        ],
      }),
    );
    const aiProvider = new FakeAiProvider();
    const { useCase } = buildUseCase({ aiProvider, repository });

    await useCase.execute(
      baseCommand({ transcript: "7714 Northeast 131st Street, Kirkland, 98034." }),
    );

    const sent =
      aiProvider.requests[0]?.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    expect(sent).toContain("Confirm it in TWO short questions");
    expect(sent).toContain("Lena, L-E-N-A, Ruiz, R-U-I-Z");
  });
});

describe('real-model QA reask-13: "I already gave you my address"', () => {
  it("when no address is on file, Grace says sorry and asks for it, never that she has it", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    const { useCase } = buildUseCase({ aiProvider, repository });

    await useCase.execute(baseCommand({ transcript: "I already gave you my address." }));

    const sent =
      aiProvider.requests[0]?.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    expect(sent).toContain("you do not have it. Do not say you have it");
  });
});

describe("real-model QA close-03: a goodbye", () => {
  const at = new Date().toISOString();
  const turn = (speaker: "caller" | "agent", text: string, turnIndex: number) => ({
    turnIndex,
    speaker,
    text,
    confidence: null,
    offsetMs: 0,
    at,
  });
  async function sentFor(transcript: string, seed: Record<string, unknown>) {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation(seed));
    const aiProvider = new FakeAiProvider();
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(baseCommand({ transcript }));
    return aiProvider.requests[0]?.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
  }

  it("with nothing saved, never says they are all set", async () => {
    const sent = await sentFor("That's all I needed, thanks.", {
      transcript: [turn("caller", "Toilet runs.", 0), turn("agent", "What's your name?", 1)],
    });
    expect(sent).toContain("their request is NOT saved");
  });

  it("with the request saved, a short goodbye", async () => {
    const sent = await sentFor("Okay thanks, bye.", { leadId: "lead-1" });
    expect(sent).toContain("their request is saved");
  });

  it("not when the caller has given a name and address: the save still happens", async () => {
    const sent = await sentFor("Okay thanks, bye.", {
      transcript: [
        turn("caller", "my sink is leaking, my name is Tom Harris", 0),
        turn("agent", "What's the address?", 1),
        turn("caller", "1200 pine street seattle 98101", 2),
        turn(
          "agent",
          "Let me make sure I have it right: Tom, T-O-M, Harris, H-A-R-R-I-S, at 1-2-oh-oh Pine Street, ZIP 9-8-1-oh-1. Is that right?",
          3,
        ),
      ],
    });
    expect(sent).not.toContain("NOT saved");
  });

  it('not for "yes, that\'s all correct"', async () => {
    const sent = await sentFor("Yes, that's all correct.", {});
    expect(sent).not.toContain("wrapping up");
  });
});

// 2026-10-26, Yash's test call: a gas leak got "Can I get your name?" and the
// safety line only after he asked what to do. See gas-leak.ts.
describe("a gas leak gets the safety line first, in code", () => {
  it("says it before anything else, names the leak for the emergency check, and says it once", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "I'm connecting you to the team now." },
        { type: "done", stopReason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "Okay, stay outside." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const escalate = {
      execute: jest
        .fn()
        .mockResolvedValue({ isEmergency: true, action: "forward_call", severity: "critical" }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalate }],
    });
    const chunks: string[] = [];
    await useCase.execute(
      baseCommand({
        transcript:
          "the gas is leaving you to go to extreme like aggressively, my kids are upstairs",
        allowedTools: ["escalateEmergency"],
      }),
      (text) => chunks.push(text),
    );
    expect(chunks[0]).toBe("Please leave the building now and call the gas company from outside.");
    expect((escalate.execute.mock.calls[0]?.[0] as { description: string }).description).toMatch(
      /^gas leak: /,
    );

    const later: string[] = [];
    await useCase.execute(
      baseCommand({
        transcript: "the gas is still leaking",
        allowedTools: ["escalateEmergency"],
        idempotencyKey: "gas-turn-2",
      }),
      (text) => later.push(text),
    );
    expect(later.join(" ")).not.toContain("leave the building");
  });

  it("asks nothing after the safety line, even when the model does (QA 2026-10-27)", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        {
          type: "text_delta",
          text: "I understand, the team will treat this as urgent. Can I get your name?",
        },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const escalate = {
      execute: jest
        .fn()
        .mockResolvedValue({ isEmergency: false, action: "standard_lead", severity: "medium" }),
    };
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [{ name: "escalateEmergency", handler: escalate }],
    });

    const result = await useCase.execute(
      baseCommand({
        transcript: "hi there's gas leaking in my apartment, it's really strong",
        allowedTools: ["escalateEmergency"],
      }),
    );

    expect(result.responseText).toContain("leave the building");
    expect(result.responseText).toContain("urgent");
    expect(result.responseText).not.toContain("?");
  });
});

// 2026-10-26, Yash's test call: an upset caller asking for the owner heard
// only "connecting you now". See caller-steering.ts.
it("an upset caller asking for a person hears an apology first", async () => {
  const repository = new FakeConversationRepository();
  repository.seed(baseConversation());
  const aiProvider = new FakeAiProvider();
  aiProvider.responses = [
    [
      { type: "text_delta", text: "I'm connecting you now." },
      { type: "done", stopReason: "end_turn" },
    ],
  ];
  const { useCase } = buildUseCase({ aiProvider, repository });
  const chunks: string[] = [];
  await useCase.execute(
    baseCommand({
      transcript:
        "you charged me four hundred bucks, i want my money back and i want to talk to the owner",
      allowedTools: [],
    }),
    (text) => chunks.push(text),
  );
  expect(chunks[0]).toBe("I'm really sorry about this.");
});

// The client's Round 5 script 10: a caller who asks to be texted.
describe("a caller who would rather get a text", () => {
  const say = (value: string) => [
    { type: "text_delta" as const, text: value },
    { type: "done" as const, stopReason: "end_turn" as const },
  ];
  it("is noted when said, and kept in mind until the request is saved", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    const { useCase } = buildUseCase({ aiProvider, repository });
    const lastSent = () =>
      String(
        (aiProvider.requests.at(-1)?.messages ?? []).filter((m) => m.role === "user").at(-1)
          ?.content ?? "",
      );

    await useCase.execute(
      baseCommand({
        transcript: "can you just text me the appointment time instead of a whole phone call back",
      }),
    );
    expect(lastSent()).toContain("would rather get a text");

    await useCase.execute(baseCommand({ transcript: "yes", idempotencyKey: "turn-2" }));
    expect(lastSent()).toContain("Prefers a text or email instead of a call");
  });

  // 2026-10-30, Prateek's call: neither phrasing was recognised, and Grace
  // closed with "The team will call you to set up a time".
  it.each([
    "is there a text number or email i could use instead for things like scheduling",
    "okay so for today's confirmation could that come as a text rather than a call since that is easier for me",
  ])("Prateek 2026-10-30: %p is a text preference", async (transcript) => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(baseCommand({ transcript }));
    const sent = String(
      (aiProvider.requests.at(-1)?.messages ?? []).filter((m) => m.role === "user").at(-1)
        ?.content ?? "",
    );
    expect(sent).toContain("would rather get a text or email");
  });

  it("Prateek 2026-10-30: never hears that the team will call", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      say("Noted. The team will call you to set up a time. Anything else I can help with?"),
      say("I can't send texts myself, but they'll call you back with the time. Anything else?"),
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    const first = await useCase.execute(
      baseCommand({ transcript: "could that come as a text rather than a call" }),
    );
    expect(first.responseText).toContain("The team will reach out to set up a time.");
    const second = await useCase.execute(
      baseCommand({ transcript: "okay", idempotencyKey: "turn-2" }),
    );
    expect(second.responseText).toContain("they will reach out with the time.");
  });

  it("a caller who never asked for a text still hears the team will call", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [say("You're all set. The team will call you to set up a time.")];
    const { useCase } = buildUseCase({ aiProvider, repository });
    const result = await useCase.execute(baseCommand({ transcript: "yes that's right" }));
    expect(result.responseText).toContain("The team will call you");
  });
});

/**
 * 2026-11-05. The apology for a missed callback lands, and then the caller
 * asks the question the apology always earns: "How do I know this time it's
 * actually going to happen?" On the real model that turn got "Can you tell
 * me what's going on with the water heater?" on one run and an empty turn
 * on another. Changing the subject there is the failure, not a detail: that
 * question is the entire reason they rang back.
 */
describe("the doubt after a missed callback reaches the model", () => {
  const turnsSoFar = [
    {
      turnIndex: 0,
      speaker: "caller" as const,
      text: "I called two days ago and was told someone would call me back. Nobody did.",
      confidence: 0.95,
      offsetMs: 0,
      at: new Date().toISOString(),
    },
    {
      turnIndex: 1,
      speaker: "agent" as const,
      text: "I'm sorry, that one got missed. Can I get your name?",
      confidence: null,
      offsetMs: 10,
      at: new Date().toISOString(),
    },
  ];

  const sentOn = async (transcript: string) => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ transcript: turnsSoFar }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "I can't promise a time, but it goes in as a second call." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(baseCommand({ transcript }));
    return String(
      aiProvider.requests[0]?.messages.filter((message) => message.role === "user").pop()
        ?.content ?? "",
    );
  };

  it("tells the model to answer it rather than ask something new", async () => {
    const sent = await sentOn(
      "How do I know this time it's actually going to happen? I don't want to have to call a third time.",
    );
    expect(sent).toContain("ANSWER THIS");
    expect(sent).toContain("Ask no question at all this turn");
    expect(sent).toContain("second call");
    expect(sent).toContain("cannot promise a time");
  });

  it("stays quiet when no missed callback was ever reported", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation({ transcript: [] }));
    const aiProvider = new FakeAiProvider();
    aiProvider.responses = [
      [
        { type: "text_delta", text: "Sure." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({ aiProvider, repository });
    await useCase.execute(baseCommand({ transcript: "How do I know you're any good?" }));
    const sent = String(
      aiProvider.requests[0]?.messages.filter((message) => message.role === "user").pop()
        ?.content ?? "",
    );
    expect(sent).not.toContain("second call");
  });
});

describe("resaveForNewName (2026-12-01: a name changed after the save)", () => {
  const conversation = (savedName: unknown) =>
    ({
      customerId: "cust-1",
      customerDetailsOnFile: true,
      savedCustomerArgs: {
        name: savedName,
        phone: "+12065550123",
        address: { street: "1200 Pine Street", city: "Seattle", zip: "98101" },
      },
    }) as unknown as Parameters<typeof resaveForNewName>[0];
  const said = ["Got it, Akash Kumar. Is that spelled A-K-A-S-H, K-U-M-A-R?"];

  it("saves again with the new name, same phone and address", () => {
    const call = resaveForNewName(
      conversation({ first: "John", last: "Akash" }),
      { spelledName: null, statedName: "Akash Kumar" },
      said,
    );
    expect(call?.name).toBe("createCustomer");
    expect(call?.arguments).toEqual({
      name: { first: "Akash", last: "Kumar" },
      phone: "+12065550123",
      address: { street: "1200 Pine Street", city: "Seattle", zip: "98101" },
    });
  });

  it("keeps a string name a string", () => {
    const call = resaveForNewName(
      conversation("John Akash"),
      { spelledName: ["akash", "kumar"], statedName: "Akash Kumar" },
      said,
    );
    expect(call?.arguments["name"]).toBe("Akash Kumar");
  });

  it("does nothing while the name is unchanged", () => {
    expect(
      resaveForNewName(conversation({ first: "Akash", last: "Kumar" }), { spelledName: null, statedName: "Akash Kumar" }, said),
    ).toBeNull();
  });

  it("waits until Grace has said the new name back", () => {
    expect(
      resaveForNewName(conversation({ first: "John", last: "Akash" }), { spelledName: null, statedName: "Akash Kumar" }, [
        "Sure, what should the name be?",
      ]),
    ).toBeNull();
  });

  it("does nothing before anything was saved", () => {
    expect(
      resaveForNewName(
        { customerId: undefined } as unknown as Parameters<typeof resaveForNewName>[0],
        { spelledName: null, statedName: "Akash Kumar" },
        said,
      ),
    ).toBeNull();
  });
});

describe("goodbyeNote (2026-12-01 second test call: two goodbyes)", () => {
  it("is a short 'Bye now!' once Grace has already said goodbye", () => {
    expect(goodbyeNote(false, "You're welcome! Have a great day, and feel free to call back anytime.", true, false)).toContain(
      "Bye now!",
    );
  });
  it("asks only for what is missing", () => {
    const note = goodbyeNote(false, "Is there anything else?", true, false);
    expect(note).toContain("with their address");
    expect(note).not.toContain("name and address");
  });
  it("is the saved goodbye when the request is saved", () => {
    expect(goodbyeNote(true, "You're all set. Anything else?", true, true)).toContain("request is saved");
  });
});

describe("callsBackLaterSave (2026-12-01: an older caller who will call back)", () => {
  const callerTexts = [
    "issues in my water heater and i just wanted to be like replaced",
    "no my name is a m a r d double e p s i n g h",
    "can i just call you like after some time",
  ];
  const notes = {
    spelledName: ["amardeep", "singh"],
    statedName: "Amur Deep Singh",
    problemInWords: "issues in my water heater and i just wanted to be like replaced",
  };
  const tools = ["createCustomer", "createLead"];

  it("saves the customer with no address, then a lead marked as waiting on the address", () => {
    const calls = callsBackLaterSave(
      { callerAni: "+12065550123" } as unknown as Parameters<typeof callsBackLaterSave>[0],
      notes,
      callerTexts,
      tools,
    );
    expect(calls.map((call) => call.name)).toEqual(["createCustomer", "createLead"]);
    expect(calls[0]!.arguments).toEqual({
      name: { first: "Amardeep", last: "Singh" },
      phone: "+12065550123",
      source: "ai_csr",
    });
    expect(String(calls[1]!.arguments["problem_summary"])).toContain("will call back with the service address");
  });

  it("does nothing once a lead exists", () => {
    expect(
      callsBackLaterSave(
        { callerAni: "+12065550123", leadId: "lead-1" } as unknown as Parameters<typeof callsBackLaterSave>[0],
        notes,
        callerTexts,
        tools,
      ),
    ).toEqual([]);
  });

  it("does nothing without a name", () => {
    expect(
      callsBackLaterSave(
        { callerAni: "+12065550123" } as unknown as Parameters<typeof callsBackLaterSave>[0],
        { spelledName: null, statedName: null },
        callerTexts,
        tools,
      ),
    ).toEqual([]);
  });
});

describe("callerIdNotYetOffered (2026-12-04, Akash)", () => {
  it("offers caller ID until Grace has read it back", () => {
    expect(callerIdNotYetOffered("+17207832385", null, ["What's going on?"])).toBe("7207832385");
    expect(
      callerIdNotYetOffered("+17207832385", null, ["And is 7-2-oh-7-8-3-2-3-8-5 the best number to reach you?"]),
    ).toBeNull();
  });
  it("never over a number the caller said, or with no caller ID", () => {
    expect(callerIdNotYetOffered("+17207832385", "2065550168", [])).toBeNull();
    expect(callerIdNotYetOffered(null, null, [])).toBeNull();
  });
});

describe("selfCorrectionNote (QA amar-04: bellevue, sorry I mean seattle)", () => {
  it("names the word they meant", () => {
    const note = selfCorrectionNote("actually before we schedule anything do you guys service bellevue sorry i mean seattle");
    expect(note).toContain('mean "seattle"');
    expect(note).toContain('said "bellevue"');
  });
  it("stays quiet otherwise", () => {
    expect(selfCorrectionNote("i mean it's been leaking for a while")).toBeNull();
    expect(selfCorrectionNote("the sink, sorry, i mean it's really bad")).toBeNull();
    expect(selfCorrectionNote("my sink is clogged")).toBeNull();
  });
});

describe("Amar 12-04 4:11 PM call: lookups in a loop, nothing spoken", () => {
  it("withoutRepeatLookups drops lookups already run, never everything", () => {
    const tools = [{ name: "getServiceAreas" }, { name: "getBusinessHours" }, { name: "escalateEmergency" }];
    expect(withoutRepeatLookups(tools, ["getServiceAreas", "getBusinessHours"]).map((t) => t.name)).toEqual([
      "escalateEmergency",
    ]);
    expect(withoutRepeatLookups(tools.slice(0, 2), ["getServiceAreas", "getBusinessHours"])).toHaveLength(2);
    expect(withoutRepeatLookups(tools, [])).toHaveLength(3);
  });

  it("the third silent pass is not offered the lookups again", async () => {
    const repository = new FakeConversationRepository();
    repository.seed(baseConversation());
    const aiProvider = new FakeAiProvider();
    const lookup = (id: string): AiCompletionChunk[] => [
      { type: "tool_call", toolCall: { id, name: "getBusinessHours", arguments: {} } },
      { type: "done", stopReason: "tool_use" },
    ];
    aiProvider.responses = [
      lookup("c1"),
      lookup("c2"),
      [
        { type: "text_delta", text: "Sure, what's the best time for you?" },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const { useCase } = buildUseCase({
      aiProvider,
      repository,
      registeredTools: [
        { name: "getBusinessHours", handler: { execute: jest.fn().mockResolvedValue({ isOpen: true }) } },
        { name: "escalateEmergency", handler: { execute: jest.fn().mockResolvedValue({}) } },
      ],
    });
    await useCase.execute(
      baseCommand({ transcript: "do you have anybody available today", allowedTools: ["getBusinessHours", "escalateEmergency"] }),
    );
    expect(aiProvider.requests).toHaveLength(3);
    const third = aiProvider.requests[2]!;
    expect(JSON.stringify(third.messages)).toContain("Do not call a lookup again");
  });
});

describe("newNumberReadBackNote (Amar 12-04: gave a new number, nothing told Grace to read it back)", () => {
  it("asks for the readback of the number he gave", () => {
    const note = newNumberReadBackNote(
      ["no that's not correct it it is two zero six five five five zero one four seven"],
      ["[slowly] And is 2-oh-6-4-5-2-3-4-3-3 the best number to reach you?"],
    );
    expect(note).toContain("2-oh-6-5-5-5-oh-1-4-7");
  });
  it("is quiet once it was read back, or with no number given", () => {
    expect(
      newNumberReadBackNote(
        ["it is two zero six five five five zero one four seven"],
        ["And is 2-oh-6-5-5-5-oh-1-4-7 the best number to reach you?"],
      ),
    ).toBeNull();
    expect(newNumberReadBackNote(["my sink is clogged"], [])).toBeNull();
    // Given up front, the closing confirmation reads it back in its own order.
    expect(
      newNumberReadBackNote(["quentin 206-771-4420 3390 northwest 65th street"], ["Can I get your name?"]),
    ).toBeNull();
  });
});
