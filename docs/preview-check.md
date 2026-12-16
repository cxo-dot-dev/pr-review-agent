# Preview check

The reviewer can open a PR's Vercel preview, click through the changed UI herself, and attach what she saw to her review:

- a recording of every flow, shown inline as a GIF that links to the full MP4;
- desktop (1440×900) screenshots she chose to save, optionally with a mobile (390×844) shot of the same page;
- browser console errors, uncaught exceptions, failed requests and 5xx responses.

It is **evidence only**. It never changes the risk band, the disposition, or approval. A visibly broken page can still become an ordinary finding when the reviewer cites the changed file.

## When it runs

During the normal automated review turn, after your required checks are green on the head commit:

1. `get_pr_risk_context` returns `previewCheck`. It is eligible only when the PR changes user-facing files (`.tsx`, `.jsx`, styles, images, anything under `src/app/`), excluding docs, tests, stories, Prisma and email templates. It also lists app-router pages touched by the diff as `candidateRoutes`, the app map as `appMap`, and the map entries the changed files point at as `likelySurfaces`.
2. The reviewer model writes a test plan before it clicks anything (see "Plan first" below) and passes it to `preview_browser_start`, which refuses to open the browser without one. The model then drives the browser itself. `preview_browser_start` finds the preview URL, starts a browser daemon in the review sandbox and opens the sign-in page (or `/`). Every answer gives the model a screenshot of the viewport, the page's visible text and its numbered interactive elements.
3. The model calls `preview_browser_act` one action at a time (`look`, `goto`, `click`, `type`, `press`, `scroll`, `back`, `wait`, `switch_tab`, `screenshot`), looks at the result and picks the next step. It names elements by number, or by visible text. Each step can carry a `flow` name, so screenshots and browser errors are grouped by flow. Only `screenshot` actions are attached to the review; the per-step viewport images are for the model.
4. `preview_browser_finish` takes the model's summary (did sign-in work, how each flow went), stops the browser, encodes the recording, uploads the media and stores the report for this head commit. If the model forgets, `submit_pr_risk_decision` closes the browser first.
5. `submit_pr_risk_decision` renders a **Preview check** section in the review, above the collapsed review details.

If the check can't run (not configured, no preview URL, sign-in failed), the review says so in one line.

## Plan first

The reviewer used to open the preview knowing only the diff, and gave up on flows that needed data the empty test account didn't have. Three things now stop that:

- **App map.** [`agent/lib/app-map.ts`](../agent/lib/app-map.ts) lists each main feature of your application: its routes, how to reach it, what must exist before it can be tested, how to create that, and what only a human can test. The reviewer gets the whole map in the risk context. When a route, a label or a plan gate changes in the application, change the entry there. Coverage lives in that file, not in prompt text.
- **Test plan.** `preview_browser_start` takes a `plan` of 1–4 flows. Each names the route, what the flow needs to exist, and how the reviewer will create it (a create dialog, sending a message). The plan is shown in the review under a collapsed "Test plan", and a planned flow the reviewer never reports counts as failed.
- **Unreachable rule.** A flow ends as `passed`, `failed` or `unreachable`. `unreachable` is accepted only with what the reviewer tried to create and one blocker: a connected third-party account, a second user, a paid plan, a feature flag, something the browser can't do, a broken preview, the action or time budget, or UI that was not where the map says. Missing test data is not a blocker. The review shows it as "Needs a human", with the blocker and what was tried.

A failed, unreachable or unrun check never raises risk. It only means a human verifies the change.

## Test accounts

Give the reviewer one account per plan or role state it may need to see, so a paid plan or a second user is something it can set up instead of a reason to stop. The template in [`agent/lib/app-map.ts`](../agent/lib/app-map.ts) ships with these; rename, add, or remove them to match your application:

| Account | Email | What it is |
| --- | --- | --- |
| `default` | the configured `ENG_AGENT_PREVIEW_LOGIN_EMAIL` | An ordinary signed-in user |
| `free` | same address with `-free` before the `+` | A user with no paid plan: upgrade prompts and limits |
| `team_admin` | `-admin` before the `+` | Admin of the team "Preview Test Team" |
| `team_member` | `-member` before the `+` | Member of the same team: the second user |

- **Where they live.** Create the users in your Clerk *development* instance and seed their rows, plans and memberships into whatever database your previews use. If each preview gets a database branch, seed the parent branch so new previews inherit the accounts. The reviewer reports a flow that needs missing seed data as `unseeded_preview`, not as a missing plan.
- **How the reviewer picks one.** Each flow in the plan can name an `account`. The check signs in as the first flow's account, and the `switch_account` action signs out and in as another. Both use a one-time Clerk sign-in token, so they need `ENG_AGENT_PREVIEW_CLERK_SECRET_KEY`. Without it only `default` works, through the sign-in form.

## How it reaches the preview

- **Preview URL:** GitHub deployment statuses for the exact head commit (needs the app's *Deployments: read* permission). Without it, the tool falls back to the `-git-<branch>` alias in Vercel's PR comment, which serves the newest deployment once the `Vercel` status is green. Only hosts ending in `ENG_AGENT_PREVIEW_HOST_SUFFIXES` are accepted.
- **Deployment Protection:** by default the agent uses [Trusted Sources](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/trusted-sources): it gets its own short-lived Vercel OIDC token and the sandbox firewall adds it as `x-vercel-trusted-oidc-idp-token` to every request for the preview host (page, scripts, API calls). If `ENG_AGENT_PREVIEW_BYPASS_SECRET` is set (your application's *Protection Bypass for Automation* secret), it is sent as `x-vercel-protection-bypass` instead. Don't use `VERCEL_AUTOMATION_BYPASS_SECRET` for this: Vercel sets that variable on the agent's own deployments with the agent's bypass secret, which your application rejects. Either way the header is added outside the sandbox, so the browser process never sees it. If the first page is still Vercel's login wall, the check stops right away and the report says which pass was sent and, for OIDC, whether the token had expired. With Trusted Sources it first fetches a fresh OIDC token and reloads once, in case the first token was stale.
- **Network:** for the duration of the run the sandbox may reach the preview host and, with `ENG_AGENT_PREVIEW_EGRESS=open` (default), other public hosts the page loads (Clerk, fonts, analytics). Private networks stay blocked. Set `allowlist` plus `ENG_AGENT_PREVIEW_EXTRA_HOSTS` to restrict it. Egress returns to GitHub + npm when the run ends.
- **Browser:** `playwright-core`, `@sparticuz/chromium` (Chromium built for Amazon Linux, which Vercel Sandbox runs) and `ffmpeg-static` are installed into `/tmp/pr-review-preview`, outside the PR checkout, at pinned versions. The recording is built from Chrome screencast frames, so it doesn't need Playwright's own video download.
  Vercel Sandbox runs Amazon Linux 2023 without the NSS libraries Chromium needs and without the environment variables `@sparticuz/chromium` checks for, so the daemon sets `AWS_LAMBDA_JS_RUNTIME` before loading it to unpack the package's bundled libraries. If the browser still fails to start, the review shows Chromium's own error line.
  The firewall re-signs the preview host's TLS with a per-sandbox CA so it can add the protection header. Chromium on Linux doesn't read the system store that CA is installed in, so when the daemon finds the CA (`/etc/pki/ca-trust/source/anchors/vercel-proxy-ca.pem`) it launches the browser contexts with `ignoreHTTPSErrors`. The firewall itself verifies the real certificate upstream.
- **Sign-in (preferred):** set `ENG_AGENT_PREVIEW_CLERK_SECRET_KEY` to the Clerk *development* instance's secret key (`sk_test_…`; live keys are refused). `preview_browser_start` then asks Clerk's Backend API for a 5-minute, single-use sign-in token for the QA user and opens `/sign-in?__clerk_ticket=<token>`, which is Clerk's documented testing path: no password, code or new-device check. The key never enters the sandbox, and the token is redacted from everything the model sees. If the token can't be created, the model falls back to the form.
- **Sign-in (form fallback):** with `ENG_AGENT_PREVIEW_LOGIN=password`, the browser opens `ENG_AGENT_PREVIEW_LOGIN_PATH` and the model signs in like a person would, reading the page and choosing what to click. It never sees the credentials: it asks for them by name (`type` with `secret: "email" | "password" | "code"`) and the daemon types the value from its own environment. The password and the code are replaced with `[hidden]` in every text answer and console line, and any field holding them is blurred before every screenshot. The QA email is not hidden, because Clerk shows it on screen. If Clerk's first verification-code screen rejects the test code (it does on a new device), the model is told to use "Use another method" → "Email code". Previews use a non-production database, so the reviewer may create and edit test data, but is told never to delete account-level data or change billing or team settings.
  If sign-in fails, the review shows the model's account of what happened and a screenshot of the last page.

## Media

Screenshots and recordings go to a Vercel Blob store under `pr-review-agent/preview-checks/<owner>/<repo>/<pr>/<sha>-<uuid>/` with Blob's random suffix. They must be public for GitHub to show them inline, so anyone with a link can view them; links are not guessable. Each run deletes files older than `ENG_AGENT_PREVIEW_MEDIA_RETENTION_DAYS` (default 30). GIFs are kept under 4.5 MB so GitHub's image proxy will show them.

## Setup

1. Vercel → your application → Settings → Deployment Protection → *Trusted Sources* → *Vercel Projects* → Add the agent's project. The agent runs in **Production** and the previews are **Preview**, so add a rule that lets agent Production reach application Preview (the default rule only maps matching environments). Check agent project → Settings → Security → *Secure Backend Access with OIDC Federation* is on. Alternative: create a *Protection Bypass for Automation* secret on your application and set it as `ENG_AGENT_PREVIEW_BYPASS_SECRET` on the agent.
2. Create a Blob store connected to the agent project (this sets `BLOB_READ_WRITE_TOKEN`).
3. Turn on Clerk [test mode](https://clerk.com/docs/guides/development/testing/test-emails-and-phones), create a test user with a `+clerk_test` email (e.g. `qa+clerk_test@example.com`) and a password, and set `ENG_AGENT_PREVIEW_LOGIN_EMAIL` / `ENG_AGENT_PREVIEW_LOGIN_PASSWORD`. If Clerk asks for a verification code (new device), the model types test mode's fixed code `424242` through `secret: "code"`. For a non-test email, set `ENG_AGENT_PREVIEW_LOGIN_CODE` or the account must not require a code.
4. Grant the GitHub App *Deployments: read* (optional but recommended).
5. Set `ENG_AGENT_PREVIEW_CHECK=evidence` and redeploy.

## Limits

- 45 actions and 12 minutes per check, counted from opening the browser. When either runs out, `preview_browser_act` tells the model to finish. The daemon also stops itself at 12 minutes and saves what it has, and a `timeout` around it kills it 3 minutes later.
- Each action waits at most 10 s for its element; page loads wait at most 30 s.
- Vercel BotID or other bot protection on the preview may block automated requests; those show up as failed requests in the report.

The install and the browser daemon are also capped inside the sandbox with `timeout`, so a hung npm install or browser is killed there rather than only abandoned by the caller.
