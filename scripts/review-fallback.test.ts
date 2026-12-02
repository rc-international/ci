/**
 * CI review provider fallback. On 2026-12-02 DeepInfra answered 402 "You need
 * positive balance to do inference" for both review models; every PR then got
 * "Automated review skipped -- API unavailable" (run 46806589232). A billing/auth
 * failure now skips the rest of DeepInfra and calls Anthropic. 5xx/429 keep the
 * existing retry policy. No Anthropic key keeps the skip behaviour.
 *
 * Each test names the source mutation that makes it fail.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import {
  ANTHROPIC_DEFAULT_MODEL,
  type AnthropicClientFactory,
  type AnthropicConfig,
  billingAnnotation,
  buildAnthropicRequest,
  callAnthropicReview,
  classifyApiFailure,
  readAnthropicConfig,
} from './lib/review-fallback'

process.env.__CI_REVIEW_TEST = '1'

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

  // Mutation: replace `returned (?:401|402)` with `\b(?:401|402)\b` -> the chars-count message flips to billing.
  test('a bare 402 inside other text is not a billing error', () => {
    expect(classifyApiFailure('stream truncated: finish_reason=length after 402 chars')).toBe(
      'other'
    )
  })
})

describe('retryDelayMs and billing', () => {
  // Mutation: remove the billing branch in retryDelayMs -> a 402 gets the 2s retry (2000) and this fails.
  test('a billing failure is never retried on the same model', async () => {
    const { retryDelayMs } = await import('./ci-review')
    expect(retryDelayMs(1, BILLING_402)).toBeNull()
    expect(retryDelayMs(1, BILLING_402, true)).toBeNull()
  })

  // Mutation: make the billing branch return null for overload too -> this fails.
  test('overload keeps the existing backoff', async () => {
    const { retryDelayMs } = await import('./ci-review')
    expect(retryDelayMs(1, OVERLOAD_429)).toBe(15_000)
    expect(retryDelayMs(1, 'stream API returned 500: x')).toBe(2_000)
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

describe('readAnthropicConfig', () => {
  // Mutation: change ANTHROPIC_DEFAULT_MODEL -> fails.
  test('defaults to claude-opus-5-5, medium effort, no key', () => {
    const cfg = readAnthropicConfig({})
    expect(cfg).toEqual({ apiKey: undefined, model: 'claude-opus-5-5', effort: 'medium' })
    expect(ANTHROPIC_DEFAULT_MODEL).toBe('claude-opus-5-5')
  })

  // Mutation: ignore CI_REVIEW_ANTHROPIC_MODEL -> fails. A blank key must read as absent.
  test('reads overrides; a blank key is absent; a bad effort falls back', () => {
    expect(
      readAnthropicConfig({
        CI_REVIEW_ANTHROPIC_API_KEY: 'sk-ant-x',
        CI_REVIEW_ANTHROPIC_MODEL: 'claude-sonnet-5-5',
        CI_REVIEW_ANTHROPIC_EFFORT: 'low',
      })
    ).toEqual({ apiKey: 'sk-ant-x', model: 'claude-sonnet-5-5', effort: 'low' })
    expect(readAnthropicConfig({ CI_REVIEW_ANTHROPIC_API_KEY: '  ' }).apiKey).toBeUndefined()
    expect(readAnthropicConfig({ CI_REVIEW_ANTHROPIC_EFFORT: 'turbo' }).effort).toBe('medium')
  })
})

describe('Anthropic request', () => {
  // Mutation: add temperature (or top_p) to buildAnthropicRequest -> 400 on Opus 5.5; this fails.
  test('sends effort in output_config and no sampling params', () => {
    const req = buildAnthropicRequest({ model: 'claude-opus-5-5', prompt: 'P', effort: 'low' })
    expect(req.model).toBe('claude-opus-5-5')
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

// ── callReviewModel wiring ──────────────────────────────────────────────────

describe('callReviewModel provider fallback', () => {
  const realFetch = globalThis.fetch
  const realLog = console.log
  const realWarn = console.warn
  const realError = console.error
  let logged: string[] = []

  afterEach(() => {
    globalThis.fetch = realFetch
    console.log = realLog
    console.warn = realWarn
    console.error = realError
  })

  async function captureConsole() {
    const { resetBillingAnnotationForTest } = await import('./ci-review')
    resetBillingAnnotationForTest()
    logged = []
    const sink = (...a: unknown[]) => {
      logged.push(a.map(String).join(' '))
    }
    console.log = sink
    console.warn = sink
    console.error = sink
  }

  const noSleep = async () => undefined
  const enc = new TextEncoder()
  const okStream = {
    ok: true,
    status: 200,
    body: {
      async *[Symbol.asyncIterator]() {
        yield enc.encode('data: {"choices":[{"delta":{"content":"{\\"findings\\":[]}"}}]}\n')
        yield enc.encode('data: [DONE]\n')
      },
    },
    text: async () => '',
  }

  function deepInfraReturns(status: number, body: string) {
    const urls: string[] = []
    globalThis.fetch = (async (url: unknown) => {
      urls.push(String(url))
      return { ok: false, status, body: null, text: async () => body }
    }) as unknown as typeof globalThis.fetch
    return urls
  }

  function anthropicStub(reply: string) {
    const prompts: string[] = []
    const cfg: AnthropicConfig & { clientFactory: AnthropicClientFactory } = {
      apiKey: 'sk-ant-test',
      model: 'claude-opus-5-5',
      effort: 'medium',
      clientFactory: async () => ({
        messages: {
          stream: (params) => {
            prompts.push(String((params.messages as Array<{ content: string }>)[0].content))
            return {
              finalMessage: async () => ({
                stop_reason: 'end_turn',
                content: [{ type: 'text', text: reply }],
              }),
            }
          },
        },
      }),
    }
    return { cfg, prompts }
  }

  const FINDING = {
    file: 'a.ts',
    severity: 'high',
    category: 'bug',
    description: 'd',
    suggested_fix: 'f',
    line_range: '1-2',
  }

  // Mutation: remove the `result.billing` break in callReviewModel -> DeepInfra is called twice (second model); fails.
  // Mutation: remove the Anthropic call -> apiError stays true; fails.
  test('402 from DeepInfra: one DeepInfra call, then Anthropic serves the review', async () => {
    await captureConsole()
    const urls = deepInfraReturns(402, '{"error":{"message":"You need positive balance"}}')
    const { cfg, prompts } = anthropicStub(JSON.stringify({ findings: [FINDING] }))
    const { callReviewModel } = await import('./ci-review')
    const result = await callReviewModel('di-key', 'some diff', '', '', {
      sleep: noSleep,
      anthropic: cfg,
    })
    expect(urls).toHaveLength(1)
    expect(result.apiError).toBe(false)
    expect(result.model).toBe('anthropic/claude-opus-5-5')
    expect(result.findings).toHaveLength(1)
    // The fallback sees the same review prompt + diff.
    expect(prompts[0]).toContain('You are a senior code reviewer')
    expect(prompts[0]).toContain('some diff')
    // The annotation is emitted exactly once for the run.
    expect(
      logged.filter((l) => l.startsWith('::error ') && l.includes('402: out of credit'))
    ).toHaveLength(1)
  })

  // Mutation: widen the Anthropic trigger to every apiError -> this fails (Anthropic is called on a 500).
  test('a 500 keeps the existing retry and never calls Anthropic', async () => {
    await captureConsole()
    const urls = deepInfraReturns(500, 'boom')
    const { cfg, prompts } = anthropicStub('{"findings":[]}')
    const { callReviewModel } = await import('./ci-review')
    const result = await callReviewModel('di-key', 'some diff', '', '', {
      sleep: noSleep,
      anthropic: cfg,
    })
    expect(result.apiError).toBe(true)
    expect(prompts).toHaveLength(0)
    // primary: 1 try + 1 retry, fallback model: 1 try + 1 retry
    expect(urls).toHaveLength(4)
    expect(logged.some((l) => l.startsWith('::error '))).toBe(false)
  })

  // Mutation: call Anthropic with an undefined key instead of guarding -> the stub is hit; this fails.
  test('402 with no Anthropic key keeps the skip behaviour and says why', async () => {
    await captureConsole()
    deepInfraReturns(402, '{"error":{"message":"You need positive balance"}}')
    const { prompts } = anthropicStub('{"findings":[]}')
    const { callReviewModel } = await import('./ci-review')
    const result = await callReviewModel('di-key', 'some diff', '', '', {
      sleep: noSleep,
      anthropic: { apiKey: undefined, model: 'claude-opus-5-5', effort: 'medium' },
    })
    expect(result.apiError).toBe(true)
    expect(prompts).toHaveLength(0)
    expect(
      logged.some((l) => l.includes('CI_REVIEW_ANTHROPIC_API_KEY') && l.includes('not set'))
    ).toBe(true)
  })

  // Mutation: return `{findings: [], apiError: false}` from the catch around the Anthropic call -> fails.
  test('both providers failing is still an apiError (skip notice path)', async () => {
    await captureConsole()
    deepInfraReturns(402, 'x')
    const cfg: AnthropicConfig & { clientFactory: AnthropicClientFactory } = {
      apiKey: 'sk-ant-test',
      model: 'claude-opus-5-5',
      effort: 'medium',
      clientFactory: async () => {
        throw new Error('anthropic 529 overloaded')
      },
    }
    const { callReviewModel } = await import('./ci-review')
    const result = await callReviewModel('di-key', 'some diff', '', '', {
      sleep: noSleep,
      anthropic: cfg,
    })
    expect(result.apiError).toBe(true)
  })

  // Mutation: unparseable fallback text accepted as zero findings -> fails (would approve silently).
  test('non-JSON from Anthropic is an apiError, not a clean review', async () => {
    await captureConsole()
    deepInfraReturns(402, 'x')
    const { cfg } = anthropicStub('Looks fine to me!')
    const { callReviewModel } = await import('./ci-review')
    const result = await callReviewModel('di-key', 'some diff', '', '', {
      sleep: noSleep,
      anthropic: cfg,
    })
    expect(result.apiError).toBe(true)
  })

  // Mutation: stop treating a successful primary as final (always run Anthropic) -> prompts non-empty; fails.
  test('a healthy DeepInfra never touches Anthropic', async () => {
    await captureConsole()
    globalThis.fetch = (async () => okStream) as unknown as typeof globalThis.fetch
    const { cfg, prompts } = anthropicStub('{"findings":[]}')
    const { callReviewModel } = await import('./ci-review')
    const result = await callReviewModel('di-key', 'some diff', '', '', {
      sleep: noSleep,
      anthropic: cfg,
    })
    expect(result.apiError).toBe(false)
    expect(result.model).toBe('zai-org/GLM-5.2')
    expect(prompts).toHaveLength(0)
  })
})

describe('composeReview with the Anthropic provider', () => {
  // Mutation: compare servedModel against a provider-less name -> Anthropic would be
  // treated as primary, post APPROVE and write a cache marker; this fails.
  test('is advisory (COMMENT), labelled with the provider, and carries no cache marker', async () => {
    const { composeReview } = await import('./ci-review')
    const out = composeReview({
      deterministic: [],
      model: [],
      servedModel: 'anthropic/claude-opus-5-5',
      cacheMarker: '<!-- marker -->',
      wasTruncated: false,
      fileCount: 1,
    })
    expect(out.event).toBe('COMMENT')
    expect(out.body).toContain('anthropic/claude-opus-5-5')
    expect(out.body).not.toContain('<!-- marker -->')
  })
})
