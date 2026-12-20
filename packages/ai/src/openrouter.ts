import { z } from 'zod';
import { AiError, SNIPPET_CHARS, type AiErrorClass, type AiResult, type AiRunner } from './runner';

/** The providers that speak OpenAI's chat completions API, each with its label and address. */
const PROVIDERS = {
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  tokenharbor: { label: 'Token Harbor', baseUrl: 'https://tokenharbor.ai/v1' },
} as const;

export interface OpenRouterOptions {
  /** Which chat completions provider this is; default openrouter. */
  name?: keyof typeof PROVIDERS;
  /** Secret: from env only. */
  apiKey: string;
  model: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 90_000;

const responseSchema = z.object({
  model: z.string().optional(),
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
      cost: z.number().optional(),
    })
    .optional(),
});

const classOf = (status: number): AiErrorClass => {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'cap';
  if (status === 429) return 'rate_limit';
  return status >= 500 ? 'provider' : 'request';
};

/** A chat completions API (OpenRouter or Token Harbor) over plain HTTP. */
export function createOpenRouterRunner({
  name = 'openrouter',
  apiKey,
  model,
  baseUrl = PROVIDERS[name].baseUrl,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetch: doFetch = fetch,
}: OpenRouterOptions): AiRunner {
  const { label } = PROVIDERS[name];
  return {
    name,
    model,
    async complete(prompt, callModel = model): Promise<AiResult> {
      let res: Response;
      try {
        res = await doFetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          // Temperature 0: the same posting gets the same answer on a repeated run.
          body: JSON.stringify({
            model: callModel,
            messages: [{ role: 'user', content: prompt }],
            temperature: 0,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const timedOut = err instanceof Error && err.name === 'TimeoutError';
        throw new AiError(
          timedOut ? 'timeout' : 'network',
          timedOut ? 'request timed out' : 'request failed',
        );
      }
      if (!res.ok)
        throw new AiError(classOf(res.status), `${label} answered HTTP ${String(res.status)}`);
      let parsed: z.infer<typeof responseSchema>;
      let raw = '';
      try {
        raw = await res.text();
        parsed = responseSchema.parse(JSON.parse(raw));
      } catch {
        throw new AiError(
          'bad_output',
          `${label} answer has an unexpected shape`,
          raw.slice(0, SNIPPET_CHARS),
        );
      }
      const text = parsed.choices[0]?.message.content;
      if (text === undefined || text === null || text === '') {
        throw new AiError('bad_output', `${label} answer has no text`);
      }
      return {
        text,
        model: parsed.model ?? callModel,
        inputTokens: parsed.usage?.prompt_tokens ?? null,
        outputTokens: parsed.usage?.completion_tokens ?? null,
        costUsd: parsed.usage?.cost ?? null,
      };
    },
  };
}
