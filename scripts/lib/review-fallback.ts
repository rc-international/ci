/**
 * Provider fallback for the CI code review.
 *
 * WHY: on 2026-12-02 DeepInfra answered `402 You need positive balance to do
 * inference` for BOTH review models, so every PR got "Automated review skipped --
 * API unavailable" and needed a manual `approved`. A second DeepInfra model does
 * not help: it shares the account balance. A billing or auth failure therefore
 * skips the rest of the DeepInfra models and goes to a second provider (Anthropic).
 *
 * This file holds the pieces that need no review state: failure classification,
 * the alert line, the Anthropic request, and the config read. ci-review.ts wires
 * them into callReviewModel.
 */

/** Default Anthropic review model. Override with CI_REVIEW_ANTHROPIC_MODEL. */
export const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5'

/** Effort levels the Messages API accepts in output_config.effort. */
export const ANTHROPIC_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type AnthropicEffort = (typeof ANTHROPIC_EFFORTS)[number]
export const ANTHROPIC_DEFAULT_EFFORT: AnthropicEffort = 'medium'

/** Streaming keeps the connection alive; the review JSON is far below this. */
export const ANTHROPIC_MAX_TOKENS = 32_000

export type ApiFailureKind = 'billing' | 'overload' | 'other'

/**
 * Billing/auth failure: retrying the same account cannot succeed, so neither a
 * retry nor the second DeepInfra model is useful. Matches the message text that
 * streamChatCompletion builds (`stream API returned 402: ...`), not a bare
 * number: "truncated after 402 chars" must not count.
 * 429 is NOT billing unless the text says quota (OpenAI-style insufficient_quota).
 */
const BILLING_PATTERN =
  /returned (?:401|402)\b|payment required|positive balance|insufficient[_ ](?:balance|credits?|funds|quota)|out of credit|quota|billing/i
const OVERLOAD_PATTERN = /\b(?:429|503)\b|engine_overloaded/

export function isBillingFailure(errMessage: string): boolean {
  return BILLING_PATTERN.test(errMessage)
}

export function classifyApiFailure(errMessage: string): ApiFailureKind {
  // Billing first: a 429 whose body says insufficient_quota is a billing stop, not an overload.
  if (isBillingFailure(errMessage)) return 'billing'
  if (OVERLOAD_PATTERN.test(errMessage)) return 'overload'
  return 'other'
}

/**
 * GitHub Actions annotation for an out-of-credit provider. Static text only: API
 * error bodies never enter a workflow command, so a hostile body cannot inject
 * one. No org alert channel (Discord/wilco-notify webhook) is reachable from
 * GitHub runners, so this annotation is the in-CI signal; paging is done by a
 * host-side balance check.
 */
export function billingAnnotation(provider: string): string {
  return `::error title=${provider} out of credit::${provider} 402: out of credit. The review bot cannot call ${provider}; top up the balance. See the code-review log for the provider fallback result.`
}

export interface AnthropicConfig {
  apiKey: string | undefined
  model: string
  effort: AnthropicEffort
}

export function readAnthropicConfig(env: Record<string, string | undefined>): AnthropicConfig {
  const effort = env.CI_REVIEW_ANTHROPIC_EFFORT
  return {
    apiKey: env.CI_REVIEW_ANTHROPIC_API_KEY?.trim() || undefined,
    model: env.CI_REVIEW_ANTHROPIC_MODEL?.trim() || ANTHROPIC_DEFAULT_MODEL,
    effort: (ANTHROPIC_EFFORTS as readonly string[]).includes(effort ?? '')
      ? (effort as AnthropicEffort)
      : ANTHROPIC_DEFAULT_EFFORT,
  }
}

/** Provider-qualified label recorded in the review body and logs. */
export function anthropicLabel(model: string): string {
  return `anthropic/${model}`
}

/** True for a label made by anthropicLabel: the review was served by the second provider. */
export function isAnthropicLabel(label: string | undefined): boolean {
  return Boolean(label?.startsWith('anthropic/'))
}

/** Minimal shape of the SDK client this file uses; lets tests inject a fake. */
export interface AnthropicClientLike {
  messages: {
    stream(params: Record<string, unknown>): {
      finalMessage(): Promise<{
        stop_reason?: string | null
        content: Array<{ type: string; text?: string }>
      }>
    }
  }
}

export type AnthropicClientFactory = (opts: {
  apiKey: string
  timeoutMs: number
}) => Promise<AnthropicClientLike>

/**
 * The SDK is imported on first use: a run that never needs the fallback never
 * loads it, and an install problem surfaces as a fallback failure (skip notice),
 * not as a crash of the primary path.
 */
const defaultClientFactory: AnthropicClientFactory = async ({ apiKey, timeoutMs }) => {
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  return new Anthropic({ apiKey, timeout: timeoutMs }) as unknown as AnthropicClientLike
}

/**
 * Request body for the review. Opus 5.5 cannot disable thinking and rejects
 * temperature / top_p with a 400, so neither is sent: depth is set with
 * output_config.effort. The JSON shape is requested in the prompt and parsed by
 * the same parser as the DeepInfra path.
 */
export function buildAnthropicRequest(opts: {
  model: string
  prompt: string
  effort: AnthropicEffort
}): Record<string, unknown> {
  return {
    model: opts.model,
    max_tokens: ANTHROPIC_MAX_TOKENS,
    output_config: { effort: opts.effort },
    messages: [{ role: 'user', content: opts.prompt }],
  }
}

/** One streamed Anthropic review call. Returns the assembled text; throws on failure. */
export async function callAnthropicReview(opts: {
  apiKey: string
  model: string
  effort: AnthropicEffort
  prompt: string
  timeoutMs: number
  clientFactory?: AnthropicClientFactory
}): Promise<string> {
  const factory = opts.clientFactory ?? defaultClientFactory
  const client = await factory({ apiKey: opts.apiKey, timeoutMs: opts.timeoutMs })
  const message = await client.messages
    .stream(buildAnthropicRequest({ model: opts.model, prompt: opts.prompt, effort: opts.effort }))
    .finalMessage()
  // Cut-off JSON would fail later with a vague parse error; name the cause.
  if (message.stop_reason === 'max_tokens') {
    throw new Error(
      `anthropic truncated: stop_reason=max_tokens (max_tokens=${ANTHROPIC_MAX_TOKENS})`
    )
  }
  if (message.stop_reason === 'refusal') {
    throw new Error('anthropic refused the review request: stop_reason=refusal')
  }
  const text = message.content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
  if (!text.trim()) throw new Error('anthropic returned no text content')
  return text
}
