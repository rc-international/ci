# ci

Shared GitHub Actions for the `rc-international` org. Other repos call the reusable workflows here with `uses: rc-international/ci/.github/workflows/<name>.yml@main`.

This repo also holds the review script that `code-review.yml` runs, the org business-outcome registry that script checks PR bodies against, and an eval harness for the review model.

> **Warning:** callers pin `@main`. A merged change to a reusable workflow, to `scripts/` or to `outcomes/org.yaml` takes effect in every consuming repo on its next run. See [Changing this repo safely](#changing-this-repo-safely).

## Reusable workflows

All of these are `on: workflow_call`. Inputs and secrets below are read from the files in `.github/workflows/`.

| Workflow | What it does | Inputs (default) | Secrets |
|---|---|---|---|
| `.github/workflows/code-review.yml` | LLM review of the PR diff. Posts findings and an APPROVE or COMMENT review as `valors-release-bot`. Skips dependabot PRs. | `github_event_name`, `comment_body`, `comment_author`, `comment_author_association`, `comment_is_pr` (`'false'`), `pr_number`: all optional, for the `approved` comment fallback | `CI_REVIEW_DEEPINFRA_API_KEY`, `CODE_REVIEW_GROQ_API_KEY`, `RELEASE_APP_ID`, `RELEASE_APP_PRIVATE_KEY` (all optional; callers use `secrets: inherit`) |
| `.github/workflows/dependabot-approve.yml` | On dependabot PRs whose commits are all Dependabot's (author `dependabot[bot]`, committer `web-flow`, valid signature): posts an APPROVE review as `valors-release-bot`, pinned to the head SHA. Then arms auto-merge for semver patch/minor bumps, but only in repos that opt in. To opt in, a repo adds `.github/dependabot-automerge-checks` on the base branch: one required test-check name per line, each required by protection or a ruleset, and confirmed to run on Dependabot PRs. The repo must also require the `dependabot-approve / approve` check itself, have "Allow auto-merge" on, and have strict ("up to date") protection and merge queues off. On any other outcome, or a failed step after the app token exists, the job attempts to disarm auto-merge and reads the result back; if that cleanup fails (or the token cannot be created), the job fails, so the required check is red on that head and it cannot merge. To turn auto-merge off by hand: `gh pr merge <n> --repo <owner/repo> --disable-auto`. The caller must use `pull_request_target`, and in an opted-in repo the caller job must have no author `if:` (see the workflow header). | none | `RELEASE_APP_ID`, `RELEASE_APP_PRIVATE_KEY` (required) |
| `.github/workflows/python-ci.yml` | `ruff`, `black --check` and `mypy` (lint job), then `pytest` with coverage (test job). Needs a `dev` extra in the caller's `pyproject.toml`. | `python-version` (`"3.12"`), `src-dir` (`src`), `test-dir` (`tests`), `run-mypy` (`true`), `extra-deps` (`""`) | none |
| `.github/workflows/secret-scan.yml` | Runs a pinned, checksum-verified `gitleaks` binary on the new commits. Handles `pull_request`, `push` and `merge_group`. Honours a repo-root `.gitleaks.toml` and `.gitleaksignore`. | `runs_on` (`ubuntu-latest`) | none |
| `.github/workflows/deploy-tailscale.yml` | Joins the tailnet, then runs the caller's `remote_script` on each host over Tailscale SSH. Fails if any host fails. | `hosts` (required, JSON array of `{name, ssh_host, ssh_user, ssh_port}`; `ssh_host` and `ssh_user` are required, `ssh_port` defaults to 22), `remote_script` (required), `force` (`false`), `max_parallel` (`1`), `runs_on` (`ubuntu-latest`) | `TS_AUTHKEY` (required) |
| `.github/workflows/promote-agent-staging.yml` | On a release, stages an agent on the staging AgentOS host. Fetches `deploy-agent.sh` from `valors-vps` with a narrow GitHub App token. | `agent_dir`, `agent_id`, `target_host` (all required), `source_path` (`.`), `valors_vps_ref` (`main`), `runs_on` (`ubuntu-latest`) | `TS_AUTHKEY`, `PROMOTER_APP_ID`, `PROMOTER_APP_PRIVATE_KEY` (all required) |

### Caller examples

Copy-ready callers live in `templates/`:

- `templates/secret-scan-caller.yml`: the `secret-scan.yml` caller, with an onboarding checklist. Make `scan / secret-scan` a required check.
- `templates/promote-agent-caller.yml`: the `promote-agent-staging.yml` caller, with an onboarding checklist.

The other workflows have no template here. Minimal callers (the `python-ci` and `deploy-tailscale` snippets show only the `jobs:` block: add your own `on:` trigger):

```yaml
# code-review: the check name is "review / code-review"
on:
  pull_request:
    types: [opened, synchronize, reopened]
jobs:
  review:
    uses: rc-international/ci/.github/workflows/code-review.yml@main
    secrets: inherit
```

```yaml
# python-ci
jobs:
  ci:
    uses: rc-international/ci/.github/workflows/python-ci.yml@main
    with:
      python-version: "3.12"
```

```yaml
# dependabot-approve (pull_request_target, not pull_request)
on:
  pull_request_target:
jobs:
  # Keep this job name: the check is then `dependabot-approve / approve`, which
  # an opted-in repo must require (see the table row above).
  dependabot-approve:
    uses: rc-international/ci/.github/workflows/dependabot-approve.yml@main
    secrets: inherit
```

```yaml
# deploy-tailscale
jobs:
  deploy:
    uses: rc-international/ci/.github/workflows/deploy-tailscale.yml@main
    secrets:
      TS_AUTHKEY: ${{ secrets.TS_AUTHKEY }}
    with:
      hosts: '[{"name":"host-a","ssh_host":"host-a.example.ts.net","ssh_user":"deploy","ssh_port":"22"}]'
      remote_script: |
        cd /srv/app && git pull --ff-only && ./deploy.sh
```

`code-review.yml` can also run on `issue_comment` so a maintainer can approve with an `approved` comment when the automated review is down. See `.github/workflows/self-code-review.yml` for the wiring, including the `with:` values to pass.

### Workflows that run only in this repo

| Workflow | Purpose |
|---|---|
| `.github/workflows/self-code-review.yml` | Runs the local `code-review.yml` and `dependabot-approve.yml` on this repo's own PRs. Also approves the wilco sync PR on a trusted `approved <sha>` comment. |
| `.github/workflows/org-outcomes-tests.yml` | On PRs that touch `outcomes/`, `scripts/ci-review.ts`, `scripts/lib/`, `package.json`, `bun.lock` or the review, outcome-test and sync-check workflows, runs the registry and workflow-wiring tests. |
| `.github/workflows/wilco-sync-check.yml` | Compares the review scripts here with `rc-international/wilco` main. Runs on PRs that touch the scripts, weekly (Monday 06:17 UTC) and on demand. Not a required check. |

None of the workflows here triggers on a push to `main`, so merging a README change deploys nothing.

## Review script and outcome registry

`scripts/ci-review.ts` is what `code-review.yml` runs (`bun .ci/scripts/ci-review.ts`). It reads the PR diff, calls the review model, and posts the findings as a review. `scripts/lib/` holds its helpers, and `scripts/lib/terse-briefings.md` is a prompt asset. Model, fallback model, endpoint and reasoning effort are set by the `CI_REVIEW_*` variables documented at the top of `scripts/ci-review.ts`.

**These files are copies. The source is `rc-international/wilco`.** Wilco's `scripts/sync-ci.sh` publishes them here through a bot PR on the branch `sync/wilco-ci-review`. Do not hand-edit `scripts/ci-review.ts` or `scripts/lib/*`: the next sync reverts the edit. `.github/workflows/wilco-sync-check.yml` goes red on drift. `biome.json` excludes the synced files from formatting for the same reason.

### `outcomes/org.yaml`

The org registry of business outcomes: 22 entries, ids of the form `oNN_snake_name`. Each entry has `week`, `statement`, `target`, `type` (`measured`, `unmeasured`, `milestone` or `human_reported`), a `measure` or a `blocker`, `owner_repos` and `window_days`. The header of the file documents every field.

The review checks the PR body, not the diff, against it:

- A PR body needs a `## Business Outcomes` section, beside `## Summary`, `## Changes` and `## Test Plan`. The required list is `PR_BODY_REQUIRED_SECTIONS` in `scripts/lib/review-prompt.ts`.
- Inside that section, a `Business outcome:` or `Feeds:` line names an outcome by id. `Business outcome: none — <reason>` is allowed (reason of at least 10 characters). Other line types (`Leading outcome:`, `Decision impact:`, `Ships dark:`, `Enables:`) are parsed too. The grammar is in the header of `scripts/lib/outcome-lines.ts`.
- Ids resolve against `outcomes/org.yaml` and against a repo-local `config/business_outcomes.yaml`, if the repo has one.
- The check is code, not the model. Findings are advisory (MEDIUM) today. `OUTCOME_FINDINGS_SEVERITY` in `scripts/lib/outcome-lines.ts` is the switch that makes them blocking. A `reverses` decision with no owner-approved link is HIGH now.
- `code-review.yml` sets `CI_ORG_OUTCOMES_REQUIRED=1`, so a missing registry file is a finding, not a skip.

A bad `outcomes/org.yaml` breaks the review check in every consuming repo. `.github/scripts/org-outcomes.test.ts` enforces the schema and the count of 22.

## Tests and eval

Install once (`package.json` declares only `yaml`):

```bash
bun install --frozen-lockfile
```

Run the tests with explicit `./` paths. A bare `.github/scripts` is read as a name filter and matches nothing.

```bash
# What CI runs (org-outcomes-tests.yml)
bun test ./.github/scripts/org-outcomes.test.ts ./.github/scripts/code-review-wiring.test.ts

# Other tests in .github/scripts (check-wilco-sync, approve-bot-authored)
bun test ./.github/scripts/check-wilco-sync.test.ts ./.github/scripts/approve-bot-authored.test.ts

# Eval scorer and fixture loader (no network)
bun test eval
```

`.github/scripts/secret-scan.test.ts` needs a `gitleaks` binary (version 8.30.1, as pinned in `secret-scan.yml`). Set `GITLEAKS_BIN=/path/to/gitleaks` or put it on `PATH`. `scripts/ci-review.test.ts` does not load from a plain checkout: `scripts/ci-review.ts` imports `mdast-util-from-markdown` and `mdast-util-to-string` (lines 30-31), and `package.json` declares only `yaml`. `bun test scripts/ci-review.test.ts` fails with `Cannot find package 'mdast-util-from-markdown'`.

### Eval harness

`eval/run.ts` scores the real review pipeline against the labelled diffs in `eval/fixtures/` (`<name>.diff` plus `<name>.expected.json`). It reports false-positive rate, recall and verdict consistency. It calls a live API and costs tokens, so it is not part of `bun test`.

```bash
CI_REVIEW_MODEL=<model> CODE_REVIEW_GROQ_API_KEY=<key> bun eval/run.ts
```

`EVAL_RUNS` sets the runs per fixture (default 5). `CI_REVIEW_ENDPOINT` and `CI_REVIEW_REASONING_EFFORT` are read as in the bot.

## Changing this repo safely

- `main` is protected: a PR, one approving review and the `CodeRabbit` check. Admins are not exempt. Never push to `main`.
- Consumers call `@main`, so a merge is a rollout to every caller. Keep inputs and secrets backward compatible: add optional inputs with defaults, and do not rename or remove existing ones. Check callers first: `gh search code --owner rc-international "rc-international/ci/.github/workflows/<name>.yml"`.
- Secrets are declared optional in `code-review.yml` on purpose, so dependabot runs do not fail at secret binding. Read the comments in that file before you change them.
- This repo's own PRs run the local `./.github/workflows/code-review.yml`, so a reviewer change is exercised on the PR that makes it.
- To change the review script, edit it in `rc-international/wilco`, merge there, and merge the sync PR here. Do not edit it here.
- Run `lefthook install` to get the local hooks (format, branch guards, tests on push). They are client-side only. Rebase on `origin/main` before you push.
- To bump gitleaks, change `GITLEAKS_VERSION` and `GITLEAKS_SHA256` together in `secret-scan.yml`.
