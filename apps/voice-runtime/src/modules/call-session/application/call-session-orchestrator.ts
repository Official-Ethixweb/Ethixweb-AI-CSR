import { randomUUID } from "node:crypto";
import { Inject, Injectable, Scope } from "@nestjs/common";
import type { StructuredLogger } from "@ethixweb/shared-kernel";
import { APP_LOGGER } from "../../../shared/observability/app-logger.module";
import {
  CALL_TRANSFER_PROVIDER,
  type CallTransferProvider,
} from "../../telephony/domain/call-transfer.port";
import {
  ORCHESTRATOR_CLIENT,
  OrchestratorCapacityExceededError,
  OrchestratorConflictError,
  OrchestratorHttpError,
  type OrchestratorClientPort,
  type TurnResult,
} from "../../orchestrator-client/domain/orchestrator-client.port";
import {
  SPEECH_TO_TEXT_PROVIDER,
  type SpeechToTextProvider,
  type SpeechToTextSession,
} from "../../speech/domain/speech-to-text.port";
import {
  TEXT_TO_SPEECH_PROVIDER,
  type TextToSpeechProvider,
} from "../../speech/domain/text-to-speech.port";
import { ALLOWED_TOOLS, type CallSessionParams } from "../domain/call-session";
import { isFarewell } from "../domain/farewell";
import type { MediaStreamSink } from "../domain/media-stream-sink.port";
import {
  TWILIO_MEDIA_ENCODING,
  TWILIO_MEDIA_SAMPLE_RATE_HZ,
} from "../../telephony/domain/twilio-media-stream.types";
import { interruptsGreeting, isOpeningSmallTalk, isPureBackchannel } from "./backchannel-detector";
import {
  MULAW_BYTES_PER_MS,
  parseDelivery,
  silenceBuffer,
  type DeliverySegment,
} from "./emotional-delivery";
import { LoudnessLeveler } from "./loudness-leveler";
import {
  addressHoldMs,
  addressStillComing,
  fragmentStrength,
  isPartialNumberUtterance,
} from "./fragment-detector";

/** See the greeting in onCallStart. */
const GREETING_LEAD_IN_MS = Number(
  process.env["GREETING_LEAD_IN_MS"] ?? (process.env["NODE_ENV"] === "test" ? 0 : 1000),
);

/**
 * H1 — how long to wait, for a SHORT finalized transcript that
 * `looksLikeIncompleteFragment` flags as likely-still-forming, before
 * committing to starting a turn with it — see that function's own
 * comment for the full linguistic reasoning. 1200ms, not a doubling of
 * `ENDPOINTING_MS` (deepgram-stt.provider.ts) and not applied to every
 * turn — deliberately a DIFFERENT, narrower mechanism from raising that
 * global constant. Honest limitation, not glossed over: the real gaps
 * this was traced against ("can you" → "answer my question first,"
 * ~2.5s later; "oh sorry like" → "i was fixing my," ~2.6s later) are
 * LONGER than this single window fully bridges — this does not claim to
 * catch every real fragmentation gap, only to catch a meaningful,
 * evidence-based subset (any continuation landing within ~1.2s, and any
 * chain of fragments each arriving within ~1.2s of the last, since the
 * window re-arms on every new fragment merged in — see
 * `handleFinalTranscriptCandidate`'s own comment) without paying the
 * cost a much longer universal wait would impose on every short,
 * genuinely-complete utterance. INFERRED, not a measured optimum —
 * chosen as long enough to read as a deliberate, generous pause rather
 * than a glitch, short enough that a truly complete short answer
 * ("yes," "no," a name) that happens to trip the heuristic still
 * resolves well under typical perceived turn latency (this codebase's
 * own measured LLM first-token time is ~900-1200ms on top of whatever
 * STT/network latency already exists).
 */
const FRAGMENT_COALESCE_WINDOW_MS = 1200;

/**
 * How long a STRONG fragment (the words end on "on", "is", "my", ...) is held
 * in silence waiting for the rest. Client feedback: the caller was still
 * talking, Grace answered the fragment with "go ahead" / "take your time",
 * and that reply then talked over the real answer. See `fragmentStrength`.
 */
// 2026-10-23: 4000 -> 3000. The client measured a five-second wait at the
// end of a sentence. Deepgram has already waited 500ms of silence before
// this hold starts, and a caller pausing mid-sentence resumes well inside
// three seconds; the fourth second only ever cost callers who had finished.
const STRONG_FRAGMENT_HOLD_MS = 3000;

/**
 * The hold for an utterance that is only digits, which is held because it
 * might be half of a number rather than because the sentence is unfinished.
 * See `isPartialNumberUtterance`.
 *
 * 2026-10-22, from a client call reporting "a significant delay between when
 * I finish speaking and when I receive a response": a house number is a
 * partial number by that test (four digits, neither a ZIP nor a phone), so
 * it was taking STRONG_FRAGMENT_HOLD_MS, a full four seconds, before the
 * turn even began. Every address turn paid it.
 *
 * 1500ms, not the 1200ms weak window and nowhere near 4000ms: Deepgram only
 * finalises after 500ms of silence, so a caller part-way through reading
 * digits has already paused that long and continues well inside another
 * second. This keeps a real margin over that while giving back two and a
 * half seconds on the turn a caller notices most.
 */
const PARTIAL_NUMBER_HOLD_MS = 1500;

/** See extendHoldWhileSpeaking: time for the resumed words' final transcript to arrive. */
const SPEAKING_HOLD_EXTENSION_MS = 1500;
/** No hold, however it was extended, runs longer than this. */
const MAX_FRAGMENT_HOLD_MS = 10_000;

/**
 * 2026-10-24, Prateek: "sometimes it interrupts and when I speak then she
 * speaks and this cycle kept repeating for 3 times, and when I speak slowly
 * like an old man it interrupts". His call: "well my name is marcus" was
 * finished by Deepgram at a pause, Grace began her reply, and "william"
 * came over it; then the same with "and my service address is basically".
 * A caller who has talked over the first seconds of a reply pauses mid-
 * thought, so for the rest of the call a finished-sounding utterance waits
 * this long first (extended while they keep talking). Other callers keep
 * the immediate reply; one- and two-word answers never wait.
 */
//
// 2026-10-25, the client's own test calls ("I am old, I am not able to speak
// very fast, so please be patient and let me complete my phrase"): one
// second was too short. In 28% of that evening's turns the caller was talking
// again within 1.5 s of Grace's turn starting, mid-thought. And the patience
// began only after an audible talk-over. Now it begins on any of three signs,
// it is longer for a statement, and a question still gets a prompt answer
// ("how did you get my address?" went unanswered for 25 s while the caller
// waited).
// 2026-12-01 test call: patience began after the caller restarted "so i
// wanted" twice in the first seconds and then added two full seconds to
// every reply for the rest of the call (4 s average, 7.2 s at worst). It is
// now 1.5 s, still past the 1.5 s window the 2026-10-25 note measured, and
// it lapses once the caller has let QUIET_PATIENT_HOLDS_TO_LAPSE holds pass
// without going on (unless they asked for patience in words).
const PATIENT_HOLD_MS = 1500;
const QUIET_PATIENT_HOLDS_TO_LAPSE = 3;
const PATIENT_QUESTION_HOLD_MS = 700;
/** Talking over a reply this soon after it began counts for PATIENT_HOLD_MS. */
const EARLY_TALK_OVER_MS = 2500;
/** A reply abandoned before it was heard because the caller went on talking: this many mean a mid-thought pauser. */
const ABORTS_BEFORE_PATIENCE = 2;
/** The caller saying it outright. */
const ASKS_NOT_TO_BE_INTERRUPTED =
  /\b(interrupt\w*|interested me|let me (?:finish|complete|speak|talk)|cut(?:ting)? me off|be patient|(?:speak|talk)(?:ing)? (?:slow|slower|slowly)|i am old|i'?m old|talking over me)\b/i;
const QUESTION_OPENING =
  /^(?:(?:okay|ok|so|and|but|well|hey|grace|um|uh|oh|then|now)\s+){0,2}(?:what|why|how|when|where|who|which|can|could|would|will|do|does|did|is|are|am|should)\b/i;

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Bounds a capacity-429 wait loop — a caller genuinely on hold this long has almost certainly already hung up or should hit the tenant's configured overflowNumber instead of waiting forever. Not a documented constant, an INFERRED safety limit (same honesty convention as voice-orchestrator's own MAX_TOOL_ITERATIONS). */
const MAX_CAPACITY_RETRY_ATTEMPTS = 3;
/** Bounds a turn's ambiguous-outcome retry loop (docs/28 §G: retry the SAME idempotencyKey on timeout/5xx). Not calling shared-kernel's withRetry directly: its exponential-backoff timing (up to 64s between attempts) is wrong for a caller on a live line waiting to hear a response — a live call needs a much tighter, capped retry, not the platform-wide async-job default. */
const MAX_TURN_RETRY_ATTEMPTS = 3;
const TURN_RETRY_DELAY_MS = 500;
/**
 * How long to wait for onInterimSpeech to confirm a SpeechStarted event
 * before giving up and treating it as noise (a breath, a cough,
 * background audio) — never firing the barge-in it would otherwise have
 * triggered. This is a "how long before we give up waiting" ceiling, NOT
 * a confirmation SLA real speech is expected to beat.
 *
 * FOUND LIVE, root-caused from a real ~4m44s call's own structured logs
 * (Deepgram SpeechStarted at T, first interim result with real content
 * at T+821ms) after a caller repeatedly complained mid-call — "why you
 * are not giving time to speak," "i'm speaking and you are like
 * interrupting me so much," "keep quiet" — this value used to be 500ms,
 * based on an unverified assumption ("Deepgram's own interim results
 * typically follow real speech onset within a few hundred ms") that this
 * exact call disproved: the caller's real, sustained, non-backchannel
 * speech had its first recognized interim content arrive AFTER the old
 * 500ms window had already expired and nulled `pendingBargeInTimer` out
 * — so `handleInterimSpeech`'s `if (!this.pendingBargeInTimer) return`
 * guard silently discarded it, and every later interim event in the same
 * episode, until the NEXT raw SpeechStarted fired (which Deepgram does
 * NOT emit again mid-utterance — only once speech stops and restarts).
 * The result: Grace's stale TTS kept playing, unaborted, for ~3.8
 * additional seconds while the caller was audibly already speaking.
 *
 * The old comment's second claim — "a genuine interruption that somehow
 * skips confirmation entirely is still caught by handleFinalTranscript's
 * own defensive abort-the-previous-turn guard" — was ALSO disproved by
 * the same call: that guard only ever aborted `activeTurnAbort` (an
 * in-flight HTTP call), and by the time TTS is actually PLAYING, the
 * turn's own HTTP call has usually already completed — there was nothing
 * left for that guard to abort. See `handleFinalTranscript`'s own
 * updated comment for the fix to THAT gap; the two fixes are independent
 * layers of the same barge-in path, not duplicates of each other.
 *
 * 2000ms is a generous, INFERRED ceiling (not derived from a large
 * dataset) chosen specifically to clear this real call's own 821ms
 * worst-case with real margin, while still being short enough that true
 * silence (nothing ever recognized after a VAD blip) resolves in a
 * reasonable time. A pure noise event (breath, cough) essentially always
 * produces ZERO subsequent recognized content at all, at any delay — so
 * widening this ceiling doesn't reintroduce the ORIGINAL bug this
 * confirmation mechanism exists to prevent (see `pendingBargeInTimer`'s
 * own field comment), which was about having NO confirmation requirement
 * whatsoever, not about a confirmation arriving a bit later than hoped.
 *
 * Configurable via `BARGE_IN_CONFIRMATION_TIMEOUT_MS` — same override
 * pattern as `silenceCheckInTimeoutMs()` below, for the same reason: a
 * test exercising this path with real (not fake) timers needs a way to
 * avoid leaving a real, multi-second `setTimeout` dangling past its own
 * completion.
 */
const DEFAULT_BARGE_IN_CONFIRMATION_TIMEOUT_MS = 2000;

function bargeInConfirmationTimeoutMs(): number {
  const raw = process.env["BARGE_IN_CONFIRMATION_TIMEOUT_MS"];
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_BARGE_IN_CONFIRMATION_TIMEOUT_MS;
}

/**
 * How long Grace waits with no REAL recognized caller speech — not
 * "zero VAD activity," see below — after she finishes speaking before
 * proactively checking in. Found live on a real ~21-minute call: several
 * gaps of 33-89 seconds with no check-in at all, because no such
 * mechanism existed anywhere in this codebase (an audit confirmed this
 * directly — there was no prior "one-time vs repeating" behavior to
 * preserve, contrary to an earlier assumption).
 *
 * What resets this timer changed after a REAL call exposed a flaw in the
 * first version: that version reset it on ANY detected audio, including
 * a bare VAD SpeechStarted blip with no recognized content, on the
 * reasoning that any detected audio proves presence. A real ~2.5-minute
 * call proved that too permissive in practice — Deepgram fired
 * SpeechStarted/empty-Results events every 1-3 seconds for a continuous
 * 37-second stretch (transcriptLength: 0 on nearly all of them, almost
 * certainly background noise), so the timer never got a clean window to
 * fire in an environment with any ambient noise at all — the caller
 * eventually had to say "hey grace i'm waiting for a reply" because it
 * never checked in. Only `handleInterimSpeech` (Deepgram delivering REAL
 * recognized text, not just VAD energy) resets it now; a bare
 * content-free blip doesn't extend the window, but doesn't need to —
 * nothing disarms it either, so the check-in still fires at its
 * originally-scheduled time regardless of how much background noise
 * happened in the meantime.
 *
 * Distinct in PURPOSE from `SPEECH_FINAL_FALLBACK_MS`
 * (deepgram-stt.provider.ts): that one fires when the caller genuinely
 * IS making sound but it never cleanly finalizes into a transcript (the
 * "lots of noise, never resolves" case, already found and fixed
 * separately); this one fires when the caller never said anything
 * recognizable at all. They don't compete — different trigger, different
 * purpose, both real gaps found on real calls.
 *
 * INFERRED, not a measured constant — a real "let me think" pause is
 * typically well under this; by the time this long has passed with
 * nothing recognizable said, it reads as dead air, not thinking time.
 * History, because it has moved in both directions on real evidence:
 * started at 10s; raised to 15s when the product owner said it jumped in
 * too soon after Grace asked a question (reading as an automated system
 * rather than a person waiting); then cut to 7s after a real prospect's
 * test call, where the opposite failure proved far more costly. His
 * speech was finalizing with EMPTY transcripts (bad line quality), so
 * Grace never heard a turn at all and said nothing — and with a 15s
 * one-shot check-in, "nothing" is what he got for 30 seconds before
 * asking "can you hear me grace" and hanging up. A caller who is
 * genuinely mid-thought loses little from a gentle 7s "still here"; a
 * caller who thinks the line is dead loses the entire call. The
 * "jumping in too soon" concern is now handled by the phrasing being
 * soft and by REPEATS escalating to name the real problem, rather than
 * by making the first one arrive late.
 *
 * Read from `process.env` at call time (raw, not the validated `Env`
 * object — same convention `executeTransfer` already uses in
 * this same file) rather than a plain constant, specifically so tests
 * can override it to a tiny value: a real 10s timer left armed by a test
 * that doesn't call `onCallEnd` (most of the 26 pre-existing tests in
 * this file don't, since they're testing something else entirely) kept
 * the whole process alive for the full 10s after the test run finished
 * — found live running this file's own suite, not a hypothetical.
 */
const DEFAULT_SILENCE_CHECK_IN_TIMEOUT_MS = 15_000;
/**
 * Client feedback (previous vendor's call, Oct 8): a caller said "hold on, let
 * me check" to find his ZIP and the CSR gave up on him. Grace never hangs up on
 * silence, but a 15-second "I'm still here" while someone is looking something
 * up is still a nudge they did not ask for. After an explicit hold request the
 * first check-in waits this long instead.
 */
const HOLD_REQUEST_SILENCE_TIMEOUT_MS = 45_000;
const HOLD_REQUEST_PATTERN =
  /\b(hold on|hang on|one (sec|second|moment|minute)|just a (sec|second|moment|minute)|give me a (sec|second|moment|minute)|let me (check|find|look|get|grab)|wait a (sec|second|moment|minute))\b/i;

export function isHoldRequest(transcript: string): boolean {
  return HOLD_REQUEST_PATTERN.test(transcript);
}

function silenceCheckInTimeoutMs(): number {
  const raw = process.env["SILENCE_CHECK_IN_TIMEOUT_MS"];
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SILENCE_CHECK_IN_TIMEOUT_MS;
}

/**
 * Deliberately warm, not alarmed — this fires after genuine silence, not
 * necessarily a problem, so it shouldn't sound like one. Spoken AT MOST
 * ONCE per silence episode (see `speakSilenceCheckIn`'s own comment) —
 * never a repeating nag, by construction: its own `speak()` call does
 * NOT re-arm the timer, unlike every other caller of `speak()` in this
 * class. `[softly]` (parsed by emotional-delivery.ts, stripped before
 * TTS — see speak()'s own comment) asks for a quieter, lower-energy
 * delivery than an ordinary turn response, matching what a real person
 * checking in gently, not urgently, actually sounds like.
 */
const SILENCE_CHECK_IN_PHRASE = "[softly] Take your time. I'm still here.";

/**
 * Spoken on the SECOND and later check-ins, not the first. Found live on
 * a real prospect's test call: Deepgram finalized his speech with an
 * empty transcript over and over (poor line quality — deepgram-stt.
 * provider.ts drops those, correctly, since /turns rejects an empty
 * transcript), so he was talking and Grace genuinely could not hear a
 * word of it. From his side that's indistinguishable from a dead line;
 * he said "can you hear me grace" and hung up. The first check-in
 * assumes ordinary thinking-silence and stays neutral; by the second
 * one, "I can't hear you" is the far likelier explanation and naming it
 * gives the caller something actionable (speak up, move, call back)
 * instead of another polite reassurance that changes nothing.
 */
const SILENCE_TROUBLE_HEARING_PHRASE =
  "[softly] I'm still here — but I might not be hearing you. " +
  "If you're talking, try speaking up a little, or give me a shout again.";

/**
 * Said in place of the line above when the caller's request is already
 * saved. 2026-10-22, second tester: "sometime the same line arises that is
 * im here speak up altho this would result in the clinet hanging up as
 * their issue was taken in but this leaves the csr act weird."
 *
 * He is right. "Try speaking up" is troubleshooting advice, and there is
 * nothing left to troubleshoot: the lead is in, so a caller who has gone
 * quiet is finished, not unheard. Gated on `requestSaved` from the turn
 * response and nothing looser — claiming this when nothing was saved would
 * be the false promise this codebase works hardest to prevent. Promises no
 * time, only that the team has it.
 */
const SILENCE_WRAP_UP_PHRASE =
  "[softly] Alright — you're all set, and the team has your request. " +
  "Thanks for calling, and take care.";

/**
 * Why it repeats at all, and why it stops: the original design fired
 * exactly once per silence episode, deliberately, to avoid nagging. A
 * real call disproved that: a caller stuck in an STT dead zone got one
 * reassurance and then silence forever, which read as the system being
 * dead. Repeating bounds that — but only a few times, because a caller
 * who genuinely walked away shouldn't be talked at indefinitely.
 */
const MAX_SILENCE_CHECK_INS = 2;

/**
 * Client feedback: a caller talking for a minute straight was interrupted
 * by "hello" / "take your time, I'm still here". The timer is only
 * disarmed by RECOGNIZED interim text, so a long speech with a stretch of
 * STT silence (buffering, a noisy line, a pause between clauses) let it
 * fire on top of a live caller. Before speaking, the check-in now defers
 * while the caller made ANY sound (raw VAD or interim) within this window,
 * or while a fragment is still being coalesced. Bounded: the earlier
 * real-call finding that noisy VAD must not silence the check-in forever
 * still holds, because at most `MAX_SILENCE_CHECK_IN_DEFERRALS` deferrals
 * happen per check-in.
 */
const CALLER_ACTIVE_GRACE_MS = 3000;
const MAX_SILENCE_CHECK_IN_DEFERRALS = 4;

/** How long after the last heard words a turn must have started; see rearmIfNoTurnFollows. */
const UNANSWERED_SPEECH_REARM_MS = 5000;
/** Said by rearmIfNoTurnFollows when words were heard and none of them became a turn. */
const DID_NOT_CATCH_PHRASE = "[softly] Sorry, I didn't catch that.";

/** See holdWhileSoundUnconfirmed. */
const FIRST_WORDS_HOLD_MAX_MS = 1200;

/** See replayIfNothingFollows: how long a turn cut short by a barge-in waits for the caller's next words. */
const CUT_SHORT_TURN_REPLAY_MS = 2500;
/** ...and how many times it waits again while the caller is still making sound. */
const MAX_CUT_SHORT_REPLAY_DEFERRALS = 3;

/**
 * The one class that actually drives a phone call end to end — receives
 * Twilio Media Stream lifecycle events + STT results from the WebSocket
 * gateway (interfaces layer, which owns nothing but wiring this class to a
 * real `ws` connection) and turns them into the exact sequence docs/28
 * §J/§K/§L/§M specify. Everything below maps directly to a numbered
 * section of that contract — see each method's own comment for the
 * specific citation.
 *
 * `scope: Scope.TRANSIENT` — FOUND LIVE, the single most severe bug this
 * whole investigation turned up: this class's own instance fields
 * (conversationId, ended, activeTurnAbort, ...) are only safe because
 * every live call is supposed to get its OWN instance, and
 * media-stream.gateway.ts calls `moduleRef.resolve(CallSessionOrchestrator,
 * ...)` (not `.get()`) specifically to get one. But `@Injectable()` alone
 * defaults to Nest's DEFAULT (singleton) scope — and for a
 * DEFAULT-scoped provider, `moduleRef.resolve()` does NOT create a new
 * instance; it returns the SAME shared singleton every time, identically
 * to `.get()`. A previous version of this file's own module-level
 * comment even asserted the opposite ("moduleRef.resolve() ... creates a
 * fresh instance … per call") — true for TRANSIENT/REQUEST scope, false
 * for DEFAULT, and this provider was never actually marked either of the
 * former. The real consequence, reproduced from a live call's own logs:
 * call N's caller hangs up, onCallEnd sets `this.ended = true` on the
 * (shared) instance; call N+1 arrives on the SAME still-running process,
 * `onCallStart` runs successfully on that SAME reused instance (greeting
 * plays, STT opens, transcripts get recognized correctly) — but
 * `this.ended` is still `true` from call N, so handleFinalTranscript's
 * own guard silently no-ops on EVERY turn, for the rest of that call,
 * with zero logs on either the success or failure path (indistinguishable
 * from total unresponsiveness). Every call after the FIRST one on a
 * given running process was broken this way, until the process happened
 * to restart — exactly the "greets fine, then never responds again,
 * every time I call back" pattern reported live, repeatedly. TRANSIENT
 * (not REQUEST — there is no HTTP request context here, this is a
 * WebSocket connection's own lifecycle) makes `resolve()`'s per-call
 * instantiation the module's own long-standing intent finally correct
 * in practice, not just in a comment.
 */
/**
 * How long to wait after Grace's sign-off finishes before actually
 * dropping the line, at the product owner's request ("once CSR will say
 * bye and have a great day ahead, then 2 sec delay, then cut the call").
 *
 * Doubles as the window in which a caller can take the call back: any new
 * caller turn during it cancels the hang-up entirely, so a misfire of
 * isFarewell costs a two-second pause rather than a dropped call.
 */
const DEFAULT_FAREWELL_HANGUP_GRACE_MS = 2000;

/** Below this much remaining playback, Grace is treated as no longer audible. See millisUntilPlaybackEnds. */
const AUDIBLE_TAIL_TOLERANCE_MS = 40;

/** Read per call rather than at module load so an operator can tune it with a secret, and so tests can shorten it without faking timers. */
function farewellHangUpGraceMs(): number {
  const configured = Number(process.env["FAREWELL_HANGUP_GRACE_MS"]);
  return Number.isFinite(configured) && configured >= 0
    ? configured
    : DEFAULT_FAREWELL_HANGUP_GRACE_MS;
}

@Injectable({ scope: Scope.TRANSIENT })
export class CallSessionOrchestrator {
  private conversationId: string | null = null;
  private sttSession: SpeechToTextSession | null = null;
  private activeTurnAbort: AbortController | null = null;
  private ttsAbort: AbortController | null = null;
  private ttsPlaying = false;
  /** True only while the opening line is being sent. See interruptsGreeting. */
  private greetingPlaying = false;
  /**
   * When Twilio finishes PLAYING the greeting. Sending ends well before that:
   * the voice renders faster than real time and Twilio buffers it.
   */
  private greetingPlaybackEndsAt = 0;
  /**
   * Wall-clock time at which the audio already handed to Twilio will have
   * finished PLAYING on the caller's phone.
   *
   * `ttsPlaying` only means "audio is still being sent". Twilio buffers
   * everything it receives and plays it in real time, so the two drift
   * apart by however much faster than real time audio arrives. FOUND LIVE
   * on call 9ecc6846 ("even when I'm saying something she continuously
   * keeps talking"): once replayed cached clips (sent in about 1ms) and the
   * Flash TTS model (renders faster than real time) went out, `ttsPlaying`
   * turned false while the caller could still hear several seconds of
   * Grace, and every barge-in decision gated on it silently did nothing,
   * so Twilio's `clear` was never sent and she talked straight over them.
   *
   * Tracked from bytes actually sent: Twilio's media stream is 8kHz mu-law,
   * one byte per sample, so 8 bytes is exactly 1ms of audio.
   */
  private playbackEndsAt = 0;
  /** What Grace said last, so a hold can tell what the caller is answering; see addressStillComing. */
  private lastSpokenText = "";
  /** When Deepgram last delivered finished words; see turnLatency. */
  private lastFinalTranscriptAt: number | null = null;
  /** Counts finished caller utterances; see rearmIfNoTurnFollows. */
  private finalTranscriptCount = 0;
  /** `finalTranscriptCount` when "Sorry, I didn't catch that" was last said; see rearmIfNoTurnFollows. */
  private didNotCatchAtFinalCount = -1;
  /** When the caller first heard the reply now playing; see PATIENT_HOLD_MS. */
  private replyAudioStartedAt = 0;
  /** How many replies this caller has talked over in their first seconds; see PATIENT_HOLD_MS. */
  private talkedOverReplyStarts = 0;
  /** Replies abandoned before being heard because the caller went on; see ABORTS_BEFORE_PATIENCE. */
  private midThoughtAborts = 0;
  /** The caller asked not to be interrupted; see PATIENT_HOLD_MS. */
  private askedForPatience = false;
  /** Patient holds in a row the caller let pass without going on; see QUIET_PATIENT_HOLDS_TO_LAPSE. */
  private quietPatientHolds = 0;
  /** The hold now running is a patient one, and whether the caller went on during it. */
  private patientHold: { resumed: boolean } | null = null;

  private waitsLonger(): boolean {
    return (
      this.talkedOverReplyStarts > 0 ||
      this.askedForPatience ||
      this.midThoughtAborts >= ABORTS_BEFORE_PATIENCE
    );
  }
  /** The reply being waited for, until its first audio goes out; see recordSentAudio. */
  private turnLatency: { committedAt: number; heldMs: number; log: StructuredLogger } | null = null;
  private ended = false;
  /**
   * Set by `handleBargeIn` and checked by `handleFinalTranscript`'s
   * queued chunk-speaking closures — see the streaming redesign's own
   * comment on `handleFinalTranscript` for why this exists: once a turn
   * streams its response progressively (speaking chunk 1 while chunk 2
   * is still arriving over the still-open HTTP connection), a barge-in
   * has to cancel not just the CURRENTLY-playing chunk (already handled
   * by `ttsAbort`) but every chunk still queued behind it — otherwise a
   * chunk that arrives (or was already buffered) after the barge-in
   * would start NEW audio playing over the caller. Reset to `false` at
   * the top of every `handleFinalTranscript` call, so it never leaks
   * across turns.
   */
  private bargedInDuringCurrentTurn = false;
  /**
   * FOUND LIVE: acting on Deepgram's raw SpeechStarted (VAD onset) alone
   * killed an in-flight response on every single speech-detection blip,
   * confirmed real speech or not — a real call's own transcript showed
   * only 2 of 12 turns ever completing, the rest aborted within 0.3-1.6s
   * of starting, most before Grace had said more than a word or two.
   * Non-null while waiting for onInterimSpeech to CONFIRM real words are
   * being recognized, not just VAD energy — see handleSpeechStarted's
   * own comment for the full reasoning, including why this is safe even
   * when confirmation never arrives.
   */
  private pendingBargeInTimer: ReturnType<typeof setTimeout> | null = null;
  /** See UNANSWERED_SPEECH_REARM_MS. */
  private unansweredSpeechTimer: ReturnType<typeof setTimeout> | null = null;
  /** See `DEFAULT_SILENCE_CHECK_IN_TIMEOUT_MS`'s own comment for the full design. */
  private silenceCheckInTimer: ReturnType<typeof setTimeout> | null = null;
  /** How many check-ins this silence episode has already produced — reset by `armSilenceCheckIn`, which only runs when Grace speaks for a REAL reason (i.e. a new episode). See `MAX_SILENCE_CHECK_INS`. */
  private silenceCheckInCount = 0;
  /** True when the caller's last finished utterance asked Grace to wait ("hold on, let me check"). Lengthens the next silence episode's first check-in; see HOLD_REQUEST_SILENCE_TIMEOUT_MS. */
  private callerAskedToHold = false;
  /** Last time the caller made any sound (raw VAD onset or recognized interim text). Used only to defer a silence check-in, never to cancel it. */
  private lastCallerActivityAt = 0;
  /** When Deepgram last heard a voice onset; see handleFinalTranscript's hold-clearing. */
  private lastSpeechStartedAt = 0;
  /** The utterance last answered by replayIfNothingFollows; each is replayed at most once. */
  private replayedUtterance: { transcript: string; confidence: number } | null = null;
  /** How many times the current check-in has been deferred because the caller was audibly active. */
  private silenceCheckInDeferrals = 0;
  /** True only while a silence check-in utterance is being spoken, so a caller starting to talk can cut it off immediately. */
  private checkInSpeaking = false;
  /** Wall-clock time the last check-in finishes PLAYING on the phone, which is later than when its audio finished being sent. */
  private checkInPlaybackUntil = 0;
  /** See `buildSilentTurnFallback`'s own comment — round-robins so a call that happens to hit this fallback more than once doesn't repeat the exact same line. */
  private silentTurnFallbackIndex = 0;
  /** See `handleFinalTranscriptCandidate`'s own comment — a finalized transcript flagged as a likely fragment, accumulated here while waiting to see if more follows, instead of starting a turn immediately. */
  /**
   * Inbound audio frames this call has received, reported on every silence
   * check-in. 2026-10-22, after a client reported the line "not listening":
   * two real calls received ZERO frames and nothing in the logs said so, so
   * "the caller went quiet" and "we never heard a thing" were
   * indistinguishable after the fact.
   *
   * Only reported, not acted on. Using it to bring the "I might not be
   * hearing you" line forward to the first check-in was tried and backed
   * out: it is worth about fifteen seconds in a rare failure, and it would
   * have rewritten twelve passing tests in the most carefully covered part
   * of this class, because a test emits transcripts without sending frames
   * while a real call sends frames even through silence.
   */
  private audioFramesReceived = 0;
  /** True once any turn has reported a saved lead — see SILENCE_WRAP_UP_PHRASE. Never goes back to false: a lead cannot be un-created. */
  private requestSaved = false;
  private pendingFragment: { transcript: string; confidence: number } | null = null;
  /** Caller turns actually handled on this call. Only read by the farewell hang-up below, which refuses to fire on the very first thing a caller says — see that branch's own comment. */
  private callerTurnsHandled = 0;
  private fragmentCoalesceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    @Inject(ORCHESTRATOR_CLIENT) private readonly orchestrator: OrchestratorClientPort,
    @Inject(SPEECH_TO_TEXT_PROVIDER) private readonly stt: SpeechToTextProvider,
    @Inject(TEXT_TO_SPEECH_PROVIDER) private readonly tts: TextToSpeechProvider,
    @Inject(CALL_TRANSFER_PROVIDER) private readonly callTransfer: CallTransferProvider,
    @Inject(APP_LOGGER) private readonly logger: StructuredLogger,
  ) {}

  /**
   * docs/28 §J — call-start sequence. Synchronous and must succeed before
   * anything else per §J step 2; a failure here is this runtime's own
   * production decision to make (docs/28: "fallback routing, an apology
   * message via a static TTS clip, etc."). This implementation speaks a
   * static apology via TTS and ends the media stream — it does not attempt
   * fallback routing to a human number, since no such number is configured
   * anywhere in this runtime's scope (TenantRoutingProvider only resolves
   * tenantId/businessId, not a fallback destination — a real deployment
   * wanting that should extend TenantRoute, not this class).
   *
   * CAPACITY-429 HANDLING: docs/36 §3 admits capacity at exactly this call
   * (`StartConversationUseCase`'s FIRST gate) — so a call-start 429 is the
   * PRIMARY case docs/36 §4's "the Voice Runtime is expected to play its
   * own short waiting/brochure experience... and retry per Retry-After" is
   * actually describing, not an edge case. Found live, not hypothetical:
   * this used to fall into the generic catch-all below and immediately
   * apologize-and-hang-up on ANY capacity rejection, even though the exact
   * retry-with-brochure loop this needs already existed one level down, in
   * handleFinalTranscript's own turn-retry handling (see its own comment) —
   * just never applied to the one place capacity is actually gated. Mirrors
   * that same loop exactly, not a new pattern.
   */
  async onCallStart(params: CallSessionParams, sink: MediaStreamSink): Promise<void> {
    const log = this.logger.child({ tenantId: params.tenantId, callId: params.callId });
    // See ElevenLabsTtsProvider.warmUp: the first reply's voice is otherwise
    // cold after an idle stretch.
    this.tts.warmUp?.();

    let conversationId: string;
    let greeting: string | undefined;
    let capacityAttempts = 0;
    for (;;) {
      try {
        const conversation = await this.orchestrator.startConversation({
          tenantId: params.tenantId,
          businessId: params.businessId,
          callId: params.callId,
          callerAni: params.callerAni,
          toNumber: params.toNumber,
          timezone: params.timezone,
        });
        conversationId = conversation.id;
        greeting = conversation.greeting;
        log.info("conversation started", { conversationId: conversation.id });
        break;
      } catch (error) {
        if (error instanceof OrchestratorCapacityExceededError) {
          capacityAttempts += 1;
          if (capacityAttempts > MAX_CAPACITY_RETRY_ATTEMPTS) {
            log.warn("capacity retry budget exhausted at call start — ending call", {
              attempts: capacityAttempts,
            });
            await this.speakApologyAndClose(sink);
            return;
          }
          const segment = error.waitingExperience.brochureSegment;
          if (segment) {
            await this.speak(segment.text, sink);
          }
          await sleep(error.retryAfterSeconds * 1000);
          continue;
        }
        if (error instanceof OrchestratorConflictError) {
          // docs/28 §B.1's 409 case: a retried start for a callId that
          // actually succeeded the first time. Per §I's documented gap,
          // there is no lookup-by-callId route — this runtime's process
          // model (one CallSessionOrchestrator instance per live WebSocket
          // connection, never restarted mid-call, see class-level comment)
          // means this path is unreachable in normal operation, not
          // silently swallowed: if it IS reached, the call cannot be
          // recovered, so it fails the same way any other start failure
          // does below.
          log.warn("conversation start returned 409 — cannot recover conversationId (docs/28 §I)", {
            error: error.message,
          });
        } else {
          log.error("conversation start failed — playing apology and ending call", {
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        await this.speakApologyAndClose(sink);
        return;
      }
    }
    if (this.ended) {
      // The caller hung up while the start was in flight or waiting out a
      // capacity retry. onCallEnd already ran with no conversationId and
      // returned, so nothing else will ever end this conversation. Left
      // alone, its capacity slot stays counted until it ages out, and enough
      // of these (a burst of short test calls) filled the tenant ceiling and
      // made the line reject every new caller with nobody actually on it.
      log.warn("caller hung up during call start — ending the conversation just created", {
        conversationId,
      });
      await this.orchestrator
        .endConversation(conversationId, {
          tenantId: params.tenantId,
          endReason: "caller_hangup",
        })
        .catch((error: unknown) => {
          log.warn("failed to end a conversation created after hangup — its slot ages out", {
            conversationId,
            reason: error instanceof Error ? error.message : String(error),
          });
        });
      return;
    }
    this.conversationId = conversationId;

    try {
      this.sttSession = await this.stt.openSession({
        sampleRateHz: TWILIO_MEDIA_SAMPLE_RATE_HZ,
        encoding: TWILIO_MEDIA_ENCODING,
      });
    } catch (error) {
      log.error("STT session failed to open — ending call", {
        reason: error instanceof Error ? error.message : String(error),
      });
      await this.speakApologyAndClose(sink);
      return;
    }

    this.sttSession.onFinalTranscript((result) => {
      this.handleFinalTranscriptCandidate(params, sink, result, log);
    });
    this.sttSession.onSpeechStarted(() => this.handleSpeechStarted(sink));
    this.sttSession.onInterimSpeech((transcript) =>
      this.handleInterimSpeech(params, sink, transcript),
    );
    this.sttSession.onError((error) => {
      // Found live, not hypothetical: this used to only log. `ws`'s
      // WebSocket never reconnects on its own and DeepgramSttSession has
      // no reconnect logic of its own either, so once this fires, STT is
      // permanently dead for the rest of the call: every later
      // sendAudio() call still succeeds silently (the socket just isn't
      // OPEN, so frames are buffered forever, see sendAudio's own
      // buffering comment), meaning the caller could talk for the
      // remainder of the call and never be transcribed, with nothing
      // user-facing ever telling them or ending the call. Ending the call
      // the same way openSession() itself failing already does (apology,
      // then close) is the correct, honest outcome, not a worse
      // regression risk than the silent-forever alternative it replaces.
      log.error("STT session error, ending call, session cannot recover", {
        reason: error.message,
      });
      if (this.ended) {
        return;
      }
      this.speakApologyAndClose(sink).catch((closeError: unknown) => {
        log.error("failed to speak apology after STT session error", {
          reason: closeError instanceof Error ? closeError.message : String(closeError),
        });
      });
    });

    // The most serious bug found this whole build, live: every call
    // connected successfully — Twilio routed, TwiML answered, the Media
    // Stream opened, the conversation started — and then NOTHING ever
    // spoke, because nothing in this class, or anywhere in docs/28 §J's
    // documented call-start sequence, ever produced an opening line. Both
    // sides waited in silence for the other to speak first, forever; a
    // caller hearing dead air on connect reasonably assumes the call
    // itself failed. Spoken AFTER the STT handlers above are already
    // registered (not before) so barge-in works correctly if the caller
    // starts talking before the greeting finishes — the same
    // ttsPlaying/onSpeechStarted mechanism `speak()` already uses for
    // every later turn, not a special case for this one.
    if (greeting) {
      // 2026-11-30, the client after a test call: "when the AI answered the
      // call, it seemed to have one voice. But then when it got into the
      // conversation, it seemed to have another voice." The greeting was
      // said with the [slowly] read-back profile (speed 0.84), and at that
      // speed ElevenLabs changes the voice's character, not just its pace.
      // The greeting now uses the same delivery as every other reply; the
      // comma after the name still sets it apart (see buildOpeningGreeting).
      // 2026-12-04, Amar's test calls: the start of the greeting ("...Orchid
      // Plumbing, I'm Grace") was sometimes cut or muffled, because audio
      // sent the instant the stream opens can be lost while the phone leg
      // finishes connecting. A short pause first lets the whole line be heard.
      if (GREETING_LEAD_IN_MS > 0) {
        await new Promise((resolve) => setTimeout(resolve, GREETING_LEAD_IN_MS));
        if (this.ended) {
          return;
        }
      }
      this.greetingPlaying = true;
      try {
        await this.speak(greeting, sink);
      } finally {
        this.greetingPlaying = false;
        this.greetingPlaybackEndsAt = Date.now() + this.millisUntilPlaybackEnds();
      }
      this.armSilenceCheckIn(sink);
    } else {
      // Only reachable against an older voice-orchestrator deployment
      // that predates this fix (rolling deploy, or a stale build) — a
      // missing greeting is a real regression back to the silent-call bug
      // above, not a scenario to crash the call over.
      log.warn("startConversation returned no greeting — call will open silently");
    }
  }

  /** Forwards one inbound Twilio Media Stream audio frame into the live STT session. No-op if the session never opened (start already failed and the call is being torn down). */
  onAudioFrame(frame: Buffer): void {
    this.audioFramesReceived += 1;
    this.sttSession?.sendAudio(frame);
  }

  /**
   * H1 — every finalized transcript passes through here FIRST, before
   * `handleFinalTranscript` ever starts a turn with it. See
   * `fragment-detector.ts`'s own comment for the full real-call evidence
   * and linguistic reasoning; see `FRAGMENT_COALESCE_WINDOW_MS`'s own
   * comment for why this is a bounded, narrow mechanism, not a global
   * responsiveness tradeoff.
   *
   * A transcript NOT flagged as a likely fragment (the overwhelming
   * majority — any normal-length utterance, and any short one that
   * doesn't match the linguistic signals) commits immediately, with
   * ZERO added latency — byte-for-byte the same behavior as before this
   * existed. A flagged transcript is buffered and a short timer starts;
   * if ANOTHER finalized transcript arrives before it fires, the two are
   * merged (with a space) and re-evaluated as one — this is what lets a
   * caller's own continuation ("can you" + "answer my question first")
   * land as a single turn instead of two. Once the timer fires with
   * nothing more having arrived, whatever's accumulated commits as one
   * normal turn, exactly the same call `handleFinalTranscript` would
   * have received directly before this existed.
   */
  private handleFinalTranscriptCandidate(
    params: CallSessionParams,
    sink: MediaStreamSink,
    result: { transcript: string; confidence: number },
    log: StructuredLogger,
  ): void {
    this.lastFinalTranscriptAt = Date.now();
    this.finalTranscriptCount += 1;
    if (this.greetingAudible() && isOpeningSmallTalk(result.transcript)) {
      // A "hello" said over the greeting: the greeting is the answer to it.
      // See interruptsGreeting (backchannel-detector.ts) for the live calls.
      log.info("small talk heard during the greeting, letting it finish");
      return;
    }
    // The caller's finished words prove they are talking: Grace stops now,
    // not when a hold below runs out. 2026-10-25: with a two-second patience
    // hold, her stale reply would otherwise have kept playing over them.
    if (this.isAudible() || this.activeTurnAbort) {
      this.handleBargeIn(params, sink);
    }
    this.pendingFragment = this.pendingFragment
      ? {
          transcript: joinFragments(this.pendingFragment.transcript, result.transcript),
          confidence: Math.min(this.pendingFragment.confidence, result.confidence),
        }
      : { transcript: result.transcript, confidence: result.confidence };
    if (this.fragmentCoalesceTimer) {
      clearTimeout(this.fragmentCoalesceTimer);
      this.fragmentCoalesceTimer = null;
    }
    // Deliberately checked against THIS newly-arrived piece alone, not
    // the (possibly already long) accumulated `pendingFragment.transcript`
    // — found live in this file's own test suite: checking the merged
    // whole meant a genuine 3-fragment chain ("oh sorry like" + "i was
    // fixing my" + "water heater") committed TWO WAY too early, because
    // the merged text crossed FRAGMENT_WORD_COUNT_MAX and no longer read
    // as "short" to the word-count gate, even though the piece that had
    // JUST arrived ("i was fixing my") still ended in a clearly
    // incomplete word. What matters for "should I keep waiting" is
    // whether the caller's latest words sound unfinished, not how long
    // the conversation-so-far has gotten.
    const strength = fragmentStrength(result.transcript);
    const addressComing = addressStillComing(this.pendingFragment.transcript, this.lastSpokenText);
    if (strength === "none" && !addressComing) {
      if (ASKS_NOT_TO_BE_INTERRUPTED.test(this.pendingFragment.transcript)) {
        this.askedForPatience = true;
      }
      if (this.waitsLonger() && wordCount(this.pendingFragment.transcript) > 2) {
        this.patientHold = { resumed: this.patientHold !== null };
        this.armFragmentHold(
          params,
          sink,
          log,
          QUESTION_OPENING.test(this.pendingFragment.transcript)
            ? PATIENT_QUESTION_HOLD_MS
            : PATIENT_HOLD_MS,
        );
        return;
      }
      this.fragmentHold = null;
      this.commitPendingFragment(params, sink, log);
      return;
    }
    const fragmentHoldMs =
      strength === "strong"
        ? isPartialNumberUtterance(result.transcript)
          ? PARTIAL_NUMBER_HOLD_MS
          : STRONG_FRAGMENT_HOLD_MS
        : strength === "weak"
          ? FRAGMENT_COALESCE_WINDOW_MS
          : 0;
    const holdMs = Math.max(
      fragmentHoldMs,
      addressComing ? addressHoldMs(this.pendingFragment.transcript) : 0,
    );
    this.armFragmentHold(params, sink, log, holdMs);
  }

  /** The hold now running, kept so caller speech can extend it; see extendHoldWhileSpeaking. */
  private fragmentHold: {
    params: CallSessionParams;
    sink: MediaStreamSink;
    log: StructuredLogger;
    since: number;
  } | null = null;

  private armFragmentHold(
    params: CallSessionParams,
    sink: MediaStreamSink,
    log: StructuredLogger,
    holdMs: number,
  ): void {
    if (this.fragmentCoalesceTimer) {
      clearTimeout(this.fragmentCoalesceTimer);
    }
    this.fragmentHold = { params, sink, log, since: this.fragmentHold?.since ?? Date.now() };
    this.fragmentCoalesceTimer = setTimeout(() => {
      this.fragmentCoalesceTimer = null;
      this.fragmentHold = null;
      this.notePatientHoldEnded(log);
      this.commitPendingFragment(params, sink, log);
    }, holdMs);
  }

  /**
   * 2026-10-23, end-to-end test through the live pipeline: the caller paused
   * after "the address is twelve fifteen", resumed after 3.3 s with "North
   * Ninety Second Street", and the hold ran out while those words were still
   * being recognized. Their finished transcript had not arrived yet, so the
   * held piece went alone and Grace asked "What's the street name?" over the
   * caller saying it. While a hold is running, recognized words mean the
   * caller has resumed: the hold waits for their finished words, bounded.
   */
  private extendHoldWhileSpeaking(): void {
    const hold = this.fragmentHold;
    if (!hold || !this.fragmentCoalesceTimer) {
      return;
    }
    if (Date.now() - hold.since > MAX_FRAGMENT_HOLD_MS) {
      return;
    }
    if (this.patientHold) {
      this.patientHold.resumed = true;
    }
    this.armFragmentHold(hold.params, hold.sink, hold.log, SPEAKING_HOLD_EXTENSION_MS);
  }

  /** A patient hold ended in a reply; see QUIET_PATIENT_HOLDS_TO_LAPSE. */
  private notePatientHoldEnded(log: StructuredLogger): void {
    const hold = this.patientHold;
    this.patientHold = null;
    if (!hold) {
      return;
    }
    this.quietPatientHolds = hold.resumed ? 0 : this.quietPatientHolds + 1;
    if (this.quietPatientHolds >= QUIET_PATIENT_HOLDS_TO_LAPSE && !this.askedForPatience) {
      this.quietPatientHolds = 0;
      this.talkedOverReplyStarts = 0;
      this.midThoughtAborts = 0;
      log.info("caller is no longer pausing mid-thought — replying promptly again", {
        conversationId: this.conversationId,
      });
    }
  }

  /** Sends whatever's currently buffered in `pendingFragment` (if anything) to `handleFinalTranscript` as one ordinary turn, and clears the buffer. A no-op if nothing is pending (defensive — every real caller of this method only calls it when it knows something's there). */
  private commitPendingFragment(
    params: CallSessionParams,
    sink: MediaStreamSink,
    log: StructuredLogger,
  ): void {
    const committed = this.pendingFragment;
    this.pendingFragment = null;
    if (!committed) {
      return;
    }
    this.handleFinalTranscript(params, sink, committed).catch((error: unknown) => {
      log.error("unhandled error processing finalized transcript", {
        reason: error instanceof Error ? error.message : String(error),
      });
      if (!this.ended) {
        this.armSilenceCheckIn(sink);
      }
    });
  }

  /**
   * docs/28 §K — finalized-turn sequence. `idempotencyKey` is generated
   * ONCE per attempt and reused verbatim across this method's own retry
   * loop (docs/28 §G: "never generate a fresh key for what might be the
   * same attempt") — the retry loop below is exactly the mechanism that
   * rule exists to make safe.
   *
   * STREAMING (the voice-latency optimization's headline fix): each
   * `onChunk` callback below queues that chunk's text onto `speakQueue`
   * rather than waiting for `handleTurn` to fully resolve — the caller
   * starts hearing the model's opening acknowledgment while a tool call
   * or a second LLM completion is still resolving in the background,
   * the same pause a human takes mid-sentence, instead of dead air for
   * the whole turn. `speakQueue` (not a bare series of awaited `speak()`
   * calls) exists because chunks must never be spoken out of order or
   * overlapping, while `onChunk` itself must return near-instantly so
   * it never blocks draining the underlying HTTP stream (see
   * HttpOrchestratorClient's own comment) — chaining onto a promise
   * gives both for free. By the time `turnResult` resolves, its
   * `responseText` has ALREADY been spoken via these chunks (a cached/
   * replayed turn streams its whole responseText as a single chunk too
   * — see voice-orchestrator's `/turns` controller — so this is uniform
   * across both cases), so it must NEVER be spoken again afterward —
   * that would repeat the entire response a second time.
   *
   * RETRY SAFETY: docs/28 §G's retry-the-same-idempotencyKey rule was
   * written for a contract where NOTHING is spoken until the whole turn
   * resolves — retrying an ambiguous outcome was always safe because
   * the caller had heard nothing yet either way. That assumption breaks
   * under streaming: if a mid-stream failure happens AFTER the caller
   * already heard one or more chunks, a retry re-invokes the LLM from
   * scratch (a failed attempt releases its idempotency reservation
   * rather than completing it — see HandleTurnUseCase's admitTurn) and
   * could produce DIFFERENT text than what was already spoken —
   * duplicate or contradictory speech, exactly what barge-in handling
   * elsewhere in this class exists to prevent. `chunksReceivedThisAttempt`
   * exists specifically to detect that case and refuse to retry it; a
   * failure before any chunk arrived is unaffected and keeps the
   * original retry behavior exactly as before streaming existed.
   */
  private async handleFinalTranscript(
    params: CallSessionParams,
    sink: MediaStreamSink,
    result: { transcript: string; confidence: number },
  ): Promise<void> {
    if (!this.conversationId || this.ended) {
      return;
    }
    const committedAt = Date.now();
    const finalsAtStart = this.finalTranscriptCount;
    this.turnLatency = {
      committedAt,
      heldMs: this.lastFinalTranscriptAt === null ? 0 : committedAt - this.lastFinalTranscriptAt,
      log: this.logger.child({ tenantId: params.tenantId, callId: params.callId }),
    };
    // A real turn is starting — disarm (not re-arm) the silence check-in
    // for the duration of turn processing. handleInterimSpeech RESETS it
    // (arms a fresh window) once the caller's speech has real recognized
    // content; this is the one place it needs to stop ticking entirely,
    // since system latency (the HTTP round-trip, tool calls) is not
    // caller silence — it re-arms again, correctly, once Grace's
    // response has actually been spoken (below).
    this.disarmSilenceCheckIn();
    this.callerAskedToHold = isHoldRequest(result.transcript);
    // Defense-in-depth — the absolute, unconditional guarantee behind
    // this class's own required invariant ("when the caller starts
    // speaking, the caller takes the floor"): whatever the interim-based
    // barge-in path did or didn't manage to do, a FINALIZED transcript
    // arriving here is 100% certain proof the caller actually spoke, so
    // this is the one place that must, unconditionally, stop anything
    // stale before the new turn starts.
    //
    // FOUND LIVE, in the SAME real call that motivated
    // BARGE_IN_CONFIRMATION_TIMEOUT_MS's own widened value: this used to
    // only ever call `this.activeTurnAbort?.abort()` — aborting an
    // in-flight HTTP call — on the reasoning that "Deepgram's
    // SpeechStarted (which drives handleBargeIn) fires before the
    // speech_final event for the SAME utterance, so the previous turn is
    // always already aborted by the time a new one starts." That
    // reasoning has a real gap this call exposed: by the time TTS is
    // actually PLAYING (not still generating), the turn's own HTTP call
    // has usually already completed successfully — `activeTurnAbort` is
    // already null, so the old guard silently did nothing, and stale
    // audio kept playing even once a fully-finalized, unambiguous new
    // caller utterance had arrived. `handleBargeIn` already contains the
    // correct, complete cleanup for BOTH cases (mechanism 1: abort an
    // in-flight turn; mechanism 2: stop TTS that's playing between
    // turns, including telling voice-orchestrator via `/interrupt` so a
    // response the caller didn't fully hear is never durably recorded as
    // fully delivered) — reusing it here, rather than only its narrower
    // mechanism-1 half, closes the gap regardless of which mechanism (if
    // either) the interim-speech path already handled.
    this.handleBargeIn(params, sink);
    // The onset of the utterance this turn answers is not a new sound: only
    // one heard after its transcript holds the reply (see
    // holdWhileSoundUnconfirmed). 2026-10-26, live test: "the address is
    // twelve fifteen" was held for the rest of the address, she went on just
    // before the hold ran out, and clearing that sound here let Grace speak
    // over "north ninety second street".
    if (
      this.pendingBargeInTimer &&
      (this.lastFinalTranscriptAt === null ||
        this.lastSpeechStartedAt <= this.lastFinalTranscriptAt)
    ) {
      clearTimeout(this.pendingBargeInTimer);
      this.pendingBargeInTimer = null;
    }
    const log = this.logger.child({ tenantId: params.tenantId, callId: params.callId });
    const idempotencyKey = randomUUID();
    const conversationId = this.conversationId;
    // Temporary, targeted timing/content visibility — actively diagnosing
    // a real live report of 30-40s+ perceived response latency and a
    // caller-given name only partially captured. Neither this turn's
    // actual /turns round-trip duration nor its transcript text had any
    // visibility anywhere before this; DeepgramSttSession's own finalized-
    // transcript log (this same diagnostic pass) is the other half.
    const turnStartedAt = Date.now();
    this.callerTurnsHandled += 1;
    log.info("finalized transcript received, starting turn", {
      transcript: result.transcript,
      confidence: result.confidence,
    });

    let turnResult: TurnResult | null = null;
    let capacityAttempts = 0;
    let turnAttempts = 0;
    this.bargedInDuringCurrentTurn = false;
    let speakQueue: Promise<void> = Promise.resolve();
    let firstWordsHeld = false;
    const quietOk =
      fragmentStrength(result.transcript) !== "none" || isPureBackchannel(result.transcript);

    while (turnResult === null) {
      const abortController = new AbortController();
      this.activeTurnAbort = abortController;
      let chunksReceivedThisAttempt = false;

      try {
        turnResult = await this.orchestrator.handleTurn(
          conversationId,
          {
            tenantId: params.tenantId,
            idempotencyKey,
            transcript: result.transcript,
            sttConfidence: result.confidence,
            allowedTools: [...ALLOWED_TOOLS],
          },
          abortController.signal,
          (text) => {
            chunksReceivedThisAttempt = true;
            speakQueue = speakQueue.then(async () => {
              if (!firstWordsHeld) {
                firstWordsHeld = true;
                await this.holdWhileSoundUnconfirmed();
              }
              if (this.bargedInDuringCurrentTurn) {
                return;
              }
              return this.speak(text, sink, quietOk);
            });
          },
        );
      } catch (error) {
        if (abortController.signal.aborted) {
          // Barge-in fired mid-turn (docs/28 §B.3 mechanism 1) — the caller
          // is already speaking their next utterance, which will itself
          // produce a new finalized transcript and a new turn. Silently
          // drop this one rather than retrying or speaking anything
          // further (handleBargeIn already stopped whatever was
          // currently playing and marked the rest of speakQueue as
          // cancelled). If that next utterance never comes, it is answered
          // after all: see replayIfNothingFollows.
          this.activeTurnAbort = null;
          await speakQueue;
          this.replayIfNothingFollows(params, sink, result, finalsAtStart);
          return;
        }

        if (chunksReceivedThisAttempt) {
          log.warn(
            "turn failed mid-stream after the caller had already heard part of the response — not retrying (a retry could produce different, contradictory speech); ending this turn",
            { conversationId, reason: error instanceof Error ? error.message : String(error) },
          );
          this.activeTurnAbort = null;
          await speakQueue;
          this.armSilenceCheckIn(sink);
          return;
        }

        if (error instanceof OrchestratorCapacityExceededError) {
          capacityAttempts += 1;
          if (capacityAttempts > MAX_CAPACITY_RETRY_ATTEMPTS) {
            log.warn("capacity retry budget exhausted — ending call", { conversationId });
            await this.speakApologyAndClose(sink);
            this.activeTurnAbort = null;
            return;
          }
          const segment = error.waitingExperience.brochureSegment;
          if (segment) {
            await this.speak(segment.text, sink);
          }
          await sleep(error.retryAfterSeconds * 1000);
          this.activeTurnAbort = null;
          continue;
        }

        const retryable =
          error instanceof OrchestratorHttpError
            ? error.retryable
            : !(error instanceof OrchestratorConflictError);
        turnAttempts += 1;
        if (!retryable || turnAttempts >= MAX_TURN_RETRY_ATTEMPTS) {
          log.error("turn failed after retry budget exhausted", {
            conversationId,
            reason: error instanceof Error ? error.message : String(error),
            attempts: turnAttempts,
          });
          await this.speak(
            "Sorry, I'm having trouble right now. Let me have someone call you back.",
            sink,
          );
          this.activeTurnAbort = null;
          this.armSilenceCheckIn(sink);
          return;
        }
        log.warn("turn failed, retrying with the SAME idempotencyKey (docs/28 §G)", {
          conversationId,
          idempotencyKey,
          attempt: turnAttempts,
        });
        await sleep(TURN_RETRY_DELAY_MS);
        this.activeTurnAbort = null;
      }
    }

    this.activeTurnAbort = null;
    if (turnResult.requestSaved === true) {
      this.requestSaved = true;
    }
    log.info("turn HTTP round-trip completed", {
      durationMs: Date.now() - turnStartedAt,
      toolCallsExecuted: turnResult.toolCallsExecuted,
      responseText: turnResult.responseText,
    });

    // responseText was already spoken (or queued to speak) chunk by
    // chunk as it streamed in above — this just waits for every queued
    // chunk to actually finish playing before deciding whether to
    // transfer, never re-speaking the same text a second time.
    await speakQueue;
    // A turn that ended in silence must not have its wait logged against
    // whatever is spoken next (a check-in, say). See recordSentAudio.
    this.turnLatency = null;

    if (turnResult.escalation?.action === "forward_call") {
      log.info("emergency escalation signaled — executing call transfer (docs/28 §M)", {
        conversationId,
        severity: turnResult.escalation.severity,
        resolvedOnCallDestination: turnResult.escalation.transferDestination,
      });
      // The response text has already been spoken above (awaited via
      // speakQueue) — the caller hears SOMETHING before the line hands
      // off, rather than silence during the transfer's own connection
      // setup latency, without speaking it twice.
      // The spoken line has been SENT, but may still be playing; transferring
      // now would cut the caller off mid-sentence.
      const transferWait = this.millisUntilPlaybackEnds();
      if (transferWait > 0) {
        await sleep(transferWait);
      }
      const transferred = await this.executeTransfer(
        params,
        log,
        turnResult.escalation.transferDestination,
        "emergency",
      );
      if (!transferred && !this.ended) {
        // FOUND LIVE via a full-stack audit: this branch used to be a
        // comment claiming "the call continues normally rather than
        // dropping silently" — it didn't; nothing here actually spoke to
        // the caller or re-armed anything, so a failed transfer left a
        // real emergency call in indefinite silence. Speak an honest
        // fallback (never claim a transfer that didn't happen) and
        // re-arm the silence check-in — the caller is back in Grace's
        // hands, the same as if forward_call had never fired, so the
        // same "now waiting on the caller" checkpoint applies.
        await this.speak(
          "[concerned] I wasn't able to connect you directly — let me get your information so we can get someone out to you as fast as possible.",
          sink,
        );
        this.armSilenceCheckIn(sink);
      }
    } else if (turnResult.humanTransfer) {
      // The non-emergency counterpart to the branch above — same
      // execution path (executeTransfer), same "never claim a transfer
      // that didn't happen" contract, deliberately lower urgency in the
      // spoken fallback since this was never a safety situation. Grace's
      // own turn response (already spoken above, via speakQueue) is the
      // natural confirmation Phase 4 asks for — "one sec, let me get you
      // connected" or similar, produced by the prompt, not hardcoded here
      // — so nothing more is said on SUCCESS: the caller has already left
      // this service's control by the time transferCall resolves, and
      // anything spoken after that point could not reach them anyway.
      log.info("human transfer signaled — executing call transfer", {
        conversationId,
        reason: turnResult.humanTransfer.reason,
        resolvedOnCallDestination: turnResult.humanTransfer.transferDestination,
      });
      const transferWait = this.millisUntilPlaybackEnds();
      if (transferWait > 0) {
        await sleep(transferWait);
      }
      const transferred = await this.executeTransfer(
        params,
        log,
        turnResult.humanTransfer.transferDestination,
        "human_transfer",
      );
      if (!transferred && !this.ended) {
        await this.speak(
          "[warm] I wasn't able to reach the team directly right now — let's get your information so someone can follow up.",
          sink,
        );
        this.armSilenceCheckIn(sink);
      }
    } else if (this.shouldHangUpOn(result.transcript, turnResult.responseText)) {
      // The caller said goodbye, and Grace's own sign-off has just
      // finished playing (speakQueue is awaited above, so this never cuts
      // her off mid-word). Ending the conversation FIRST, with its own
      // end reason, means the durable record says who actually ended the
      // call — the gateway's socket-close path hardcodes "caller_hangup",
      // and every call before this one was recorded that way even when
      // the caller was simply waiting for a line that never dropped.
      // `onCallEnd`'s `this.ended` guard then makes the gateway's later
      // call a no-op, exactly as it already is for a real hangup.
      log.info("caller said goodbye — ending the call from this side", {
        conversationId,
        transcript: result.transcript,
      });
      // A beat before the line drops. Grace's sign-off has finished
      // playing by here (speakQueue is awaited above), and cutting the
      // carrier the same millisecond her last word ends sounds like the
      // call failed rather than like it finished.
      //
      // It is also a genuine safety window: if the caller starts a NEW
      // turn during it ("wait, one more thing"), the hang-up is abandoned
      // and the call carries on exactly as if the farewell had never been
      // detected. That makes a false positive from isFarewell recoverable
      // by the caller instead of final.
      const turnsBeforeGrace = this.callerTurnsHandled;
      // Let the sign-off actually finish PLAYING first. Measured from send-end
      // alone, a fast render would drop the line mid-"take care".
      await sleep(this.millisUntilPlaybackEnds() + farewellHangUpGraceMs());
      if (this.ended || this.callerTurnsHandled !== turnsBeforeGrace) {
        log.info("caller kept talking during the goodbye grace period — call continues", {
          conversationId,
        });
        return;
      }
      await this.onCallEnd(params, "agent_hangup_after_farewell");
      try {
        await this.callTransfer.hangUp(params.callSid);
      } catch (error) {
        // Best-effort by the port's own contract. The caller is still
        // connected and the conversation is already closed out, so the
        // worst case is the pre-existing behaviour: they hang up
        // themselves a moment later.
        log.warn("hang-up request failed — leaving the line to the caller", {
          conversationId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      // Grace just finished speaking her real response and isn't being
      // handed off — this IS the "now waiting on the caller" checkpoint.
      // Deliberately NOT armed in the transfer branch above: mid-transfer
      // isn't a moment to proactively check in on.
      this.armSilenceCheckIn(sink);
    }
  }

  /**
   * Gate in front of `isFarewell` for the one thing that helper cannot
   * see: WHERE in the call the goodbye landed. A farewell as the very
   * first thing a caller says is not a caller signing off, it is either a
   * misrecognition on a bad line or a wrong number — and the platform
   * prompt's own wrong-number rule says to give them one brief, useful
   * introduction rather than dropping the call. So the earliest this can
   * fire is the second caller turn.
   */
  private shouldHangUpOn(transcript: string, spokenResponse: string): boolean {
    if (this.callerTurnsHandled < 2 || !isFarewell(transcript)) {
      return false;
    }
    // FOUND IN QA, not in production, and it would have been ugly live:
    // the caller said "that's all I needed, thanks" and Grace answered
    // "You got it — I'll get someone out to take a look at that. What's
    // your name?" Hanging up on that drops the line on someone who has
    // just been asked a question, which is worse than the stale line this
    // feature exists to fix. The prompt is what should stop Grace asking
    // at all (v35's sign-off rule); this is the guarantee that a miss
    // there can never produce a cut-off question.
    if (/\?\s*$/.test(spokenResponse.trim())) {
      return false;
    }
    return true;
  }

  /**
   * FOUND LIVE: the previous design called handleBargeIn directly from
   * this event — Deepgram's raw VAD onset, fired the instant audio
   * energy crosses a threshold, with zero guarantee real speech follows.
   * A real call's own transcript showed the cost precisely: only 2 of 12
   * turns ever completed, the rest aborted within 0.3-1.6s of starting,
   * most before Grace had said more than a word or two — every breath,
   * cough, or moment of background noise was killing an in-flight
   * response exactly as effectively as a genuine interruption.
   *
   * Now: starts (or restarts, on a burst of SpeechStarted events —
   * clearing and resetting the same timer coalesces that burst into one
   * confirmation window rather than firing once per blip) a bounded wait
   * for onInterimSpeech to confirm real words are actually being
   * recognized. If confirmation never arrives within the timeout, this
   * SpeechStarted event is treated as noise and the in-flight response
   * (if any) is never touched.
   *
   * Why this is safe even when a genuine interruption is somehow missed
   * (Deepgram delivers speech_final without a preceding interim, or the
   * caller's utterance is so short the timer hasn't fired yet):
   * handleFinalTranscript's own defensive guard aborts any still-active
   * previous turn itself, at the moment the NEW finalized transcript
   * starts a turn — this was added specifically as defense-in-depth
   * against exactly this kind of gap, independent of whatever the
   * barge-in path did or didn't do. This timer is a responsiveness
   * optimization (interrupt AS SOON AS real speech is confirmed,
   * without waiting for full finalization), not the only thing
   * preventing a stale response from lingering.
   */
  private handleSpeechStarted(sink: MediaStreamSink): void {
    this.lastCallerActivityAt = Date.now();
    this.lastSpeechStartedAt = Date.now();
    if ((this.checkInSpeaking || Date.now() < this.checkInPlaybackUntil) && this.isAudible()) {
      // A silence check-in is disposable and the caller just started to
      // answer. Client feedback: it kept playing over them ("the long
      // silence is broken exactly when the user is trying to answer").
      // Stopped on the raw voice onset, with no wait for recognized words,
      // because there is nothing here worth protecting from a false trigger.
      this.stopAudibleAudio(sink);
    }
    // Found live on a real call: this used to reset the silence check-in
    // here too, on the reasoning that ANY detected audio proves presence.
    // A real ~2.5-minute call proved that wrong in practice — a raw VAD
    // onset fires on background noise as readily as real speech (this
    // exact call had a SpeechStarted/empty-Results event every 1-3
    // seconds, transcriptLength: 0, for a continuous 37-second stretch,
    // per Deepgram's own event log), so resetting on it meant the check-in
    // essentially never got a clean window to fire at all — the caller
    // eventually had to say "hey grace i'm waiting for a reply" because it
    // never checked in. `handleInterimSpeech` (real recognized text, not
    // just VAD energy) is the correct, much rarer signal for "the caller
    // is genuinely making sound" — kept there, removed here. A bare blip
    // with no content doesn't extend the window, but it doesn't need to:
    // nothing here disarms it either, so the check-in still fires at its
    // originally-scheduled time regardless — no permanent-silencing risk.
    if (this.pendingBargeInTimer) {
      clearTimeout(this.pendingBargeInTimer);
    }
    this.pendingBargeInTimer = setTimeout(() => {
      this.pendingBargeInTimer = null;
    }, bargeInConfirmationTimeoutMs());
  }

  /**
   * Confirms a pending SpeechStarted as real speech, per handleSpeechStarted's
   * own comment — fires the actual barge-in now instead of waiting out the
   * rest of the confirmation window. A no-op if nothing is currently
   * pending (no SpeechStarted preceded this, or it already timed out).
   *
   * BACKCHANNEL GATE: if this transcript is nothing but a listener
   * acknowledgment ("yeah," "uh-huh," "okay" — isPureBackchannel) AND
   * there's actually something to protect (Grace is speaking, or a turn
   * is in flight), this deliberately does NOT clear/consume the pending
   * confirmation timer or fire barge-in — it just leaves the SAME
   * confirmation window running. Two ways that resolves: the caller said
   * only the backchannel and nothing else, so the window times out on its
   * own (handleSpeechStarted's own setTimeout) and nothing was ever
   * interrupted — correct, since nothing worth interrupting for was said;
   * or the caller keeps talking past the backchannel within the SAME
   * confirmation window (Deepgram delivers a later interim result for the
   * same utterance, growing transcript, no new SpeechStarted needed) and
   * THIS method runs again with the fuller text, which no longer reads as
   * pure backchannel, and fires normally. Uses the one existing barge-in
   * mechanism as-is — this is a classification step in front of it, not a
   * second interruption system.
   */
  private handleInterimSpeech(
    params: CallSessionParams,
    sink: MediaStreamSink,
    transcript: string,
  ): void {
    // DISARM, never arm. This used to call armSilenceCheckIn, which
    // started the countdown the moment the caller began speaking — so the
    // timer then ran through Grace's own thinking AND her spoken reply.
    // On a real call that put "Take your time, I'm still here" a second or
    // two after she finished talking, over and over, which is the opposite
    // of what a silence check-in is for. The caller talking means there is
    // nothing to check in about; the timer is armed again only where it
    // belongs — after Grace has finished speaking and is genuinely waiting
    // (see armSilenceCheckIn's call sites at the end of a turn).
    this.lastCallerActivityAt = Date.now();
    this.disarmSilenceCheckIn();
    this.rearmIfNoTurnFollows(sink);
    if (transcript.trim().length > 0) {
      this.extendHoldWhileSpeaking();
    }
    if (!this.pendingBargeInTimer) {
      // 2026-10-27, Prateek's test calls (four of them, all at the start of
      // the call): a turn started at a pause, he went on talking, and his new
      // words were recognized before the reply had begun, but with no fresh
      // voice onset in front of them nothing confirmed them, and the reply
      // played over him. Recognized words that are not a backchannel, while a
      // reply is on its way and not yet audible, are the caller still talking.
      // Words recognized after a transcript was handed over are always new
      // words, so this cannot be the utterance being answered.
      if (this.activeTurnAbort && !this.isAudible() && !isPureBackchannel(transcript)) {
        this.logger.info("caller kept talking before the reply started — not answering yet", {
          conversationId: this.conversationId,
        });
        this.handleBargeIn(params, sink);
      }
      return;
    }
    if (this.greetingAudible() && !interruptsGreeting(transcript)) {
      // Leaves the confirmation window running, like a backchannel: if the
      // caller keeps talking, a fuller interim result interrupts after all.
      this.logger.info("short speech during the greeting, letting it finish", {
        conversationId: this.conversationId,
      });
      return;
    }
    if (isPureBackchannel(transcript) && (this.isAudible() || this.activeTurnAbort)) {
      this.logger.info("backchannel detected mid-speech — not treating it as a barge-in", {
        conversationId: this.conversationId,
      });
      return;
    }
    clearTimeout(this.pendingBargeInTimer);
    this.pendingBargeInTimer = null;
    this.handleBargeIn(params, sink);
  }

  /**
   * 2026-10-26, Prateek's live call: the turn started at a pause, he went on
   * talking 0.07s later, and the barge-in was only confirmed by recognized
   * words 0.9s after that, by which time Grace had begun "Ah, sounds like
   * your drain is clogged. Can I get" over him. While a sound heard since
   * this turn started is still waiting to be confirmed as speech, the reply's
   * first words wait too, for at most FIRST_WORDS_HOLD_MAX_MS: confirmed
   * speech aborts the turn and nothing is said over the caller; a sound that
   * was not speech costs at most that long.
   */
  private async holdWhileSoundUnconfirmed(): Promise<void> {
    const until = Date.now() + FIRST_WORDS_HOLD_MAX_MS;
    while (
      this.pendingBargeInTimer &&
      !this.bargedInDuringCurrentTurn &&
      !this.ended &&
      Date.now() < until
    ) {
      await sleep(50);
    }
  }

  /**
   * 2026-10-26, Prateek's live call: "will i get a confirmation for us to
   * take" started a turn, a blip of sound was confirmed as him speaking again
   * and aborted it (mechanism 1), and the blip never became a transcript.
   * Nothing answered him for sixteen seconds, until he said "hello". When no
   * finalized transcript follows a turn cut short this way, and the caller
   * has gone quiet, the cut-short turn is answered after all.
   */
  private replayIfNothingFollows(
    params: CallSessionParams,
    sink: MediaStreamSink,
    result: { transcript: string; confidence: number },
    finalsAtStart: number,
    deferrals = 0,
  ): void {
    if (this.replayedUtterance === result) {
      return;
    }
    setTimeout(() => {
      if (
        this.ended ||
        this.finalTranscriptCount > finalsAtStart ||
        this.activeTurnAbort ||
        this.pendingFragment ||
        this.isAudible()
      ) {
        return;
      }
      if (
        Date.now() - this.lastCallerActivityAt < CUT_SHORT_TURN_REPLAY_MS / 2 &&
        deferrals < MAX_CUT_SHORT_REPLAY_DEFERRALS
      ) {
        this.replayIfNothingFollows(params, sink, result, finalsAtStart, deferrals + 1);
        return;
      }
      this.logger.info("a turn cut short by a barge-in had nothing after it — answering it now", {
        conversationId: this.conversationId,
      });
      this.replayedUtterance = result;
      this.handleFinalTranscript(params, sink, result).catch((error: unknown) => {
        this.logger.error("replaying a cut-short turn failed", {
          conversationId: this.conversationId,
          reason: error instanceof Error ? error.message : String(error),
        });
      });
    }, CUT_SHORT_TURN_REPLAY_MS);
  }

  /**
   * The check-in was just disarmed because words were heard. If they never
   * become a turn (Deepgram finished the utterance with nothing usable), it
   * is armed again, or nothing would ever speak: 2026-10-24, Yash's test call
   * sat in silence for twenty seconds while he talked, until he hung up.
   */
  private rearmIfNoTurnFollows(sink: MediaStreamSink): void {
    if (this.unansweredSpeechTimer) {
      clearTimeout(this.unansweredSpeechTimer);
    }
    const finalsSoFar = this.finalTranscriptCount;
    this.unansweredSpeechTimer = setTimeout(() => {
      this.unansweredSpeechTimer = null;
      const turnSince = this.finalTranscriptCount > finalsSoFar;
      if (
        this.ended ||
        turnSince ||
        this.activeTurnAbort ||
        this.pendingFragment ||
        this.isAudible() ||
        this.silenceCheckInTimer
      ) {
        return;
      }
      // 2026-10-27, Prateek's test call: after the address read-back he said
      // a short word, Deepgram took it back (an empty final), and Grace said
      // nothing for twenty seconds until "Take your time. I'm still here."
      // Something was said and not understood, so she says so now, once per
      // stretch without a turn so noise on the line cannot repeat it.
      const callerActive = Date.now() - this.lastCallerActivityAt < CALLER_ACTIVE_GRACE_MS;
      if (callerActive || this.didNotCatchAtFinalCount === this.finalTranscriptCount) {
        this.logger.info("words were heard but no turn followed — silence check-in armed again", {
          conversationId: this.conversationId,
        });
        this.armSilenceCheckIn(sink);
        return;
      }
      this.logger.info(
        "words were heard but no turn followed — asking the caller to say it again",
        {
          conversationId: this.conversationId,
        },
      );
      this.didNotCatchAtFinalCount = this.finalTranscriptCount;
      this.checkInSpeaking = true;
      this.speak(DID_NOT_CATCH_PHRASE, sink)
        .catch((error: unknown) => {
          this.logger.warn("did-not-catch TTS failed", {
            conversationId: this.conversationId,
            reason: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.checkInSpeaking = false;
          this.checkInPlaybackUntil = Date.now() + this.millisUntilPlaybackEnds();
          this.armSilenceCheckIn(sink);
        });
    }, UNANSWERED_SPEECH_REARM_MS);
  }

  /**
   * Arms a bounded wait for the caller to make ANY sound after Grace has
   * just finished speaking (see `DEFAULT_SILENCE_CHECK_IN_TIMEOUT_MS`'s own
   * comment). Called explicitly at each real "Grace just stopped
   * talking, now waiting on the caller" checkpoint — never baked into
   * `speak()` itself, so capacity-wait/apology utterances (which aren't
   * genuinely "waiting for the caller's next turn") don't arm it, and
   * `speakSilenceCheckIn`'s own check-in utterance doesn't re-arm it
   * either, by simply never calling this method.
   */
  private armSilenceCheckIn(sink: MediaStreamSink): void {
    this.disarmSilenceCheckIn();
    // A REAL Grace utterance starts a fresh silence episode, so the
    // repeat budget resets here and only here — `rearmSilenceCheckIn`
    // below deliberately does not touch it, or the repeats would never
    // reach their cap.
    this.silenceCheckInCount = 0;
    this.silenceCheckInDeferrals = 0;
    this.scheduleSilenceCheckIn(sink);
  }

  /** Speaks the check-in unless the caller was audibly active a moment ago (see `CALLER_ACTIVE_GRACE_MS`), in which case it re-checks after that grace window, up to `MAX_SILENCE_CHECK_IN_DEFERRALS` times. */
  private fireOrDeferSilenceCheckIn(sink: MediaStreamSink): void {
    if (this.ended) {
      return;
    }
    const graceMs = Math.min(CALLER_ACTIVE_GRACE_MS, silenceCheckInTimeoutMs());
    const callerActive =
      this.pendingFragment !== null || Date.now() - this.lastCallerActivityAt < graceMs;
    if (callerActive && this.silenceCheckInDeferrals < MAX_SILENCE_CHECK_IN_DEFERRALS) {
      this.silenceCheckInDeferrals += 1;
      this.logger.info("silence check-in deferred: caller was active a moment ago", {
        conversationId: this.conversationId,
        deferral: this.silenceCheckInDeferrals,
      });
      this.silenceCheckInTimer = setTimeout(() => {
        this.silenceCheckInTimer = null;
        this.fireOrDeferSilenceCheckIn(sink);
      }, graceMs);
      return;
    }
    this.silenceCheckInDeferrals = 0;
    this.speakSilenceCheckIn(sink);
  }

  /** Schedules the next check-in WITHOUT resetting the repeat budget — see `armSilenceCheckIn`. */
  private scheduleSilenceCheckIn(sink: MediaStreamSink): void {
    this.silenceCheckInTimer = setTimeout(() => {
      this.silenceCheckInTimer = null;
      this.fireOrDeferSilenceCheckIn(sink);
      // Counted from when the caller STOPS HEARING Grace, not from when her
      // audio finished sending. With fast TTS those differ by seconds, and
      // counting from send-end cut the caller's time to answer by exactly
      // that much before "are you still there?" spoke over them.
    }, this.currentSilenceTimeoutMs() + this.millisUntilPlaybackEnds());
  }

  /** The wait before the next check-in: longer for the first one after the caller asked Grace to hold. */
  private currentSilenceTimeoutMs(): number {
    const base = silenceCheckInTimeoutMs();
    return this.callerAskedToHold && this.silenceCheckInCount === 0
      ? Math.max(base, HOLD_REQUEST_SILENCE_TIMEOUT_MS)
      : base;
  }

  /** Cancels any pending silence check-in without speaking one — real caller activity, a new turn starting, or the call ending all mean there's nothing to check in about. */
  private disarmSilenceCheckIn(): void {
    if (this.silenceCheckInTimer) {
      clearTimeout(this.silenceCheckInTimer);
      this.silenceCheckInTimer = null;
    }
  }

  /**
   * Fires AT MOST ONCE per silence episode — deliberately does not call
   * `armSilenceCheckIn` again afterward, unlike a normal turn response,
   * so a caller who stays silent even after this never hears it a
   * second time; the call simply keeps waiting (the caller speaking,
   * hanging up, or the call reaching its own natural end are all still
   * live outcomes, just not another reminder). Re-arms normally the next
   * time Grace speaks for a REAL reason. Defensively no-ops if the call
   * already ended, TTS is already playing, or a turn is actually in
   * flight — belt-and-suspenders against a race this class's own
   * disarm-on-activity wiring should already prevent.
   */
  private speakSilenceCheckIn(sink: MediaStreamSink): void {
    if (this.ended || this.isAudible() || this.activeTurnAbort) {
      return;
    }
    this.silenceCheckInCount += 1;
    const phrase =
      this.silenceCheckInCount === 1
        ? SILENCE_CHECK_IN_PHRASE
        : this.requestSaved
          ? SILENCE_WRAP_UP_PHRASE
          : SILENCE_TROUBLE_HEARING_PHRASE;
    this.logger.info("silence check-in: no caller activity detected for the full timeout", {
      audioFramesReceived: this.audioFramesReceived,
      conversationId: this.conversationId,
      timeoutMs: silenceCheckInTimeoutMs(),
      checkInNumber: this.silenceCheckInCount,
    });
    this.checkInSpeaking = true;
    this.speak(phrase, sink)
      .catch((error: unknown) => {
        this.logger.warn("silence check-in TTS failed", {
          conversationId: this.conversationId,
          reason: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.checkInSpeaking = false;
        this.checkInPlaybackUntil = Date.now() + this.millisUntilPlaybackEnds();
        // Re-arm (without resetting the budget) so a caller Grace
        // genuinely can't hear isn't left in permanent silence after one
        // reassurance — bounded by MAX_SILENCE_CHECK_INS so a caller who
        // actually walked away isn't talked at forever.
        if (this.ended || this.silenceCheckInCount >= MAX_SILENCE_CHECK_INS) {
          return;
        }
        this.scheduleSilenceCheckIn(sink);
      });
  }

  /**
   * docs/28 §B.3 — barge-in. Two mechanisms, MUTUALLY EXCLUSIVE, chosen
   * based on what's actually happening right now: if a turn's HTTP call
   * is still in flight, abort it directly (mechanism 1); only when it's
   * NOT (i.e. the turn already fully finished and TTS is now just
   * playing its already-known-complete response) does the
   * lighter-weight /interrupt endpoint (mechanism 2) apply. Either way,
   * Twilio's own audio buffer is cleared so queued-but-unplayed audio
   * stops immediately — the HTTP-level abort/interrupt alone does not
   * silence audio Twilio already received.
   *
   * Before streaming, these two conditions were NEVER simultaneously
   * true by construction: `activeTurnAbort` was always cleared before
   * `speak()` (and thus `ttsPlaying`) ever started, so checking both
   * unconditionally never actually observed both at once. Streaming
   * broke that: TTS can now be playing chunk 1 WHILE the HTTP
   * connection is still open waiting for chunk 2, meaning both are
   * genuinely true together. Firing mechanism 2 in that window would be
   * wrong — voice-orchestrator hasn't durably saved this turn's
   * messages yet (`saveTurnResult` only runs once, after the WHOLE
   * tool-call loop finishes, see HandleTurnUseCase's own comment), so
   * `/interrupt`'s "the full response was already durably saved before
   * playback started" assumption (see InterruptConversationUseCase) is
   * false mid-stream. The explicit `return` below after mechanism 1
   * keeps the two paths exclusive instead of relying on timing.
   */
  private handleBargeIn(params: CallSessionParams, sink: MediaStreamSink): void {
    this.bargedInDuringCurrentTurn = true;

    if (this.activeTurnAbort) {
      // A real observability gap found while chasing a live silent-call
      // report: neither mechanism here logged anything on its own, so a
      // real barge-in was previously indistinguishable, from logs alone,
      // from something else silently killing an in-flight turn.
      this.logger.info("barge-in: aborting in-flight turn (mechanism 1)", {
        conversationId: this.conversationId,
      });
      this.midThoughtAborts += 1;
      this.activeTurnAbort.abort();
      this.activeTurnAbort = null;
      if (this.ttsAbort) {
        this.ttsAbort.abort();
        this.ttsAbort = null;
      }
      if (this.isAudible()) {
        this.stopAudibleAudio(sink);
      }
      return;
    }

    if (this.ttsAbort) {
      this.ttsAbort.abort();
      this.ttsAbort = null;
    }
    if (this.isAudible()) {
      this.logger.info(
        "barge-in: TTS was playing between turns, calling /interrupt (mechanism 2)",
        {
          conversationId: this.conversationId,
        },
      );
      if (Date.now() - this.replyAudioStartedAt < EARLY_TALK_OVER_MS) {
        this.talkedOverReplyStarts += 1;
        this.logger.info(
          "caller talked over the start of a reply — waiting longer before replying",
          {
            conversationId: this.conversationId,
            times: this.talkedOverReplyStarts,
          },
        );
      }
      this.stopAudibleAudio(sink);
      if (this.conversationId) {
        this.orchestrator
          .interrupt(this.conversationId, { tenantId: params.tenantId })
          .catch((error: unknown) => {
            this.logger.warn("interrupt call failed (non-fatal, best-effort)", {
              conversationId: this.conversationId,
              reason: error instanceof Error ? error.message : String(error),
            });
          });
      }
    }
  }

  /**
   * docs/28 §L — call-end sequence. Best-effort: a core-api/orchestrator
   * outage at hangup time must never block this runtime's own cleanup
   * (§L step 3).
   *
   * Idempotency guard, deliberately the very first statement — a real,
   * previously-shipped bug found live: MediaStreamGateway can (and, per its
   * own comment, EXPECTS to) call this twice for the same call — Twilio's
   * documented `stop` event and the socket's `close` event both trigger it,
   * and a raw network drop can fire `close` without a `stop` ever arriving
   * first. The gateway's own comment claims "onCallEnd's `this.ended` guard
   * ... makes that safe," but no such guard actually existed here — `ended`
   * was only ever read by the turn-handling path (`onAudioFrame`/its own
   * turn loop), never checked by this method itself, so both callers ran
   * the full body, including a SECOND real HTTP call to
   * `orchestrator.endConversation()` for the same conversation. That
   * duplicate call is a real trigger for the exact race
   * EndConversationUseCase/RedisConversationRepository (voice-orchestrator,
   * now CAS-protected via `Conversation.version` — see that repository's
   * own comment) and EndCallUseCase (core-api, CAS-protected via
   * `fromStatus`/`toStatus`) were each independently made safe against —
   * this guard fixes it at the source instead of relying ONLY on those
   * downstream backstops, which still matter as defense-in-depth against
   * every OTHER path that can produce two concurrent end-of-call signals
   * for the same conversation (a Voice Runtime process crash-and-retry, a
   * duplicate Twilio status callback, ...), not just this specific one.
   */
  async onCallEnd(params: CallSessionParams, endReason: string): Promise<void> {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.activeTurnAbort?.abort();
    this.ttsAbort?.abort();
    if (this.pendingBargeInTimer) {
      clearTimeout(this.pendingBargeInTimer);
      this.pendingBargeInTimer = null;
    }
    if (this.unansweredSpeechTimer) {
      clearTimeout(this.unansweredSpeechTimer);
      this.unansweredSpeechTimer = null;
    }
    if (this.fragmentCoalesceTimer) {
      clearTimeout(this.fragmentCoalesceTimer);
      this.fragmentCoalesceTimer = null;
    }
    this.fragmentHold = null;
    this.pendingFragment = null;
    this.disarmSilenceCheckIn();
    await this.sttSession?.close().catch(() => undefined);

    if (!this.conversationId) {
      return;
    }
    try {
      await this.orchestrator.endConversation(this.conversationId, {
        tenantId: params.tenantId,
        endReason,
      });
      // Another real observability gap found while reconstructing a live
      // call's full timeline: this method previously logged NOTHING on its
      // success path — only the best-effort-failure branch below ever
      // wrote a line — so a call that ended cleanly and a call whose
      // runtime silently got stuck mid-conversation were indistinguishable
      // from logs alone; the only signal either way was the log simply
      // stopping. This closes that gap the same way SpeechStarted/
      // handleBargeIn's own gaps were closed earlier in this
      // investigation.
      this.logger.info("call ended", { conversationId: this.conversationId, endReason });
    } catch (error) {
      this.logger.warn("end-conversation call failed (best-effort, not retried)", {
        conversationId: this.conversationId,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Falls back to HUMAN_FALLBACK_NUMBER (the kill switch's own destination,
   * env.schema.ts) when EMERGENCY_TRANSFER_NUMBER specifically isn't set —
   * env.schema.ts's own `validate()` now fails BOOT if neither is
   * configured while AI_RECEPTIONIST_ENABLED is true, so the log-and-no-op
   * branch below is defense-in-depth against that invariant somehow not
   * holding (this method reads raw `process.env`, not the validated `Env`
   * object, so it can't see that check's own guarantee directly), never
   * the expected path in a correctly configured deployment. A dedicated
   * emergency number is still the right operational choice (it can route
   * to on-call dispatch rather than whatever general line
   * HUMAN_FALLBACK_NUMBER points at), but "some real human destination" is
   * strictly better than "silently keep talking to the caller as if
   * nothing happened" — which is what shipped here before this fix, found
   * live: EMERGENCY_TRANSFER_NUMBER was unset in this repo's own local
   * .env with no schema validation to catch it.
   *
   * `resolvedOnCallDestination`: the real, currently-on-call phone number
   * core-api resolved server-side (docs/07 §5.3's on-call rotation —
   * ResolveOnCallUseCase, fully built and tested but never actually wired
   * into a live call transfer before this fix, found while tracing the
   * complete "does a real human get contacted" path end to end). Preferred
   * over the static env-var chain when present: it reflects who is
   * ACTUALLY on call right now, not a single fixed number every emergency
   * rings regardless of time of day or rotation. `null` (no rotation
   * configured, no active shift, resolution itself failed) falls through
   * to the exact same static chain this method already had — this fix
   * only adds a better destination when one is available, it never
   * removes the existing guaranteed fallback.
   */
  /**
   * Returns whether the transfer actually succeeded — see this method's
   * own call site (`handleFinalTranscript`) for why that matters. FOUND
   * LIVE via a full-stack audit (no real report; verified the real
   * Twilio call-modification REST call is correctly authenticated/
   * formed against the live API, then traced what happens if it — or
   * Twilio itself — fails for any reason): both failure paths here
   * (`destination` unconfigured, `transferCall` throwing) used to just
   * log and return, with NOTHING telling the caller anything went
   * wrong. Combined with `handleFinalTranscript` deliberately NOT
   * arming the silence check-in for a transfer in progress (correct
   * when the transfer succeeds — the caller is about to be talking to
   * someone else, mid-transfer isn't a moment to check in on), a FAILED
   * transfer left a caller in the middle of a real emergency (the
   * docs' own example: a gas leak) in total, indefinite silence — no
   * fallback message, no safety-net check-in, nothing. This is the same
   * "never abandon the caller in dead air on a degraded/failed
   * operation" principle already enforced elsewhere in this codebase
   * (FallbackAiProvider's own silent-dead-air fix, voice-orchestrator's
   * ProviderCompletionError), just missing on the single most
   * safety-critical path in the whole system.
   */
  /**
   * Shared by both transfer paths — escalateEmergency's `forward_call` and
   * the non-emergency `transferToHuman` — since the actual Twilio call
   * modification, the static-number fallback chain, and the honest
   * failure contract (never claim a transfer that didn't happen) are
   * identical for both. `source` only changes what gets logged, so a real
   * incident can still be traced to which tool actually triggered it.
   */
  private async executeTransfer(
    params: CallSessionParams,
    log: StructuredLogger,
    resolvedOnCallDestination: string | null,
    source: "emergency" | "human_transfer",
  ): Promise<boolean> {
    const destination =
      resolvedOnCallDestination ||
      process.env["EMERGENCY_TRANSFER_NUMBER"] ||
      process.env["HUMAN_FALLBACK_NUMBER"];
    if (!destination) {
      log.error(
        `${source} signaled a transfer but neither EMERGENCY_TRANSFER_NUMBER nor HUMAN_FALLBACK_NUMBER is configured — cannot execute transfer`,
        { conversationId: this.conversationId, source },
      );
      return false;
    }
    try {
      await this.callTransfer.transferCall(params.callSid, destination);
      return true;
    } catch (error) {
      log.error(`${source} call transfer failed`, {
        conversationId: this.conversationId,
        source,
        reason: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * The single choke point EVERY spoken utterance in this class passes
   * through (turn responses, greeting, silence check-in, apology,
   * capacity brochure segment, transfer confirmation) — which is
   * deliberately where emotional-delivery.ts's `parseDelivery` runs: one
   * place guarantees every `[bracket]` cue (recognized or not,
   * well-formed or not) is resolved into ElevenLabs voice_settings and
   * stripped from the text before ANYTHING reaches TextToSpeechProvider,
   * rather than trusting every caller of `speak()` to remember to sanitize
   * its own text first (see emotional-delivery.ts's own comment for why
   * this matters and what it defends against).
   *
   * A `[pause]` cue splits `text` into multiple segments, each its own
   * `synthesize()` call, with an explicit silence buffer sent directly to
   * the sink between them — deterministic, not a hope that the TTS
   * vendor renders a pause of any particular length. `ttsPlaying` stays
   * true across that gap (not just during actual audio) so a barge-in
   * landing mid-pause is still handled correctly by the existing
   * mechanism 2 path.
   */
  private recordSentAudio(sink: MediaStreamSink, chunk: Buffer): void {
    sink.sendAudio(chunk);
    // The first audio of a reply: how long the caller waited, in two parts.
    // `heldMs` is this side holding the words in case more were coming (see
    // fragmentStrength); `toFirstAudioMs` is the turn itself, AI and voice.
    // Deepgram's own end-of-speech wait comes before both and is fixed by
    // ENDPOINTING_MS. 2026-10-23: added after a "5 full seconds" report,
    // so the next one can be read straight off the logs.
    if (this.turnLatency) {
      const { committedAt, heldMs, log } = this.turnLatency;
      this.turnLatency = null;
      this.replyAudioStartedAt = Date.now();
      const toFirstAudioMs = Date.now() - committedAt;
      log.info("turn latency", { heldMs, toFirstAudioMs, totalMs: heldMs + toFirstAudioMs });
    }
    this.playbackEndsAt =
      Math.max(Date.now(), this.playbackEndsAt) + chunk.length / MULAW_BYTES_PER_MS;
  }

  /** The caller can still hear the opening line (being sent, or still playing). */
  private greetingAudible(): boolean {
    return this.isAudible() && (this.greetingPlaying || Date.now() < this.greetingPlaybackEndsAt);
  }

  /** True while the caller can still HEAR Grace, not merely while audio is still being sent. */
  private isAudible(): boolean {
    return this.ttsPlaying || this.millisUntilPlaybackEnds() > 0;
  }

  /**
   * Remaining audible playback, rounded DOWN to zero below
   * AUDIBLE_TAIL_TOLERANCE_MS. A few milliseconds of tail is inaudible and
   * within Twilio's own network jitter, so treating it as "still talking"
   * would only fire needless clears and /interrupt calls and delay
   * post-speech actions for nothing.
   */
  private millisUntilPlaybackEnds(): number {
    const remaining = this.playbackEndsAt - Date.now();
    return remaining > AUDIBLE_TAIL_TOLERANCE_MS ? remaining : 0;
  }

  /** Twilio has discarded everything queued, so nothing is audible any more. */
  private stopAudibleAudio(sink: MediaStreamSink): void {
    sink.clearQueuedAudio();
    this.ttsPlaying = false;
    this.playbackEndsAt = 0;
    this.greetingPlaybackEndsAt = 0;
  }

  /**
   * `silentOk`: the caller's last words were a mid-sentence fragment or a bare
   * "mm-hm", so a reply with nothing to say is the RIGHT reply and the
   * fallback below must not fire. Client feedback: every time a caller paused
   * mid-sentence the model answered with a bare "[pause]", this method
   * replaced it with "I'm here." / "Go ahead." / "I'm listening.", and Grace
   * talked over callers who were still speaking.
   */
  private async speak(text: string, sink: MediaStreamSink, silentOk = false): Promise<void> {
    if (!this.greetingPlaying) {
      // Anything said after the greeting ends the greeting's protection.
      this.greetingPlaybackEndsAt = 0;
    }
    this.lastSpokenText = text;
    const { voiceSettings, segments: parsedSegments } = parseDelivery(text);
    // C1, found live on a real call, source-confirmed: a turn's ENTIRE
    // LLM output was the literal 7-character string "[pause]" — no words
    // at all. parseDelivery correctly recognized there was nothing left
    // to SPEAK once the cue was stripped (segments: []) and this method
    // used to just `return` — technically correct (never sends a bare
    // cue to TTS as garbled text) but the net result was ~12 seconds of
    // total silence immediately before the caller said "i'm just pissed
    // right now." A delivery cue can shape a sentence; it can never BE
    // the sentence, at the code level as well as the prompt level
    // (prompt-layers.ts v21's own matching rule) — this codebase's own
    // established pattern for exactly this class of "prompt wording
    // alone has a reliability ceiling" problem (escalateEmergency/
    // searchCustomer's backstops, the missing-lead reminder) is a
    // deterministic code-level guard as the real backstop, not the
    // prompt alone. Applies uniformly to every caller of `speak()` —
    // empty text, whitespace-only text, and markup-only text all resolve
    // to the same `segments: []` here, and none of them should ever
    // produce total silence.
    let segments = parsedSegments;
    if (segments.length === 0 && silentOk) {
      this.logger.info("nothing to say after a fragment or backchannel — staying quiet", {
        conversationId: this.conversationId,
      });
      return;
    }
    if (segments.length === 0) {
      const fallback = this.buildSilentTurnFallback();
      this.logger.warn(
        "speak() received text with nothing left to say after stripping delivery cues — substituting a safe fallback instead of total silence",
        { conversationId: this.conversationId, rawText: text, fallbackText: fallback.text },
      );
      segments = [fallback];
    }
    const abortController = new AbortController();
    this.ttsAbort = abortController;
    this.ttsPlaying = true;
    // Temporary timing visibility (same diagnostic pass as the turn
    // round-trip log above) — this had zero timing anywhere before,
    // splitting a real "feels slow" report into "was it the turn's HTTP
    // round-trip or was it TTS?" was previously impossible from logs.
    // Aggregated across every segment in this call (not logged per
    // segment) — same one-log-per-speak()-call contract as before
    // [pause] existed.
    const startedAt = Date.now();
    let firstChunkAt: number | null = null;
    let chunkCount = 0;
    // One level for the whole utterance: see loudness-leveler.ts.
    const leveler = new LoudnessLeveler();
    try {
      for (const segment of segments) {
        if (abortController.signal.aborted) {
          break;
        }
        if (segment.pauseBeforeMs > 0) {
          this.recordSentAudio(sink, silenceBuffer(segment.pauseBeforeMs));
        }
        for await (const chunk of this.tts.synthesize(
          segment.text,
          abortController.signal,
          voiceSettings,
        )) {
          if (abortController.signal.aborted) {
            break;
          }
          if (firstChunkAt === null) {
            firstChunkAt = Date.now();
          }
          chunkCount += 1;
          this.recordSentAudio(sink, leveler.process(chunk));
        }
      }
    } catch (error) {
      this.logger.warn("TTS synthesis failed mid-utterance", {
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.ttsPlaying = false;
      if (this.ttsAbort === abortController) {
        this.ttsAbort = null;
      }
      this.logger.info("TTS synthesis finished", {
        timeToFirstChunkMs: firstChunkAt === null ? null : firstChunkAt - startedAt,
        totalMs: Date.now() - startedAt,
        chunkCount,
        segmentCount: segments.length,
        aborted: abortController.signal.aborted,
      });
    }
  }

  /**
   * The deterministic, code-level half of C1's fix (the prompt-level half
   * is prompt-layers.ts v21's own new rule) — see `speak()`'s own comment
   * for the real-call evidence. Deliberately a small, FIXED, neutral
   * rotation, not randomized and not an attempt at real "context
   * awareness": this only fires when upstream text generation has
   * already failed to produce real words, so there is no reliable
   * context signal left to reason from at this point — the honest, safe
   * thing to do is sound like an ordinary person briefly present on the
   * line, nothing more elaborate. Round-robin (not random) keeps this
   * testable/deterministic, matching this codebase's own stated
   * preference elsewhere; every entry is short, calm, and not emotional
   * on its own, since a cue-only response is by definition not a context
   * this fallback can safely read as warranting one.
   */
  private buildSilentTurnFallback(): DeliverySegment {
    // Only reached when the caller said a COMPLETE sentence and the model
    // produced no words, so the honest line is that it was not caught. The old
    // rotation ("I'm here.", "Go ahead.") told a caller who had just finished
    // speaking to start again, and was what callers heard over their own
    // pauses.
    const fallbackPhrases = ["Sorry, could you say that again?", "Sorry, I missed that."];
    const text = fallbackPhrases[this.silentTurnFallbackIndex % fallbackPhrases.length]!;
    this.silentTurnFallbackIndex += 1;
    return { text, pauseBeforeMs: 0 };
  }

  private async speakApologyAndClose(sink: MediaStreamSink): Promise<void> {
    // A prior turn's silence check-in could still be armed (e.g. an STT
    // session error arriving after a normal turn already armed it) — no
    // point leaving it pending once the call is ending regardless.
    this.disarmSilenceCheckIn();
    try {
      await this.speak(
        "We're sorry, we're unable to take your call right now. Please try again shortly.",
        sink,
      );
      const apologyWait = this.millisUntilPlaybackEnds();
      if (apologyWait > 0) {
        await sleep(apologyWait);
      }
    } finally {
      this.ended = true;
      sink.close();
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Joins a held fragment to the piece that continued it.
 *
 * A space between them is right for words and wrong for digits. 2026-10-22
 * tester call: "4512 Maple Street" was endpointed after its first digit, so
 * the two halves were "four" and "512 Maple Street" — and gluing those with
 * a space hands the model "4 512 Maple Street", which reads as a stray digit
 * next to a different house number. Deepgram writes a spoken digit run as
 * digits, so a pending piece that ENDS in a digit continuing into a piece
 * that STARTS with one is the same number either way, and joining it closes
 * the split the coalesce window exists to close. Anything else keeps the
 * space.
 */
export function joinFragments(pending: string, next: string): string {
  const left = pending.trimEnd();
  const right = next.trimStart();
  if (/\d$/.test(left) && /^\d/.test(right)) {
    return `${left}${right}`;
  }
  return `${left} ${right}`.trim();
}
