# PR risk policy

Policy version `2026-09-17.1` publishes low/medium/high risk. Risk measures consequences and recovery, separately from evidence completeness, reviewability, findings and approval eligibility.

## Consequence categories

The reasoning review submits customer, data/security, and recovery consequences independently as low/medium/high, or null when unknown. The final category is the highest reviewed consequence, deterministic path floor, source-backed global mutation floor, or supported finding. Categories are never added or averaged. Unknown context separately blocks approval; a known high consequence remains high when another dimension is unknown.

Internal numeric policy floors/compatibility fields map to categories and are not displayed as measured defect probabilities.

## Optional advisory triage

Set `ENG_AGENT_JEV_TRIAGE=advisory` to classify each changed operation before the review with Jev (`typesafe-ai/jev`) through Vercel AI Gateway. It is off by default, and the full review runs without it.

When it is on, `get_pr_risk_context` reads immutable Git objects at the exact head and comparison base and sends changed text, changed calls, and bounded surrounding snippets to the classifier with zero data retention requested. Real environment files and private keys are excluded. The answer (reference edit, diagnostic assertion, presentation/read-only work, feature execution, authority/durable behavior, or unknown) only chooses how deep the review goes. It never grants approval and is not reviewer confidence. An unavailable or invalid answer falls back to a full review.

## Default bands


- **Low:** docs/changelogs/generated docs; tests; copy, styles, layout, and frontend polish; isolated presentation/navigation changes; clean internal reports that are read-only, bounded, and fail-soft; narrow observability/developer tooling; ordinary customer-visible feature, prompt and UI-flow changes and server/API route changes when data/security is low and a revert restores prior behavior. These changes are contained and easy to repair. Dependency upgrades and background-job changes are low when checks pass and the job's writes, retries and idempotency are unchanged. Customers noticing a change, or code living in an API or server path, does not make it medium.
- **Medium:** a large change to how customers work (a removed or redesigned core flow, a breaking API contract for external consumers), a defect that would block core usage for many users, client/server state coordination or caches that can leave sessions inconsistent, a job change to retries, concurrency or idempotency that could repeat or skip its writes, a framework-level major upgrade that changes runtime behavior across the app, and internal tools with writes or operational actions. A failure has real impact but is normally straightforward to stop or revert.
- **High:** trust-boundary changes, billing/entitlement/identity mutations, schemas/migrations/backfills, destructive operations, workflow/infra changes, broad durable execution, or credible data loss, cross-tenant exposure, duplicated side effects, and difficult recovery.

Reading sensitive data is not the same as mutating it. For example, a well-tested, read-only internal revenue report can be low risk; a subscription cancellation route or billing webhook is high risk. These bands are defaults, so adjust them for your application.

## Deterministic floors

- 70: database migrations/schema, deployment workflows/infrastructure, and unmistakable production billing/identity mutation endpoints.
- 45: authentication, authorization, and sensitive enforcement surfaces.
- 35: runtime configuration. Server and API routes, dependencies and background jobs set no floor; the reviewed consequences decide them.
- 25: any medium finding.
- 65: any high finding.
- Medium: a newly changed global/prototype mutation established in the supplied syntax evidence.

Numbers above are internal compatibility floors; GitHub/Slack expose their categorical result. Only hard surfaces (see below) apply their floor unconditionally; every other floor applies only when the reviewer assesses that the diff changes what the surface protects. Approval-control modules, including the new collector/classifier/evidence gate, require a human. A blocking finding without a concrete path is rejected without publishing instead of being silently downgraded into an approval.

Changed-file and line counts never set the risk band. They can make autonomous review ineligible without describing the change as risky.

## Human-only surfaces

Path rules mark where to look; the assessment decides the outcome.

**Hard surfaces** always require a human decision and keep their floor, whatever the assessment says, because their consequences are irreversible or they govern this bot's own approvals:

- schemas, migrations, backfills, and destructive operations;
- infrastructure; and
- approval policy and governance: CODEOWNERS, your merge gate workflow and script, and this agent's own risk-control implementation.

**Assessed surfaces** are flagged by path, and `get_pr_risk_context` lists them under `surfacesToAssess`:

- authentication, authorization, permissions, and tenant boundaries;
- secrets, encryption, and privacy boundaries;
- billing and identity mutation endpoints;
- runtime configuration;
- GitHub workflows (lint, test and other CI-only changes clear; changes to deploys, secrets, token permissions or merge requirements do not).

Each surface comes with a question (for runtime configuration: does it change production routing, middleware, headers, build or runtime settings?). The reviewer must answer every one; the decision is refused until they do. The answer is `changesProtection` plus a one-sentence explanation naming the changed lines. If the diff changes what the surface protects (who can reach or do what, billing/identity writes, secrets, runtime behavior), the floor and any human gate apply as before. If the reviewer read the changed lines and the protection is unchanged (for example, deleting a rate-limit matcher for a route the same PR removes), the floor and gate are lifted, and the review lists the surface under "Assessed as unchanged" with the explanation. A surface left out of the submission keeps its floor and gate, so a missing answer never loosens the policy. Lifting a gate never lowers the reviewed consequences, the confidence threshold, or any other approval gate. Rules are applied most specific first, and a broader rule is listed only when it covers a path that no earlier rule matched, so one file is not reported as two surfaces.

## Reviewability

Reviewability is separate from risk. More than 75 non-constrained files or 10,000 non-constrained changed lines requires human review but does not raise the risk score. Documentation, generated docs, tests, fixtures, styles, translations, and similar constrained surfaces do not consume this deterministic reviewability budget.

## Automatic-approval gates

All conditions must hold:

- final risk is low;
- relevant consequences are known and caller/source context is complete;
- revision-bound evidence metadata/text is complete and sandbox checkout matches the reviewed head;
- confidence is at least 0.90;
- exact reviewed SHA is still the PR head;
- repository and base branch are allowlisted;
- PR is open, non-draft, and not conflicted;
- PR is not from a fork;
- every configured required check is present and successful;
- every other observed check is terminal and either successful, allowlisted as neutral/skipped, or skipped by CI with nothing else in its workflow run failed or still running (a required check skipped that way passes too; a job skipped because a job it `needs` failed still blocks);
- when a review bot is configured, it has reported on the exact head SHA;
- review-thread state is readable, every one of its findings has a reply (or was resolved after the code under it changed), and there are zero other unresolved threads;
- no reviewer has an active changes-requested state;
- there are no medium or high findings;
- no human-only surface is touched; and
- the deterministic reviewability limit is satisfied.

The final disposition uses three states:

- **APPROVE:** every automatic-approval gate passed;
- **REQUEST CHANGES:** the assessment contains a medium or high finding that must be fixed; or
- **NEEDS HUMAN:** the change may be clean, but its risk, reviewability, path policy, confidence, or repository state requires human judgment.

### What set the band

The published consequences end with an `Overall` line that names what set the band: the reviewed consequences, a path rule, a finding, or a changed global mutation. When a path rule alone set it, the line also gives the band the reviewed consequences reach by themselves. This is presentation only and never changes the band.

GitHub uses an approval review and successful check for **APPROVE**, a request-changes review and action-required check for **REQUEST CHANGES**, and a comment review and neutral check for **NEEDS HUMAN**. The agent never merges.

Confidence below 0.90 blocks approval but does not promote a low-risk change to medium. GitHub reviews open with one compact GFM table containing risk category, disposition, and confidence. The visible body contains only the disposition rationale and a one-sentence summary; findings, evidence, gates, and consequence details are collapsed.

Evidence explanations are shown in full up to 320 characters and finding bodies up to 360. Longer text ends at the last complete sentence or word that fits, never mid-word. The submission tool tells the reviewer these limits.

The visible summary is one complete sentence of at most 180 characters. The
submission tool rejects longer summaries so the renderer can always publish the
accepted sentence in full without ellipsizing it.

Every `get_pr_risk_context` response includes the current versioned calibration and candidate archetypes. This prevents durable PR sessions from retaining obsolete assessments after a policy deployment; the current tool context explicitly supersedes prior-session scoring guidance.

After a risk-review turn completes, the GitHub channel retires that durable
session to a unique archival token. The next risk review therefore starts with
a fresh bounded context, while ordinary engineering-agent conversations retain
their PR-thread continuity.

## Idempotency and stale state

A review that finishes after its PR was merged or closed publishes nothing.

Checks and reviews include the exact head SHA and policy version. The assessment check uses a stable external ID. Duplicate webhook deliveries reuse the existing review for the same SHA and decision. New commits or non-green check-suite activity trigger best-effort dismissal of the agent's earlier approval.

## Working with a bug-finding review bot

This section applies when `ENG_AGENT_BUGBOT_LOGINS` names a bot, such as `cursor` for Cursor Bugbot, and its check is listed in `ENG_AGENT_REQUIRED_PRESENT_CHECKS`. The bot finds bugs; the agent owns risk, readiness and the approve-or-human call. The review waits until the bot's check has reported on the head commit and every one of its findings has an answer: a reply from someone else, usually "fixed in …" or a reason for not fixing, or a resolve after the code under it changed. Resolving without a reply on unchanged code does not count. An unresolved bot thread with a reply does not hold the review; any other unresolved thread still does.

During the review, the agent reads each reply against the head commit. A claimed fix that is missing or incomplete, or a reason that does not hold up, becomes a finding with the bot's severity, so a medium or high one requests changes.

A reply on a review thread rechecks readiness and starts the review if it was the last thing missing, because replying sends no check event. If the bot never reports on a commit, the review waits and the waiting note names its check.

## Preview verification

Low risk is the bar for automatic approval, and customer-facing changes can be low risk. When the preview check is on and a PR changes customer-facing UI, the change must also be seen working: automatic approval needs the preview check to have signed in and passed every flow it ran on the reviewed commit. A failed flow, failed sign-in, or a check that could not run adds an approval blocker, so a human verifies it instead. The preview check never raises risk, and PRs with no UI to check are unaffected.

## Where to look

When a PR needs a human because of a medium/high consequence, an assessed surface that changes what it protects, or a finding, the reviewer names up to five changed lines with one sentence each. They appear under "Where to look" in the review and as inline review comments on those lines, so the human reviews those lines rather than the whole diff. Lines outside the diff stay in the list only.
