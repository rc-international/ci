/**
 * CI review provider fallback. On 2026-12-02 DeepInfra answered 402 "You need
 * positive balance to do inference" for both review models; every PR then got
 * "Automated review skipped -- API unavailable" (run 46806589232). A billing/auth
 * failure now skips the rest of DeepInfra and calls Anthropic. 5xx/429 keep the
 * existing retry policy. No Anthropic key keeps the skip behaviour.
 *
 * Library-only copy: the wiring tests (callReviewModel, composeReview) live in
 * wilco tests/unit/ci-review-provider-fallback.test.ts, because ci-review.ts
 * needs the wilco dependency install. Each test names the mutation that fails it.
 */

import { describe, expect, test } from 'bun:test'
import {
  ANTHROPIC_DEFAULT_MODEL,
  type AnthropicClientFactory,
  type AnthropicConfig,
  billingAnnotation,
  buildAnthropicRequest,
  callAnthropicReview,
  classifyApiFailure,
  extractJsonObject,
  isAnthropicLabel,
  readAnthropicConfig,
} from './lib/review-fallback'

const BILLING_402 =
  'stream API returned 402: {"error":{"message":"You need positive balance to do inference. Add funds at https://deepinfra.com/dash/billing"}}'
const OVERLOAD_429 =
  'stream API returned 429: {"error":{"message":"Model busy","code":"engine_overloaded"}}'

describe('classifyApiFailure', () => {
  // Mutation: delete `returned (?:401|402)` from BILLING_PATTERN -> 402 and 401 cases fail.
  test('402 and 401 are billing, with or without body text', () => {
    expect(classifyApiFailure(BILLING_402)).toBe('billing')
    expect(classifyApiFailure('stream API returned 402: {}')).toBe('billing')
    expect(classifyApiFailure('stream API returned 401: {"error":"Invalid API key"}')).toBe(
      'billing'
    )
  })

  // Mutation: drop `quota` from BILLING_PATTERN -> the insufficient_quota 429 reads as overload.
  test('a quota message wins over a 429 status', () => {
    expect(
      classifyApiFailure('stream API returned 429: {"error":{"code":"insufficient_quota"}}')
    ).toBe('billing')
  })

  // Mutation: make isBillingFailure return true for every "returned 5xx" -> these fail.
  test('5xx and 429 overload are not billing', () => {
    expect(classifyApiFailure(OVERLOAD_429)).toBe('overload')
    expect(classifyApiFailure('stream API returned 503: upstream unavailable')).toBe('overload')
    expect(classifyApiFailure('stream API returned 500: internal error')).toBe('other')
  })

  // Mutation: put bare `billing` back into BILLING_PATTERN -> a 500 that links a billing page reads as billing; fails.
  test('a 5xx body that mentions billing or quota is not a billing failure', () => {
    expect(
      classifyApiFailure(
        'stream API returned 500: {"error":"internal; see https://deepinfra.com/dash/billing for quota info"}'
      )
    ).toBe('other')
    expect(classifyApiFailure('stream API returned 503: billing service degraded')).toBe('overload')
  })

  // Mutation: replace `returned (?:401|402)` with `\b(?:401|402)\b` -> the chars-count message flips to billing.
  test('a bare 402 inside other text is not a billing error', () => {
    expect(classifyApiFailure('stream truncated: finish_reason=length after 402 chars')).toBe(
      'other'
    )
  })
})

describe('billingAnnotation', () => {
  // Mutation: change the title/message text -> the Gordon-facing string changes and this fails.
  test('is a single ::error line that names the 402 and the provider', () => {
    const line = billingAnnotation('DeepInfra')
    expect(line.startsWith('::error ')).toBe(true)
    expect(line).toContain('DeepInfra 402: out of credit')
    expect(line.includes('\n')).toBe(false)
  })
})

describe('extractJsonObject', () => {
  // Mutation: return raw unchanged -> prose around the JSON breaks the parser; fails.
  test('trims prose and fences around the outermost braces', () => {
    expect(extractJsonObject('Here is the review:\n```json\n{"findings":[]}\n```\nDone.')).toBe(
      '{"findings":[]}'
    )
    expect(extractJsonObject('{"a":{"b":1}}')).toBe('{"a":{"b":1}}')
  })
  test('text with no object is returned unchanged so parsing fails closed', () => {
    expect(extractJsonObject('Looks fine')).toBe('Looks fine')
  })
})

describe('isAnthropicLabel', () => {
  // Mutation: change the prefix test -> fails.
  test('matches only provider-qualified labels', () => {
    expect(isAnthropicLabel('anthropic/claude-sonnet-5-5')).toBe(true)
    expect(isAnthropicLabel('deepseek-ai/DeepSeek-V4-Pro')).toBe(false)
    expect(isAnthropicLabel(undefined)).toBe(false)
  })
})

describe('readAnthropicConfig', () => {
  // Mutation: change ANTHROPIC_DEFAULT_MODEL -> fails.
  test('defaults to claude-sonnet-5-5, medium effort, no key', () => {
    const cfg = readAnthropicConfig({})
    expect(cfg).toEqual({ apiKey: undefined, model: 'claude-sonnet-5-5', effort: 'medium' })
    expect(ANTHROPIC_DEFAULT_MODEL).toBe('claude-sonnet-5-5')
  })

  // Mutation: ignore CI_REVIEW_ANTHROPIC_MODEL -> fails. A blank key must read as absent.
  test('reads overrides; a blank key is absent; a bad effort falls back', () => {
    expect(
      readAnthropicConfig({
        CI_REVIEW_ANTHROPIC_API_KEY: 'sk-ant-x',
        CI_REVIEW_ANTHROPIC_MODEL: 'claude-opus-5-5',
        CI_REVIEW_ANTHROPIC_EFFORT: 'low',
      })
    ).toEqual({ apiKey: 'sk-ant-x', model: 'claude-opus-5-5', effort: 'low' })
    expect(readAnthropicConfig({ CI_REVIEW_ANTHROPIC_API_KEY: '  ' }).apiKey).toBeUndefined()
    expect(readAnthropicConfig({ CI_REVIEW_ANTHROPIC_EFFORT: 'turbo' }).effort).toBe('medium')
  })
})

describe('Anthropic request', () => {
  // Mutation: add temperature, top_p or thinking {type:'disabled'} to buildAnthropicRequest -> 400 on Sonnet 5.5; this fails.
  test('sends effort in output_config and no sampling params', () => {
    const req = buildAnthropicRequest({ model: 'claude-sonnet-5-5', prompt: 'P', effort: 'low' })
    expect(req.model).toBe('claude-sonnet-5-5')
    expect(req.output_config).toEqual({ effort: 'low' })
    expect('temperature' in req).toBe(false)
    expect('top_p' in req).toBe(false)
    expect('thinking' in req).toBe(false)
    expect(req.messages).toEqual([{ role: 'user', content: 'P' }])
  })

  function fakeFactory(message: {
    stop_reason?: string | null
    content: Array<{ type: string; text?: string }>
  }): { factory: AnthropicClientFactory; calls: Record<string, unknown>[] } {
    const calls: Record<string, unknown>[] = []
    return {
      calls,
      factory: async () => ({
        messages: {
          stream: (params) => {
            calls.push(params)
            return { finalMessage: async () => message }
          },
        },
      }),
    }
  }

  // Mutation: call messages.create instead of messages.stream -> the fake has no `create`; this fails.
  test('streams, and returns only the text blocks (thinking blocks dropped)', async () => {
    const { factory, calls } = fakeFactory({
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking' },
        { type: 'text', text: '{"findings":' },
        { type: 'text', text: '[]}' },
      ],
    })
    const text = await callAnthropicReview({
      apiKey: 'k',
      model: 'm',
      effort: 'medium',
      prompt: 'P',
      timeoutMs: 1000,
      clientFactory: factory,
    })
    expect(text).toBe('{"findings":[]}')
    expect(calls).toHaveLength(1)
  })

  // Mutation: delete the max_tokens check -> cut-off JSON is returned and this fails.
  test('a max_tokens stop is an error, not partial JSON', async () => {
    const { factory } = fakeFactory({
      stop_reason: 'max_tokens',
      content: [{ type: 'text', text: '{"findings":[{"file"' }],
    })
    await expect(
      callAnthropicReview({
        apiKey: 'k',
        model: 'm',
        effort: 'low',
        prompt: 'P',
        timeoutMs: 1000,
        clientFactory: factory,
      })
    ).rejects.toThrow('stop_reason=max_tokens')
  })

  // Mutation: delete the early-stop check -> pause_turn text is returned as a complete review; fails.
  test('a pause_turn stop is an error, not a complete review', async () => {
    const { factory } = fakeFactory({
      stop_reason: 'pause_turn',
      content: [{ type: 'text', text: '{"findings":[]}' }],
    })
    await expect(
      callAnthropicReview({
        apiKey: 'k',
        model: 'm',
        effort: 'low',
        prompt: 'P',
        timeoutMs: 1000,
        clientFactory: factory,
      })
    ).rejects.toThrow('stopped early')
  })

  // Mutation: delete the empty-text check -> '' reaches JSON.parse; this fails with a different error.
  test('empty text is an error', async () => {
    const { factory } = fakeFactory({ stop_reason: 'end_turn', content: [{ type: 'thinking' }] })
    await expect(
      callAnthropicReview({
        apiKey: 'k',
        model: 'm',
        effort: 'low',
        prompt: 'P',
        timeoutMs: 1000,
        clientFactory: factory,
      })
    ).rejects.toThrow('no text content')
  })
})

