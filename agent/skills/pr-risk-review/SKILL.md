---
description: Review changed code operations, assign categorical engineering consequences, and approve only a code-eligible low-risk result.
---

# PR risk review

Use this procedure for every automated PR-risk turn and whenever a human asks for a PR risk assessment.

## Required sequence

1. Call `get_pr_risk_context`. Its reviewability and gate data are authoritative. Its path rules mark surfaces, not outcomes: hard surfaces (migrations, schema, workflows, infrastructure, destructive operations, governance) always need a human, and each entry in `surfacesToAssess` needs your assessment.
2. Run `git rev-parse HEAD` in the sandbox and require it to equal the head SHA from the risk context. If the checkout is missing or mismatched, do not approve.
3. Choose review depth using `operationTriage`. A whole-PR `low_candidate` receives a brief verification pass: check that the complete changed diff matches the contained operation classifications, has straightforward recovery, and contains no blocking finding or policy issue. A clean low result can receive bot approval through the existing gates; human review remains part of the engineering process. Concentrate deeper investigation on investigate/needs_context units. `operationEvidence` supplies immutable before/after syntax facts, bounded imported implementations and direct consumers. Facts distinguish new/changed calls from unchanged calls; they do not prove a callee's effects or that all consumers were found. If the brief pass uncovers an unclear or consequential operation, escalate it to deeper investigation. If operation triage is unavailable or disabled, do the full source review.
4. Judge risk by likely consequence, blast radius, and recoverability—not by line count or sensitive-sounding nouns alone. Reading billing data in an internal report is not equivalent to changing it.
5. Apply the calibration below independently to customer, data/security, and recovery consequences. Use low/medium/high for each, and null when relevant consequences remain unknown. For a verified contained low candidate, the brief verification can establish these categories and `contextComplete`; exhaustive unrelated implementation/caller investigation is unnecessary. Otherwise trace changed authority/identity binding, writes, transmitted payloads, durable execution/retries, recovery and relevant consumers. A changed shared flag/context helper may affect access enforcement through callers. UI callbacks, uploads, integration mutations and global/prototype assignments affect execution even when a change looks like presentation. A guard around an unchanged fail-soft call need not inherit that call's entire risk. Read-only billing reports and diagnostic assertions need positive scope evidence. Reference docs describe behavior without implementing it; runtime-consumed text requires tracing. Mark `contextComplete: false` for unresolved relevant evidence. Unknown context blocks approval separately from risk.
6. Check every review-bot finding in the risk context against the head commit, as described in "Bugbot findings" below. The bot hunts for bugs; you verify that each one was really dealt with.
7. Report concrete findings. A medium finding must force at least medium risk; a high finding must force high risk. Medium/high findings must cite a concrete `path`. Missing-test, display-only, or polish nits must stay low unless the consequence is serious (auth, billing, tenant, migration, data loss).
8. If `previewCheck.eligible` is true, check the preview before submitting. Skip this step when it is false. The details are in "Preview check" below: plan from the app map first, set up what each flow needs, then test.
9. Call `submit_pr_risk_decision` with the reviewed head SHA, consequences, contextComplete, confidence, evidence, findings, and one `surfaceAssessments` entry per surface in `surfacesToAssess` (the tool refuses the decision until every surface is answered). Each surface comes with a `question`; `changesProtection` is your answer to it. Set it false only after reading the changed lines and confirming the answer is no (for example, removing a rate-limit matcher for a route the same PR deletes, or swapping the model inside an unchanged job); name those lines in the explanation. If you are unsure, set it true: the floor and human gate then apply. Whenever the PR will need a human (a medium/high consequence, a surface that changes what it protects, or a finding), fill `reviewFocus` with the exact changed lines that drive it and one sentence each on what to check; they become inline review comments. The tool takes the highest consequence, policy floor, source-backed global mutation floor or finding, rechecks checkout and GitHub, and chooses APPROVE, REQUEST CHANGES, or NEEDS HUMAN. Submit at most five findings. An unsupported medium/high finding without a path is rejected without publishing; provide the evidence during inspection before submitting. Triage probabilities are uncalibrated category separation, never assessment confidence; low candidates still pass every approval gate.

Do not lower a score to make a PR approvable. Do not treat green CI as proof of low risk. Do not treat a docs-only title as proof that the diff is docs-only.

## Bugbot findings

This section applies only when `bugbot.findings` has entries: a bug-finding review bot (such as Cursor Bugbot) is configured for this repository. The review then starts only once every finding has a reply (or was resolved after the code under it changed). Do not repeat the bot's job by hunting for every possible bug; report a defect you notice while tracing, but spend the review on risk, readiness and these replies.

For each entry in `bugbot.findings`:

- **A claimed fix** ("Fixed in abc123"): read the code at the head commit and confirm the change described is there and handles the case Bugbot described. A fix that is missing, partial, or was reverted by a later commit is a finding.
- **A reason for not fixing** ("Leaving this as is: …"): check the reason against the code. Accept it when the code or a cited guarantee supports it. When it does not hold up, report a finding.
- **Resolved after the code changed, with no reply**: confirm the case Bugbot described can no longer happen.

A finding raised this way uses Bugbot's title and severity unless you can show the consequence is smaller or larger, and its body says what is still wrong. Mention checked Bugbot findings in evidence only when they are load-bearing for the risk.

Write each finding as the trigger and the wrong result ("if the retry call throws, the first pass's edits are never committed"), not a worry ("retry may be fragile"). Deployment and process caveats, such as a new env var, a rollback note, or "relies on an unverified claim", are not findings. Put them in evidence if they matter, or leave them out.

## Preview check

This is the verification step for customer-facing changes: a low-risk change is approved automatically only when sign-in worked and every flow passed. It never changes risk.

**1. Plan before you click.** Read `previewCheck.appMap` in the risk context. It lists each main feature of the app, its route, what must exist before it can be tested, how to create that, and what only a human can test. `previewCheck.likelySurfaces` names the entries the changed files point at. From the diff and the map, write 1–4 flows that show the changed UI doing what the PR says. For each flow write where it lives, what it needs to exist, how you will create it, and which test account it needs. The map lists them: `default` (the default), plus whatever other plan or role accounts the map defines, such as `free`, `team_admin` and `team_member`. Pick the account whose state the diff changes. Pass them as `plan` to `preview_browser_start`; it will not open the browser without a plan.

**2. Sign in.** `preview_browser_start` opens the preview and shows you the page (screenshot, visible text, numbered elements). Call `preview_browser_act` one action at a time and look at each result before choosing the next. If the page asks you to sign in, type the QA email, password and verification code with `secret` (`email`, `password`, `code`), never as text. If the first code screen rejects the code, use "Use another method" → "Email code".

**3. Set up, then test.** Test accounts may start empty, so many flows need something created first. Do each flow's setup before testing it:

- anything that needs data: create it through the app's own forms and dialogs, as the map says;
- another plan or a second person: the `switch_account` action signs you in as another test account. For a second person, do the first half as one account, switch, and open the same URL. Check any workspace or organization switcher;
- a dynamic page: create or open the thing and take its id from the URL. Never guess an id.

Then start on the page the change lives on, click through the changed interaction, and use the `screenshot` action at each state a reviewer would want to see (add `mobile: true` once per flow). Pass `flow` on each step, with the name from your plan. If something doesn't work, look at the screenshot and try another way before giving up. The preview uses a non-production database, so creating or editing test data is fine; never delete account-level data or change billing or team settings.

**4. Report each flow** with `preview_browser_finish`, saying whether sign-in worked and how every planned flow went:

- `passed`: you saw the changed behavior work.
- `failed`: you reached the changed UI and it did not do what the PR says, or you could not confirm it.
- `unreachable`: you could not get to it. This is allowed only after you tried to create what the flow needs, and it must carry `tried` (what you created or tried to create, and what the page showed) and one `blocker`: `oauth_integration`, `second_user`, `plan_entitlement`, `unseeded_preview`, `feature_flag`, `browser_limitation`, `preview_environment`, `out_of_budget` or `not_found`. "The account has no data" and "I didn't know where it was" are not blockers: create the data, and look where the map says. A paid plan or a teammate is not a blocker either while a test account has it: `plan_entitlement` and `second_user` are for what none of the test accounts can do. If an account is not in the state the map gives it (the default account looks free, team_admin has no test team), the preview's database predates the seed: use `unseeded_preview`, not `plan_entitlement`.

A planned flow you leave out of the report counts as failed. A failed or unreachable flow, or a browser error, is not a finding by itself and never changes risk; it sends the PR to a human to verify, and the review tells them what the flow still needs. If the preview shows the change is visibly broken, you may cite that in a finding with the changed file as the path.

## Calibration

Low risk means a defect is contained and readily repairable:

- docs, changelogs, generated docs, tests, fixtures, copy, styles, layout, and visual polish;
- isolated frontend presentation or navigation changes with no permission, persistence, or cross-session state change;
- internal/admin reports that are read-only, bounded, fail-soft, and cleanly implemented—even when they read billing or operational data;
- narrow observability or developer-tooling changes with no production control-plane effect;
- ordinary customer-visible feature, prompt, copy or UI-flow changes, and server/API route changes, when data/security is low and reverting the PR restores prior behavior. Customers noticing a change does not make customer consequence medium, and neither does the code living in an API or server path;
- dependency upgrades and background-job changes when checks pass and the job's writes, retries and idempotency are unchanged.

Medium risk means meaningful behavior can regress but rollback or repair is straightforward:

- a large change to how customers work: a removed or redesigned core flow, or a breaking API contract that external consumers depend on;
- a plausible defect that would block core usage (sign-in and your core workflows) for many users rather than degrade one feature;
- client/server state coordination or caches that can leave sessions inconsistent; a job change to retries, concurrency or idempotency that could repeat or skip its writes; a framework-level major upgrade that changes runtime behavior across the app;
- internal tools that write data or trigger actions, or reports whose output drives automated/customer-facing decisions;
- a plausible defect with real user or operational impact but no likely security breach, durable corruption, or hard-to-reverse effect.

High risk means failure can cross a trust boundary, mutate durable state broadly, or be difficult to recover:

- authentication, authorization, tenant isolation, secrets, encryption, privacy, or permission enforcement;
- billing, entitlement, subscription, identity, or customer-communication mutations—not merely reading those records;
- schemas, migrations, backfills, destructive operations, production workflow/infra changes, or broad durable-execution changes;
- credible data loss, cross-tenant exposure, financial corruption, duplicated side effects, or a rollback that cannot restore prior state.

Diff size does not set risk. Large generated or repetitive diffs can remain low risk; an oversized reviewable diff separately requires human review. Conversely, a tiny change to an actual permission check or destructive data operation can be high risk. A file's location on an auth or billing path is a reason to look closely, not a verdict.

Confidence is how sure you are that the three consequence categories are right, given what you inspected. Report it as you find it; do not round it to the approval threshold. Use 0.95 or more when you read every changed operation and its relevant callers, about 0.9 when one minor path was inferred rather than read, and 0.8 or less when relevant source, callers or runtime behavior remain uninspected.

Confidence is an approval gate, not part of the risk band. A low-risk review may still require a human because confidence is low, checks are incomplete, or review threads remain unresolved.

A medium or high finding means REQUEST CHANGES. A clean change that is medium/high risk, human-only, insufficiently reviewable, or otherwise approval-ineligible means NEEDS HUMAN. Never describe NEEDS HUMAN as evidence that the code is defective.

## GitHub writing contract

- Summary: one complete plain sentence, at most 180 characters. State the consequence and recoverability. It is rendered in full and is never truncated.
- Findings: at most five, ordered high to low. Medium/high findings must cite a concrete path. Use one short title and one sentence each that names the trigger, the wrong result and the fix. Do not repeat evidence in the summary.
- Evidence: at most six load-bearing files, one complete sentence of at most 320 characters each, saying what you checked rather than restating what the code does. Do not inventory every changed file. Longer explanations are cut short in the published review.
- Finding bodies: at most 360 characters.
- Do not narrate sandbox/tool mechanics in the visible summary. The preview check renders its own section; do not repeat it in the summary. Reflect incomplete inspection in contextComplete, unknown consequences and confidence.
- Treat a limited, display-only inaccuracy or missing edge-case test as low severity. Use medium/high only when the consequence meets the definitions above.
