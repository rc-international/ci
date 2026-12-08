/**
 * Behaviour tests for the auto-merge gate in
 * .github/workflows/dependabot-approve.yml.
 *
 * WHY: this reusable workflow runs in every org repo with the org app key and
 * arms `gh pr merge --auto` on Dependabot PRs. Owner rule: every merge goes
 * through tests. The tests prove it arms ONLY for a Dependabot-only, patch/minor
 * PR in a repo that opted in with test checks its base branch really requires,
 * that every unconfirmable input refuses (fails closed, loudly), and that the
 * disarm step proves auto-merge is off. The steps' real `run:` scripts are read
 * from the workflow file (not a copy) and run with a stub `gh` that serves JSON
 * fixtures through the real `--jq` filter; nothing is sent to GitHub.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WORKFLOW = join(import.meta.dir, "../workflows/dependabot-approve.yml");

function stepScript(name: string): string {
	const wf = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as {
		jobs: Record<string, { steps: { name: string; run?: string }[] }>;
	};
	const step = wf.jobs.approve.steps.find((s) => s.name === name);
	if (!step?.run) throw new Error(`no run: step named ${name}`);
	return step.run;
}

// Stub gh: logs each call, serves fixtures by endpoint, applies --jq with real jq.
const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$OUT/calls"
if [ "$1" = pr ]; then
  case "$*" in
    *--disable-auto*) [ -n "$FX_DISABLE_STICKS" ] || echo null > "$OUT/armed"; exit 0 ;;
    *--auto*) echo '{}' > "$OUT/armed"; exit 0 ;;
    *autoMergeRequest*) a=$(cat "$OUT/armed" 2>/dev/null || echo null)
      printf '{"autoMergeRequest":%s}' "$a" | jq -r '.autoMergeRequest != null'; exit 0 ;;
  esac
fi
ep=""; q="."; while [ $# -gt 0 ]; do
  case "$1" in --jq) q="$2"; shift ;; -X|--input) shift ;; api|--paginate|--silent) ;; -*) ;; *) [ -z "$ep" ] && ep="$1" ;; esac; shift
done
case "$ep" in
  */commits) body="$FX_COMMITS" ;;
  */reviews/*/dismissals) echo "$ep" >> "$OUT/dismissed"; exit 0 ;;
  */reviews) [ -n "$FX_REVIEWS_ERR" ] && { echo "gh: Server Error (HTTP 500)" >&2; exit 1; }; body="$FX_REVIEWS" ;;
  */pulls/[0-9]*) body='{"commits": '"$FX_PR_COMMITS"'}' ;;
  */contents/.github/dependabot-automerge-checks?ref=main) ;&
  */contents/.github/dependabot-automerge-checks*)
    case "$ep" in *"?ref=main") ;; *) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;; esac
    if [ -n "$FX_OPTIN_ERR" ]; then echo "gh: $FX_OPTIN_ERR" >&2; exit 1; fi
    body=$(jq -n --arg c "$(printf '%s' "$FX_OPTIN" | base64 -w0)" '{content: $c}') ;;
  */rules/branches/*) body="$FX_RULES" ;;
  */branches/*) body="$FX_BRANCH" ;;
  repos/*/*) body="$FX_REPO" ;;
  *) echo "stub gh: unexpected endpoint $ep" >&2; exit 2 ;;
esac
printf '%s' "$body" | jq -r "$q"
`;

const DEPENDABOT_COMMIT = {
	sha: "a".repeat(40),
	author: { login: "dependabot[bot]" },
	committer: { login: "web-flow" },
	commit: { verification: { verified: true, reason: "valid" } },
};
// carticles main on 2026-11-30: classic protection, non-strict, these contexts.
const BRANCH = {
	protected: true,
	protection: {
		required_status_checks: {
			contexts: [
				"review / code-review",
				"dependabot-approve / approve",
				"Build Check",
				"Unit & Integration Tests",
			],
		},
	},
};
const REPO_SETTINGS = {
	allow_auto_merge: true,
	allow_rebase_merge: true,
	allow_merge_commit: true,
};

type Fx = {
	commits?: unknown[];
	optin?: string;
	optinErr?: string;
	branch?: unknown;
	rules?: unknown[];
	repo?: unknown;
	updateType?: string;
	authorsOk?: string;
	armed?: boolean;
	disableSticks?: boolean;
	reviews?: unknown[];
	prCommits?: number;
	reviewsErr?: boolean;
};

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dependabot-approve-"));
	writeFileSync(join(dir, "gh"), FAKE_GH);
	chmodSync(join(dir, "gh"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(step: string, fx: Fx = {}) {
	if (fx.armed) writeFileSync(join(dir, "armed"), "{}");
	const out = join(dir, "github_output");
	writeFileSync(out, "");
	const p = Bun.spawn(["bash", "-c", stepScript(step)], {
		env: {
			...process.env,
			PATH: `${dir}:${process.env.PATH}`,
			OUT: dir,
			GITHUB_OUTPUT: out,
			GH_TOKEN: "x",
			REPO: "rc-international/carticles",
			PR_NUMBER: "227",
			HEAD_SHA: "a".repeat(40),
			BASE: "main",
			AUTHORS_OK: fx.authorsOk ?? "true",
			UPDATE_TYPE: fx.updateType ?? "version-update:semver-minor",
			DEPS: "vite",
			FX_COMMITS: JSON.stringify(fx.commits ?? [DEPENDABOT_COMMIT]),
			FX_OPTIN:
				fx.optin ??
				"Build Check\n# the vitest job\nUnit & Integration Tests  \n",
			FX_OPTIN_ERR: fx.optinErr ?? "",
			FX_BRANCH: JSON.stringify(fx.branch ?? BRANCH),
			FX_RULES: JSON.stringify(fx.rules ?? []),
			FX_REPO: JSON.stringify(fx.repo ?? REPO_SETTINGS),
			FX_DISABLE_STICKS: fx.disableSticks ? "1" : "",
			FX_REVIEWS: JSON.stringify(fx.reviews ?? []),
			FX_REVIEWS_ERR: fx.reviewsErr ? "1" : "",
			FX_PR_COMMITS: String(fx.prCommits ?? 1),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const code = await p.exited;
	const outputs = Object.fromEntries(
		readFileSync(out, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
	);
	const calls = existsSync(join(dir, "calls"))
		? readFileSync(join(dir, "calls"), "utf8")
		: "";
	const dismissed = existsSync(join(dir, "dismissed"))
		? readFileSync(join(dir, "dismissed"), "utf8")
		: "";
	return {
		code,
		outputs,
		calls,
		dismissed,
		stderr: await new Response(p.stderr).text(),
	};
}

describe("Decide auto-merge", () => {
	// Mutation: invert any gate -> this or a refusal test below fails.
	test("arms rebase merge for a Dependabot minor bump whose listed test checks are required", async () => {
		const r = await run("Decide auto-merge");
		expect(r).toMatchObject({
			code: 0,
			outputs: { arm: "true", method: "--rebase" },
		});
	});

	// Regression: comm under the locale sort reported this name as missing.
	test("matches check names with spaces and & exactly", async () => {
		const r = await run("Decide auto-merge", {
			optin: "Unit & Integration Tests\n",
		});
		expect(r.outputs.arm).toBe("true");
	});

	test("a major bump is left for a human", async () => {
		const r = await run("Decide auto-merge", {
			updateType: "version-update:semver-major",
		});
		expect(r).toMatchObject({ code: 0, outputs: { arm: "false" } });
	});

	test("unknown update type is left for a human", async () => {
		expect(
			(await run("Decide auto-merge", { updateType: "" })).outputs.arm,
		).toBe("false");
	});

	test("a PR with foreign commits is never armed", async () => {
		expect(
			(await run("Decide auto-merge", { authorsOk: "false" })).outputs.arm,
		).toBe("false");
	});

	// WHY: no opt-in file = the repo has not confirmed its tests run on Dependabot PRs.
	test("a repo without the opt-in file is not armed, and the run stays green", async () => {
		const r = await run("Decide auto-merge", {
			optinErr: "Not Found (HTTP 404)",
		});
		expect(r).toMatchObject({ code: 0, outputs: { arm: "false" } });
	});

	test('an unreadable opt-in file fails the run instead of reading as "not opted in"', async () => {
		const r = await run("Decide auto-merge", {
			optinErr: "Server Error (HTTP 500)",
		});
		expect(r.code).not.toBe(0);
		expect(r.outputs.arm).toBeUndefined();
	});

	// WHY: "every merge goes through tests"; a listed test that is not required can be skipped.
	test("a listed test check that the base branch does not require blocks the arm", async () => {
		const r = await run("Decide auto-merge", { optin: "Build Check\nE2E\n" });
		expect(r).toMatchObject({ code: 0, outputs: { arm: "false" } });
	});

	// WHY: without it, a push onto an armed PR can merge before this job re-checks and disarms.
	test("is not armed unless dependabot-approve / approve itself is a required check", async () => {
		const branch = {
			protected: true,
			protection: {
				required_status_checks: {
					contexts: ["Build Check", "Unit & Integration Tests"],
				},
			},
		};
		const r = await run("Decide auto-merge", { branch });
		expect(r).toMatchObject({ code: 0, outputs: { arm: "false" } });
	});

	test("listing a review check (which skips Dependabot PRs) fails the run", async () => {
		const r = await run("Decide auto-merge", {
			optin: "Build Check\nCodeRabbit\n",
		});
		expect(r.code).not.toBe(0);
		expect(r.outputs.arm).toBeUndefined();
	});

	test("an opt-in file with only comments is not an opt-in", async () => {
		expect(
			(await run("Decide auto-merge", { optin: "# nothing yet\n" })).outputs
				.arm,
		).toBe("false");
	});

	// WHY: an under-read of required checks may only block an arm, never allow one.
	test("hidden or absent classic status checks do not arm and do not fail the run", async () => {
		const r = await run("Decide auto-merge", { branch: { protected: true } });
		expect(r).toMatchObject({ code: 0, outputs: { arm: "false" } });
	});

	test("checks required by a ruleset count", async () => {
		const r = await run("Decide auto-merge", {
			branch: { protected: false },
			rules: [
				{
					type: "required_status_checks",
					parameters: {
						required_status_checks: [
							{ context: "dependabot-approve / approve" },
							{ context: "Build Check" },
							{ context: "Unit & Integration Tests" },
						],
					},
				},
			],
		});
		expect(r.outputs.arm).toBe("true");
	});

	test("Allow auto-merge off leaves the PR for a human", async () => {
		const r = await run("Decide auto-merge", {
			repo: { ...REPO_SETTINGS, allow_auto_merge: false },
		});
		expect(r).toMatchObject({ code: 0, outputs: { arm: "false" } });
	});

	test("an unreadable allow_auto_merge fails the run", async () => {
		const r = await run("Decide auto-merge", {
			repo: { allow_rebase_merge: true },
		});
		expect(r.code).not.toBe(0);
	});

	test("uses a merge commit where rebase merging is disabled", async () => {
		const r = await run("Decide auto-merge", {
			repo: { ...REPO_SETTINGS, allow_rebase_merge: false },
		});
		expect(r.outputs).toMatchObject({ arm: "true", method: "--merge" });
	});
});

describe("Verify every commit is Dependabot's", () => {
	test("accepts Dependabot commits signed by GitHub (web-flow)", async () => {
		expect((await run("Verify every commit is Dependabot's")).outputs.ok).toBe(
			"true",
		);
	});

	// WHY: a write-access user can set --author=dependabot and sign with their own key.
	test("rejects a Dependabot-authored commit committed and signed by someone else", async () => {
		const forged = { ...DEPENDABOT_COMMIT, committer: { login: "mallory" } };
		const r = await run("Verify every commit is Dependabot's", {
			commits: [DEPENDABOT_COMMIT, forged],
		});
		expect(r.outputs.ok).toBe("false");
	});

	test("rejects a commit whose signature is not valid", async () => {
		const unsigned = {
			...DEPENDABOT_COMMIT,
			commit: { verification: { verified: false, reason: "unsigned" } },
		};
		expect(
			(
				await run("Verify every commit is Dependabot's", {
					commits: [unsigned],
				})
			).outputs.ok,
		).toBe("false");
	});
});

describe("Verify every commit is Dependabot's: extra shapes", () => {
	// WHY: GitHub signs web-UI, GraphQL and "Update branch" commits as web-flow with a
	// valid signature, but the author is the acting human. Live forgery shape D.
	test("rejects a web-flow-signed commit authored by a human", async () => {
		const human = { ...DEPENDABOT_COMMIT, author: { login: "rc-int" } };
		const r = await run("Verify every commit is Dependabot's", {
			commits: [human],
		});
		expect(r.outputs.ok).toBe("false");
	});

	// WHY: an approval of the earlier pure-Dependabot head must not let a human merge
	// the foreign commit unreviewed.
	test("dismisses only this bot's APPROVED reviews when a foreign commit appears", async () => {
		const forged = { ...DEPENDABOT_COMMIT, committer: { login: "mallory" } };
		const r = await run("Verify every commit is Dependabot's", {
			commits: [forged],
			reviews: [
				{
					id: 11,
					user: { login: "valors-release-bot[bot]" },
					state: "APPROVED",
				},
				{
					id: 12,
					user: { login: "valors-release-bot[bot]" },
					state: "DISMISSED",
				},
				{ id: 13, user: { login: "someone" }, state: "APPROVED" },
			],
		});
		expect(r.code).toBe(0);
		expect(r.dismissed.trim().split("\n")).toEqual([
			"repos/rc-international/carticles/pulls/227/reviews/11/dismissals",
		]);
	});

	// WHY: the commits endpoint lists at most 250; an unchecked tail must not pass.
	test("rejects a PR with more commits than the API lists, even if all listed pass", async () => {
		const r = await run("Verify every commit is Dependabot's", {
			commits: Array(250).fill(DEPENDABOT_COMMIT),
		});
		expect(r.outputs.ok).toBe("false");
	});

	// WHY: the approval is pinned to HEAD_SHA; commits checked must end at that head.
	test("does not approve when the listed commits end at a different head", async () => {
		const newer = { ...DEPENDABOT_COMMIT, sha: "b".repeat(40) };
		const r = await run("Verify every commit is Dependabot's", {
			commits: [DEPENDABOT_COMMIT, newer],
		});
		expect(r.outputs.ok).toBe("false");
	});

	// WHY: an out-of-order older event must not undo a newer head's valid approval.
	test("a stale run (listed head is not the event head) dismisses nothing", async () => {
		const newer = { ...DEPENDABOT_COMMIT, sha: "b".repeat(40) };
		const r = await run("Verify every commit is Dependabot's", {
			commits: [DEPENDABOT_COMMIT, newer],
			reviews: [
				{
					id: 11,
					user: { login: "valors-release-bot[bot]" },
					state: "APPROVED",
				},
			],
		});
		expect(r).toMatchObject({
			code: 0,
			outputs: { ok: "false", stale: "true" },
		});
		expect(r.dismissed).toBe("");
	});

	// WHY: a failed review lookup must not leave old bot approvals on a foreign commit.
	test("fails the step when the review list cannot be read", async () => {
		const forged = { ...DEPENDABOT_COMMIT, committer: { login: "mallory" } };
		const r = await run("Verify every commit is Dependabot's", {
			commits: [forged],
			reviewsErr: true,
		});
		expect(r.code).not.toBe(0);
	});

	test("dismisses nothing when every commit is Dependabot's", async () => {
		const r = await run("Verify every commit is Dependabot's", {
			reviews: [
				{
					id: 11,
					user: { login: "valors-release-bot[bot]" },
					state: "APPROVED",
				},
			],
		});
		expect(r.dismissed).toBe("");
	});
});

describe("Decide auto-merge: extra guards", () => {
	test("listing review / code-review fails the run", async () => {
		const r = await run("Decide auto-merge", {
			optin: "Build Check\nreview / code-review\n",
		});
		expect(r.code).not.toBe(0);
		expect(r.outputs.arm).toBeUndefined();
	});

	// WHY: the PR must not be able to add or edit its own opt-in; the stub serves the
	// file only for ?ref=main (the base), so reading it from any other ref reads 404.
	test("reads the opt-in file from the base branch", async () => {
		const r = await run("Decide auto-merge");
		expect(r.calls).toContain("dependabot-automerge-checks?ref=main");
		expect(r.outputs.arm).toBe("true");
	});
});

// WHY: callers filter on the event only (ci#62), so the reusable job's own `if` is the
// only guard that keeps the org app key and the APPROVE off human and fork PRs.
describe("Job gate", () => {
	type Wf = { jobs: Record<string, { if?: string }> };
	const wf = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as Wf;

	test("has exactly one job, gated on the PR author being Dependabot", () => {
		expect(Object.keys(wf.jobs)).toEqual(["approve"]);
		expect(wf.jobs.approve.if).toBe(
			"github.event.pull_request.user.login == 'dependabot[bot]'",
		);
	});

	test("this repo's own caller filters on the event only", () => {
		const self = Bun.YAML.parse(
			readFileSync(
				join(import.meta.dir, "../workflows/self-code-review.yml"),
				"utf8",
			),
		) as Wf;
		expect(self.jobs["dependabot-approve"].if).toBe(
			"github.event_name == 'pull_request_target'",
		);
	});
});

describe("Disarm wiring", () => {
	// WHY: a stale run must not disarm the arm a newer head's run set.
	test("the disarm step does not run for a stale, successful run", () => {
		const wf = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as {
			jobs: Record<string, { steps: { name: string; if?: string }[] }>;
		};
		const cond =
			wf.jobs.approve.steps.find((s) => s.name === "Disarm auto-merge")?.if ??
			"";
		expect(cond).toContain("steps.authors.outputs.stale != 'true'");
	});
});

describe("Disarm auto-merge", () => {
	test("turns off an armed auto-merge and confirms it is off", async () => {
		const r = await run("Disarm auto-merge", { armed: true });
		expect(r.code).toBe(0);
		expect(r.calls).toContain("--disable-auto");
	});

	// WHY: a disarm that silently fails would let a later, unchecked head merge.
	test("fails the run when auto-merge is still armed after the disable", async () => {
		const r = await run("Disarm auto-merge", {
			armed: true,
			disableSticks: true,
		});
		expect(r.code).not.toBe(0);
	});

	test("does nothing when auto-merge is not armed", async () => {
		const r = await run("Disarm auto-merge");
		expect(r.code).toBe(0);
		expect(r.calls).not.toContain("--disable-auto");
	});
});
