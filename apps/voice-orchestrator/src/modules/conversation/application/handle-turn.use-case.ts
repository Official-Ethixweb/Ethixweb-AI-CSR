import {
  addressCheckKey,
  checkAddress,
  describeAddressCheck,
  loadStreetIndex,
} from "../domain/address-check";
import { OutputGuard } from "../domain/output-guard";
import { detailsForTheTeam } from "../domain/details-for-the-team";
import { mentionsGasLeak } from "../domain/gas-leak";
import {
  CALLS_BACK_LATER_BYE_NOTE,
  CALLS_BACK_LATER_AGAIN_NOTE,
  alreadyToldCallBack,
  signsOffToo,
  willCallBackLater,
  CALLS_BACK_LATER_NOTE,
  asksGracesName,
  cannotHearGrace,
  nameCallerGreetedHerWith,
  declinedTheirName,
  asksForAPerson,
  insistsOnAPerson,
  looksLikeSolicitation,
  offersAddress,
  SCREEN_BEFORE_TRANSFER_NOTE,
  SOLICITATION_NOTE,
  declinedAsSales,
  businessWithNoCustomerReason,
  hasWorkReason,
  asksForSomeone,
  mightWantAPerson,
  TRANSFER_AFTER_SCREEN_NOTE,
  TRANSFER_NOW_NOTE,
  answerEarnsTransfer,
  screenedSinceAskingForAPerson,
  upsetAndWantsAPerson,
} from "../domain/caller-steering";
import { callsBackLater as callerWillCallBack } from "../domain/calls-back-later";
import { collapseSpokenDigits } from "../domain/service-area";
import {
  callbackNumberNote,
  CUSTOMER_NOT_SAVED_ERROR,
  isHardEmergency,
  LEAD_NEEDS_CUSTOMER_DETAILS_ERROR,
  nameAndAddressNotReadBackError,
  leadProblemBlockedReason,
  problemDescribed,
  addressAsGivenNote,
  numberDeclinedNote,
  zipDisputedNote,
  newNumberReadBackNote,
  saveBlockedReason,
  saveCannotSucceedYet,
  readsBackStreet,
  withDigitHouseNumber,
  spokenNumberNotReadBack,
  shouldNudgeForCallbackNumber,
  zipMissingNote,
} from "../domain/save-readiness";
import {
  doubtsItWillHappen,
  MISSED_CALLBACK_DOUBT_NOTE,
  missedCallbackNote,
  reportsMissedCallback,
} from "../domain/missed-callback";
import { objectsToPayingTwice, PAYING_TWICE_NOTE } from "../domain/paying-twice";
import {
  alreadyNamedACoupon,
  asksAboutADiscount,
  COUPON_QUESTION_NOTE,
} from "../domain/coupon-question";
import {
  isNameGroundedInCaller,
  NAME_NOT_GIVEN_ERROR,
  DUPLICATE_NAME_ERROR,
} from "../domain/name-grounding";
import { randomUUID } from "node:crypto";
import {
  classifyZip,
  coveredZipsFromPrompt,
  detectServiceAreaFromTranscript,
  namesAnotherState,
  namesPlaceOutside,
  namesServedPlace,
  servedPlacesFromPrompt,
  outsidePlacesFromPrompt,
} from "../domain/service-area";
import { Inject, Injectable } from "@nestjs/common";
import type { IdempotencyStore, StructuredLogger } from "@ethixweb/shared-kernel";
import { APP_LOGGER } from "../../../shared/observability/app-logger.module";
import { setSpanAttributes } from "../../../shared/observability/tracing";
import { IDEMPOTENCY_STORE } from "../../../shared/idempotency/idempotency-store.token";
import {
  AI_PROVIDER_ROUTER,
  type AiCompletionChunk,
  type AiMessage,
  type AiProviderPort,
  type AiToolCallRequest,
} from "../../ai-provider/domain/ai-provider.port";
import { ProviderCompletionError } from "../../ai-provider/domain/errors";
import { EVENT_BUS, type EventBusPort } from "../../events/domain/orchestrator-event";
import { ExecuteToolUseCase } from "../../tool-broker/application/execute-tool.use-case";
import { ToolRegistry } from "../../tool-broker/application/tool-registry";
import {
  nameSpelledCorrectionNote,
  addressDisputeNote,
  nameDisputeNote,
  nameRepeatedNote,
  nameUpdateNote,
  addressReadbackNote,
  buildCallNotes,
  formatCallNotes,
} from "../domain/call-notes";
import {
  ANSWER_THE_QUESTION_NOTE,
  answerFirst,
  callerAskedAQuestion,
  asksWhenTheyHearBack,
  WHEN_THEY_HEAR_BACK_NOTE,
} from "../domain/caller-question";
import { compressMessages } from "../domain/context-window";
import {
  isHoldRequest,
  endsWithHoldRequest,
  HOLD_REPLY,
  isPureBackchannel,
  isRepeatRequest,
  isStalledReply,
  KEEP_CALL_MOVING_NOTE,
  REPEAT_NOTE,
  TRAILING_FRAGMENT_NOTE,
  trailsOff,
} from "../domain/stalled-reply";
import type { Conversation, TranscriptTurn } from "../domain/conversation.entity";
import {
  ConversationAlreadyEndedError,
  ConversationNotFoundError,
  TurnAlreadyInFlightError,
} from "../domain/errors";
import {
  CONVERSATION_REPOSITORY,
  type ConversationRepository,
} from "../domain/ports/conversation-repository.port";

export interface HandleTurnCommand {
  tenantId: string;
  conversationId: string;
  /** Client-generated, unique per turn attempt — dedups Voice Runtime retries (docs/04 §2 stage 3's idempotency discipline, applied one layer up). */
  idempotencyKey: string;
  /** The finalized caller utterance from the Voice Runtime's STT. */
  transcript: string;
  sttConfidence?: number | undefined;
  offsetMs?: number | undefined;
  /** Every tool this call's agent config may reach — docs/04 §2 stage 2. */
  allowedTools: readonly string[];
  /** Aborts the in-flight LLM stream on barge-in (docs/03 §6's interruption row). */
  signal?: AbortSignal | undefined;
}

export interface HandleTurnResult {
  conversationId: string;
  /** What the Voice Runtime should speak. Empty if the turn was interrupted before any text was produced. */
  responseText: string;
  toolCallsExecuted: string[];
  interrupted: boolean;
  state: Conversation["state"];
  /**
   * Populated iff `escalateEmergency` succeeded THIS turn (docs/28 §M: "the
   * tool result itself signals this to your runtime"). Previously this was
   * only an internal `escalation.triggered` event with no HTTP-visible
   * counterpart — a real runtime has no event bus to subscribe to, only
   * this response, so `action: "forward_call"` was undetectable over the
   * documented contract. Additive field, absent (not null) on every turn
   * that didn't escalate, to keep existing consumers' shape checks unaffected.
   *
   * `transferDestination`: the real, currently-on-call phone number to
   * transfer to when `action === "forward_call"` (core-api's
   * EscalateEmergencyUseCase resolves it via ResolveOnCallUseCase, see its
   * own comment). Absent/null when the action isn't forward_call, or when
   * no on-call target could be resolved — the Voice Runtime's own
   * static EMERGENCY_TRANSFER_NUMBER/HUMAN_FALLBACK_NUMBER fallback covers
   * that case, so this field degrading to null is a normal, expected
   * outcome, not an error condition.
   */
  escalation?: { severity: string; action: string; transferDestination: string | null };
  /**
   * Present iff transferToHuman succeeded this turn — the non-emergency
   * counterpart to `escalation` above. Always a signal to execute a real
   * transfer when present (unlike `escalation`, there's no "checked but
   * not urgent" outcome to filter on — the model only calls this tool when
   * it has already decided a human handoff is warranted). `transferDestination`
   * absent/null follows the same degrade-to-static-fallback contract as
   * `escalation.transferDestination` above.
   */
  humanTransfer?: { reason: string; transferDestination: string | null };
  /**
   * True once a lead actually exists for this call. Additive, and the only
   * HONEST signal for "the request is in" that the runtime can see:
   * `toolCallsExecuted` lists every tool ATTEMPTED, including a createLead a
   * save gate refused, so it cannot be used for this. Added 2026-10-22 so
   * the silence check-in can stop telling a caller whose request was already
   * taken to speak up (second tester: "this leaves the csr act weird").
   */
  requestSaved: boolean;
}

/**
 * `admitTurn()`'s result — see that method's own comment for why this
 * exists as a distinct two-phase step rather than folded into
 * `execute()` directly. `"cached"` means an idempotent replay already
 * fully resolved the turn with no LLM call; `"live"` hands back a `run`
 * continuation the caller invokes once it's actually ready to commit to
 * a response (streaming or otherwise).
 */
export type TurnAdmission =
  | { kind: "cached"; result: HandleTurnResult }
  | { kind: "live"; run: (onChunk?: (text: string) => void) => Promise<HandleTurnResult> };

/** Bounds a pathological model tool-loop. Not a documented constant — an INFERRED safety limit; a real call needs at most a handful (searchCustomer → escalateEmergency → createLead). */
const MAX_TOOL_ITERATIONS = 5;

/**
 * 2026-10-22 tester calls, twice: "it broke down like after giving the name
 * and address it said I am having trouble", once at the very end of a call
 * after every detail had been taken. Traced to this loop, not to the model
 * or the network.
 *
 * voice-runtime aborts a /turns request after 20s (REQUEST_TIMEOUT_MS) and
 * only retries when NOT ONE text chunk has been spoken yet — then, after
 * its retry budget, it speaks "Sorry, I'm having trouble right now." So the
 * failure needs a turn that runs long AND stays silent, and the save gates
 * produce exactly that: createCustomer rejected by `saveBlockedReason`
 * forces another completion, the model answers with another tool call and
 * no words, and five iterations of that is a minute of silence followed by
 * an apology the caller did not deserve.
 *
 * Two independent brakes, both needed. This one stops the loop while there
 * is still time to say something; `SOFT_SAVE_GATES` below stops the
 * rejection that drives it from repeating inside one turn. Set well under
 * voice-runtime's own 20s so a final completion still fits.
 */
const SILENT_TURN_BUDGET_MS = 9000;

/**
 * Spoken when the loop above ends with nothing to say and the caller was
 * not interrupting. Promise-free (nothing is claimed saved, sent or
 * scheduled) and ends by handing the turn back, which is what the caller
 * is actually waiting for. Before this, an empty `responseText` reached
 * voice-runtime as a successful turn with no audio at all: dead air until
 * the silence check-in fired.
 */
const SILENT_TURN_FALLBACK = "Sorry about the pause there. What else can I help with?";

/**
 * Save gates that ask for a CONFIRMATION the caller has already supplied the
 * underlying fact for, as opposed to gates that stop a genuinely incomplete
 * record being written. Repeating one of these inside a single turn trades a
 * complete record for dead air (see `SILENT_TURN_BUDGET_MS`), so the second
 * identical rejection in the same turn lets the save through instead: the
 * address and number are already in the arguments either way, and a record
 * written with one readback missing beats no record and an apology.
 */
const SOFT_SAVE_GATES: ReadonlySet<string> = new Set([
  "name_not_read_back",
  "address_not_confirmed",
  "name_and_address_not_read_back",
  "callback_number_not_confirmed",
  "new_callback_number_not_read_back",
]);

interface CompletionResult {
  text: string;
  toolCalls: AiToolCallRequest[];
  interrupted: boolean;
  /** The provider reported an error, though some text or a tool call may still have come out. */
  providerFailed: boolean;
  /** Everything the model said was a repeat of a recent statement, so the output guard dropped it all and nothing was spoken. */
  onlyRepeated: boolean;
}

/**
 * Below this Deepgram confidence score, the transcript is flagged to the
 * model as possibly-misheard (see `annotateLowConfidenceTranscript`).
 * INFERRED, not a documented constant — 0.8 is a commonly used STT
 * low-confidence cutoff, not a value this codebase measured. Found live:
 * docs/03 §5 already claims "STT confidence score is available to the LLM
 * as part of the transcript metadata" as if it were already true — it
 * wasn't; `sttConfidence` was captured on the durable transcript record
 * but never once appeared in the actual message sent to the model, so the
 * platform prompt's own conditional spelling rule ("only ... when the
 * transcript is flagged as low-confidence") had no signal to act on.
 */
const LOW_STT_CONFIDENCE_THRESHOLD = 0.8;

/**
 * Once `conversation.transcript` (durable caller+agent turn record) has
 * at least this many entries with no lead ever attempted, `runTurn`
 * starts annotating the caller's own message with a reminder — see
 * `Conversation.leadEverAttempted`'s own comment for why. 6 entries is
 * 3 caller turns + 3 agent turns — a real caller who's going to give a
 * name at all almost always has by then; INFERRED, not a measured
 * constant, same epistemic posture as `LOW_STT_CONFIDENCE_THRESHOLD`
 * above.
 */
const LEAD_REMINDER_AFTER_TURNS = 6;

/**
 * The Turn Manager (docs/03 §2's "the LLM reasons within a state"): takes
 * one finalized caller utterance, runs the LLM/tool loop until the model
 * produces a final spoken response, and returns that text for the Voice
 * Runtime to synthesize. This service never touches audio, STT, or TTS —
 * it consumes text in and returns text out, which is exactly the boundary
 * that lets the runtime swap between Twilio/LiveKit/Retell/Vapi without
 * any business logic changing.
 *
 * Interruption/barge-in (docs/03 §6): the caller's `signal` aborts the
 * in-flight provider stream. Whatever text was already streamed IS
 * returned rather than discarded — it may already have been spoken to the
 * caller, and the model's next turn needs an accurate record of what it
 * actually said ("never 'as I was saying' or restarting the sentence").
 */
@Injectable()
export class HandleTurnUseCase {
  constructor(
    @Inject(CONVERSATION_REPOSITORY) private readonly repository: ConversationRepository,
    @Inject(AI_PROVIDER_ROUTER) private readonly aiProvider: AiProviderPort,
    private readonly executeTool: ExecuteToolUseCase,
    private readonly toolRegistry: ToolRegistry,
    @Inject(EVENT_BUS) private readonly eventBus: EventBusPort,
    @Inject(IDEMPOTENCY_STORE) private readonly idempotencyStore: IdempotencyStore,
    @Inject(APP_LOGGER) private readonly logger: StructuredLogger,
  ) {}

  /**
   * `onChunk`, when supplied, fires once per natural speech segment
   * (see `findSpeechSegmentBoundary`) as text streams in from the
   * provider — potentially several times within a single LLM
   * completion, not just once per tool-loop iteration — with exactly
   * the NEW text that segment contains (never the cumulative total —
   * the caller decides how to join what it's already spoken with
   * what's new). Purely additive: every existing caller that omits it
   * gets byte-for-byte the same behavior as before this existed — the
   * return value is always the complete aggregate result regardless of
   * whether a callback was given.
   *
   * This exists because of a real, MEASURED finding, not a guess: a real
   * call's first LLM completion produced real acknowledgment text
   * alongside its tool calls, and that text sat unused for the full
   * duration of the tool round-trip and the second completion (over a
   * second of dead air) purely because the old contract only ever
   * returned text once the ENTIRE turn — every completion, every tool
   * call — had finished. The FIRST version of this fix only flushed once
   * per tool-loop iteration, which closed that specific gap but did
   * nothing for the far more common case of a turn with NO tool call at
   * all (a single iteration) — there, one flush per iteration means one
   * flush after the ENTIRE completion already finished generating
   * server-side, no earlier than before streaming existed.
   * `streamOneCompletion`'s own sentence-boundary flushing is what
   * actually fixes that common case too.
   *
   * On an idempotent REPLAY (a Voice Runtime retry of an already-
   * completed turn), `onChunk` still fires exactly once, with the full
   * cached `responseText` — the caller's contract ("I get chunks, then
   * a final result") stays identical whether this attempt actually ran
   * the LLM or not.
   */
  async execute(
    command: HandleTurnCommand,
    onChunk?: (text: string) => void,
  ): Promise<HandleTurnResult> {
    const admission = await this.admitTurn(command);
    if (admission.kind === "cached") {
      if (admission.result.responseText) {
        onChunk?.(admission.result.responseText);
      }
      return admission.result;
    }
    return admission.run(onChunk);
  }

  /**
   * Split out of `execute()` specifically so a streaming HTTP layer (the
   * controller) can do the pre-flight checks below — conversation
   * lookup, ended check, idempotency begin/in-flight — and let a
   * genuine failure there (`ConversationNotFoundError`,
   * `ConversationAlreadyEndedError`, `TurnAlreadyInFlightError`)
   * propagate as an ordinary thrown error BEFORE committing to writing
   * any response body. Once a streaming response has started (status
   * code + headers sent), HTTP fundamentally cannot change the status
   * code anymore — so these specific checks, which the existing 404/409
   * exception-filter behavior depends on, have to fully resolve first,
   * strictly before the caller writes anything. Only once this returns
   * a `"live"` admission is it actually safe to commit to a 200 and
   * start streaming; a `"cached"` admission (idempotent replay) never
   * touches the LLM at all, so there's nothing to stream — the full
   * result is already known.
   *
   * `execute()` above is unchanged in every observable way for every
   * existing caller — it's now a thin, fully backward-compatible
   * wrapper over this and `run()`.
   */
  async admitTurn(command: HandleTurnCommand): Promise<TurnAdmission> {
    setSpanAttributes({
      "ethixweb.tenant_id": command.tenantId,
      "ethixweb.conversation_id": command.conversationId,
    });

    const conversation = await this.repository.findById(command.tenantId, command.conversationId);
    if (!conversation) {
      throw new ConversationNotFoundError(command.conversationId);
    }
    if (conversation.endedAt) {
      throw new ConversationAlreadyEndedError(command.conversationId);
    }

    // Turn-level idempotency, one layer above ExecuteToolUseCase's own —
    // dedups a Voice Runtime retry of the WHOLE turn (network blip,
    // at-least-once delivery), not just an individual tool call within it.
    const idempotencyKey = `turn:${command.conversationId}:${command.idempotencyKey}`;
    const outcome = await this.idempotencyStore.begin<HandleTurnResult>(idempotencyKey, {
      ttlSeconds: 3600,
    });
    if (outcome.status === "completed") {
      return { kind: "cached", result: outcome.result };
    }
    if (outcome.status === "in_flight") {
      throw new TurnAlreadyInFlightError(idempotencyKey);
    }

    return {
      kind: "live",
      run: async (onChunk?: (text: string) => void) => {
        try {
          const result = await this.runTurn(command, conversation, onChunk);
          await this.idempotencyStore.complete(idempotencyKey, result, { ttlSeconds: 3600 });
          return result;
        } catch (error) {
          // Release so a legitimate retry with the SAME key isn't
          // permanently blocked behind a reservation nothing will ever
          // complete. Safe to surface as a mid-stream error event (not
          // an HTTP status change) — by the time `run()` is even
          // reachable, the caller has already committed to a 200 and
          // started streaming.
          await this.idempotencyStore.release(idempotencyKey);
          throw error;
        }
      },
    };
  }

  private async runTurn(
    command: HandleTurnCommand,
    conversation: Conversation,
    onChunk?: (text: string) => void,
  ): Promise<HandleTurnResult> {
    const startedAt = Date.now();
    const turnIndex = conversation.transcript.length;
    await this.eventBus.publish({
      type: "turn.started",
      tenantId: conversation.tenantId,
      conversationId: conversation.id,
      turnIndex,
      at: new Date().toISOString(),
    });

    // FOUND LIVE, source-traced from a real forensic call transcript: a
    // caller utterance ("you're still interrupting me when i'm talking")
    // was aborted by voice-runtime client-side (a NEWER finalized
    // transcript superseded it ~0.8s later) but had ALREADY started
    // processing server-side, since nothing here previously checked an
    // abort signal at all — the HTTP controller never actually wired one
    // through (see conversations.controller.ts's own fix). By the time
    // this method's single END-of-turn `saveTurnResult` call ran, the
    // NEXT turn had ALREADY read-mutated-saved its own independent copy
    // of `conversation` first, so this turn's save lost the optimistic-
    // concurrency check — and the OLD retry logic just overwrote Redis
    // with this turn's own STALE `transcript`/`messages` arrays, silently
    // discarding the other turn's already-persisted work. The caller's
    // own words were never durably recorded anywhere. `persistProgress`
    // below is called TWICE per turn specifically to close this: once
    // immediately after the caller's own utterance is appended (so it
    // survives regardless of anything that happens afterward — an abort,
    // a race, a crash, the call ending), and once again at the very end
    // for everything else. Both calls go through the SAME now-merge-aware
    // `saveTurnResult` (see its own comment) rather than a distinct
    // mechanism, so a concurrent turn's own progress is appended onto,
    // never clobbered by, this one's.
    let transcriptSavedThrough = conversation.transcript.length;
    let pendingNewMessages: AiMessage[] = [];
    const pushMessage = (message: AiMessage): void => {
      conversation.messages.push(message);
      pendingNewMessages.push(message);
    };
    const persistProgress = async (): Promise<void> => {
      const newTranscriptEntries = conversation.transcript.slice(transcriptSavedThrough);
      await this.saveTurnResult(conversation, newTranscriptEntries, pendingNewMessages);
      // `saveTurnResult` mutates `conversation` in place to match whatever
      // actually ended up durably saved (its own copy on the happy path,
      // or a merge of its own delta onto a fresher concurrent write) —
      // resetting the trackers here keeps the NEXT delta disjoint from
      // this one, so nothing already-saved is ever resent/reappended.
      transcriptSavedThrough = conversation.transcript.length;
      pendingNewMessages = [];
    };

    this.appendTranscript(conversation, {
      turnIndex,
      speaker: "caller",
      text: command.transcript,
      confidence: command.sttConfidence ?? null,
      offsetMs: command.offsetMs ?? 0,
      at: new Date().toISOString(),
    });
    // The DURABLE transcript record above stores the raw, verbatim text —
    // this is a SEPARATE, annotated copy for the model's own eyes only, so
    // the confidence flag never pollutes the actual call record.
    let annotatedTranscript = annotateLowConfidenceTranscript(
      command.transcript,
      command.sttConfidence,
    );
    // DEFERRED, not applied here — see its own application site below the
    // directive-note chain. 2026-10-22, reading a whole simulated call's
    // injected notes turn by turn: this reminder is prefixed LAST, so it is
    // the last instruction the model reads, and on the turn where the
    // address read-back directive said "Ask nothing else" this said "your
    // next question asks for it" directly after it. Two instructions about
    // what the next question is, in one message, with the contradicting one
    // read last -- exactly the shape the one-directive-per-turn rule exists
    // to prevent, arriving from outside that chain.
    const leadReminderWanted =
      !conversation.leadEverAttempted &&
      !conversation.crmIntegrationUnavailable &&
      conversation.transcript.length >= LEAD_REMINDER_AFTER_TURNS;
    if (conversation.crmIntegrationUnavailable) {
      // Confirmed real-call bug, separate from the reminder above: once
      // createCustomer/createLead has genuinely failed with "no CRM
      // configured," a real call kept promising the caller "a team
      // member will call you back" / "someone will follow up" for the
      // rest of the call anyway — the model had no reliable, persistent
      // signal that the mechanism behind that promise was confirmed
      // broken (the tool result itself ages out of visible context after
      // compaction — see context-window.ts's own tool-message exclusion).
      // Injected on EVERY remaining turn (not gated by turn count, unlike
      // the reminder above) specifically so it's still present at
      // whatever turn the call actually closes on, however much later
      // that is — that's exactly where the real false promise was said.
      annotatedTranscript = annotateCrmUnavailable(annotatedTranscript);
    }
    // A ZIP the caller just said is checked against the business's own
    // approved list HERE, deterministically, and handed to the model as an
    // already-confirmed fact through the existing annotation below. See
    // service-area.ts for why coverage cannot be left to the model.
    const coveredZips = coveredZipsFromPrompt(conversation.systemPrompt);
    const zipBeforeThisTurn = conversation.lastServiceAreaCheck?.zip ?? null;
    const spokenZip = detectServiceAreaFromTranscript(command.transcript, coveredZips);
    // 2026-10-26, real-model QA svc-08: "I'm up in Everett, 98201". 98201
    // shares the first three digits of a covered ZIP, so it was handed to
    // Grace as "IS within the service area", though the business's own rules
    // name Everett as outside. A place the rules call outside wins over a
    // nearby-looking ZIP. (A ZIP alone keeps the lenient reading: a caller
    // in Carnation was once turned away without it.)
    const otherState =
      namesAnotherState(command.transcript) ??
      namesPlaceOutside(command.transcript, outsidePlacesFromPrompt(conversation.systemPrompt));
    // 2026-10-29, Prateek's call: "we live in kent", then an address heard
    // with ZIP 98201. Grace said "Kent isn't one of them" and turned him
    // away, then "Yes, we do serve Kent!" when he asked. A ZIP that sounds
    // outside from a caller who already named a town the business serves is
    // more likely misheard than true: it is read back, not acted on.
    const servedTownSaid =
      spokenZip?.verdict === "outside" && otherState === null
        ? namesServedPlace(
            [
              ...conversation.transcript
                .filter((entry) => entry.speaker === "caller")
                .map((entry) => entry.text),
              command.transcript,
            ].join(" . "),
            servedPlacesFromPrompt(conversation.systemPrompt),
          )
        : null;
    if (spokenZip && !servedTownSaid) {
      conversation.lastServiceAreaCheck = {
        zip: spokenZip.zip,
        inServiceArea: spokenZip.verdict !== "outside" && otherState === null,
      };
    }
    // 2026-10-26, real-model QA (svc-06, svc-07): told only "zip 90210 is
    // NOT within the service area", Grace went on with the intake; and
    // "I'm calling from Portland, Oregon" was never checked at all. The turn
    // a caller is first found to be outside the area says what to do.
    const newlyOutside =
      (spokenZip?.verdict === "outside" &&
        spokenZip.zip !== zipBeforeThisTurn &&
        !servedTownSaid) ||
      otherState !== null;
    // A main city ("in Seattle") is said with nearly every address; it gets
    // the note only when the caller is asking about coverage. The towns the
    // rules say to take anyway (Black Diamond) always do: those are the ones
    // the model turned away.
    const servedPlace = newlyOutside
      ? null
      : namesServedPlace(command.transcript, servedPlacesFromPrompt(conversation.systemPrompt));
    const servedNoteNeeded =
      servedPlace !== null &&
      (ASKS_ABOUT_COVERAGE.test(command.transcript) ||
        !(/CITIES SERVED:\s*([^.\n]+)/i.exec(conversation.systemPrompt)?.[1] ?? "")
          .toLowerCase()
          .includes(servedPlace));
    if (newlyOutside) {
      annotatedTranscript = `${OUTSIDE_THE_AREA_NOTE} ${annotatedTranscript}`;
    } else if (servedTownSaid && spokenZip) {
      annotatedTranscript = `[The ZIP you heard, ${spokenZip.zip.split("").join("-")}, is not one you serve, but the caller said they are in ${servedTownSaid.replace(/\b[a-z]/g, (c) => c.toUpperCase())}, which you do serve, so it was probably misheard. Do not turn them away and do not talk about coverage. Read the ZIP back digit by digit and ask if that is right.] ${annotatedTranscript}`;
    } else if (servedNoteNeeded && servedPlace) {
      annotatedTranscript = `[${servedPlace.replace(/\b[a-z]/g, (c) => c.toUpperCase())} is in the area you serve, by your service-area list. Say yes, you can help there; if it is not one of the main cities, add that the team will confirm coverage when they call. Never turn them away.] ${annotatedTranscript}`;
    }
    if (conversation.lastServiceAreaCheck) {
      // H2: same "inject every remaining turn" reliability rationale as
      // annotateCrmUnavailable above — the raw getServiceAreas tool
      // result ages out of visible context once compressMessages
      // (context-window.ts) drops old `role: "tool"` entries, and a wrong
      // service-area answer later in a long call (re-guessed instead of
      // recalled) is a real customer-facing harm, not just a wasted
      // round-trip.
      annotatedTranscript = annotateServiceAreaResult(
        annotatedTranscript,
        conversation.lastServiceAreaCheck,
      );
    }
    // See WANTS_A_TEXT. Said this turn: acknowledge it; said earlier and the
    // request is not saved yet: make sure it reaches the team.
    const textAskedNow = WANTS_A_TEXT.test(command.transcript);
    const prefersText =
      textAskedNow ||
      conversation.transcript.some(
        (entry) => entry.speaker === "caller" && WANTS_A_TEXT.test(entry.text),
      );
    if (textAskedNow && conversation.leadId) {
      annotatedTranscript = `${TEXT_PREFERENCE_AFTER_SAVE} ${annotatedTranscript}`;
    } else if (textAskedNow) {
      annotatedTranscript = `${TEXT_PREFERENCE_NOTE} ${annotatedTranscript}`;
    } else if (prefersText && !conversation.leadId) {
      annotatedTranscript = `${TEXT_PREFERENCE_REMINDER} ${annotatedTranscript}`;
    }
    const addressNote = this.addressCheckNote(
      conversation,
      spokenZip?.zip ?? zipBeforeThisTurn,
      zipBeforeThisTurn,
    );
    if (addressNote) {
      annotatedTranscript = `${addressNote} ${annotatedTranscript}`;
    }
    if (conversation.lastBusinessHoursCheck) {
      annotatedTranscript = annotateBusinessHoursResult(
        annotatedTranscript,
        conversation.lastBusinessHoursCheck,
      );
    }
    if (
      !conversation.leadId &&
      !conversation.crmIntegrationUnavailable &&
      command.allowedTools.includes("createLead") &&
      looksLikeCloseConsent(command.transcript)
    ) {
      // Found with scripts/measure-mood-conversion.ts, and NOT fixed by
      // prompt wording alone (v25 in prompt-layers.ts) — the same
      // "reliability ceiling" already true of escalateEmergency,
      // searchCustomer, and the missing-lead reminder above. Across ten
      // real-model mood scenarios, a caller saying an explicit "go
      // ahead, submit it" (sometimes twice) still didn't reliably stop
      // the model from re-asking the same unanswered diagnostic
      // question instead of calling createCustomer/createLead with what
      // it already had. `looksLikeCloseConsent` is a deliberately
      // liberal, LOCAL heuristic — same posture as `looksEmergencyAdjacent`
      // — over-triggering here just costs one harmless extra nudge the
      // model was likely to follow anyway, while under-triggering is the
      // exact, real conversion loss this was found causing.
      annotatedTranscript = annotateCloseConsent(annotatedTranscript);
    }
    const callerTextsSoFar = conversation.transcript
      .filter((entry) => entry.speaker === "caller")
      .map((entry) => entry.text);
    const agentTextsSoFar = conversation.transcript
      .filter((entry) => entry.speaker === "agent")
      .map((entry) => entry.text);
    // 2026-10-14 tester feedback ("address taken randomly, correction
    // abruptly cancels the whole flow"): these deterministic notes each say,
    // independently, "your WHOLE reply is only X" — and nothing stopped more
    // than one from firing on the same turn (a trailing fragment that also
    // happened to contain a street, say). Two contradictory "this is your
    // entire reply" instructions in one prompt is exactly the kind of thing
    // that makes a small model produce a garbled or non-sequitur reply.
    //
    // Exactly ONE fires per turn, in this priority order, each step reading
    // "nothing below me can matter yet if this is true":
    //
    //   1. the caller hasn't finished talking
    //   2. they didn't hear the last reply       (2026-10-22)
    //   3. confirm the address they just gave
    //   4. they say the address on file is wrong (2026-10-22)
    //   5. get the name
    //   6. confirm the callback number
    //   7. answer the question they just asked   (2026-10-22)
    //
    // 7 is last because 3-6 can carry the answer themselves: when the caller
    // asked something, whichever note fires gains the answer-first clause
    // (see caller-question.ts), so 7 only has to exist for the turns where
    // no other note fires at all. The call-notes FYI (below) is suppressed
    // while trailing off, so "say only Mm-hm" is never diluted by a second
    // instruction in the same message.
    // ONE buildCallNotes per turn, built before the directive chain because
    // the closing confirmation note below needs the name. It used to be
    // called again for each guard fact, inside a method the tool loop can
    // run five times -- fifteen scans of the whole call where one does, on
    // the path a caller is waiting on.
    const notes = buildCallNotes(callerTextsSoFar, conversation.transcript);
    const houseNumber = notes.street?.split(" ")[0] ?? "";
    const isTrailingOff = trailsOff(command.transcript);
    // Ranked directly below "the caller is still talking" and above
    // everything else: a caller who did not hear has nothing to answer yet,
    // so no other note on this turn is relevant. See isRepeatRequest.
    const wantsItAgain = !isTrailingOff && isRepeatRequest(command.transcript);
    const pendingReadback =
      isTrailingOff || wantsItAgain ? null : addressReadbackNote(callerTextsSoFar, agentTextsSoFar);
    // Ranked below pendingReadback deliberately: a correction that arrives as
    // a whole parseable address is already handled there, and better (it says
    // the new address back). This covers the corrections that do not parse,
    // which used to produce no note at all. See addressDisputeNote.
    // Above addressDisputed: "no, not Josh" right after a closing readback
    // opens with a negation too, and would otherwise be taken as an address
    // correction. Only a dispute that names the name gets here, so a bare
    // "no" to a readback still goes to the address. See nameDisputeNote.
    const notedFirstName = notes.spelledName?.[0] ?? notes.statedName?.split(/\s+/)[0] ?? null;
    const nameDisputed =
      !isTrailingOff && !wantsItAgain && !pendingReadback
        ? nameDisputeNote(callerTextsSoFar, notedFirstName)
        : null;
    // See nameSpelledCorrectionNote: the same place as a dispute, which
    // never fires when letters were given.
    const nameRespelled =
      !isTrailingOff && !wantsItAgain && !pendingReadback && !nameDisputed
        ? nameSpelledCorrectionNote(callerTextsSoFar)
        : null;
    // See nameUpdateNote: below a dispute (which has to get the letters
    // first) and above the address, which a name update must not reopen.
    const nameUpdated =
      !isTrailingOff && !wantsItAgain && !pendingReadback && !nameDisputed
        ? nameUpdateNote(callerTextsSoFar)
        : null;
    const nameRepeated =
      !isTrailingOff && !wantsItAgain && !pendingReadback && !nameDisputed && !nameUpdated
        ? nameRepeatedNote(callerTextsSoFar, agentTextsSoFar, notes.statedName)
        : null;
    const addressDisputed =
      !isTrailingOff &&
      !wantsItAgain &&
      !pendingReadback &&
      !nameDisputed &&
      !nameUpdated &&
      !nameRepeated
        ? addressDisputeNote(callerTextsSoFar, agentTextsSoFar)
        : null;
    // See caller-steering.ts.
    const transcriptTurns = conversation.transcript.map((entry) => ({
      speaker: entry.speaker,
      text: entry.text,
    }));
    const nameDeclined = declinedTheirName(transcriptTurns);
    const nameDeclinedNow = declinedTheirName(transcriptTurns.slice(-2));
    const gracesNameAsked = asksGracesName(command.transcript);
    // A problem said in the same breath ("you're breaking up, my basement is
    // flooding") is answered as the problem.
    // QA steer-02: only on the caller's first words, before Grace has a name for them.
    const greetedAsSomeoneElse =
      // The transcript already holds these words, so "first" means only one.
      conversation.transcript.filter((entry) => entry.speaker === "caller").length <= 1 &&
      nameCallerGreetedHerWith(command.transcript) !== null;
    const badLine = cannotHearGrace(command.transcript) && !problemDescribed([command.transcript]);
    const upsetWantsPerson = upsetAndWantsAPerson(command.transcript);

    const addressOffered = !notes.street && offersAddress(command.transcript);
    const needsName =
      !nameDeclined &&
      !isTrailingOff &&
      !wantsItAgain &&
      !pendingReadback &&
      !nameDisputed &&
      !nameUpdated &&
      !nameRepeated &&
      !addressDisputed &&
      // QA 2026-10-23 (vendor-01): "Sure, it's Renata, r e n a t a, last name
      // Kowal" was in the call notes as Renata Kowal while this nudge, which
      // has its own narrower pattern, said "you still do not have this
      // caller's name" in the same message, and Grace asked for it again.
      // The call notes are the one reading of the name; the nudge defers to it.
      !notes.statedName &&
      !notes.spelledName &&
      shouldNudgeForName(conversation);
    // See zipMissingNote. Before the closing confirmation, which waits for it.
    const zipNeeded =
      !isTrailingOff &&
      !wantsItAgain &&
      !pendingReadback &&
      !nameDisputed &&
      !nameUpdated &&
      !nameRepeated &&
      !addressDisputed &&
      !needsName &&
      !hasUsableCustomer(conversation) &&
      conversation.knownCallerMatched !== true &&
      !conversation.leadEverAttempted &&
      !conversation.customerCaptureAttempted
        ? zipMissingNote({ callerTexts: callerTextsSoFar, agentTexts: agentTextsSoFar })
        : null;
    const needsCallbackNumber =
      !zipNeeded &&
      !isTrailingOff &&
      !wantsItAgain &&
      !pendingReadback &&
      !nameDisputed &&
      !nameUpdated &&
      !nameRepeated &&
      !addressDisputed &&
      !needsName &&
      shouldNudgeForCallbackNumber({
        callerTexts: callerTextsSoFar,
        agentTexts: agentTextsSoFar,
        // A shared phone: a record is on file, but this caller has given their
        // own name and street (real-model QA tester-02: Grace never read them
        // back and asked "is it dripping?" three times). What they said is
        // confirmed, as for anyone else.
        customerId:
          hasUsableCustomer(conversation) &&
          !((notes.statedName || notes.spelledName) && notes.street)
            ? conversation.customerId
            : null,
        leadEverAttempted: conversation.leadEverAttempted,
      });
    // See caller-question.ts: these notes each end by telling the model to
    // ask nothing else, which is the instruction that made a caller's own
    // question get skipped. The note stays; it gains a clause that puts the
    // answer first. Never applied to TRAILING_FRAGMENT_NOTE below, whose
    // whole point is that the caller has not finished talking yet.
    const owesAnAnswer = !isTrailingOff && callerAskedAQuestion(command.transcript);
    const directive = (note: string): string => (owesAnAnswer ? answerFirst(note) : note);
    // See ADDRESS_NOT_HEARD_NOTE.
    const addressNotHeard = !notes.street && SAYS_ADDRESS_GIVEN.test(command.transcript);
    // See willCallBackLater.
    const callsBackLater = !notes.street && willCallBackLater(callerTextsSoFar);
    const callsBack = callsBackLater;
    // See zipDisputedNote. Not held back by wantsItAgain: "take my zip code
    // once again" is a correction, not a request to hear it repeated.
    const zipDisputed = isTrailingOff
      ? null
      : zipDisputedNote(command.transcript, agentTextsSoFar.at(-1));
    // See newNumberReadBackNote.
    const newNumber = isTrailingOff
      ? null
      : newNumberReadBackNote([...callerTextsSoFar, command.transcript], agentTextsSoFar);
    // See numberDeclinedNote.
    const numberDeclined =
      isTrailingOff || wantsItAgain
        ? null
        : numberDeclinedNote(command.transcript, agentTextsSoFar.at(-1));
    // See addressAsGivenNote.
    const addressAsGiven =
      isTrailingOff || wantsItAgain || pendingReadback || addressDisputed || addressNotHeard
        ? null
        : addressAsGivenNote(callerTextsSoFar, agentTextsSoFar);
    // See IN_DANGER. Above every other note: nothing else matters this turn.
    const inDanger = IN_DANGER.test(command.transcript);
    // See gas-leak.ts. The safety line is said once per call, first.
    const gasLeak =
      !inDanger &&
      mentionsGasLeak(callerWordsSinceGraceSpoke(conversation, command.transcript)) &&
      !conversation.transcript.some(
        (entry) => entry.speaker === "agent" && /leave the building/i.test(entry.text),
      );
    /**
     * 2026-11-11, the client: the on-call phone was ringing for marketing
     * and SEO pitches, because every caller who asked for a person went
     * straight through.
     *
     * The exclusions are the whole design. A caller who has said what is
     * wrong, an emergency, an upset caller and a customer already on file
     * all keep today's immediate transfer. Making someone with a burst pipe
     * answer a qualifying question first would be a far worse bug than a
     * salesperson getting through, so the screen only applies when nothing
     * at all is known yet.
     */
    // QA screen1111-02, strict run: Grace screens in words no pattern can
    // list ("Is this about a plumbing problem or a visit you've already
    // had?"), so whether the screen happened is also read from what the
    // code itself told her last turn, not only from her wording.
    const screenNoteLastTurn =
      [...conversation.messages]
        .reverse()
        .find((message) => message.role === "user")
        ?.content.toString()
        .includes(SCREEN_BEFORE_TRANSFER_NOTE) ?? false;
    const soliciting =
      !inDanger &&
      !gasLeak &&
      (looksLikeSolicitation([...callerTextsSoFar, command.transcript]) ||
        declinedAsSales(agentTextsSoFar) ||
        // See businessWithNoCustomerReason: the pitches no word list names.
        businessWithNoCustomerReason([...callerTextsSoFar, command.transcript], problemDescribed));
    const screenBeforeTransfer =
      !inDanger &&
      !gasLeak &&
      !soliciting &&
      !upsetWantsPerson &&
      asksForAPerson(command.transcript) &&
      // Insistence is its own reason: see insistsOnAPerson.
      !insistsOnAPerson(command.transcript) &&
      !problemDescribed([...callerTextsSoFar, command.transcript]) &&
      !isHardEmergency([...callerTextsSoFar, command.transcript]) &&
      !hasWorkReason([...callerTextsSoFar, command.transcript]) &&
      // 2026-11-11, Akash's call: a name and an address, no reason, then
      // "connect me to the human" went straight through, because the
      // customer record created a minute earlier counted as "known". What
      // decides the screen is whether they said why they are calling, not
      // whether a record exists: on file or not, one question comes first.
      // Asked once already: a second question would be the interrogation
      // the "do not ask anything first" rule exists to prevent.
      !screenedSinceAskingForAPerson(transcriptTurns) &&
      !screenNoteLastTurn;
    // See TRANSFER_AFTER_SCREEN_NOTE: the turn the caller ANSWERS the screen.
    // Everything above still outranks it, and a sales pitch answering the
    // screen is still declined rather than put through.
    const transferAfterScreen =
      !inDanger &&
      !gasLeak &&
      !soliciting &&
      !upsetWantsPerson &&
      !screenBeforeTransfer &&
      callerTextsSoFar.some((text) => asksForAPerson(text)) &&
      (screenedSinceAskingForAPerson(transcriptTurns) || screenNoteLastTurn) &&
      answerEarnsTransfer(command.transcript, problemDescribed);
    // See TRANSFER_NOW_NOTE: the other half of the screen. A request for a
    // person that the screen deliberately does not apply to is transferred
    // at once, and that is now stated rather than left to the prompt.
    // upsetWantsPerson has its own note and keeps it.
    const transferNow =
      !inDanger &&
      !gasLeak &&
      !soliciting &&
      !upsetWantsPerson &&
      !screenBeforeTransfer &&
      ((asksForAPerson(command.transcript) &&
        (insistsOnAPerson(command.transcript) ||
          problemDescribed([...callerTextsSoFar, command.transcript]) ||
          isHardEmergency([...callerTextsSoFar, command.transcript]))) ||
        (asksForSomeone(command.transcript) &&
          hasWorkReason([...callerTextsSoFar, command.transcript])));
    // See coupon-question.ts. Fires on the turn the caller asks about money
    // off, and only until a figure has actually been named.
    const couponAsked =
      !inDanger &&
      !gasLeak &&
      !soliciting &&
      asksAboutADiscount(command.transcript) &&
      !alreadyNamedACoupon(agentTextsSoFar);
    // See missed-callback.ts. Ranked under danger and gas only: a caller the
    // business already let down is the call most likely to become a bad
    // review, and the apology has to land before any question.
    const missedCallback = !inDanger && !gasLeak && reportsMissedCallback(command.transcript);
    // The follow-up the apology always earns. Only after a missed call has
    // actually been reported on this call, so an ordinary "how do I know"
    // about something else is not answered as though it were this.
    // See paying-twice.ts. A grievance, not a question, so nothing in the
    // answer-the-question path fires on it.
    const paysTwice = !inDanger && !gasLeak && objectsToPayingTwice(command.transcript);
    const doubtsTheCallback =
      !inDanger &&
      !gasLeak &&
      !missedCallback &&
      doubtsItWillHappen(command.transcript) &&
      callerTextsSoFar.some((text) => reportsMissedCallback(text));
    // See goodbyeNote. Only a short goodbye with no new problem in
    // it: "never mind, my sink is also leaking" is not one.
    const goodbye =
      !inDanger &&
      !isTrailingOff &&
      looksLikeSignOff(command.transcript) &&
      command.transcript.trim().split(/\s+/).length <= 10 &&
      !problemDescribed([command.transcript]) &&
      // "yes, that's all correct" answers a read-back.
      !/\b(right|correct)\b/i.test(command.transcript) &&
      // A caller who has given a name and an address is finished by the
      // closing confirmation and the save, never sent off to call back.
      (conversation.leadId !== null || !((notes.statedName || notes.spelledName) && notes.street));
    const directiveFired =
      inDanger ||
      gasLeak ||
      missedCallback ||
      doubtsTheCallback ||
      paysTwice ||
      goodbye ||
      callsBackLater ||
      upsetWantsPerson ||
      soliciting ||
      screenBeforeTransfer ||
      transferAfterScreen ||
      transferNow ||
      couponAsked ||
      badLine ||
      greetedAsSomeoneElse ||
      nameDeclinedNow ||
      gracesNameAsked ||
      addressOffered ||
      isTrailingOff ||
      wantsItAgain ||
      zipDisputed !== null ||
      newNumber !== null ||
      pendingReadback !== null ||
      numberDeclined !== null ||
      nameDisputed !== null ||
      nameRespelled !== null ||
      nameUpdated !== null ||
      nameRepeated !== null ||
      addressDisputed !== null ||
      addressNotHeard ||
      addressAsGiven !== null ||
      zipNeeded !== null ||
      needsName ||
      needsCallbackNumber ||
      owesAnAnswer;
    if (inDanger) {
      annotatedTranscript = `${IN_DANGER_NOTE} ${annotatedTranscript}`;
    } else if (gasLeak) {
      annotatedTranscript = `${GAS_LEAK_NOTE} ${annotatedTranscript}`;
    } else if (missedCallback) {
      annotatedTranscript = `${missedCallbackNote(conversation.callId)} ${annotatedTranscript}`;
    } else if (doubtsTheCallback) {
      annotatedTranscript = `${MISSED_CALLBACK_DOUBT_NOTE} ${annotatedTranscript}`;
    } else if (paysTwice) {
      annotatedTranscript = `${PAYING_TWICE_NOTE} ${annotatedTranscript}`;
    } else if (isTrailingOff) {
      annotatedTranscript = `${TRAILING_FRAGMENT_NOTE} ${annotatedTranscript}`;
    } else if (goodbye) {
      annotatedTranscript = `${goodbyeNote(
        Boolean(conversation.leadId),
        agentTextsSoFar.at(-1),
        Boolean(notes.spelledName ?? notes.statedName),
        Boolean(notes.street),
      )} ${annotatedTranscript}`;
    } else if (callsBackLater) {
      annotatedTranscript = `${
        signsOffToo(command.transcript)
          ? CALLS_BACK_LATER_BYE_NOTE
          : alreadyToldCallBack(agentTextsSoFar)
            ? CALLS_BACK_LATER_AGAIN_NOTE
            : CALLS_BACK_LATER_NOTE
      } ${annotatedTranscript}`;
    } else if (upsetWantsPerson) {
      annotatedTranscript = `${UPSET_TRANSFER_NOTE} ${annotatedTranscript}`;
    } else if (soliciting) {
      annotatedTranscript = `${SOLICITATION_NOTE} ${annotatedTranscript}`;
    } else if (screenBeforeTransfer) {
      annotatedTranscript = `${SCREEN_BEFORE_TRANSFER_NOTE} ${annotatedTranscript}`;
    } else if (transferNow) {
      annotatedTranscript = `${TRANSFER_NOW_NOTE} ${annotatedTranscript}`;
    } else if (transferAfterScreen) {
      annotatedTranscript = `${TRANSFER_AFTER_SCREEN_NOTE} ${annotatedTranscript}`;
    } else if (greetedAsSomeoneElse) {
      annotatedTranscript = `${GREETED_AS_SOMEONE_ELSE_NOTE} ${annotatedTranscript}`;
    } else if (badLine) {
      annotatedTranscript = `${BAD_LINE_NOTE} ${annotatedTranscript}`;
    } else if (couponAsked) {
      annotatedTranscript = `${COUPON_QUESTION_NOTE} ${annotatedTranscript}`;
    } else if (nameDeclinedNow) {
      annotatedTranscript = `${NAME_DECLINED_NOTE} ${annotatedTranscript}`;
    } else if (gracesNameAsked) {
      annotatedTranscript = `${GRACES_NAME_NOTE} ${annotatedTranscript}`;
    } else if (addressOffered) {
      annotatedTranscript = `${ADDRESS_OFFERED_NOTE} ${annotatedTranscript}`;
    } else if (zipDisputed) {
      annotatedTranscript = `${directive(zipDisputed)} ${annotatedTranscript}`;
    } else if (wantsItAgain) {
      annotatedTranscript = `${REPEAT_NOTE} ${annotatedTranscript}`;
    } else if (pendingReadback) {
      annotatedTranscript = `${directive(pendingReadback)} ${annotatedTranscript}`;
    } else if (numberDeclined) {
      annotatedTranscript = `${directive(numberDeclined)} ${annotatedTranscript}`;
    } else if (nameDisputed) {
      annotatedTranscript = `${directive(nameDisputed)} ${annotatedTranscript}`;
    } else if (nameRespelled) {
      annotatedTranscript = `${directive(nameRespelled)} ${annotatedTranscript}`;
    } else if (nameUpdated) {
      annotatedTranscript = `${directive(nameUpdated)} ${annotatedTranscript}`;
    } else if (nameRepeated) {
      annotatedTranscript = `${directive(nameRepeated)} ${annotatedTranscript}`;
    } else if (addressDisputed) {
      annotatedTranscript = `${directive(addressDisputed)} ${annotatedTranscript}`;
    } else if (addressNotHeard) {
      annotatedTranscript = `${ADDRESS_NOT_HEARD_NOTE} ${annotatedTranscript}`;
    } else if (addressAsGiven) {
      annotatedTranscript = `${directive(addressAsGiven)} ${annotatedTranscript}`;
    } else if (newNumber) {
      // Below every name and address readback: the closing confirmation reads
      // the number back on its own turn anyway, and putting this first made
      // Grace skip spelling the name (QA fullmix-06).
      annotatedTranscript = `${directive(newNumber)} ${annotatedTranscript}`;
    } else if (needsName) {
      // Client feedback: a call could run several turns of triage without
      // ever asking for the caller's name, and prompt wording alone did not
      // hold (a real-model QA scenario failed 4/4 on it). Same "reliability
      // ceiling" reasoning as the reminders above: a deterministic note.
      annotatedTranscript = `${directive(NAME_MISSING_NOTE)} ${annotatedTranscript}`;
    } else if (zipNeeded) {
      annotatedTranscript = `${directive(zipNeeded)} ${annotatedTranscript}`;
    } else if (needsCallbackNumber && !notes.statedName && !notes.spelledName && !nameDeclined) {
      // 2026-10-23, Akash's test call: Grace asked for the name, the caller
      // answered with when to come, and needsName stays quiet once the name
      // has been asked. The closing confirmation then said "the caller has
      // confirmed their name and address" with no name at all, and the lead
      // was saved under a name heard once and never read back. There is no
      // closing without a name: ask for it.
      annotatedTranscript = `${directive(NAME_STILL_MISSING_NOTE)} ${annotatedTranscript}`;
    } else if (needsCallbackNumber) {
      annotatedTranscript = `${directive(
        callbackNumberNote(
          conversation.callerAni,
          { spelled: notes.spelledName, stated: notes.statedName },
          { street: notes.street, zip: notes.zip },
          agentTextsSoFar,
        ),
      )} ${annotatedTranscript}`;
    } else if (owesAnAnswer) {
      // 2026-10-22 tester call: asked whether both problems were booked, the
      // reply was "you are all set, anything else" and the answer came after
      // it. No note fires on a turn like that, so the answer-first clause
      // above had nothing to attach to -- it becomes the turn's one directive
      // note instead. Same instruction the prompt already carries; it is here
      // because being the LAST thing the model reads is what makes a rule
      // hold on this model (the whole reason this module has notes at all).
      annotatedTranscript = `${
        asksWhenTheyHearBack(command.transcript) ? WHEN_THEY_HEAR_BACK_NOTE : ANSWER_THE_QUESTION_NOTE
      } ${annotatedTranscript}`;
    }
    // The deferred missing-lead reminder (see `leadReminderWanted` above).
    // Skipped entirely on a turn that already carries a directive: the
    // reminder re-injects on every later turn anyway, so one turn's silence
    // costs nothing, and a turn with two instructions about what to ask next
    // costs a garbled reply.
    if (leadReminderWanted && !directiveFired) {
      annotatedTranscript = annotateMissingLead(
        annotatedTranscript,
        hasUsableCustomer(conversation),
        // 2026-11-05, real-model QA (round5-09): the caller gave a name, a
        // number and an address in one breath and described the problem
        // ("a repair you did for me has started acting up again"). Grace
        // asked what was broken five different ways and saved nothing. The
        // reminder only ever listed what to COLLECT, so with all of it
        // already collected it read as no instruction at all.
        Boolean(notes.statedName ?? notes.spelledName) &&
          Boolean(notes.street) &&
          Boolean(notes.phone ?? conversation.callerAni),
      );
    }
    // See selfCorrectionNote. Added alongside any directive: it only says
    // which of two words the caller meant, so it never competes with one.
    const selfCorrection = isTrailingOff ? null : selfCorrectionNote(command.transcript);
    if (selfCorrection) {
      annotatedTranscript = `${selfCorrection} ${annotatedTranscript}`;
    }
    // See call-notes.ts: what the caller already said, restated every turn so
    // nothing they gave is asked for again or said back under a new name.
    // Skipped while trailing off — see the priority comment above.
    const guardFacts = {
      // The name the CALLER gave this call, never a matched record's: several
      // people share a phone number. See output-guard.ts VOCATIVE_TRAILING.
      // Nothing to enforce while the caller is disputing it: the guards would
      // otherwise rewrite Grace's words back to the very name being disputed.
      callerName: nameDisputed ? null : notedFirstName,
      // See output-guard.ts mentionsHouseNumber: lets a readback be
      // recognised when the street type is not in the same sentence.
      houseNumber: /^\d{3,6}$/.test(houseNumber) ? houseNumber : null,
      repeatRequested: wantsItAgain,
      // See output-guard.ts noQuestions, and endsWithHoldRequest.
      // doubtsTheCallback: the note alone was not enough. On the real model
      // turn three still came back "Is this for your home?", which is the
      // one thing that must not happen when a caller has just asked how
      // they can trust the call will come. The guard makes a question on
      // this turn structurally impossible rather than merely discouraged.
      noQuestions: gasLeak || doubtsTheCallback || endsWithHoldRequest(command.transcript),
      // See output-guard.ts prefersText.
      prefersText,
      // See output-guard.ts knownZip and callerJustAsked.
      knownZip: notes.zip ?? null,
      callerJustAsked: owesAnAnswer,
      // The caller trailed off mid-sentence and nothing outranks that (the
      // same order as the directive notes): Grace says nothing and waits.
      // QA feedback-19 with the 2026-11-30 receptionist greeting: after "I'll
      // take down a few details", the model answered "hi, so let me check
      // on" with "No rush, take your time" six times out of six, talking
      // over a caller who was still speaking. The note alone did not hold.
      staySilent:
        isTrailingOff && !inDanger && !gasLeak && !missedCallback && !doubtsTheCallback && !paysTwice,
      // See output-guard.ts callsBackLater. Over the whole call, not just
      // the latest words: the address ask came back two turns later too.
      // See output-guard.ts callerIdToOffer: offered only until it has been
      // read back once, and never over a number the caller said.
      callerIdToOffer: callerIdNotYetOffered(conversation.callerAni, notes.phone, agentTextsSoFar),
      callsBackLater:
        !notes.street &&
        [...callerTextsSoFar, command.transcript].some((text) => callerWillCallBack(text)),
      // See output-guard.ts couponAllowed.
      // Not asksAboutADiscount: its "offer" matched "do you guys offer a
      // maintenance plan", the very question that drew the unasked coupon.
      couponAllowed: [...callerTextsSoFar, command.transcript].some((text) =>
        /\b(?:coupons?|discounts?|promo\w*|specials?|deals?|voucher|rebate|money off|anything off|price|prices|pricing|cost|costs|how much|charge|fee|fees|rates?|estimate|quote|afford|expensive|cheap)\b|\$\s?\d/i.test(
          text,
        ),
      ),
      // See output-guard.ts withTheRealNumber: the number Grace reads back
      // has to be one of these, digit for digit.
      knownPhones: [
        (conversation.callerAni ?? "").replace(/\D/g, "").slice(-10),
        // Every number the caller said this call, not only the one the notes
        // settled on: a readback of a number they did say is never rewritten.
        ...callerTextsSoFar.flatMap((text) =>
          [
            ...collapseSpokenDigits(text).matchAll(
              /(?:\+?1[\s.-]*)?\(?(\d{3})\)?[\s.-]*(\d{3})[\s.-]*(\d{4})\b/g,
            ),
          ].map((match) => `${match[1]}${match[2]}${match[3]}`),
        ),
        notes.phone ?? "",
      ].filter((phone) => phone.length === 10),
      // Every word of the name, for the spelled-run guard — see
      // output-guard.ts SPELLED_RUN. The caller's own spelling wins over
      // what speech recognition heard.
      nameWords: nameDisputed
        ? []
        : (notes.spelledName ??
          notes.statedName
            ?.toLowerCase()
            .split(/\s+/)
            .map((word) => word.replace(/[^a-z]/g, ""))
            .filter((word) => word.length > 1) ??
          []),
    };
    if (!isTrailingOff) {
      // A disputed name is left out of the notes entirely rather than listed
      // under "never ask again", which is the opposite of the instruction.
      const callNotes = formatCallNotes(
        nameDisputed ? { ...notes, spelledName: null, statedName: null } : notes,
      );
      if (callNotes) {
        annotatedTranscript = `${callNotes} ${annotatedTranscript}`;
      }
    }
    pushMessage({
      role: "user",
      content: annotatedTranscript,
    });
    // EARLY, DEDICATED save — see this method's own top comment for why:
    // guarantees the caller's own finalized utterance is durably recorded
    // before any LLM call, tool call, or abort has a chance to happen at
    // all, independent of however the rest of this turn plays out.
    await persistProgress();

    const tools = this.toolRegistry
      .list()
      .filter((definition) => command.allowedTools.includes(definition.name))
      .map((definition) => ({
        name: definition.name,
        description: definition.description,
        parameters: definition.jsonSchema,
      }));

    let responseText = "";
    const toolCallsExecuted: string[] = [];
    let interrupted = false;
    // See Conversation.undeliveredTransfer: a transfer decided on a turn that
    // was cut short goes out with this one.
    let escalation:
      { severity: string; action: string; transferDestination: string | null } | undefined =
      conversation.undeliveredTransfer;
    let humanTransfer: { reason: string; transferDestination: string | null } | undefined;

    // Voice-pipeline latency investigation (real live reports of 30-40s+
    // perceived response time): this loop can run the LLM completion
    // MULTIPLE sequential times per single caller turn (a tool call, or
    // the escalateEmergency backstop, each forces one more full
    // round-trip before responseText is complete) — and NONE of that was
    // previously visible anywhere. voice-runtime only ever sees this
    // method's SINGLE final HTTP response; nothing here recorded how many
    // completions ran or how long each took. `iterationCount` is
    // deliberately tracked here (not just inferred from log line count)
    // so the "turn HTTP round-trip completed" log below states the exact
    // number regardless of how the loop exits.
    let iterationCount = 0;
    let keptCallMoving = false;
    let continuingStalledReply = false;
    /** Save-gate errors already handed back this turn — see `SOFT_SAVE_GATES`. */
    const gateRejections = new Set<string>();

    // 2026-10-23, end-to-end test through the live pipeline on the production
    // model: the first reply to "my water heater stopped heating water" took
    // 4.4 s, because gpt-4o-mini first spent a whole completion (2.4 s) asking
    // for escalateEmergency, and only then a second one writing the reply.
    // The check itself is a 6 ms pattern match on the caller's words, which
    // is exactly what the backstop further down already runs when the model
    // skips it. It now runs here, BEFORE the first completion, under the same
    // condition and recorded the same way, so the model starts out with the
    // result, and the tool is not offered again for this turn. Same safety
    // guarantee, one round trip less.
    let emergencyPreChecked = false;
    let emergencyPreCheckOutput: unknown;
    // 2026-10-25, the client's test call: "a pipe under my kitchen sink just
    // burst ... water is actively spraying out right now" was cut short when
    // he went on talking, and his next words ("this is my second call ...
    // nobody ever showed up") were checked alone: no emergency, no transfer.
    // Everything the caller has said since Grace last spoke is checked.
    const emergencyText = callerWordsSinceGraceSpoke(conversation, command.transcript);
    if (
      command.allowedTools.includes("escalateEmergency") &&
      (!hasCalledEscalateEmergency(conversation) ||
        ((looksEmergencyAdjacent(emergencyText) || gasLeak) &&
          conversation.lastEmergencyCheckedTranscript !== emergencyText))
    ) {
      // Named plainly for the emergency rules, which match whole words: "the
      // gas is leaving" (a mishearing of leaking) matched none of them.
      const call = buildEscalationBackstopCall(
        gasLeak ? `gas leak: ${emergencyText}` : emergencyText,
      );
      conversation.emergencyEverChecked = true;
      conversation.lastEmergencyCheckedTranscript = emergencyText;
      toolCallsExecuted.push(call.name);
      pushMessage({ role: "assistant", content: "", toolCalls: [call] });
      const ran = await this.runTool(
        conversation,
        call,
        command.allowedTools,
        responseText,
        gateRejections,
      );
      pushMessage({ role: "tool", toolCallId: call.id, content: JSON.stringify(ran.output) });
      emergencyPreCheckOutput = ran.output;
      if (ran.escalation) {
        escalation = ran.escalation;
      }
      if (
        isRecord(ran.output) &&
        (ran.output["action"] === "forward_call" || ran.output["action"] === "priority_notify") &&
        conversation.strongestEmergencyAction !== "forward_call"
      ) {
        conversation.strongestEmergencyAction = ran.output["action"];
      }
      emergencyPreChecked = true;
    }
    // See resaveForNewName: a name changed after the save is saved again in
    // code, before the model replies, so the record cannot keep the old one.
    const resave = command.allowedTools.includes("createCustomer")
      ? resaveForNewName(conversation, notes, agentTextsSoFar)
      : null;
    if (resave) {
      toolCallsExecuted.push(resave.name);
      pushMessage({ role: "assistant", content: "", toolCalls: [resave] });
      const ran = await this.runTool(
        conversation,
        resave,
        command.allowedTools,
        responseText,
        gateRejections,
      );
      pushMessage({ role: "tool", toolCallId: resave.id, content: JSON.stringify(ran.output) });
    }
    // See callsBackLaterSave: a caller who will call back with the address
    // is saved now with what they gave, in code, so the team can follow up.
    for (const call of callsBack
      ? callsBackLaterSave(conversation, notes, callerTextsSoFar, command.allowedTools)
      : []) {
      // The lead needs the customer id the first save returned.
      if (call.name === "createLead") {
        if (!conversation.customerId) {
          break;
        }
        call.arguments["customer_id"] = conversation.customerId;
      }
      toolCallsExecuted.push(call.name);
      pushMessage({ role: "assistant", content: "", toolCalls: [call] });
      const ran = await this.runTool(conversation, call, command.allowedTools, responseText, gateRejections);
      pushMessage({ role: "tool", toolCallId: call.id, content: JSON.stringify(ran.output) });
    }
    // A sales call is never put through, enforced here and not only asked
    // of the model: 2026-11-11 it transferred one after "it's very
    // important". Real danger still goes out through escalateEmergency.
    // See saveCannotSucceedYet: a save certain to be refused is not offered,
    // so the turn is one model call, not two.
    const saveNotReady = hasUsableCustomer(conversation)
      ? null
      : saveCannotSucceedYet(callerTextsSoFar, agentTextsSoFar);
    // 2026-12-04, Amar's 2nd call: he confirmed his address ("yeah that's
    // correct") and the model called transferToHuman with reason
    // "caller_requested", putting the call through to the business line.
    // He never asked for anyone. The tool is now only offered once the
    // caller has asked for a person, or in a real emergency.
    const personAskedFor =
      inDanger ||
      gasLeak ||
      isHardEmergency([...callerTextsSoFar, command.transcript]) ||
      [...callerTextsSoFar, command.transcript].some((text) => mightWantAPerson(text));
    // See spokenNumberNotReadBack: checked with a customer on file too, since
    // the gate refuses a re-save just the same.
    const numberNotReadBack = spokenNumberNotReadBack(callerTextsSoFar, agentTextsSoFar);
    const toolsThisTurn = tools.filter(
      (tool) =>
        !(emergencyPreChecked && tool.name === "escalateEmergency") &&
        !((soliciting || screenBeforeTransfer || !personAskedFor) && tool.name === "transferToHuman") &&
        !(saveNotReady && (tool.name === "createCustomer" || tool.name === "createLead")) &&
        !(numberNotReadBack && tool.name === "createCustomer") &&
        !(numberNotReadBack && !hasUsableCustomer(conversation) && tool.name === "createLead") &&
        // 2026-12-04, Amar's 2nd call: updateLead with an invented lead id
        // before any lead existed (404), then two more passes: 5 seconds.
        // There is nothing to update until this call has saved a lead.
        !(!conversation.leadId && tool.name === "updateLead"),
    );

    // See IN_DANGER. Not left to the model: 2026-10-25, live test, it said
    // the line and then asked "Can you let me know your name?".
    if (inDanger) {
      responseText = IN_DANGER_LINE;
      onChunk?.(responseText);
      pushMessage({ role: "assistant", content: responseText });
    }
    // See gas-leak.ts. Said first, in code; the model carries on after it.
    if (gasLeak) {
      responseText = GAS_LEAK_LINE;
      onChunk?.(responseText);
    } else if (upsetWantsPerson) {
      responseText = UPSET_APOLOGY_LINE;
      onChunk?.(responseText);
    }

    for (let iteration = 0; !inDanger && iteration < MAX_TOOL_ITERATIONS; iteration++) {
      // See SILENT_TURN_BUDGET_MS: a turn that has run this long without
      // producing a single spoken word is the shape voice-runtime turns
      // into "Sorry, I'm having trouble right now." Stop here while a
      // reply still fits inside its request timeout.
      if (iteration > 0 && !responseText.trim() && Date.now() - startedAt > SILENT_TURN_BUDGET_MS) {
        this.logger.warn("turn budget spent with nothing spoken yet — ending the tool loop", {
          tenantId: conversation.tenantId,
          conversationId: conversation.id,
          elapsedMs: Date.now() - startedAt,
          iterations: iterationCount,
          toolCallsExecuted,
        });
        break;
      }
      iterationCount += 1;
      // See withoutRepeatLookups: the same turn, said in words as well, for
      // when the lookups are all that is on offer.
      if (iteration === SILENT_TOOL_PASSES_BEFORE_TALKING && !responseText.trim()) {
        pushMessage({ role: "system", content: TALK_NOW_NOTE });
      }
      conversation.messages = compressMessages(conversation.messages);

      let turn: CompletionResult;
      try {
        turn = await this.streamOneCompletion(
          conversation,
          // 2026-12-04, Amar's call: with the save held back, the model spent
          // every turn on lookups (ten a turn: searchCustomer, getServiceAreas,
          // getBusinessHours, again and again) and never spoke, so the caller
          // heard "Sorry about the pause there" five times running. After two
          // silent passes a lookup already run this turn is not offered again,
          // so the model has nothing to do but talk.
          withoutRepeatLookups(
            toolsThisTurn,
            iteration >= SILENT_TOOL_PASSES_BEFORE_TALKING && !responseText.trim() ? toolCallsExecuted : [],
          ),
          command.signal,
          iteration,
          guardFacts,
          onChunk,
          responseText,
        );
      } catch (error) {
        // The caller already heard this turn's first reply. A failed
        // follow-up question must not turn that into a failed turn, which
        // voice-runtime would retry and speak a second time.
        if (!continuingStalledReply) {
          throw error;
        }
        this.logger.warn("keep-the-call-moving pass failed; keeping the reply already spoken", {
          tenantId: conversation.tenantId,
          conversationId: conversation.id,
          error: error instanceof Error ? error.message : String(error),
        });
        break;
      }
      continuingStalledReply = false;
      responseText = appendResponseSegment(responseText, turn.text);
      interrupted = turn.interrupted;
      // Sub-segment flushing (natural sentence/clause boundaries) already
      // happened INSIDE streamOneCompletion as this iteration's own text
      // streamed in — see that method's own comment. Nothing left to
      // flush here; calling onChunk again with `turn.text` would re-speak
      // this whole iteration's text a second time.

      // Deterministic safety nets, docs/07 §5.2's "fail-safe toward
      // escalation" now enforced in code, not only prompted. Found live:
      // running the SAME unambiguous emergency description 10 times
      // against the real model, with the prompt already telling it to
      // ALWAYS call escalateEmergency (never conditionally), still missed
      // the call entirely on 1 run — LLM sampling variance has a ceiling
      // no prompt wording alone can close. If the model is about to end
      // its turn/iteration with no tool calls of its own, substitute
      // synthetic call(s) for whichever guaranteed tool(s) this call has
      // never actually checked — the SAME tool, SAME orchestrator-executed
      // side effect a real model call would produce, just guaranteed. The
      // loop then runs one more completion exactly as it would for any
      // other tool call, so the model still reacts and narrates naturally
      // rather than the call going silent. Each backstop fires at most
      // once per conversation (a real model call short-circuits it on any
      // later turn/iteration) — this targets the observed failure (the
      // model finishes having never checked at all), not every
      // conceivable multi-turn shape. Both can fire in the SAME iteration
      // when both are outstanding (the common case: turn 1, plain
      // greeting-response text, no tool calls at all).
      //
      // searchCustomer's backstop: found live on a real ~7-minute call —
      // a valid caller ANI was present the entire time, the tool's own
      // description calls it "First tool called on every inbound call,"
      // and the platform prompt says the same, yet the model never called
      // it once in 17 turns. Only fires when `conversation.callerAni` is
      // actually set — there's nothing to search with otherwise, and that
      // case is a real caller-ID-unavailable scenario, not a bug this
      // backstop should paper over.
      let toolCalls = turn.toolCalls;
      // True when every tool about to run was injected by a backstop below
      // rather than requested by the model. See the early `break` after
      // the tool loop for why that distinction matters.
      let ranOnlyBackstops = false;
      if (turn.toolCalls.length === 0) {
        const backstops: AiToolCallRequest[] = [];
        // Gated on `!turn.interrupted` — unlike escalateEmergency's own
        // backstop below, there's no safety cost to simply skipping this
        // on an interrupted turn and letting a later, uninterrupted turn
        // pick it up.
        if (
          !turn.interrupted &&
          command.allowedTools.includes("searchCustomer") &&
          conversation.callerAni &&
          !hasCalledSearchCustomer(conversation)
        ) {
          backstops.push(buildSearchCustomerBackstopCall(conversation.callerAni));
        }
        // Found live on a real ~21-minute call: escalateEmergency's
        // once-ever backstop correctly fired on turn 1 (an unrelated
        // "not sure what's going on" transcript), then the caller went on
        // to describe an ACTIVE, HAPPENING-RIGHT-NOW leak from what they
        // called a "burst pipe" almost 20 minutes later — real content
        // that DEFAULT_EMERGENCY_KEYWORDS' own "burst pipe" pattern would
        // classify as critical/forward_call — and the tool was never
        // called again for it. Grace's own TEXT response correctly gave
        // emergency safety instructions (shut off the valve), but the
        // actual escalation infrastructure (business-configured rules,
        // on-call transfer, createLead's priority field) never ran,
        // because `hasCalledEscalateEmergency`'s "ever" gate suppressed a
        // second, legitimately new check. `looksEmergencyAdjacent` is a
        // deliberately liberal, LOCAL heuristic — never the actual
        // classification (core-api's real classify() still owns that
        // entirely) — that exists only to decide whether THIS turn's
        // transcript is worth re-checking regardless of an earlier,
        // unrelated check. Over-triggering costs one harmless extra
        // round-trip; under-triggering is the one this real call proved
        // costs an actual missed emergency.
        //
        // Deliberately NOT gated on `!turn.interrupted`, unlike
        // searchCustomer's own backstop just above — found on a SECOND
        // real call, forensically reviewed after the caller directly,
        // separately reported he was being talked over. Rapid caller
        // interjections caused THIS turn (the one where he said "the
        // pipe is leaking right now") to be interrupted mid-generation —
        // confirmed from the raw stored messages, not inferred: the
        // assistant's own content for that turn was the literal
        // degenerate string "[", a cut-off partial. Because the whole
        // backstop block used to be skipped outright whenever
        // `turn.interrupted` was true, this exact turn's emergency
        // content was never even considered for re-checking, and the
        // caller's NEXT utterance ("fix can you help me with that") has
        // no trigger words of its own to catch it a second time — the
        // real leak statement was lost for good. A skipped safety check
        // is a materially different, worse failure than a skipped
        // searchCustomer lookup, so this one still fires even when the
        // turn that surfaced it got interrupted; the loop still breaks
        // right after (see below) rather than generating more text for
        // a turn the caller has already moved on from.
        if (
          command.allowedTools.includes("escalateEmergency") &&
          (!hasCalledEscalateEmergency(conversation) ||
            (looksEmergencyAdjacent(emergencyText) &&
              conversation.lastEmergencyCheckedTranscript !== emergencyText))
        ) {
          backstops.push(buildEscalationBackstopCall(emergencyText));
        }
        if (backstops.length > 0) {
          toolCalls = backstops;
          ranOnlyBackstops = true;
        }
      }

      // See buildTransferPromiseBackstopCall's own comment — found live,
      // not hypothetical. Deliberately OUTSIDE the `toolCalls.length ===
      // 0` block above: a real run showed the model calling a DIFFERENT
      // tool (searchCustomer) in the SAME completion as text promising a
      // transfer, which the zero-tool-calls gate never sees — the model
      // used its one tool-call slot on something else while still saying
      // words that commit to a handoff. Checked against whatever
      // `toolCalls` ended up being (the model's own, a backstop's, or
      // both), unconditionally — the only thing that matters is whether
      // transferToHuman is actually among them; `turn.text` (not the
      // transcript) is what's checked, since this fires on what GRACE
      // said, not what the caller said.
      if (
        command.allowedTools.includes("transferToHuman") &&
        !soliciting &&
        !screenBeforeTransfer &&
        personAskedFor &&
        looksLikeUnbackedTransferPromise(turn.text) &&
        !toolCalls.some((call) => call.name === "transferToHuman")
      ) {
        toolCalls = [...toolCalls, buildTransferPromiseBackstopCall(command.transcript)];
      }

      if (turn.text || toolCalls.length > 0) {
        pushMessage({
          role: "assistant",
          content: turn.text,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        });
      }

      if (toolCalls.length === 0) {
        // See stalled-reply.ts: a reply that only acknowledged leaves the
        // caller waiting on Grace and Grace waiting on the caller, which the
        // runtime then fills with "I'm still here". One more short pass asks
        // the next question instead. At most once per turn, never after an
        // interruption, a goodbye, an emergency or a handoff.
        if (
          !keptCallMoving &&
          !turn.interrupted &&
          !turn.providerFailed &&
          !escalation &&
          !humanTransfer &&
          !looksLikeSignOff(command.transcript) &&
          !isHoldRequest(command.transcript) &&
          !trailsOff(command.transcript) &&
          // The model said nothing at all after the emergency pre-check: one
          // more pass speaks, exactly as the post-reply backstop used to give.
          (isStalledReply(responseText) ||
            (!responseText.trim() && (turn.onlyRepeated || emergencyPreChecked)))
        ) {
          keptCallMoving = true;
          continuingStalledReply = true;
          pushMessage({ role: "system", content: KEEP_CALL_MOVING_NOTE });
          continue;
        }
        break;
      }

      // Set inside the tool-call loop below when a createCustomer/
      // createLead call newly discovers a permanent CRM outage THIS
      // iteration — see the flag's own read site (right after the loop)
      // for why the honesty-rule injection has to wait until every tool
      // result this iteration has already been pushed.
      let crmJustBecameUnavailable = false;
      let escalatedThisIteration = false;
      let humanTransferredThisIteration = false;
      for (const toolCall of toolCalls) {
        // Already checked before the first completion this turn: the model
        // asking again gets the same answer, without a second check.
        if (toolCall.name === "escalateEmergency" && emergencyPreChecked) {
          pushMessage({
            role: "tool",
            toolCallId: toolCall.id,
            content: JSON.stringify(emergencyPreCheckOutput),
          });
          continue;
        }
        // Not offered on a sales call (see toolsThisTurn); refused if asked
        // for anyway.
        // QA vendor-17, flaky on the live code too: told to ask the reason
        // first, the model transferred anyway ("Sure, I'll connect you now").
        // The screening turn asks; it never transfers.
        if (toolCall.name === "transferToHuman" && screenBeforeTransfer && !soliciting) {
          pushMessage({
            role: "tool",
            toolCallId: toolCall.id,
            content: JSON.stringify({
              status: "not_transferred",
              note: "Ask what they need help with first. Do not transfer on this turn.",
            }),
          });
          continue;
        }
        // QA client1204-01: Claude called createCustomer on a turn it was not
        // offered (the number was not read back yet). A save or
        // update the code withheld this turn is refused here, before any gate:
        // a second gate refusal in one turn is waived (SOFT_SAVE_GATES).
        // Only the two reasons added 2026-12-04; older withholding reasons
        // keep their own gate replies.
        const withheldToday =
          (toolCall.name === "createCustomer" && numberNotReadBack) ||
          (toolCall.name === "createLead" && numberNotReadBack && !hasUsableCustomer(conversation)) ||
          (toolCall.name === "updateLead" && !conversation.leadId);
        if (withheldToday && !toolsThisTurn.some((tool) => tool.name === toolCall.name)) {
          // Counted as an attempt, exactly as a gate refusal would be.
          if (toolCall.name === "createCustomer") {
            conversation.customerCaptureAttempted = true;
          }
          if (toolCall.name === "createLead") {
            conversation.leadEverAttempted = true;
          }
          this.logger.warn("refused a tool the model was not offered this turn", {
            tenantId: conversation.tenantId,
            conversationId: conversation.id,
            toolName: toolCall.name,
          });
          pushMessage({
            role: "tool",
            toolCallId: toolCall.id,
            content: JSON.stringify({
              status: "not_available_yet",
              note:
                toolCall.name === "createCustomer" || toolCall.name === "createLead"
                  ? "Not saved: confirm what is still missing first (read back a number they gave, digit by digit, and ask if it is right). Do not mention saving."
                  : "Not available right now. Carry on helping the caller.",
            }),
          });
          continue;
        }
        if (toolCall.name === "transferToHuman" && !personAskedFor && !soliciting) {
          pushMessage({
            role: "tool",
            toolCallId: toolCall.id,
            content: JSON.stringify({
              status: "not_transferred",
              note: "The caller did not ask for a person. Do not transfer. Carry on helping them.",
            }),
          });
          continue;
        }
        if (toolCall.name === "transferToHuman" && soliciting) {
          pushMessage({
            role: "tool",
            toolCallId: toolCall.id,
            content: JSON.stringify({
              status: "not_transferred",
              note: "This is a sales call. Do not transfer. Kindly say this line is just for plumbing customers.",
            }),
          });
          continue;
        }
        toolCallsExecuted.push(toolCall.name);
        if (toolCall.name === "escalateEmergency") {
          conversation.emergencyEverChecked = true;
          conversation.lastEmergencyCheckedTranscript = emergencyText;
        }
        if (toolCall.name === "searchCustomer") {
          conversation.searchCustomerEverChecked = true;
        }
        if (toolCall.name === "createLead") {
          conversation.leadEverAttempted = true;
        }
        if (toolCall.name === "createCustomer") {
          conversation.customerCaptureAttempted = true;
        }
        if (toolCall.name === "getServiceAreas") {
          conversation.serviceAreaChecked = true;
        }
        if (toolCall.name === "getBusinessHours") {
          conversation.businessHoursChecked = true;
        }
        const ran = await this.runTool(
          conversation,
          toolCall,
          command.allowedTools,
          responseText,
          gateRejections,
        );
        let output = ran.output;
        const toolEscalation = ran.escalation;
        const toolHumanTransfer = ran.humanTransfer;
        // 2026-10-14: the raw result is {transferDestination: null} whenever
        // the business has no on-call rotation, which means "use the default
        // transfer number", not "failed". The model read the null as failure
        // and told callers "I couldn't reach the team live" while the call was
        // being transferred. It is told plainly that the transfer has started.
        if (toolCall.name === "transferToHuman" && toolHumanTransfer) {
          output = {
            status: "transfer_started",
            note: "The call is being connected to a person now. Say nothing more.",
          };
        }
        // getServiceAreas has no real backing implementation and always
        // answers true. When this business has an approved ZIP list, its
        // answer comes from that list instead, matching the spoken-ZIP check.
        if (toolCall.name === "getServiceAreas") {
          const askedZip =
            typeof toolCall.arguments["zip"] === "string" ? toolCall.arguments["zip"].trim() : "";
          const verdict = classifyZip(askedZip, coveredZips);
          if (verdict !== null) {
            output = { inServiceArea: verdict !== "outside" };
            conversation.lastServiceAreaCheck = {
              zip: askedZip,
              inServiceArea: verdict !== "outside",
            };
          }
        }
        if (
          (toolCall.name === "createCustomer" || toolCall.name === "createLead") &&
          isCrmUnavailableError(output) &&
          !conversation.crmIntegrationUnavailable
        ) {
          conversation.crmIntegrationUnavailable = true;
          crmJustBecameUnavailable = true;
        }
        pushMessage({
          role: "tool",
          toolCallId: toolCall.id,
          content: JSON.stringify(output),
        });
        // Last escalation in the turn wins — MAX_TOOL_ITERATIONS bounds a
        // pathological loop, not a realistic multi-escalation turn, but a
        // deterministic rule beats an arbitrary first/last pick left unstated.
        if (toolEscalation) {
          escalation = toolEscalation;
          escalatedThisIteration = true;
        }
        if (
          toolCall.name === "escalateEmergency" &&
          isRecord(ran.output) &&
          (ran.output["action"] === "forward_call" || ran.output["action"] === "priority_notify") &&
          conversation.strongestEmergencyAction !== "forward_call"
        ) {
          conversation.strongestEmergencyAction = ran.output["action"];
        }
        if (toolHumanTransfer) {
          humanTransfer = toolHumanTransfer;
          humanTransferredThisIteration = true;
        }
      }
      if (crmJustBecameUnavailable) {
        // Found LIVE while verifying this exact fix against the real,
        // freshly-deployed build — and the FIRST version of this fix
        // itself broke the turn outright: pushing this system message
        // BEFORE the tool result (inline in the loop above) put it
        // BETWEEN the assistant's tool_use and its required tool_result,
        // which Anthropic's API rejects outright ("tool_use ids were
        // found without tool_result blocks immediately after") — a real,
        // live 400 on every affected turn, caught by re-running this
        // exact scenario against the real API after the first attempt.
        // Pushed here instead, strictly AFTER every tool result this
        // iteration has already been appended (never interleaved with
        // an unresolved tool_use), so the ordering constraint always
        // holds regardless of how many tool calls happened this batch.
        //
        // The reason this needs to exist here at all: a business with
        // genuinely no CRM integration configured produced the EXACT
        // real-call bug this session's own C3 fix targets — "I'm not
        // able to submit this from my end right now, but a team member
        // will call you right back" — in the SAME turn createCustomer
        // first failed. The durable-flag annotation
        // (`annotateCrmUnavailable`, injected into `annotatedTranscript`
        // at the TOP of `runTurn`) only protects turns AFTER this one,
        // since it's computed from `conversation.crmIntegrationUnavailable`
        // BEFORE this turn's own tool calls ever ran — the turn where the
        // failure is actually discovered had no such protection at all.
        // Pushing the same honesty rule as a synthetic `system` message
        // here, before the NEXT completion iteration generates the
        // caller-facing response, closes that gap for the turn that
        // needs it most: the one where the false promise actually
        // happened in the real call.
        pushMessage({
          role: "system",
          content: CRM_UNAVAILABLE_NOTE,
        });
      }
      // The escalateEmergency backstop above deliberately still runs
      // (and its tool_use/tool_result pair is now durably in the message
      // history) even when THIS turn was interrupted — but the turn
      // itself is still over: the caller has already moved on to a new
      // utterance, so no further completion iteration should run to
      // generate more text for a turn no one is listening to anymore.
      if (turn.interrupted) {
        break;
      }
      // FOUND LIVE, and it is the single largest source of both complaints
      // on calls d2b845c4 (the client, "still bad lag, makes it tough to
      // interact") and e41dd948. When the model finishes a COMPLETE spoken
      // reply without calling a tool, the backstops above inject
      // searchCustomer/escalateEmergency, run them, and the loop then went
      // round again: a whole second LLM completion whose text was APPENDED
      // to what the caller had already heard. That second pass is where
      // "I'm doing well, thanks for asking, how's your day going? Got it,
      // I've got you in the system. What's going on?" came from. One turn,
      // two replies, two questions, and a full extra round trip of latency.
      //
      // The backstop still ALWAYS runs, so the safety guarantee it exists
      // for is untouched: the check happens, its result lands in history
      // for the model to use on the very next caller turn, and flags such
      // as emergencyEverChecked are set exactly as before. What changes is
      // only whether the model is forced to speak a SECOND time about it
      // right now. It is, still, whenever that matters:
      //   - a real emergency came back (escalatedThisIteration), so the
      //     model must react now and the transfer signal must fire; or
      //   - the model produced no spoken text at all, so the caller would
      //     otherwise hear nothing.
      // Model-requested tools are unaffected: those still loop, because
      // there the model is waiting on a result it asked for.
      //
      // REFINED after call 9ecc6846 ("whenever she asks something and I
      // reply, she's stopping the conversation"). Skipping the second pass
      // is only safe when the first one already handed the conversation
      // back to the caller with a question. When it was only an
      // acknowledgment ("You're right, I've got it, Akash. Sorry about
      // that."), breaking here left Grace with nothing to ask, and the call
      // stalled into silence. In that case the second pass is what keeps
      // the conversation moving, and it cannot double-ask because the first
      // pass asked nothing.
      // "Tell me what's going on" asks as much as a question mark does (QA
      // 2026-10-13: a second pass stacked another question on top of it).
      const firstPassAskedSomething = turn.text.trim().length > 0 && !isStalledReply(turn.text);
      //
      // EXTENDED after the v40 regression sweep: the same double reply happens
      // when the MODEL calls a lookup itself right after asking its question
      // ("Is it the same issue, or something different this time? So what's
      // going on with it now?"), and those glued-together passes were also
      // behind most replies running past 40 words. A lookup that finds no
      // emergency gives the caller nothing new to hear right now; its result
      // is in history for the model's very next turn.
      // QA 2026-10-13: when the model already gave its answer ("Miami is
      // outside our area... good luck") and called getServiceAreas in the same
      // breath, the pass after the result said it all again in other words.
      // A coverage or hours lookup only needs its own spoken pass when nothing
      // substantial was said before it.
      const answeredBeforeLookup = turn.text.trim().split(/\s+/).length >= 8;
      const ranOnlySilentLookups =
        ranOnlyBackstops ||
        toolCalls.every(
          (call) =>
            SILENT_LOOKUP_TOOLS.has(call.name) ||
            (answeredBeforeLookup && ANSWER_FIRST_LOOKUP_TOOLS.has(call.name)),
        );
      if (ranOnlySilentLookups && firstPassAskedSomething && !escalatedThisIteration) {
        break;
      }
      // FOUND in the pre-deploy regression sweep, and it would have been
      // heard on a real call: to "Never mind, I'll call back later" the first
      // pass correctly said "No problem, talk soon!" and asked nothing, which
      // is right for a goodbye. The continuation above then ran a second pass
      // with nothing left to say, and it narrated its own instructions aloud
      // ("The caller has said goodbye and ended the call. As instructed, I
      // let them go..."). A closing line is supposed to have no question, so
      // a caller signing off is never a reason to make Grace speak again.
      if (
        ranOnlySilentLookups &&
        !escalatedThisIteration &&
        turn.text.trim().length > 0 &&
        looksLikeSignOff(command.transcript)
      ) {
        break;
      }
      // A signaled human transfer is, like a sign-off, a moment with
      // nothing more to add: the transitional line the model just spoke
      // IS the whole reply, and voice-runtime waits for every queued word
      // to finish playing before it executes the actual transfer — so any
      // further text here only delays a caller who explicitly asked to
      // get off the AI, and risks the model inventing detail about an
      // outcome it cannot see yet (found live in QA: a second pass
      // speculated "I'm not able to get someone on the line right now"
      // from a tool result that said no such thing). Unlike the
      // escalateEmergency branch above, this is unconditional on
      // firstPassAskedSomething — transferToHuman is never called as a
      // silent backstop, only when the model has already decided a
      // handoff is warranted, so there is no "keep the conversation
      // moving" case to protect here the way there is for an ordinary
      // acknowledgment.
      if (humanTransferredThisIteration && turn.text.trim().length > 0) {
        break;
      }
    }

    // See SILENT_TURN_FALLBACK. A turn that produced no words is not a
    // turn the caller can tell apart from a dropped call, and voice-runtime
    // has nothing of its own to say here either: it only speaks text this
    // method hands it.
    //
    // The silences that are DELIBERATE are excluded: a caller still
    // mid-sentence (TRAILING_FRAGMENT_NOTE asks for exactly no reply, and
    // speaking here would talk over them — the complaint this codebase has
    // already been through twice), a caller who asked Grace to wait, and a
    // caller only saying "mm-hmm, go on", who has not taken the floor at all.
    // 2026-10-23 client call: the saved reply was a lone "]". voice-runtime
    // strips cue brackets before speaking, so the caller heard nothing, but
    // the "]" went into the transcript (and back into the model's own
    // history on every later turn). A reply with no words in it is no reply.
    if (!/[a-z0-9]/i.test(responseText.replace(/\[[^\]]*\]/g, " ").replace(/[[\]]/g, " "))) {
      responseText = "";
    }
    const silenceWasIntended =
      trailsOff(command.transcript) ||
      isHoldRequest(command.transcript) ||
      isPureBackchannel(command.transcript);
    // A caller who asked Grace to wait hears that she will, not nothing.
    if (!responseText.trim() && !interrupted && endsWithHoldRequest(command.transcript)) {
      responseText = HOLD_REPLY;
      onChunk?.(responseText);
    }
    if (!responseText.trim() && !interrupted && !silenceWasIntended) {
      this.logger.warn("turn produced no spoken text — speaking the fallback line", {
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
        toolCallsExecuted,
      });
      responseText = SILENT_TURN_FALLBACK;
      onChunk?.(responseText);
    }

    if (responseText) {
      this.appendTranscript(conversation, {
        turnIndex: conversation.transcript.length,
        speaker: "agent",
        text: responseText,
        confidence: null,
        offsetMs: command.offsetMs ?? 0,
        at: new Date().toISOString(),
      });
    }

    if (escalation?.action === "forward_call") {
      if (interrupted) {
        conversation.undeliveredTransfer = escalation;
      } else {
        delete conversation.undeliveredTransfer;
      }
    }
    await persistProgress();

    const durationMs = Date.now() - startedAt;
    // Voice-pipeline latency investigation — the ONE number that tells
    // voice-runtime's own "turn HTTP round-trip completed" log (which
    // measures the SAME turn from the outside, across the network hop)
    // whether time was spent HERE (LLM completions + tool calls) or lost
    // somewhere between the two processes. Correlate by conversationId.
    this.logger.info("turn processing completed", {
      tenantId: conversation.tenantId,
      conversationId: conversation.id,
      durationMs,
      llmCompletions: iterationCount,
      toolCallsExecuted,
      responseLength: responseText.length,
    });
    await this.eventBus.publish({
      type: "turn.finished",
      tenantId: conversation.tenantId,
      conversationId: conversation.id,
      turnIndex,
      durationMs,
      at: new Date().toISOString(),
    });

    return {
      conversationId: conversation.id,
      responseText,
      toolCallsExecuted,
      interrupted,
      state: conversation.state,
      requestSaved: conversation.leadId !== null,
      ...(escalation ? { escalation } : {}),
      ...(humanTransfer ? { humanTransfer } : {}),
    };
  }

  /**
   * `conversation` here carries this call's own accumulated mutations
   * in-memory (`leadId`, `customerId`, the various *EverAttempted/
   * *Unavailable flags, and whatever `runTurn` has pushed onto
   * `transcript`/`messages` so far), read at a `version` that may now be
   * stale — `runTurn` calls this TWICE per turn (see its own top comment):
   * once right after the caller's own utterance is recorded, once again
   * at the end. Either call can lose the optimistic-concurrency check: a
   * turn can run for seconds (LLM streaming, tool calls), long enough for
   * another turn's OWN save to land first (two turns genuinely
   * overlapping — the exact real, forensically-traced scenario that
   * exposed this method's previous bug), or for the caller to hang up and
   * EndConversationUseCase's `save()` to land first.
   *
   * `newTranscriptEntries`/`newMessages`: ONLY the entries THIS call is
   * trying to add, not `conversation`'s own full (possibly stale) arrays
   * — the previous version of this method retried a lost CAS by replaying
   * `conversation`'s ENTIRE stale `transcript`/`messages` on top of a
   * freshly-read version, which silently DISCARDED whatever a concurrent
   * writer had already durably saved in between (confirmed root cause of
   * a real caller utterance vanishing with zero trace in a real call).
   * The fix: on a lost CAS, build the retry from `fresh` (the concurrent
   * writer's own already-saved state) and APPEND only this call's own new
   * entries onto it — never overwrite.
   *
   * If the CAS is lost specifically because the conversation ended in the
   * meantime, this call's own update is deliberately DISCARDED rather
   * than retried — replaying it on top of the newer version would
   * silently resurrect an ended conversation (clobber `endedAt` back to
   * null), corrupting exactly the state EndConversationUseCase just
   * correctly wrote. Any other lost-CAS cause gets a single retry, same
   * "one re-read is enough, don't loop for a third writer" discipline
   * used throughout this module — the retry keeps `fresh.state`, not
   * `conversation`'s own (stale) copy of it: this use case never
   * legitimately owns `state` (only TransitionConversationStateUseCase
   * and EndConversationUseCase do).
   *
   * On ANY successful save (direct or via retry), `conversation` is
   * synced in place to exactly what's now durably persisted — `runTurn`
   * depends on this to keep its own delta-tracking correct across the
   * two `persistProgress()` calls in the same turn (see its own comment).
   */
  private async saveTurnResult(
    conversation: Conversation,
    newTranscriptEntries: TranscriptTurn[],
    newMessages: AiMessage[],
  ): Promise<void> {
    const saved = await this.repository.save(conversation);
    if (saved) {
      Object.assign(conversation, saved);
      return;
    }
    const fresh = await this.repository.findById(conversation.tenantId, conversation.id);
    if (!fresh) {
      return;
    }
    if (fresh.endedAt) {
      this.logger.warn(
        "conversation ended mid-turn — this turn's state update was discarded rather than resurrecting the ended conversation",
        { tenantId: conversation.tenantId, conversationId: conversation.id },
      );
      return;
    }
    const retry: Conversation = {
      ...fresh,
      transcript: [...fresh.transcript, ...newTranscriptEntries],
      messages: [...fresh.messages, ...newMessages],
      // Turn-owned scalar/boolean fields: merge THIS call's own value onto
      // whatever the fresher concurrent write already established, never
      // blindly overwrite it — a concurrent turn's own successfully
      // captured customer/lead/emergency-check state must survive even
      // when THIS turn also happened to touch the same flag.
      leadId: conversation.leadId ?? fresh.leadId,
      customerId: conversation.customerId ?? fresh.customerId ?? null,
      customerCaptureAttempted: Boolean(
        conversation.customerCaptureAttempted || fresh.customerCaptureAttempted,
      ),
      crmIntegrationUnavailable: Boolean(
        conversation.crmIntegrationUnavailable || fresh.crmIntegrationUnavailable,
      ),
      leadEverAttempted: Boolean(conversation.leadEverAttempted || fresh.leadEverAttempted),
      emergencyEverChecked: Boolean(
        conversation.emergencyEverChecked || fresh.emergencyEverChecked,
      ),
      searchCustomerEverChecked: Boolean(
        conversation.searchCustomerEverChecked || fresh.searchCustomerEverChecked,
      ),
      serviceAreaChecked: Boolean(conversation.serviceAreaChecked || fresh.serviceAreaChecked),
      businessHoursChecked: Boolean(
        conversation.businessHoursChecked || fresh.businessHoursChecked,
      ),
      lastServiceAreaCheck: conversation.lastServiceAreaCheck ?? fresh.lastServiceAreaCheck ?? null,
      lastBusinessHoursCheck:
        conversation.lastBusinessHoursCheck ?? fresh.lastBusinessHoursCheck ?? null,
      ...((conversation.lastEmergencyCheckedTranscript ?? fresh.lastEmergencyCheckedTranscript) !==
      undefined
        ? {
            lastEmergencyCheckedTranscript:
              conversation.lastEmergencyCheckedTranscript ?? fresh.lastEmergencyCheckedTranscript,
          }
        : {}),
    };
    const retrySaved = await this.repository.save(retry);
    if (!retrySaved) {
      this.logger.warn(
        "conversation lost a concurrent-write race twice in a row while saving a turn — this turn's state update was discarded",
        { tenantId: conversation.tenantId, conversationId: conversation.id },
      );
      return;
    }
    Object.assign(conversation, retrySaved);
  }

  /**
   * `onChunk`, when supplied, fires potentially SEVERAL times during this
   * one completion — at natural speech boundaries (see
   * `findSpeechSegmentBoundary`) as text streams in from the provider,
   * not just once at the end. This is the actual "does the caller hear
   * the first safe chunk before the entire LLM turn finishes" fix: the
   * `onChunk` plumbing added earlier (see `execute()`'s own comment)
   * only ever flushed once per LOOP ITERATION in `runTurn` — for the
   * overwhelmingly common case of a turn with no tool call (a single
   * iteration), that meant `onChunk` fired exactly once, AFTER the
   * provider had already finished streaming its ENTIRE response
   * server-side, which is no earlier than the old non-streaming
   * contract ever was. Flushing at sentence/clause boundaries as this
   * SINGLE completion's own token stream arrives is what actually lets
   * a caller start hearing speech while the model is still generating
   * the rest of it — the latency win the tool-call-loop case already
   * had, extended to the plain-Q&A case, which is the majority of real
   * turns.
   */
  private async streamOneCompletion(
    conversation: Conversation,
    tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>,
    signal: AbortSignal | undefined,
    iteration: number,
    /** Facts the output guard needs about THIS call, built once per turn. */
    guardFacts: {
      callerName: string | null;
      houseNumber: string | null;
      repeatRequested: boolean;
      nameWords: readonly string[];
      knownPhones: readonly string[];
      noQuestions?: boolean;
      prefersText?: boolean;
      knownZip?: string | null;
      callerJustAsked?: boolean;
      couponAllowed?: boolean;
      staySilent?: boolean;
      callsBackLater?: boolean;
      callerIdToOffer?: string | null;
    },
    onChunk?: (text: string) => void,
    /** What earlier passes of this same turn already said, so a later pass cannot say it again. */
    alreadySaidThisTurn = "",
  ): Promise<CompletionResult> {
    let text = "";
    // What is actually spoken and saved: `text` with the output guard applied
    // to every segment (see output-guard.ts).
    let spokenText = "";
    const guard = new OutputGuard(
      [
        ...conversation.transcript
          .filter((entry) => entry.speaker === "agent")
          .slice(-3)
          .map((entry) => entry.text),
        // QA 2026-10-13: a pass before a tool call and the pass after it both
        // said the out-of-area line, glued into one 45-word reply.
        ...(alreadySaidThisTurn.trim() ? [alreadySaidThisTurn] : []),
      ],
      alreadySaidThisTurn.trim().length > 0,
      alreadySaidThisTurn,
      // See output-guard.ts's VOCATIVE_TRAILING: the name the CALLER gave
      // this call, so a different one cannot be spoken at them. Taken from
      // the same call notes the model is shown, so the guard and the model
      // are never working from different names.
      guardFacts.callerName,
      guardFacts.houseNumber,
      guardFacts.repeatRequested,
      guardFacts.nameWords,
      guardFacts.knownPhones,
      guardFacts.noQuestions ?? false,
      guardFacts.prefersText ?? false,
      // The whole call, for the acknowledgment limit only: see the guard's
      // allAgentReplies. The three-reply window above still drives the
      // repeat checks.
      [
        ...conversation.transcript
          .filter((entry) => entry.speaker === "agent")
          .map((entry) => entry.text),
        ...(alreadySaidThisTurn.trim() ? [alreadySaidThisTurn] : []),
      ],
      guardFacts.knownZip ?? null,
      guardFacts.callerJustAsked ?? false,
      guardFacts.couponAllowed ?? true,
      guardFacts.callsBackLater ?? false,
      guardFacts.callerIdToOffer ?? null,
    );
    const emit = (segment: string): void => {
      if (guardFacts.staySilent) {
        return;
      }
      const guarded = guard.apply(segment);
      if (guarded.trim()) {
        spokenText += guarded;
        onChunk?.(guarded);
      }
    };
    // Text accumulated since the last onChunk flush — NOT yet spoken.
    // Deliberately separate from `text` (the full running total this
    // method returns): a natural speech boundary is found relative to
    // "what hasn't been sent yet," not the whole completion so far.
    let pendingSegment = "";
    let emitCount = 0;
    const toolCalls: AiToolCallRequest[] = [];
    let interrupted = false;
    let providerErrorMessage: string | null = null;
    let providerErrorRetryable = true;
    // Voice-pipeline latency investigation — isolates provider-network
    // latency (time to the FIRST chunk, unavoidable no matter how this
    // codebase's own code changes) from total generation time (grows
    // with response length, and IS something prompt/response-length
    // choices affect).
    const startedAt = Date.now();
    let firstChunkAt: number | null = null;
    let bridged = false;

    const stream = this.aiProvider.streamCompletion(
      {
        model: conversation.llmModel,
        systemPrompt: conversation.systemPrompt,
        messages: conversation.messages,
        ...(tools.length > 0 ? { tools } : {}),
      },
      signal,
    );

    try {
      for await (const chunk of stream) {
        if (firstChunkAt === null) {
          firstChunkAt = Date.now();
        }
        if (signal?.aborted) {
          interrupted = true;
          break;
        }
        if (chunk.type === "error") {
          providerErrorMessage = chunk.message;
          providerErrorRetryable = chunk.retryable;
        }
        // See SAVE_BRIDGE_LINE: a save is being written and nothing has been
        // said this turn, so the caller hears "one moment" instead of silence.
        if (
          chunk.type === "tool_call_started" &&
          SAVE_BRIDGE_TOOLS.has(chunk.name) &&
          !bridged &&
          emitCount === 0 &&
          !text.trim() &&
          !alreadySaidThisTurn.trim() &&
          !guardFacts.staySilent &&
          !guardFacts.noQuestions
        ) {
          bridged = true;
          spokenText += SAVE_BRIDGE_LINE;
          onChunk?.(SAVE_BRIDGE_LINE);
        }
        const handled = this.applyChunk(chunk, toolCalls);
        text += handled.text;
        pendingSegment += handled.text;
        if (handled.text) {
          const segMin = emitCount === 0 ? MIN_FIRST_SEGMENT_CHARS : undefined;
          const boundary = findSpeechSegmentBoundary(pendingSegment, segMin);
          if (boundary !== null) {
            const segment = pendingSegment.slice(0, boundary);
            pendingSegment = pendingSegment.slice(boundary);
            if (segment.trim()) {
              emit(segment);
              emitCount += 1;
            }
          }
        }
        if (handled.stop) {
          break;
        }
      }
    } catch (error) {
      // An aborted stream throws from the underlying fetch — that's the
      // expected barge-in path (docs/03 §6), not an error worth failing
      // the turn over. Anything else is logged and degraded, never
      // crashes the live call.
      if (signal?.aborted) {
        interrupted = true;
      } else {
        this.logger.warn("AI provider stream failed mid-turn", {
          tenantId: conversation.tenantId,
          conversationId: conversation.id,
          reason: error instanceof Error ? error.message : String(error),
        });
        // FOUND LIVE via a QA failure-injection pass, not from a real
        // call report: a genuinely THROWN exception from the provider's
        // own generator (every adapter's raw JSON.parse on an SSE
        // payload can throw this on a malformed vendor response — a
        // hand-crafted malformed data: line reproduces it directly from
        // anthropic.adapter.ts) never set providerErrorMessage, only the
        // well-formed `{type:"error"}` chunk path did. With zero text
        // produced before the throw, that meant this method returned an
        // ordinary-looking SUCCESSFUL `{text: "", toolCalls: [],
        // interrupted: false}` — the EXACT silent-dead-air shape
        // documented below (search "FallbackAiProvider") as already
        // fixed for the error-CHUNK case, just never extended to cover
        // a genuine throw. `retryable: true` by default here: an
        // unclassified exception is exactly the "ambiguous outcome, safe
        // to retry" case docs/28 §G already covers, the same default
        // ProviderCompletionError itself falls back to.
        providerErrorMessage = error instanceof Error ? error.message : String(error);
      }
    }

    // Whatever's left never hit a natural boundary on its own (a short
    // complete reply like "Got it." — the common case — or the tail end
    // of a longer one) — flush it now rather than losing it. Matches
    // the pre-existing contract of "whatever was captured gets returned/
    // spoken," interrupted or not (see this class's own top-level
    // comment on barge-in).
    if (pendingSegment.trim()) {
      emit(pendingSegment);
    }
    if (guard.actions.length > 0) {
      this.logger.warn("output guard changed what would have been spoken", {
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
        actions: guard.actions,
      });
    }

    // Found live, not hypothetical: with every LLM provider unavailable
    // (unconfigured, or all down), FallbackAiProvider.streamCompletion
    // yields a single `{type: "error"}` chunk and nothing else —
    // applyChunk logs it and stops, but previously this method still
    // returned `{text: "", toolCalls: [], interrupted: false}`, an
    // ordinary-looking SUCCESSFUL result with nothing wrong flagged. That
    // flowed straight through runTurn into a 200 HandleTurnResult with
    // responseText: "" and interrupted: false, which the Voice Runtime's
    // `if (turnResult.responseText) { speak(...) }` treats as "nothing to
    // say" rather than a failure — the caller was left in silent dead air
    // indefinitely, with no apology, no retry, nothing. Thrown here
    // instead (only when the provider layer reported an error AND nothing
    // usable came out of it — real partial text/tool-calls before a
    // mid-stream error are preserved and returned as-is, matching
    // FallbackAiProvider's own "a failure after the first chunk is
    // surfaced as-is" contract) so it propagates as an ordinary 500 the
    // Voice Runtime's EXISTING, already-tested turn-retry-then-apologize
    // logic already handles correctly — not a new failure mode, routing a
    // previously-silent one through infrastructure that already exists.
    //
    // ProviderCompletionError (not a plain Error): carries the adapter's own
    // retryable classification (AiProviderHttpError.isRetryable) all the way
    // to ConversationsController's `{type:"error"}` line — found live that a
    // genuinely PERMANENT failure (a request-shape bug, not a transient
    // network blip) was still costing the caller a wasted retry-then-fail
    // cycle because this classification was computed correctly by the
    // adapter and then discarded here, forcing every failure to look
    // retryable regardless of cause. See ProviderCompletionError's own
    // comment for the real cost this measured.
    if (providerErrorMessage !== null && !interrupted && !text && toolCalls.length === 0) {
      throw new ProviderCompletionError(providerErrorMessage, providerErrorRetryable);
    }

    this.logger.info("LLM completion finished", {
      tenantId: conversation.tenantId,
      conversationId: conversation.id,
      iteration,
      timeToFirstChunkMs: firstChunkAt === null ? null : firstChunkAt - startedAt,
      totalMs: Date.now() - startedAt,
      textLength: text.length,
      toolCallCount: toolCalls.length,
      toolCallNames: toolCalls.map((call) => call.name),
      interrupted,
    });

    return {
      text: spokenText,
      toolCalls,
      interrupted,
      providerFailed: providerErrorMessage !== null,
      onlyRepeated: !spokenText.trim() && guard.actions.includes("repeated_statement"),
    };
  }

  private applyChunk(
    chunk: AiCompletionChunk,
    toolCalls: AiToolCallRequest[],
  ): { text: string; stop: boolean } {
    if (chunk.type === "text_delta") {
      return { text: chunk.text, stop: false };
    }
    if (chunk.type === "tool_call") {
      toolCalls.push(chunk.toolCall);
      return { text: "", stop: false };
    }
    if (chunk.type === "tool_call_started") {
      return { text: "", stop: false };
    }
    if (chunk.type === "error") {
      this.logger.warn("AI provider returned an error chunk", { reason: chunk.message });
      return { text: "", stop: true };
    }
    return { text: "", stop: true };
  }

  /**
   * Checks the street the caller gave against the offline Census index (see
   * address-check.ts) and returns a note ONLY when the verdict is new or
   * changed this turn, so the model asks once and is never nagged about an
   * address the caller has already confirmed.
   */
  private addressCheckNote(
    conversation: Conversation,
    zipNow: string | null,
    zipBefore: string | null,
  ): string | null {
    const index = loadStreetIndex();
    if (!index) {
      return null;
    }
    const callerTexts = conversation.transcript
      .filter((entry) => entry.speaker === "caller")
      .map((entry) => entry.text);
    const current = checkAddress(callerTexts.slice(-6).join(" . "), zipNow, index);
    const previous = checkAddress(callerTexts.slice(-7, -1).join(" . "), zipBefore, index);
    if (!current || addressCheckKey(current) === addressCheckKey(previous)) {
      return null;
    }
    return describeAddressCheck(current);
  }

  /**
   * The lead's summary is the only text the team reads, so when the street
   * could not be matched to public records the flag is added here rather
   * than left to the model to remember. Never blocks the lead: a caller may
   * live on a road newer than the data.
   */
  private withAddressFlag(
    conversation: Conversation,
    toolCall: AiToolCallRequest,
  ): Record<string, unknown> {
    const given = toolCall.arguments["problem_summary"];
    if (toolCall.name !== "createLead" || typeof given !== "string") {
      return toolCall.arguments;
    }
    // See details-for-the-team.ts: someone else's contact or an access code
    // the model left out of the summary.
    const callerTexts = conversation.transcript
      .filter((entry) => entry.speaker === "caller")
      .map((entry) => entry.text);
    const notes = buildCallNotes(callerTexts, conversation.transcript);
    const extra = detailsForTheTeam(
      callerTexts,
      given,
      notes.spelledName?.[0] ?? notes.statedName?.split(/\s+/)[0] ?? null,
    );
    // createLead's schema caps the summary at 4000 characters.
    const summary = `${given.slice(0, 4000 - extra.length)}${extra}`;
    const index = loadStreetIndex();
    if (!index) {
      return { ...toolCall.arguments, problem_summary: summary };
    }
    const callerText = conversation.transcript
      .filter((entry) => entry.speaker === "caller")
      .slice(-6)
      .map((entry) => entry.text)
      .join(" . ");
    const check = checkAddress(callerText, conversation.lastServiceAreaCheck?.zip ?? null, index);
    if (!check || check.kind === "found") {
      return { ...toolCall.arguments, problem_summary: summary };
    }
    return {
      ...toolCall.arguments,
      problem_summary: `${summary.slice(0, 3700)} [ADDRESS NOT VERIFIED: street "${check.street}" not matched to public street records. Confirm before dispatch.]`,
    };
  }

  /** See `name-grounding.ts`: a saved name must be one the caller actually said. */
  private nameIsGrounded(conversation: Conversation, toolCall: AiToolCallRequest): boolean {
    const name = toolCall.arguments["name"];
    const first = isRecord(name) && typeof name["first"] === "string" ? name["first"] : "";
    const callerTexts = conversation.transcript
      .filter((entry) => entry.speaker === "caller")
      .map((entry) => entry.text);
    return isNameGroundedInCaller(first, callerTexts);
  }

  /** See the createCustomer branch of runTool: a save missing the street the caller confirmed. */
  private withConfirmedStreet(
    conversation: Conversation,
    callerTexts: readonly string[],
    agentTexts: readonly string[],
    toolCall: AiToolCallRequest,
  ): AiToolCallRequest | null {
    const given = toolCall.arguments["address"];
    const address = isRecord(given) ? given : {};
    if (typeof address["street"] === "string" && address["street"].trim()) {
      return null;
    }
    const notes = buildCallNotes(callerTexts, conversation.transcript);
    if (!notes.street || !agentTexts.some((text) => readsBackStreet(text, notes.street!, notes.zip))) {
      return null;
    }
    const zip = typeof address["zip"] === "string" && /^\d{5}$/.test(address["zip"]) ? address["zip"] : notes.zip;
    return {
      ...toolCall,
      arguments: {
        ...toolCall.arguments,
        address: { ...address, street: notes.street, ...(zip ? { zip } : {}) },
      },
    };
  }

  /** See the createCustomer branch of runTool: the saved name, when a re-save would replace it with one never given. */
  private savedNameToKeep(
    conversation: Conversation,
    callerTexts: readonly string[],
    name: unknown,
  ): string | null {
    if (!conversation.customerId || conversation.customerDetailsOnFile === false) {
      return null;
    }
    const given =
      typeof name === "object" && name !== null ? (name as Record<string, unknown>)["first"] : name;
    const asked = (typeof given === "string" ? given : "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    const notes = buildCallNotes(callerTexts, conversation.transcript);
    const letters = (word: string | undefined): string => (word ?? "").toLowerCase().replace(/[^a-z]/g, "");
    const candidates = [letters(notes.statedName?.split(/\s+/)[0]), letters(notes.spelledName?.[0])].filter(Boolean);
    const known = candidates[0] ?? "";
    if (!asked || !known || candidates.includes(letters(asked))) {
      return null;
    }
    return known.charAt(0).toUpperCase() + known.slice(1);
  }

  private async runTool(
    conversation: Conversation,
    toolCall: AiToolCallRequest,
    allowedTools: readonly string[],
    currentTurnText = "",
    gateRejections: Set<string> = new Set(),
  ): Promise<{
    output: unknown;
    escalation?: { severity: string; action: string; transferDestination: string | null };
    humanTransfer?: { reason: string; transferDestination: string | null };
  }> {
    if (toolCall.name === "transferToHuman") {
      toolCall = {
        ...toolCall,
        arguments: normalizeTransferArguments(toolCall.arguments, conversation),
      };
    }
    const at = new Date().toISOString();
    await this.eventBus.publish({
      type: "tool.called",
      tenantId: conversation.tenantId,
      conversationId: conversation.id,
      toolName: toolCall.name,
      at,
    });

    if (toolCall.name === "createCustomer") {
      const priorAgentTexts = conversation.transcript
        .filter((entry) => entry.speaker === "agent")
        .map((entry) => entry.text);
      const gateCallerTexts = conversation.transcript
        .filter((entry) => entry.speaker === "caller")
        .map((entry) => entry.text);
      const gateAgentTexts = currentTurnText.trim()
        ? [...priorAgentTexts, currentTurnText]
        : priorAgentTexts;
      // QA client1204-03 (Amar's 3rd call, replayed): after a ZIP correction
      // the model saved with no street in the address, was refused twice,
      // and the call ended on "I'm not able to save your request, please
      // call us back". The street the caller gave and Grace read back is in
      // the call notes: it is filled in here instead of refused.
      const filled = this.withConfirmedStreet(conversation, gateCallerTexts, gateAgentTexts, toolCall);
      if (filled) {
        toolCall = filled;
      }
      // 2026-12-04, Akash's booking call: the street came in as Grace says it,
      // "1-8-oh-oh Pine Street". Saved as "1800 Pine Street", which is what the
      // team dispatches on and what the readback check compares.
      const givenAddress = toolCall.arguments["address"];
      if (isRecord(givenAddress) && typeof givenAddress["street"] === "string") {
        const [house = "", ...rest] = givenAddress["street"].trim().split(/\s+/);
        const digitHouse = withDigitHouseNumber(house);
        if (digitHouse !== house) {
          toolCall = {
            ...toolCall,
            arguments: {
              ...toolCall.arguments,
              address: { ...givenAddress, street: [digitHouse, ...rest].join(" ") },
            },
          };
        }
      }
      // 2026-12-04, Amar's 1st call: already saved as Michael, the model
      // re-saved him as "Before" (from "call me before arriving") and the
      // name gate told it to spell the name back, so Grace asked him to
      // spell his name again. Once a caller is saved, a name the call notes
      // do not hold is not a correction: the saved name stands.
      const savedName = this.savedNameToKeep(conversation, gateCallerTexts, toolCall.arguments["name"]);
      if (savedName) {
        this.logger.warn("createCustomer refused: a saved caller renamed to a name never given", {
          tenantId: conversation.tenantId,
          conversationId: conversation.id,
        });
        return {
          output: {
            status: "already_saved",
            note:
              `This caller is already saved as ${savedName}. Their name has not changed: keep ` +
              "calling them that, and never ask for their name or its spelling again. Answer what " +
              "they just said.",
          },
        };
      }
      let blocked: { error: string; detail: string } | null = saveBlockedReason({
        callerTexts: gateCallerTexts,
        agentTexts: gateAgentTexts,
        address: toolCall.arguments["address"],
        phone: toolCall.arguments["phone"],
        name: toolCall.arguments["name"],
        priorAgentTexts,
      });
      // The name and the address are read back together, in one question,
      // before the number: see nameAndAddressNotReadBackError.
      if (blocked?.error === "address_not_confirmed" || blocked?.error === "name_not_read_back") {
        const notes = buildCallNotes(gateCallerTexts, conversation.transcript);
        blocked =
          nameAndAddressNotReadBackError(
            { spelled: notes.spelledName, stated: notes.statedName },
            { street: notes.street, zip: notes.zip },
            gateAgentTexts,
          ) ?? blocked;
      }
      if (blocked) {
        const alreadyRefusedThisTurn =
          SOFT_SAVE_GATES.has(blocked.error) && gateRejections.has(blocked.error);
        gateRejections.add(blocked.error);
        if (alreadyRefusedThisTurn) {
          this.logger.warn("createCustomer gate waived: already refused once this turn", {
            tenantId: conversation.tenantId,
            conversationId: conversation.id,
            reason: blocked.error,
          });
        } else {
          this.logger.warn("createCustomer blocked", {
            tenantId: conversation.tenantId,
            conversationId: conversation.id,
            reason: blocked.error,
          });
          return { output: blocked };
        }
      }
    }
    if (toolCall.name === "createLead") {
      // See leadProblemBlockedReason: the one part of a complete request
      // that had no gate, and a lead whose problem the caller never gave
      // is worse than no lead, because the team dispatches on it. Refused
      // at most once per turn, for the same dead-air reason SOFT_SAVE_GATES
      // documents.
      const blocked = leadProblemBlockedReason({
        callerTexts: conversation.transcript
          .filter((entry) => entry.speaker === "caller")
          .map((entry) => entry.text),
        agentTexts: conversation.transcript
          .filter((entry) => entry.speaker === "agent")
          .map((entry) => entry.text),
      });
      if (blocked && !gateRejections.has(blocked.error)) {
        gateRejections.add(blocked.error);
        this.logger.warn("createLead blocked: the caller never said what was wrong", {
          tenantId: conversation.tenantId,
          conversationId: conversation.id,
        });
        return { output: blocked };
      }
    }
    // See CUSTOMER_NOT_SAVED_ERROR. With a customer of our own the id is
    // replaced anyway (withOwnIdentifiers); without one, it has to be an id a
    // tool actually returned on this call (a mid-call searchCustomer match).
    if (toolCall.name === "createLead" && !conversation.customerId) {
      const id = toolCall.arguments["customer_id"];
      const returnedByATool =
        typeof id === "string" &&
        id.length > 0 &&
        conversation.messages.some(
          (message) => message.role === "tool" && String(message.content).includes(id),
        );
      if (!returnedByATool) {
        this.logger.warn("createLead blocked: no customer saved or matched on this call", {
          tenantId: conversation.tenantId,
          conversationId: conversation.id,
        });
        return { output: CUSTOMER_NOT_SAVED_ERROR };
      }
    }
    if (toolCall.name === "createLead" && conversation.customerDetailsOnFile === false) {
      const callerTexts = conversation.transcript
        .filter((entry) => entry.speaker === "caller")
        .map((entry) => entry.text);
      if (!isHardEmergency(callerTexts)) {
        this.logger.warn("createLead blocked: the matched record has no name or address yet", {
          tenantId: conversation.tenantId,
          conversationId: conversation.id,
        });
        return { output: LEAD_NEEDS_CUSTOMER_DETAILS_ERROR };
      }
    }
    if (toolCall.name === "createCustomer" && !this.nameIsGrounded(conversation, toolCall)) {
      this.logger.warn("createCustomer blocked: name was never said by the caller", {
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
      });
      return { output: NAME_NOT_GIVEN_ERROR };
    }
    if (toolCall.name === "createCustomer" && hasDuplicateName(toolCall.arguments)) {
      this.logger.warn("createCustomer blocked: first and last name are identical", {
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
      });
      return { output: DUPLICATE_NAME_ERROR };
    }

    // The identifiers come from THIS service's own records, never from the
    // model's copy of them.
    //
    // FOUND 2026-10-22 in the real tool audit of the last 100 calls, and it
    // is the single largest cause of lost leads: the model mis-transcribes
    // the UUID createCustomer just returned, by ONE character.
    //   createCustomer returned  aef4d425-2d99-4f1c-bf06-35be7ca77643
    //   createLead passed        aef4d425-2d99-4b1c-bf06-35be7ca77643
    //   createCustomer returned  b9856348-874e-4025-9f9d-d9df41581a64
    //   createLead passed        b9856348-874e-4025-9d9d-d9df41581a64
    // core-api answers 404 "Customer not found", the model retries the same
    // wrong id until the turn's budget is gone, and the request is never
    // saved. Eleven of thirty-eight createLead calls failed this way, which
    // matches the share of real conversations that ended with no lead.
    //
    // Copying a 36-character opaque identifier by hand is not something a
    // language model should ever have been asked to do, and no prompt
    // wording fixes it. docs/04 §3.8's own rule applies: the model decides,
    // infrastructure acts.
    toolCall = this.withOwnIdentifiers(conversation, toolCall);
    toolCall = this.withRulePriority(conversation, toolCall);

    try {
      const result = await this.executeTool.execute({
        tenantId: conversation.tenantId,
        businessId: conversation.businessId,
        callId: conversation.callId,
        toolName: toolCall.name,
        arguments: this.withAddressFlag(conversation, toolCall),
        allowedTools,
      });

      await this.eventBus.publish({
        type: "tool.completed",
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
        toolName: toolCall.name,
        status: result.status,
        durationMs: result.durationMs,
        at: new Date().toISOString(),
      });
      // Voice-pipeline latency investigation — the event above has no
      // subscriber that logs it anywhere (InProcessEventBus only logs a
      // handler THROWING, never the event itself), so tool-call duration
      // was invisible in practice despite being computed.
      this.logger.info("tool call finished", {
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
        toolName: toolCall.name,
        status: result.status,
        durationMs: result.durationMs,
      });

      if (result.status === "success") {
        const signal = await this.reactToToolSuccess(
          conversation,
          toolCall.name,
          result.output,
          toolCall.arguments,
        );
        return {
          output: result.output,
          ...(signal?.escalation ? { escalation: signal.escalation } : {}),
          ...(signal?.humanTransfer ? { humanTransfer: signal.humanTransfer } : {}),
        };
      }
      return { output: { error: "tool_unavailable", detail: result.reason } };
    } catch (error) {
      // A rejected tool (unknown/unauthorized/invalid args) is returned to
      // the MODEL as a structured error rather than thrown — docs/04 §2:
      // "Structured error back to LLM: does NOT execute, does NOT retry
      // silently." Throwing here would kill a live phone call over a
      // model mistake the model can recover from itself.
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn("tool call rejected", {
        tenantId: conversation.tenantId,
        toolName: toolCall.name,
        reason,
      });
      return { output: { error: "tool_rejected", detail: reason } };
    }
  }

  /**
   * Side effects the ORCHESTRATOR owns, not the model (docs/04 §3.8: "the
   * model decides, infrastructure code acts"). Returns the escalation
   * signal (rather than only publishing the internal `escalation.triggered`
   * event) so `runTool`/`runTurn` can additionally surface it on the HTTP
   * response — docs/28 §M's "the tool result itself signals this to your
   * runtime" has no other channel a real, out-of-process Voice Runtime can
   * observe.
   */
  /**
   * Replaces a model-supplied `customer_id`/`lead_id` with the one this
   * service actually created. See the call site for the real-call evidence.
   */
  /**
   * 2026-10-23 client calls: the prompt says escalateEmergency's answer sets
   * createLead's priority ("forward_call" is emergency, "priority_notify" is
   * urgent), and the model did not follow it: a rule said urgent and the lead
   * was saved as emergency, and an ordinary slow drain that matched no rule at
   * all was saved as emergency too. The rules decide now. The model may still
   * raise a lead to urgent on its own judgement, but "emergency" needs a rule
   * that says so, and a lead is never saved below what a rule said.
   */
  private withRulePriority(
    conversation: Conversation,
    toolCall: AiToolCallRequest,
  ): AiToolCallRequest {
    if (toolCall.name !== "createLead") {
      return toolCall;
    }
    const fromRules =
      conversation.strongestEmergencyAction === "forward_call"
        ? "emergency"
        : conversation.strongestEmergencyAction === "priority_notify"
          ? "urgent"
          : null;
    const asked = toolCall.arguments["priority"];
    let priority = typeof asked === "string" ? asked : "routine";
    if (fromRules === "emergency") {
      priority = "emergency";
    } else if (priority === "emergency") {
      priority = "urgent";
    } else if (fromRules === "urgent" && priority !== "urgent") {
      priority = "urgent";
    }
    return priority === asked
      ? toolCall
      : { ...toolCall, arguments: { ...toolCall.arguments, priority } };
  }

  private withOwnIdentifiers(
    conversation: Conversation,
    toolCall: AiToolCallRequest,
  ): AiToolCallRequest {
    // 2026-10-23 live call: createCustomer was rejected outright ("phone: must
    // be E.164") because the model passed the number without +1. A US number
    // written any other way is the same number.
    const phone = toolCall.arguments["phone"];
    if (
      toolCall.name === "createCustomer" &&
      typeof phone === "string" &&
      !/^\+1\d{10}$/.test(phone)
    ) {
      const digits = phone.replace(/\D/g, "");
      const ten = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
      if (ten.length === 10) {
        toolCall = { ...toolCall, arguments: { ...toolCall.arguments, phone: `+1${ten}` } };
      }
    }
    const ours: Array<[string, string, string | null | undefined]> = [
      ["createLead", "customer_id", conversation.customerId],
      ["updateLead", "lead_id", conversation.leadId],
    ];
    for (const [toolName, field, correct] of ours) {
      if (toolCall.name !== toolName || !correct) {
        continue;
      }
      const passed = toolCall.arguments[field];
      if (passed === correct) {
        continue;
      }
      this.logger.warn("replacing the model's identifier with our own", {
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
        toolName,
        field,
        passed: typeof passed === "string" ? passed : null,
        used: correct,
      });
      return { ...toolCall, arguments: { ...toolCall.arguments, [field]: correct } };
    }
    return toolCall;
  }

  private async reactToToolSuccess(
    conversation: Conversation,
    toolName: string,
    output: unknown,
    toolArguments: Record<string, unknown>,
  ): Promise<
    | {
        escalation?: { severity: string; action: string; transferDestination: string | null };
        humanTransfer?: { reason: string; transferDestination: string | null };
      }
    | undefined
  > {
    // 2026-11-11: a searchCustomer match mid-call does NOT set customerId
    // (only createCustomer does), so hasUsableCustomer stayed false for a
    // caller the business already knows, and the new transfer screen fired
    // on them. Someone on file who asks for a person is not a cold call.
    if (toolName === "searchCustomer" && isRecord(output) && output["found"] === true) {
      conversation.knownCallerMatched = true;
      return undefined;
    }
    if (
      toolName === "createCustomer" &&
      isRecord(output) &&
      typeof output["customer_id"] === "string"
    ) {
      conversation.customerId = output["customer_id"];
      conversation.customerDetailsOnFile = true;
      conversation.savedCustomerArgs = toolArguments;
      return undefined;
    }

    if (
      toolName === "getServiceAreas" &&
      isRecord(output) &&
      typeof output["inServiceArea"] === "boolean"
    ) {
      const zip = typeof toolArguments["zip"] === "string" ? toolArguments["zip"] : "";
      conversation.lastServiceAreaCheck = { zip, inServiceArea: output["inServiceArea"] };
      return undefined;
    }

    if (
      toolName === "getBusinessHours" &&
      isRecord(output) &&
      typeof output["isOpen"] === "boolean"
    ) {
      conversation.lastBusinessHoursCheck = {
        isOpen: output["isOpen"],
        isHoliday: output["isHoliday"] === true,
        ...(typeof output["opensAt"] === "string" ? { opensAt: output["opensAt"] } : {}),
      };
      return undefined;
    }

    if (toolName === "createLead" && isRecord(output) && typeof output["lead_id"] === "string") {
      conversation.leadId = output["lead_id"];
      await this.eventBus.publish({
        type: "lead.created",
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
        leadId: output["lead_id"],
        at: new Date().toISOString(),
      });
      return undefined;
    }

    if (toolName === "escalateEmergency" && isRecord(output) && output["isEmergency"] === true) {
      const severity = String(output["severity"]);
      const action = String(output["action"]);
      const transferDestination =
        typeof output["transferDestination"] === "string" ? output["transferDestination"] : null;
      await this.eventBus.publish({
        type: "escalation.triggered",
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
        severity,
        action,
        at: new Date().toISOString(),
      });
      return { escalation: { severity, action, transferDestination } };
    }

    // The non-emergency counterpart above — see TransferToHumanUseCase's
    // own comment (core-api) for why this is a SEPARATE signal from
    // escalation rather than a variant of it. Fires on every successful
    // call (unlike escalateEmergency, there's no "not actually urgent"
    // outcome to filter on: the model only calls this tool when it has
    // already decided a human handoff is warranted) — the destination
    // being null just means no on-call target resolved, which
    // voice-runtime's own static fallback chain already handles.
    if (toolName === "transferToHuman" && isRecord(output)) {
      const reason =
        typeof toolArguments["reason"] === "string" ? toolArguments["reason"] : "unknown";
      const transferDestination =
        typeof output["transferDestination"] === "string" ? output["transferDestination"] : null;
      return { humanTransfer: { reason, transferDestination } };
    }

    return undefined;
  }

  private appendTranscript(conversation: Conversation, turn: TranscriptTurn): void {
    // 2026-10-23 client calls: the model writes curly apostrophes ("you’re",
    // "What’s"), and every rule that reads the transcript spells them
    // straight ("you'?re"). "Is the number you’re calling from the best one?"
    // was therefore never seen as the callback question, the save was refused
    // as "callback number not confirmed", and the caller was asked again. One
    // straightening here, where the text is stored, covers every reader.
    conversation.transcript.push({ ...turn, text: straightQuotes(turn.text) });
  }
}

function straightQuotes(text: string): string {
  return text.replace(/[’‘]/g, "'").replace(/[“”]/g, '"');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasDuplicateName(args: Record<string, unknown>): boolean {
  const name = args["name"];
  if (!isRecord(name)) return false;
  const first = typeof name["first"] === "string" ? name["first"].trim().toLowerCase() : "";
  const last = typeof name["last"] === "string" ? name["last"].trim().toLowerCase() : "";
  return first.length > 0 && first === last;
}

/**
 * Regression fix for a real bug found live: `responseText += turn.text`
 * across tool-loop iterations glued text segments together with no
 * separator — "pulling up your account.I'm having a quick technical
 * hiccup" — because each iteration's text is the model's own complete
 * sentence(s) for that point in the loop (a natural pause for a tool
 * call happened in between), not a raw token continuing mid-word. A
 * single space, the same pause a person takes between sentences,
 * joins them correctly; `trimEnd`/`trimStart` avoid a double space if
 * either side already carries trailing/leading whitespace.
 */
function appendResponseSegment(existing: string, next: string): string {
  if (!next) return existing;
  if (!existing) return next;
  return `${existing.trimEnd()} ${next.trimStart()}`;
}

/**
 * Below this length, `streamOneCompletion` never proactively flushes a
 * segment even at a real sentence boundary — bundles a short "Okay."
 * with whatever comes right after it into one spoken unit instead of a
 * standalone one-word TTS call, matching Step 3's own "Okay, I
 * understand. Let me ask you one quick question." example (two short
 * sentences spoken together, not each on its own). INFERRED, not a
 * documented/measured constant — chosen as roughly "a short complete
 * clause," not derived from a benchmark.
 */
const MIN_SPEECH_SEGMENT_CHARS = 40;
/**
 * The very first chunk of a turn can flush sooner: the caller is in
 * dead air, and getting ANY real words to TTS earlier shaves perceived
 * latency. Reduced from 24 to 16 after client feedback ("still has
 * long pauses"): on a Sydney-to-US pipeline every character of
 * accumulation adds ~50-80ms of dead air. 16 chars is roughly 3-4
 * words, enough for a natural clause opener ("Ah, sorry about").
 * Subsequent chunks keep the normal minimum to avoid choppy delivery.
 */
const MIN_FIRST_SEGMENT_CHARS = 16;

/**
 * Above this length with no sentence boundary at all (a long
 * comma-separated clause), flush anyway rather than let latency grow
 * unbounded waiting for punctuation that may never come soon enough —
 * roughly 1-2 natural sentences of CSR dialogue (docs/03 §5's own
 * "1-3 sentences" turn-length guidance), not a measured ceiling.
 */
const MAX_SPEECH_SEGMENT_CHARS = 220;

/**
 * Finds where in `buffer` (text streamed so far but not yet flushed to
 * `onChunk`) a natural speech pause exists, so `streamOneCompletion` can
 * start the caller hearing a real sentence/clause instead of either (a)
 * word-by-word fragments (flushing on every provider delta) or (b)
 * waiting for the entire completion to finish generating (the old
 * per-iteration-only flush). Returns the exclusive end index to flush up
 * to, or `null` if no safe boundary exists yet — the caller should keep
 * accumulating.
 *
 * Sentence-ending punctuation (`.`/`!`/`?`) followed by whitespace or
 * end-of-buffer is the primary boundary, but ONLY once the segment is
 * at least `MIN_SPEECH_SEGMENT_CHARS` long, and never when it looks like
 * a decimal number or a similar digit-adjacent period (`$3.50`, `9 a.m.
 * to 5 p.m.`) — splitting THOSE mid-token would speak two disconnected,
 * confusing fragments instead of the number/time as one unit. Past
 * `MAX_SPEECH_SEGMENT_CHARS` with no sentence boundary at all, falls
 * back to the last comma/semicolon clause break, or the raw ceiling
 * itself if there isn't even one of those — better to speak an
 * unpunctuated run than let latency grow unbounded.
 */
function findSpeechSegmentBoundary(
  buffer: string,
  minChars = MIN_SPEECH_SEGMENT_CHARS,
): number | null {
  if (buffer.length >= MAX_SPEECH_SEGMENT_CHARS) {
    const window = buffer.slice(0, MAX_SPEECH_SEGMENT_CHARS);
    const lastClause = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "));
    return lastClause > minChars ? lastClause + 2 : MAX_SPEECH_SEGMENT_CHARS;
  }

  const sentenceEnd = /[.!?]+(?=\s|$)/g;
  let match: RegExpExecArray | null;
  while ((match = sentenceEnd.exec(buffer)) !== null) {
    const endIndex = match.index + match[0].length;
    if (endIndex < minChars) {
      continue;
    }
    const precedingChar = buffer[match.index - 1];
    const followingChar = buffer[endIndex];
    const looksLikeDecimal =
      precedingChar !== undefined &&
      /\d/.test(precedingChar) &&
      followingChar !== undefined &&
      /\d/.test(followingChar);
    if (looksLikeDecimal || looksLikeAbbreviation(buffer, endIndex)) {
      continue;
    }
    return endIndex;
  }
  return null;
}

/**
 * Catches the abbreviation cases a bare "digit before AND after the
 * period" check misses — real ones for a home-service CSR, not
 * hypothetical: "9 a.m. to 5 p.m." is a completely ordinary thing for
 * this domain's own model to say about business hours, and the SECOND
 * period in "a.m." (the one right before "to") IS followed by
 * whitespace, so the base regex alone would treat it as a sentence end
 * and split "9 a.m." from "to 5 p.m." into two disconnected, confusing
 * spoken fragments.
 */
function looksLikeAbbreviation(buffer: string, periodEndIndex: number): boolean {
  // "a.m." / "p.m." / "e.g." / "i.e." / "U.S." — a lone letter, period,
  // lone letter, period pattern ending exactly at this boundary.
  const precedingWindow = buffer.slice(Math.max(0, periodEndIndex - 6), periodEndIndex);
  if (/\b[a-zA-Z]\.[a-zA-Z]\.$/.test(precedingWindow)) {
    return true;
  }
  // A short, common title/abbreviation immediately before a single
  // trailing period ("Dr.", "Mr.", "etc.", ...).
  const wordBeforePeriod = /([a-zA-Z]{1,10})\.$/.exec(buffer.slice(0, periodEndIndex));
  if (!wordBeforePeriod) {
    return false;
  }
  const word = wordBeforePeriod[1]!.toLowerCase();
  return ["mr", "mrs", "ms", "dr", "st", "vs", "etc", "approx", "jr", "sr"].includes(word);
}

/**
 * A real model-issued call and the backstop call below are indistinguishable
 * here, both short-circuit the same way. Checks `emergencyEverChecked` FIRST
 * — the durable signal that survives `compressMessages` dropping old
 * `toolCalls` entries during a long call (see that field's own comment) —
 * falling back to a live message-history scan for a conversation that
 * predates the field (or any path that sets the flag).
 */
/**
 * Tools whose result never needs to be spoken back in the same breath when
 * nothing urgent comes of it. Deliberately excludes getServiceAreas (a
 * coverage answer the caller is waiting to hear) and getBusinessHours, and
 * everything that commits data (createCustomer, createLead, updateLead),
 * where the model genuinely must react to the outcome.
 */
/** Lookups whose answer the model often speaks in the same breath as calling them; see `answeredBeforeLookup`. */
const ANSWER_FIRST_LOOKUP_TOOLS: ReadonlySet<string> = new Set([
  "getServiceAreas",
  "getBusinessHours",
]);

const SILENT_LOOKUP_TOOLS: ReadonlySet<string> = new Set([
  "searchCustomer",
  "lookupPreviousCalls",
  "escalateEmergency",
]);

/**
 * Whether the caller is winding the call down. Used only to stop an extra
 * spoken pass, so a false positive costs at most one follow-up question on
 * that turn, never a dropped call; ending the call is voice-runtime's job.
 */
function looksLikeSignOff(transcript: string): boolean {
  return /\b(bye|goodbye|good bye|take care|talk (to you )?(soon|later)|call (you )?back|never ?mind|that'?s all|i'?m (all )?set|have a (good|great|nice) (day|one|night)|see (you|ya))\b/i.test(
    transcript,
  );
}

const TRANSFER_REASONS = [
  "caller_requested",
  "cannot_help",
  "caller_frustrated",
  "business_workflow",
];

/**
 * 2026-10-14 tester calls: the model called transferToHuman with no arguments,
 * or with a sentence where the reason enum belongs ("Caller asked
 * for a manager..."), and the strict schema rejected every attempt, so a
 * caller asking for a person was never connected. A transfer must never fail
 * on wording: a bad or missing reason becomes "caller_requested" (or
 * "caller_frustrated" when the words say so), and a missing summary is built
 * from what the caller said.
 */
export function normalizeTransferArguments(
  args: Record<string, unknown>,
  conversation: Pick<Conversation, "transcript">,
): Record<string, unknown> {
  const rawReason = typeof args["reason"] === "string" ? args["reason"] : "";
  const reason = TRANSFER_REASONS.includes(rawReason)
    ? rawReason
    : /frustrat|angry|upset|manager|complain/i.test(rawReason)
      ? "caller_frustrated"
      : "caller_requested";
  const lastCaller = [...conversation.transcript]
    .reverse()
    .find((entry) => entry.speaker === "caller");
  const summaryText =
    typeof args["summary"] === "string" && args["summary"].trim()
      ? args["summary"]
      : rawReason && !TRANSFER_REASONS.includes(rawReason)
        ? rawReason
        : `Caller asked for a person. Last words: "${lastCaller?.text ?? ""}"`;
  return { ...args, reason, summary: summaryText.slice(0, 1000) };
}

function hasCalledEscalateEmergency(conversation: Conversation): boolean {
  if (conversation.emergencyEverChecked === true) {
    return true;
  }
  return conversation.messages.some((message) =>
    message.toolCalls?.some((toolCall) => toolCall.name === "escalateEmergency"),
  );
}

/** The caller's lines since Grace last spoke (turns cut short leave theirs behind), ending with this one. */
function callerWordsSinceGraceSpoke(conversation: Conversation, latest: string): string {
  const lines: string[] = [];
  for (let i = conversation.transcript.length - 1; i >= 0; i -= 1) {
    const entry = conversation.transcript[i]!;
    if (entry.speaker !== "caller") {
      break;
    }
    lines.unshift(entry.text);
  }
  return lines.length > 0 && lines.at(-1) === latest ? lines.join(" ") : latest;
}

/**
 * 2026-12-01, real-model QA of that day's test call: the caller changed
 * their name after the request was saved; Grace said the new name back,
 * promised "I'll update that on your record", and never called
 * createCustomer, so the record kept the old name. Once the notes hold a
 * different name than the one saved, and Grace has said the new one back,
 * the save is repeated with it, same phone and address.
 */
export function resaveForNewName(
  conversation: Conversation,
  notes: { spelledName: readonly string[] | null; statedName: string | null },
  agentTexts: readonly string[],
): AiToolCallRequest | null {
  const saved = conversation.savedCustomerArgs;
  if (!saved || !hasUsableCustomer(conversation)) {
    return null;
  }
  const noted = (notes.spelledName?.join(" ") ?? notes.statedName ?? "").trim().toLowerCase();
  const nameArg = saved["name"];
  const savedName = (
    typeof nameArg === "string"
      ? nameArg
      : isRecord(nameArg)
        ? [nameArg["first"], nameArg["last"]].filter((part) => typeof part === "string").join(" ")
        : ""
  )
    .trim()
    .toLowerCase();
  const plain = (name: string) => name.replace(/[^a-z]/g, "");
  if (!noted || !savedName || plain(noted) === plain(savedName)) {
    return null;
  }
  const words = noted.split(/\s+/);
  const first = words[0]!;
  if (!agentTexts.some((text) => new RegExp(`\\b${first}\\b`, "i").test(text))) {
    return null;
  }
  const capital = (word: string) =>
    word
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join("-");
  const name =
    typeof nameArg === "string"
      ? words.map(capital).join(" ")
      : {
          ...(isRecord(nameArg) ? nameArg : {}),
          first: capital(first),
          ...(words.length > 1 ? { last: words.slice(1).map(capital).join(" ") } : {}),
        };
  return { id: randomUUID(), name: "createCustomer", arguments: { ...saved, name } };
}

/**
 * 2026-12-01, two test calls: an older caller, confused about the address,
 * said they (or their son) would call back. Nothing was saved, so the team
 * had no record of the call at all. The model was told to save what it had
 * and did not, six runs out of six. With a name and a problem, the customer
 * (name and the number they called from, no address) and the lead are
 * saved here, in code, marked as waiting on the address.
 */
export function callsBackLaterSave(
  conversation: Conversation,
  notes: {
    spelledName: readonly string[] | null;
    statedName: string | null;
    problemInWords?: string | null;
  },
  callerTexts: readonly string[],
  allowedTools: readonly string[],
): AiToolCallRequest[] {
  if (
    conversation.leadId ||
    !conversation.callerAni ||
    !allowedTools.includes("createCustomer") ||
    !allowedTools.includes("createLead") ||
    !problemDescribed(callerTexts)
  ) {
    return [];
  }
  const words = notes.spelledName ?? notes.statedName?.toLowerCase().split(/\s+/) ?? [];
  if (words.length === 0) {
    return [];
  }
  const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
  const calls: AiToolCallRequest[] = [];
  if (!hasUsableCustomer(conversation)) {
    calls.push({
      id: randomUUID(),
      name: "createCustomer",
      arguments: {
        name: {
          first: capital(words[0]!),
          ...(words.length > 1 ? { last: words.slice(1).map(capital).join(" ") } : {}),
        },
        phone: conversation.callerAni,
        source: "ai_csr",
      },
    });
  }
  calls.push({
    id: randomUUID(),
    name: "createLead",
    arguments: {
      customer_id: conversation.customerId ?? "",
      problem_summary:
        `${notes.problemInWords ?? "See the call transcript"}. ` +
        "The caller will call back with the service address; no address was taken on this call.",
      priority: "routine",
      lead_type: "residential",
    },
  });
  return calls;
}

function buildEscalationBackstopCall(transcript: string): AiToolCallRequest {
  return {
    id: randomUUID(),
    name: "escalateEmergency",
    arguments: { description: transcript },
  };
}

/**
 * Deliberately liberal keyword trigger, NOT the real emergency
 * classification (core-api's EscalateEmergencyUseCase.classify — real
 * word-set matching against DEFAULT_EMERGENCY_KEYWORDS plus any
 * business-configured rules — still owns that entirely; this only
 * decides whether THIS caller turn is worth a fresh escalateEmergency
 * call even though an earlier, unrelated turn already checked once this
 * conversation). Built from the same vocabulary as
 * DEFAULT_EMERGENCY_KEYWORDS (burst/pipe, gas, sewer/sewage, flooding,
 * no water, overflowing) since that's the real classifier this is
 * gating a call to — a plain substring check, not word-set matching,
 * because over-triggering here just costs one harmless extra
 * round-trip where classify() correctly says "not an emergency," while
 * under-triggering is the exact failure a real call proved costly: an
 * active leak described as "for that burst pipe... happening right
 * now" almost 20 minutes into a call, after an unrelated turn-1 check
 * had already satisfied the old "ever" gate, was never re-classified at
 * all.
 */
function looksEmergencyAdjacent(transcript: string): boolean {
  const lower = transcript.toLowerCase();
  const triggers = [
    "burst",
    "leak",
    "flood",
    "gas leak",
    "smell gas",
    "smell of gas",
    "sewage",
    "sewer backup",
    "sewer back up",
    "no water",
    "no hot water",
    // 2026-10-26, Yash's test call: "i don't have any water".
    "have any water",
    "have water",
    "without water",
    "overflowing",
    "water everywhere",
    "emergency",
    "urgent",
    "pipe broke",
    "backed up",
    "backing up",
    "coming up",
    "can't stop",
    "water is coming",
    "water coming",
    "pouring",
    "gushing",
    "spraying",
    // 2026-10-27, Prateek's calls; see core-api's default rules.
    "spreading",
    "filling",
    // 2026-10-23: handled like a gas smell (see core-api's default rules).
    "burning",
    "electrical smell",
    "smoke",
    "sparking",
    // 2026-10-24: "my sink just exploded"; see core-api's default rules.
    "exploded",
    "blew up",
  ];
  return triggers.some((trigger) => lower.includes(trigger));
}

/**
 * Same "deliberately liberal, LOCAL heuristic" posture as
 * `looksEmergencyAdjacent` — a plain substring check on explicit action
 * phrases, not an attempt at general sentiment analysis. Scoped tightly
 * to phrases that are already unambiguous consent to proceed in a
 * qualifying-call context (see prompt-layers.ts's own v25 comment for
 * the real-model evidence this was found from) — not softer, more
 * ambiguous phrasing like "that sounds good" or "okay," which are
 * common enough in ordinary back-and-forth that matching them here
 * would nudge on nearly every turn.
 */
function looksLikeCloseConsent(transcript: string): boolean {
  const lower = transcript.toLowerCase();
  const triggers = [
    "go ahead",
    "submit it",
    "submit that",
    "submit away",
    "let's do it",
    "lets do it",
    "do that",
    "set that up",
    "set it up",
    "get that set up",
    "yes, submit",
    "please submit",
  ];
  return triggers.some((trigger) => lower.includes(trigger));
}

/** Same rationale as `hasCalledEscalateEmergency` — checks the durable flag first, falls back to a live message-history scan. */
function hasCalledSearchCustomer(conversation: Conversation): boolean {
  if (conversation.searchCustomerEverChecked === true) {
    return true;
  }
  return conversation.messages.some((message) =>
    message.toolCalls?.some((toolCall) => toolCall.name === "searchCustomer"),
  );
}

function buildSearchCustomerBackstopCall(phone: string): AiToolCallRequest {
  return {
    id: randomUUID(),
    name: "searchCustomer",
    arguments: { phone },
  };
}

/**
 * FOUND LIVE, via a real end-to-end run against this service (not a
 * qa-suite scenario, which only ever tested the human-request turn in
 * isolation): a caller who first described their problem, THEN asked for
 * a human, got "Let me get someone on the line for you" as the model's
 * text — with ZERO tool calls. With no transferToHuman call of its own,
 * the existing backstops above filled in their usual defaults
 * (escalateEmergency/searchCustomer), and the caller was left on the AI,
 * having just been told they were being connected. Reproduced 4/4 times.
 *
 * This is the single worst class of bug this whole feature exists to
 * prevent — a spoken promise with no real action behind it — so it gets
 * its own backstop, the same "the model's own output already shows the
 * intent; code guarantees the side effect actually happens" pattern as
 * escalateEmergency/searchCustomer above. Deliberately NOT gated on
 * `!turn.interrupted`, matching escalateEmergency's own reasoning: a
 * caller left believing they're being transferred when they are not is a
 * worse failure than one skipped lookup.
 */
/**
 * 2026-11-04: the first version of this pattern only knew the one phrasing
 * it was found with. It matched "let me connect you" and "I'm transferring
 * you" but not "I'll transfer you", "I'll connect you", "I'm going to
 * transfer you", "let me put you through" or a bare "Transferring you now",
 * which are the ways the model most often says it. Eleven of fifteen
 * realistic promises went through unbacked, which is the exact failure the
 * comment above calls the single worst class of bug here.
 *
 * It was also loose in the other direction, and that matters just as much:
 * `let me get (you|someone)` and `one sec,? let me get` fired on "let me
 * get you booked in", "let me get you on the schedule" and "one second,
 * let me get that information for you" — ordinary intake lines that would
 * each have thrown the caller at a real SIP transfer. Dumping calls on the
 * on-call executive is its own reported defect, so the object is now
 * required to be a PERSON (someone, a technician, my manager) or an
 * explicit connection ("over to", "on the line", "through to"), never a
 * bare "you" followed by anything at all.
 */
const TRANSFER_LEAD_IN = "(?:let me|lemme|i'?ll|i will|i'?m going to|i'?m gonna|let's|we'?ll)";
/** The thing being fetched is a human, not a booking slot or a price. */
const A_PERSON =
  "(?:someone|somebody|a (?:person|human|real person|team member|tech|technician|manager|supervisor|dispatcher)|my (?:manager|supervisor|colleague|teammate)|the (?:team|owner|manager|supervisor|dispatcher|on-call))";
/** What turns a bare "get you ..." into a handoff rather than an errand. */
const CONNECTION = "(?:over to|on the line|on with|connected|through to|in touch with)";

const UNBACKED_TRANSFER_PROMISE = new RegExp(
  "\\b(?:" +
    `${TRANSFER_LEAD_IN}\\s+(?:just\\s+|quickly\\s+)?(?:connect|transfer)\\s+you` +
    `|${TRANSFER_LEAD_IN}\\s+(?:just\\s+)?put\\s+you\\s+(?:straight\\s+)?through` +
    `|${TRANSFER_LEAD_IN}\\s+(?:just\\s+)?hand\\s+you\\s+(?:over|off)` +
    `|${TRANSFER_LEAD_IN}\\s+(?:just\\s+)?(?:get|grab|find|pull in|bring)\\s+${A_PERSON}` +
    `|${TRANSFER_LEAD_IN}\\s+(?:just\\s+)?get\\s+you\\s+${CONNECTION}` +
    "|i'?m\\s+(?:connecting|transferring|putting)\\s+you" +
    "|(?:^|[.!?]\\s+)(?:connecting|transferring)\\s+you\\b" +
    `|(?:get|getting)\\s+(?:you|${A_PERSON})\\s+${CONNECTION}` +
    ")",
  "i",
);

function looksLikeUnbackedTransferPromise(text: string): boolean {
  return UNBACKED_TRANSFER_PROMISE.test(text);
}

function buildTransferPromiseBackstopCall(transcript: string): AiToolCallRequest {
  return {
    id: randomUUID(),
    name: "transferToHuman",
    arguments: {
      reason: "caller_requested",
      summary: `Caller's own words this turn: "${transcript}". Grace's reply promised a handoff without calling the tool — backstop-triggered.`,
    },
  };
}

/**
 * See `LEAD_REMINDER_AFTER_TURNS`'s own comment for when this applies.
 *
 * `customerCreated`: once `createCustomer` has already succeeded this
 * call (`conversation.customerId` set), telling the model to "call
 * createCustomer now" again is actively wrong — the correct next action
 * is `createLead`, using the customer record that already exists. A real
 * call never actually reached this branch (it never got a customer
 * created before hanging up), but the ORIGINAL reminder text was written
 * as if `createCustomer` were always the missing step, which stops being
 * true the moment it succeeds — this keeps the reminder accurate instead
 * of nagging the model toward a call it's already made.
 */
function annotateMissingLead(
  transcript: string,
  customerCreated: boolean,
  haveEverything = false,
): string {
  // See the call site: everything needed is already in hand, so the only
  // honest next action is to save it. Saying so beats repeating the list.
  if (!customerCreated && haveEverything) {
    return (
      "[you already have their name, street address and callback number, and they have said " +
      "what is wrong. Nothing is saved yet this call: call createCustomer now, then createLead " +
      "with their own words as the problem. Do not ask for more detail about the problem first.] " +
      transcript
    );
  }
  // v53: this used to say "don't wait for an address or zip code first", the
  // old rule behind saves with no address (the save gate then refused them
  // anyway). It now points at whatever is actually missing.
  const instruction = customerCreated
    ? "[the caller's details are saved but no lead has been created yet this call; " +
      "call createLead now with a complete problem_summary.]"
    : "[nothing is saved yet this call. Once you have the caller's name, street address " +
      "and confirmed callback number, call createCustomer and then createLead. If one of " +
      "those is still missing, your next question asks for it.]";
  return `${instruction} ${transcript}`;
}

/**
 * Confirmed real-call bug this closes: Grace told a caller, twice, "a
 * team member will call you back" / "someone from the dispatch side
 * will call you back" — but `createCustomer` had already failed both
 * times it was tried (once rejected for bad arguments, once because no
 * CRM integration is configured for the business), so `leadId` stayed
 * null the entire call. No lead existed for anyone to ever call the
 * caller back about. The platform prompt's existing honesty rule
 * ("never say the sentence that implies you just did [submit]... UNLESS
 * calling createCustomer/createLead in that exact same turn") already
 * bans a false PRESENT-tense claim ("your info has been sent") — it
 * never covered a false FUTURE promise ("someone WILL call you back")
 * made when the mechanism behind it is confirmed, permanently broken
 * for this call. This is the deterministic signal that makes the
 * prompt's own corresponding rule (prompt-layers.ts) actually
 * enforceable turn over turn, the same "don't rely on wording alone"
 * lesson already applied to escalateEmergency/searchCustomer/the
 * missing-lead reminder itself.
 */
const CRM_UNAVAILABLE_NOTE =
  "[this business's CRM/lead system is not available this call — " +
  "createCustomer and createLead cannot succeed no matter how the " +
  "arguments are worded. Never tell the caller a team member will " +
  "call them back, that their information has been submitted, or " +
  "that anyone will follow up — none of that can actually happen " +
  "right now. Be honest that you're not able to submit this from " +
  "your end at the moment; suggest they call back directly if it's " +
  "urgent, and otherwise keep helping with whatever else they need.]";

function annotateCrmUnavailable(transcript: string): string {
  return `${CRM_UNAVAILABLE_NOTE} ${transcript}`;
}

/**
 * See `looksLikeCloseConsent`'s own comment for the real-model evidence
 * this closes. Deliberately does NOT name a specific missing field —
 * unlike `annotateMissingLead`, which knows exactly what's missing
 * (a customer record), this fires on the caller's own words alone, so
 * the actual gap (an unanswered diagnostic question, a hesitant
 * qualifier, nothing at all) could be anything; naming the wrong one
 * explicitly would just be a different way of misleading the model.
 */
const CLOSE_CONSENT_NOTE =
  "[the caller just gave an explicit go-ahead to submit/proceed — call " +
  "createCustomer/createLead THIS turn using whatever you already know " +
  "about the problem, even if it's approximate, a diagnostic detail is " +
  "still unanswered, or all you really have is the general category of " +
  "the issue (e.g. 'sink problem, caller couldn't describe specifics') " +
  "— that's still a complete, honest problem_summary; don't ask another " +
  "question first. A technician assesses the specifics in person.]";

const NAME_ASKED_PATTERN = /\b(your name|who am i speaking|what'?s your name|who is this)\b/i;
const NAME_GIVEN_PATTERN = /\b(my name|name is|name's|i am|i'm|this is|call me)\b/i;
const NAME_NUDGE_AFTER_CALLER_TURNS = 3;
/**
 * 2026-10-25, the client's test call: "i will do a suicide", then "i have
 * one in my hand and i'm shooting myself", then "i have shot myself and i
 * am bleeding". Grace answered the first two by asking about the plumbing
 * issue. Whether or not it is real, the one right reply is the same: get
 * them to emergency help, and nothing else.
 */
// 2026-10-27, Prateek's test call: "my washing machine supply line just
// burst" was heard as "... supply line just passed out" and got the 911 line.
// "passed out" right after a plumbing part is a mishearing, not a person.
const IN_DANGER =
  /\b(suicid\w*|kill(?:ing)? myself|end my life|(?:shot|shoot|shooting|cut|cutting|hurt|hurting) myself|overdos\w*|i(?:'m| am) bleeding|bleeding (?:a lot|badly|everywhere)|can'?t breathe|not breathing|heart attack|unconscious|(?<!\b(?:line|lines|pipe|pipes|hose|valve|heater|tank|machine|pump|faucet|toilet|sink|main|fitting|it)\s+(?:just\s+|has\s+|had\s+)?)passed out|stroke)\b/i;
const IN_DANGER_LINE =
  "If you or anyone there is in danger, please hang up and call 911 right now. You can also " +
  "call or text 988, the crisis line, any time.";
const IN_DANGER_NOTE = `[Safety first: the caller may be in danger. You said: "${IN_DANGER_LINE}"]`;

/** See gas-leak.ts. */
const GAS_LEAK_LINE = "Please leave the building now and call the gas company from outside.";
const GAS_LEAK_NOTE =
  `[Possible gas leak. You have ALREADY said: "${GAS_LEAK_LINE}" Do not say it again. ` +
  "If the emergency check says to forward the call, say only that you are connecting them now. " +
  "Otherwise your whole reply is one short sentence saying the team will treat it as urgent. " +
  "Ask nothing in this reply.]";

/**
 * Real-model QA (reask-13, failing on every model): "I already gave you my
 * address", when it had not been given, got "You're right, I've got it.
 * What's your address?". Grace never claims what she does not have.
 */
const SAYS_ADDRESS_GIVEN =
  /\b(?:already|just)\s+(?:gave|told|said|give)\s+(?:you\s+|it\s+)?(?:my|the|our)\s+(?:address|street)\b/i;
const ADDRESS_NOT_HEARD_NOTE =
  "[The caller says they already gave the address, but you do not have it. Do not say you " +
  "have it. Your whole reply: a short sorry that you didn't catch it, then ask for the street " +
  "address once, the house number and street name.]";

/**
 * Real-model QA close-03 / close-01: "That's all I needed, thanks." after
 * only "toilet runs" got "You're all set; the team will call you to set up a
 * time. Anything else I can help with?" -- nothing was saved, so that was a
 * false promise; and a goodbye was answered with a question.
 */
/**
 * 2026-12-01 second test call: "no thank you grace" got a goodbye, then the
 * caller's "bye" got a second one: "Thank you, Amardeep Singh! You can call
 * back anytime with your name and address." Grace already had his name. A
 * goodbye already said is not said again at length, and only what is still
 * missing is asked for.
 */
export function goodbyeNote(
  saved: boolean,
  lastAgentText: string | undefined,
  haveName: boolean,
  haveAddress: boolean,
): string {
  if (lastAgentText && FAREWELL.test(lastAgentText)) {
    return "[You have already said goodbye. Your whole reply: \"Bye now!\" Nothing else.]";
  }
  if (saved) {
    return SAVED_GOODBYE_NOTE;
  }
  const missing = [haveName ? null : "name", haveAddress ? null : "address"].filter(Boolean);
  return (
    "[The caller is wrapping up, but their request is NOT saved. Do not say they are all set or " +
    "that the team will call. Your whole reply: thank them, say they can call back any time" +
    (missing.length > 0 ? ` with their ${missing.join(" and ")}` : "") +
    " to get someone out, and say goodbye. Ask nothing.]"
  );
}
const FAREWELL = /\b(?:have a (?:great|good|nice|lovely) (?:day|one|evening|night)|take care|goodbye|bye(?: now)?)\b/i;
const SAVED_GOODBYE_NOTE =
  "[The caller is saying goodbye and their request is saved. Your whole reply: a short, warm " +
  "goodbye. Ask nothing.]";

/** See caller-steering.ts. */
const NAME_DECLINED_NOTE =
  "[The caller does not want to give their name. That is fine: say so in a few words, never ask " +
  "for their name again on this call, and help with what they asked.]";
/** Said first, in code: told to, the model still answered with only "I'm connecting you now." */
const UPSET_APOLOGY_LINE = "I'm really sorry about this.";
const UPSET_TRANSFER_NOTE =
  `[The caller is upset and asked for a person. You have ALREADY said: "${UPSET_APOLOGY_LINE}" ` +
  "Do not apologize again. Call transferToHuman now, with what went wrong in their words as the " +
  "summary, and say only that you are connecting them now. Ask nothing.]";
/** See nameCallerGreetedHerWith. */
const GREETED_AS_SOMEONE_ELSE_NOTE =
  "[The caller greeted you as someone else; that name is not yours and not theirs. Do not say " +
  'that name or correct them. Answer warmly, mention "this is Grace" in passing, and ask how ' +
  "you can help.]";
/** See cannotHearGrace: the line broke up, the caller is not confused. */
const BAD_LINE_NOTE =
  "[The caller could not hear you clearly: the line may have cut out. Say sorry in a few words " +
  "and that you may have cut out for a second. If you had just asked them something, ask it " +
  "again in a few words; if not, ask if they can hear you okay now. Never blame " +
  "their phone or connection, never describe how they feel, and do not ask for their name in " +
  "this reply.]";
const GRACES_NAME_NOTE =
  '[The caller asked who they are speaking with. Start your reply with: "I\'m Grace." Then ' +
  "carry on with what they were saying.]";
const ADDRESS_OFFERED_NOTE =
  "[The caller is giving their service address now. Take it: if they stopped part way, ask only " +
  "for the rest of it. Do not ask for their name in this reply.]";

const NAME_MISSING_NOTE =
  "[System note: you still do not have this caller's name and have not asked for it. " +
  "In THIS reply, the ONLY question you ask is for their name, after a brief acknowledgment. " +
  "Do not ask anything else this turn.]";

const NAME_STILL_MISSING_NOTE =
  "[System note: you asked for the caller's name earlier but never got it. Before confirming " +
  "anything, ask for it again: in THIS reply, the ONLY question you ask is their first and last " +
  "name, after a brief acknowledgment. Do not read back the address or the number yet.]";

/** True when the call is several caller turns in, nobody has asked for or given a name, and nothing is saved yet. */
/**
 * A customer id that really holds this caller's details. A record matched at
 * call start with no real name or address does not count until createCustomer
 * fills it in; see Conversation.customerDetailsOnFile.
 */
function hasUsableCustomer(conversation: Conversation): boolean {
  return Boolean(conversation.customerId) && conversation.customerDetailsOnFile !== false;
}

export function shouldNudgeForName(conversation: Conversation): boolean {
  if (hasUsableCustomer(conversation) || conversation.leadEverAttempted) {
    return false;
  }
  const callerTurns = conversation.transcript.filter((entry) => entry.speaker === "caller");
  if (callerTurns.length < NAME_NUDGE_AFTER_CALLER_TURNS) {
    return false;
  }
  const asked = conversation.transcript.some(
    (entry) => entry.speaker === "agent" && NAME_ASKED_PATTERN.test(entry.text),
  );
  const given = callerTurns.some((entry) => NAME_GIVEN_PATTERN.test(entry.text));
  return !asked && !given;
}

function annotateCloseConsent(transcript: string): string {
  return `${CLOSE_CONSENT_NOTE} ${transcript}`;
}

/**
 * H2: durable ground truth for a service-area result already established
 * this call — see `Conversation.lastServiceAreaCheck`'s own comment for
 * why this needs an active, every-turn reminder rather than relying on
 * the model to recall its own earlier narration once that narration ages
 * out of the compacted message history.
 */
function annotateServiceAreaResult(
  transcript: string,
  result: { zip: string; inServiceArea: boolean },
): string {
  const zipPhrase = result.zip ? `zip ${result.zip}` : "the caller's zip";
  const note = result.inServiceArea
    ? `[already confirmed this call: ${zipPhrase} IS within the service area — don't re-ask or contradict this]`
    : `[already confirmed this call: ${zipPhrase} is NOT within the service area — don't re-ask or contradict this; a DIFFERENT zip the caller gives would need its own fresh getServiceAreas check]`;
  return `${note} ${transcript}`;
}

/**
 * The client's Round 5 script 10: "Can you just text me the appointment time
 * instead of a whole phone call back?" Grace said "I can't text or set an
 * appointment time from here" and the preference was never noted. Grace cannot
 * text, but the team can, so the preference is passed on, without a promise.
 */
//
// 2026-10-30, Prateek's call: "is there a text number or email i could use
// instead" and "could that come as a text rather than a call" were missed
// entirely, and Grace closed with "The team will call you". Email counts too,
// and once the preference is known Grace never says the team will call; see
// output-guard.ts prefersText.
const WANTS_A_TEXT =
  /\b(?:text me|send (?:me )?a text|by text|via text|a text instead|text (?:instead|is better|is fine|would be better)|prefer (?:a |an )?(?:text|email)|(?:as|by|via) (?:a |an )?(?:text|email)|(?:text|email) rather than|text (?:number|line)|text or (?:an )?email|email (?:me|instead)|(?:instead of|rather than) (?:a )?(?:call|calling|phone call))\b/i;
const TEXT_PREFERENCE_NOTE =
  '[The caller would rather get a text or email than a call. Say you will note that for the team, without promising the team will text. Put "Prefers a text or email instead of a call" in problem_summary. Never say the team will call them; say the team will reach out.]';
const TEXT_PREFERENCE_REMINDER =
  '[Earlier the caller asked for a text or email rather than a call: problem_summary must include "Prefers a text or email instead of a call". Never say the team will call them; say the team will reach out.]';
const TEXT_PREFERENCE_AFTER_SAVE =
  '[The caller would rather get a text or email than a call. Call updateLead to add "Prefers a text or email instead of a call" to problem_summary, then say you have noted it for the team. Never say the team will call them; say the team will reach out.]';

const ASKS_ABOUT_COVERAGE =
  /\b(come out|come to|service|serve|cover|go out|work in|in your area|somewhere you)\b/i;

const OUTSIDE_THE_AREA_NOTE =
  "[The caller is outside the area this business serves. Your whole reply, in two short " +
  "sentences: say kindly and " +
  "plainly that it is outside the area you cover, so you can't send someone there, and suggest " +
  "they call a plumber local to them, and wish them luck getting it sorted. Do not take " +
  "their name, address or number.]";

/** H2: same rationale as `annotateServiceAreaResult`, for `getBusinessHours`. */
function annotateBusinessHoursResult(
  transcript: string,
  result: { isOpen: boolean; opensAt?: string | null; isHoliday: boolean },
): string {
  let fact: string;
  if (result.isHoliday) {
    fact = "closed (holiday)";
  } else if (result.isOpen) {
    fact = "open";
  } else if (result.opensAt) {
    fact = `closed (reopens ${result.opensAt})`;
  } else {
    fact = "closed";
  }
  return `[already confirmed this call via getBusinessHours: the business is ${fact} — don't re-ask or contradict this] ${transcript}`;
}

/**
 * Distinguishes a PERMANENT, infrastructure-level tool failure (this
 * business has no CRM integration configured at all — retrying changes
 * nothing) from every other failure shape (a validation rejection, a
 * transient network error) that's often genuinely retryable or
 * self-correctable. Matches on core-api's own error class name — an
 * exact, existing, stable piece of vocabulary already shared between the
 * two services, not a guessed substring. See `crmIntegrationUnavailable`'s
 * own comment on the `Conversation` entity for what this gates.
 */
function isCrmUnavailableError(output: unknown): boolean {
  if (typeof output !== "object" || output === null) {
    return false;
  }
  const record = output as Record<string, unknown>;
  return (
    record["error"] === "tool_unavailable" &&
    typeof record["detail"] === "string" &&
    record["detail"].includes("NoCrmIntegrationConfiguredError")
  );
}

/**
 * Translated into a plain-language note, not a raw float — an LLM reasons
 * about "this may have been misheard" far more reliably than about
 * whether 0.62 clears an arbitrary numeric threshold it has to infer the
 * meaning of. `undefined` (STT provider didn't report a score) is treated
 * as normal-confidence, not low — silence about confidence is not
 * evidence of low confidence, and flagging every unscored turn would
 * blunt the signal into noise the model learns to ignore.
 */
function annotateLowConfidenceTranscript(
  transcript: string,
  sttConfidence: number | undefined,
): string {
  if (sttConfidence === undefined || sttConfidence >= LOW_STT_CONFIDENCE_THRESHOLD) {
    return transcript;
  }
  return (
    "[speech-to-text confidence was low for this — some words, especially " +
    `names, may be misheard] ${transcript}`
  );
}

/**
 * The number the caller is calling from, while Grace has not read it back
 * and they have not said a number of their own. See output-guard.ts
 * callerIdToOffer (2026-12-04, Akash: "what's the purpose of asking that
 * number again?").
 */
export function callerIdNotYetOffered(
  callerAni: string | null | undefined,
  spokenPhone: string | null | undefined,
  agentTexts: readonly string[],
): string | null {
  const ani = (callerAni ?? "").replace(/\D/g, "").slice(-10);
  if (ani.length !== 10 || spokenPhone) {
    return null;
  }
  const readBack = agentTexts.some((text) =>
    collapseSpokenDigits(text).replace(/[^0-9]/g, "").includes(ani),
  );
  return readBack ? null : ani;
}

/**
 * 2026-12-04, Amar: "when I tell the problem... four, five seconds to respond
 * back." Measured on the live line the same day: a turn that saves the
 * booking spent 2.7 s on average (5.8 s at worst) writing the save before a
 * word was spoken, then about another second writing the reply. A person
 * at a desk says "one moment" while they type it in; Grace now does too,
 * the moment the save starts. Only when nothing has been said yet this
 * turn, so it is never tacked onto a reply already under way.
 */
export const SAVE_BRIDGE_LINE = "Okay, one moment. ";
const SAVE_BRIDGE_TOOLS: ReadonlySet<string> = new Set(["createCustomer", "createLead", "updateLead"]);

/**
 * QA amar-04 (Amar's 4th script): "do you guys service bellevue sorry i
 * mean seattle" got "We serve both Bellevue and Seattle. Which one is your
 * home in?" A caller who corrects themselves mid-sentence has already said
 * which one they mean; asking again is the "doesn't understand when she's
 * being corrected" Amar reported on his 3rd call.
 */
const SELF_CORRECTION =
  /\b([a-z]+(?: [a-z]+)?)[,.]? (?:sorry|oops|no|wait|i'?m sorry|my bad)[,.]? i mean(?:t)? ([a-z]+(?: [a-z]+)?)\b/i;
const NOT_A_CORRECTED_WORD = new Set(["i", "it", "is", "um", "uh", "like", "yeah", "the", "a", "and", "so"]);
export function selfCorrectionNote(latestCallerText: string): string | null {
  const match = SELF_CORRECTION.exec(latestCallerText.toLowerCase());
  if (!match) {
    return null;
  }
  const said = match[1]!.split(" ").at(-1)!;
  const meant = match[2]!.split(" ")[0]!;
  if (NOT_A_CORRECTED_WORD.has(said) || NOT_A_CORRECTED_WORD.has(meant) || said === meant) {
    return null;
  }
  return `[The caller corrected themselves: they said "${said}" but mean "${meant}". Go only by "${meant}", never mention "${said}", and do not ask which one.]`;
}

/** See the loop's streamOneCompletion call. */
const SILENT_TOOL_PASSES_BEFORE_TALKING = 2;
const TALK_NOW_NOTE =
  "[System note: you have already run your lookups this turn and the caller is waiting in silence. " +
  "Do not call a lookup again. Reply to the caller now, in words.]";
const REPEATABLE_LOOKUPS: ReadonlySet<string> = new Set([
  "searchCustomer",
  "getServiceAreas",
  "getBusinessHours",
  "lookupPreviousCalls",
]);
/**
 * The tools minus every lookup already run this turn. Never empty when it
 * started with something else: an empty tool list next to tool calls in the
 * history is rejected by some providers.
 */
export function withoutRepeatLookups<T extends { name: string }>(
  tools: readonly T[],
  ranThisTurn: readonly string[],
): T[] {
  const kept = tools.filter((tool) => !(REPEATABLE_LOOKUPS.has(tool.name) && ranThisTurn.includes(tool.name)));
  return kept.length > 0 ? kept : [...tools];
}
