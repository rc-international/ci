/**
 * Behaviour tests for the `.release-sha` stamp in
 * .github/workflows/promote-agent-staging.yml.
 *
 * WHY: yelo agent checkouts are plain file copies with no `.git` (deploy-agent.sh tars the
 * source with `--exclude=.git`), so the owner-error emitters (menu, website, forecasting,
 * communications, valors-vps empty_reply) find no release and log lines without `rel=`.
 * The emitters read a one-line `.release-sha` at the checkout root. This step writes it into
 * the source tree BEFORE the primitive tars it, so the file lands in the same atomic swap as
 * the code it names. The step's real `run:` script is read from the workflow (not a copy)
 * and run against a throwaway git checkout; nothing touches a host.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WORKFLOW = join(
	import.meta.dir,
	"../workflows/promote-agent-staging.yml",
);

type Step = {
	name?: string;
	run?: string;
	env?: Record<string, string>;
};
const steps = (): Step[] =>
	(
		Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as {
			jobs: { promote: { steps: Step[] } };
		}
	).jobs.promote.steps;

const stamp = () => steps().find((s) => /release-sha/i.test(s.name ?? ""));
const promote = () =>
	steps().find((s) => s.name === "Promote agent to staging");

let work: string;
beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "release-sha-test-"));
});
afterEach(() => {
	rmSync(work, { recursive: true, force: true });
});

/** A one-commit git checkout at <work>/agent-src; returns its HEAD sha. */
function makeCheckout(): string {
	const src = join(work, "agent-src");
	mkdirSync(src, { recursive: true });
	const g = (...a: string[]) =>
		Bun.spawnSync(["git", "-C", src, ...a], {
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "t",
				GIT_AUTHOR_EMAIL: "t@example.com",
				GIT_COMMITTER_NAME: "t",
				GIT_COMMITTER_EMAIL: "t@example.com",
			},
		});
	g("init", "-q");
	writeFileSync(join(src, "agent.py"), "x = 1\n");
	g("add", ".");
	g("commit", "-q", "-m", "init");
	return g("rev-parse", "HEAD").stdout.toString().trim();
}

function run(sourcePath = ".", extraEnv: Record<string, string> = {}) {
	const script = stamp()?.run;
	if (!script) throw new Error("no 'release-sha' run: step in the workflow");
	const p = Bun.spawnSync(["bash", "-c", script], {
		cwd: work,
		env: { ...process.env, SOURCE_PATH: sourcePath, ...extraEnv },
	});
	return {
		code: p.exitCode,
		out: p.stdout.toString() + p.stderr.toString(),
	};
}

describe("stamp step wiring", () => {
	test("exists and runs after the checkout but before the promote step", () => {
		const names = steps().map((s) => s.name ?? "");
		const i = names.findIndex((n) => /release-sha/i.test(n));
		expect(i).toBeGreaterThan(-1);
		expect(i).toBeGreaterThan(
			names.indexOf("Checkout agent source at released tag"),
		);
		expect(i).toBeLessThan(names.indexOf("Promote agent to staging"));
	});

	test("stamps the directory the primitive uploads", () => {
		// deploy-agent.sh is given agent-src/${SOURCE_PATH}; the stamp must land in that tree.
		expect(promote()?.run).toContain('"agent-src/${SOURCE_PATH}"');
		expect(stamp()?.run).toContain("agent-src/${SOURCE_PATH}");
		expect(stamp()?.env?.SOURCE_PATH).toBe("${{ inputs.source_path }}");
	});
});

describe("stamp step behaviour", () => {
	test("writes the full 40-hex HEAD sha as one line at the source root", () => {
		const sha = makeCheckout();
		const r = run();
		expect(r.code).toBe(0);
		expect(readFileSync(join(work, "agent-src/.release-sha"), "utf8")).toBe(
			`${sha}\n`,
		);
		expect(sha).toMatch(/^[0-9a-f]{40}$/);
	});

	test("file is world-readable (the container user is not root) and leaves no temp file", () => {
		makeCheckout();
		expect(run().code).toBe(0);
		const mode = statSync(join(work, "agent-src/.release-sha")).mode & 0o777;
		expect(mode).toBe(0o644);
		expect(
			readdirSync(join(work, "agent-src")).filter((f) =>
				f.startsWith(".release-sha."),
			),
		).toEqual([]);
	});

	test("a nested source_path gets the file at the uploaded root", () => {
		const sha = makeCheckout();
		mkdirSync(join(work, "agent-src/pkg"));
		expect(run("pkg").code).toBe(0);
		expect(readFileSync(join(work, "agent-src/pkg/.release-sha"), "utf8")).toBe(
			`${sha}\n`,
		);
		expect(existsSync(join(work, "agent-src/.release-sha"))).toBe(false);
	});

	test("overwrites a stale .release-sha shipped in the repo", () => {
		const sha = makeCheckout();
		writeFileSync(join(work, "agent-src/.release-sha"), "deadbee\n");
		expect(run().code).toBe(0);
		expect(readFileSync(join(work, "agent-src/.release-sha"), "utf8")).toBe(
			`${sha}\n`,
		);
	});

	test("fails and writes nothing when HEAD is not a 40-hex sha", () => {
		makeCheckout();
		const bin = join(work, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "git"), "#!/usr/bin/env bash\necho abc1234\n");
		chmodSync(join(bin, "git"), 0o755);
		const r = run(".", { PATH: `${bin}:${process.env.PATH}` });
		expect(r.code).not.toBe(0);
		expect(r.out).toContain("40");
		expect(existsSync(join(work, "agent-src/.release-sha"))).toBe(false);
	});

	test("fails when the agent source is not a git checkout", () => {
		mkdirSync(join(work, "agent-src"));
		expect(run().code).not.toBe(0);
		expect(existsSync(join(work, "agent-src/.release-sha"))).toBe(false);
	});

	test("fails when source_path is not a directory", () => {
		makeCheckout();
		const r = run("missing");
		expect(r.code).not.toBe(0);
		expect(r.out).toContain("missing");
	});
});
