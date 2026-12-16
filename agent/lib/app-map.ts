/**
 * App map for the preview check: where each main feature of YOUR app lives, what
 * has to exist before it can be tested, and how the reviewer sets that up.
 *
 * This file ships as a template. Replace the test accounts and `APP_MAP` entries
 * with your own before turning the preview check on. The reviewer gets the map in
 * `get_pr_risk_context.previewCheck.appMap` and must write a test plan from it
 * before opening the browser. Keep it short and current. Labels are the visible
 * text or aria-label in your app.
 */

/**
 * What a flow still needs after the reviewer tried to set it up. Only these go
 * to a human; "there was no document" is not one of them, because the reviewer
 * can create one. Each label completes "this flow needs …".
 */
export const PREVIEW_BLOCKERS = {
  oauth_integration: "a connected third-party account (OAuth)",
  second_user: "a person the team test accounts cannot stand in for",
  plan_entitlement: "a plan state none of the test accounts has",
  unseeded_preview: "a preview database with the seeded test accounts (this preview's database predates them: recreate or reseed it, then redeploy)",
  feature_flag: "a feature flag that is off for the test account",
  browser_limitation: "something the preview browser cannot do (file upload, clipboard, downloaded files)",
  preview_environment: "a working preview (it showed an error page, a failed sign-in or a blocked request)",
  out_of_budget: "more actions or time than one check gets",
  not_found: "someone who knows where this UI lives (it was not where the app map and the diff point)",
} as const;

export type PreviewBlocker = keyof typeof PREVIEW_BLOCKERS;
export const PREVIEW_BLOCKER_CODES = Object.keys(PREVIEW_BLOCKERS) as [PreviewBlocker, ...PreviewBlocker[]];

/**
 * Test accounts for the preview check, seeded in your preview database. `default`
 * is the configured QA login; the others share its address with a suffix before
 * the `+` or `@`, for example qa-free+test@example.com. Add one per plan or role
 * state your app needs. With Clerk they are development users.
 */
export const PREVIEW_ACCOUNTS = {
  default: { suffix: "", is: "The main QA user, on your normal paid plan." },
  free: { suffix: "free", is: "A user with no plan. Use it to see upgrade prompts and plan gates." },
  team_admin: { suffix: "admin", is: "Admin of the test organization \"Preview Test Team\"." },
  team_member: { suffix: "member", is: "Member of the same organization: the second user for sharing and collaboration." },
} as const;

export type PreviewAccount = keyof typeof PREVIEW_ACCOUNTS;
export const PREVIEW_ACCOUNT_CODES = Object.keys(PREVIEW_ACCOUNTS) as [PreviewAccount, ...PreviewAccount[]];

/** The sign-in email of a test account, derived from the configured QA login email. */
export function previewAccountEmail(baseEmail: string, account: PreviewAccount): string {
  const suffix = PREVIEW_ACCOUNTS[account].suffix;
  if (!suffix) return baseEmail;
  const at = baseEmail.lastIndexOf("@");
  const plus = baseEmail.lastIndexOf("+", at);
  const cut = plus > 0 ? plus : at;
  return cut > 0 ? `${baseEmail.slice(0, cut)}-${suffix}${baseEmail.slice(cut)}` : baseEmail;
}

export interface AppSurface {
  id: string;
  name: string;
  /** URL patterns. `{name}` marks an id you get by creating or opening the thing, never by guessing. */
  routes: string[];
  /** How to get there from a signed-in session. */
  reach: string;
  /** What must exist before the surface can be tested. */
  needs: string;
  /** How to create what is missing. */
  setup: string;
  /** What cannot be set up from the browser: these, and only these, go to a human. */
  blockers?: string;
  /** Source paths that usually mean this surface changed. */
  code: RegExp[];
}

export const APP_MAP: AppSurface[] = [
  // Example entries. Replace them with your app's features.
  {
    id: "home",
    name: "Home",
    routes: ["/"],
    reach: "Where the app lands after sign-in.",
    needs: "Nothing.",
    setup: "Open the route.",
    code: [/app\/page\./u, /components\/home\//u],
  },
  {
    id: "projects",
    name: "Projects",
    routes: ["/projects", "/projects/{id}"],
    reach: "Sidebar \"Projects\".",
    needs: "A project. The test account starts with none.",
    setup: "Press \"New project\", fill in the name and save. Take the id from the URL.",
    blockers: "Importing from a connected third-party account (OAuth).",
    code: [/components\/projects\//u, /\/projects\//u],
  },
  {
    id: "settings",
    name: "Settings",
    routes: ["/settings"],
    reach: "User menu, then Settings.",
    needs: "Nothing.",
    setup: "Open the tab the diff touches. Do not change the email or password or delete the account.",
    code: [/settings\//u],
  },
];

/** App-wide chrome: any of these can change every page, so check it on the page the diff names. */
const SHARED_UI = [/components\/navigation\//u, /components\/ui\//u, /components\/layout\//u, /styles\//u, /app\/[^/]*layout\.tsx$/u];

/** Surfaces the changed files point at, most specific first. Empty when nothing matches. */
export function surfacesForFiles(paths: readonly string[]): AppSurface[] {
  return APP_MAP.filter((surface) => paths.some((path) => surface.code.some((pattern) => pattern.test(path))));
}

export function touchesSharedUi(paths: readonly string[]): boolean {
  return paths.some((path) => SHARED_UI.some((pattern) => pattern.test(path)));
}

/** The map as plain text for the reviewer model. */
export function renderAppMap(surfaces: readonly AppSurface[] = APP_MAP): string {
  const lines = [
    "App map. Each entry: where the feature lives, what must exist first, how to create it, and what only a human can test.",
    "Test accounts start without user-created data unless the map says otherwise. {braces} mark ids you get by creating or opening the thing.",
    "If the page disagrees with this map, trust the page and say so in the flow's note.",
    "",
    "## Test accounts",
    "Name one per flow in your plan (`account`). The check signs in as the first flow's account; change with the switch_account action.",
    ...PREVIEW_ACCOUNT_CODES.map((code) => `- ${code}: ${PREVIEW_ACCOUNTS[code].is}`),
    "Before you call a flow plan_entitlement, check the account is in the state above. If it is not, this preview's database lacks the seeded accounts: every flow that needs that state is unreachable with blocker unseeded_preview, and say which sign you saw in `tried`.",
  ];
  for (const surface of surfaces) {
    lines.push(
      "",
      `## ${surface.name} (${surface.routes.join(", ")})`,
      `Reach: ${surface.reach}`,
      `Needs: ${surface.needs}`,
      `Setup: ${surface.setup}`,
      ...(surface.blockers ? [`Human only: ${surface.blockers}`] : []),
    );
  }
  return lines.join("\n");
}

/** What the risk context hands the reviewer for planning: the surfaces the diff points at, and the whole map. */
export function previewPlanningContext(paths: readonly string[]) {
  return {
    likelySurfaces: surfacesForFiles(paths).map((surface) => surface.name),
    ...(touchesSharedUi(paths) ? { sharedUi: "Shared components changed: check them on the surface the diff uses them in, and on one other page." } : {}),
    appMap: renderAppMap(),
  };
}
