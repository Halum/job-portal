export const AI_ERROR_CLASSES = [
  'auth',
  'cap',
  'rate_limit',
  'provider',
  'request',
  'network',
  'timeout',
  'bad_output',
  'spawn',
  'exit',
  'not_logged_in',
] as const;
export type AiErrorClass = (typeof AI_ERROR_CLASSES)[number];

/** Characters of an unusable answer kept for the log (job_facts and ai_merge only). */
export const SNIPPET_CHARS = 200;

/** One attempt of an AI call that failed: which runner, and how. */
export interface FailedAttempt {
  runner: string;
  errorClass: AiErrorClass;
}

/** A failed AI call. The message never holds the prompt or a key, so it is safe to store and show. */
export class AiError extends Error {
  override name = 'AiError';
  constructor(
    readonly errorClass: AiErrorClass,
    message: string,
    /** Start of an unusable answer, raised by the runner itself; logged only for features whose answers hold public job data. */
    readonly snippet?: string,
    /** Set by Ai.run: every failed attempt of the call in order, the primary first, this error's last. */
    readonly attempts: readonly FailedAttempt[] = [],
  ) {
    super(message);
  }
}

/** Every feature that makes AI calls, as named in the call log. */
export const AI_FEATURES = ['fit_score', 'job_facts', 'ai_merge', 'mail_classify'] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

/** A model per feature; a feature not listed uses the runner's model. */
export type FeatureModels = Partial<Record<AiFeature, string>>;

/** Effort levels `claude -p --effort` accepts. */
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

/**
 * Failures that say the runner itself is down or refusing (key, cap, login, network, binary), so every
 * further call would fail too. The others (an answer that is not usable, a request the provider rejects)
 * belong to one posting and say nothing about the next.
 */
export const isRunnerWide = (errorClass: AiErrorClass): boolean =>
  errorClass !== 'bad_output' && errorClass !== 'request';

export interface AiResult {
  text: string;
  /** The model that answered, as the runner reports it (OpenRouter may route elsewhere). */
  model: string;
  /** null when the runner does not report it. */
  inputTokens: number | null;
  outputTokens: number | null;
  /** US dollars; null when the runner does not report a cost (0 is a real cost). */
  costUsd: number | null;
}

/** The one interface behind every AI call: a prompt in, text out, or an AiError. */
export interface AiRunner {
  /** Which implementation this is, for the call log. */
  readonly name: 'openrouter' | 'tokenharbor' | 'claude';
  /** The configured model, for the log of a call that failed before an answer named one. */
  readonly model: string;
  /** `model` replaces the configured model for this call (the claude runner ignores it). */
  complete: (prompt: string, model?: string) => Promise<AiResult>;
}
