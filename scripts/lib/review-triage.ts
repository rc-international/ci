/**
 * Likelihood x impact triage of review findings, shared by the pre-push gate
 * (scripts/pre-push-session-review.ts) and the CI review bot (scripts/ci-review.ts).
 * Published to rc-international/ci by scripts/sync-ci.sh.
 *
 * Evidence 2026-11-12..16: the gate escalated rare-edge HIGHs for 2-5 rounds each
 * (scripts/tmp-rm 4, deploy-deleted-files.sh 5, isAmendCommit 4, delegation-guard 2).
 * CI evidence 2026-12-15 (wilco#1445): third-umpire-v2#418 got 20 HIGHs, ~16 of
 * them hardcoded-value nits with L×I 4-12.
 */

import { parseTriageScore, type ReviewFinding, triageProduct } from './review-prompt.js'

// Parse a positive-integer config value; fall back on anything invalid
// (negative, zero, NaN, Infinity, fractional).
export function posIntOr(raw: string | undefined, fallback: number): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

// Severities that block push. Narrowed back to {critical,high} on 2026-10-05
// (kev): medium is advisory — printed on every push, never blocking. Measured
// 2026-10-05 over review_findings joined to push_reviews, 14 days: with medium
// blocking, (994 high + 89 critical + 136 medium) / 1316 findings = 92.6% blocked.
// Exception: a security-category finding blocks at medium too (isBlocking).
export const BLOCKING_SEVERITIES = new Set(['critical', 'high'])

/** Blocking iff critical/high, or a security finding at medium or above. */
export function isBlocking(f: { severity: string; category: string }): boolean {
  return (
    BLOCKING_SEVERITIES.has(f.severity) || (f.category === 'security' && f.severity === 'medium')
  )
}

// Each finding carries likelihood x impact (1-10 each). A blocking finding whose
// product is below the threshold turns advisory and joins the follow-up issue.
// Critical severity and the security / data-integrity categories never demote.

const TRIAGE_DEFAULT_MIN = 12
const TRIAGE_DEFAULT_MAX_IMPACT = 8
const TRIAGE_PROTECTED_CATEGORIES = new Set(['security', 'data-integrity'])

/** PREPUSH_REVIEW_TRIAGE_MIN: default 12, "0" disables, anything invalid -> default. */
export function resolveTriageMin(raw: string | undefined): number {
  const t = (raw ?? '').trim()
  if (t === '0') return 0
  return posIntOr(t === '' ? undefined : t, TRIAGE_DEFAULT_MIN)
}

/**
 * PREPUSH_REVIEW_TRIAGE_MAX_IMPACT: default 8; a finding with impact >= this never
 * demotes, however rare. Invalid/zero/negative -> default. A value above 10 turns
 * the protection off.
 */
export function resolveTriageMaxImpact(raw: string | undefined): number {
  const t = (raw ?? '').trim()
  return posIntOr(t === '' ? undefined : t, TRIAGE_DEFAULT_MAX_IMPACT)
}

function isTriageProtected(f: ReviewFinding, maxImpact: number): boolean {
  const impact = parseTriageScore(f.impact)
  if (impact !== undefined && impact >= maxImpact) return true
  const cat = f.category
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-')
  return f.severity === 'critical' || TRIAGE_PROTECTED_CATEGORIES.has(cat)
}

/**
 * Demote blocking findings with likelihood x impact < min to needs-verification,
 * except impact >= maxImpact (rare but catastrophic stays blocking).
 * min 0 disables (no product is below 0, so no explicit branch). A missing or invalid score -> no demotion (fail toward
 * blocking). Severity-only change, so fingerprints and acks still match. Pure:
 * the cache holds RAW findings.
 */
export function applyTriage(
  findings: ReviewFinding[],
  opts: { min: number; maxImpact?: number }
): { findings: ReviewFinding[]; demoted: ReviewFinding[] } {
  const maxImpact = opts.maxImpact ?? TRIAGE_DEFAULT_MAX_IMPACT
  const demoted: ReviewFinding[] = []
  const out = findings.map((f) => {
    if (!isBlocking(f) || isTriageProtected(f, maxImpact)) return f
    const product = triageProduct(f)
    if (product === null || product >= opts.min) return f
    const d = { ...f, severity: 'needs-verification' as const }
    demoted.push(d)
    return d
  })
  return { findings: out, demoted }
}
