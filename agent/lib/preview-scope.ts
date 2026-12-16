import type { PullRequestFile } from "./types";

const UI_EXTENSION = /\.(tsx|jsx|css|scss|sass|less|svg|png|jpe?g|webp|gif|woff2?)$/iu;
const NOT_UI = [
  /^docs\//u,
  /(^|\/)__tests__\//u,
  /(^|\/)tests?\//u,
  /\.(test|spec|stories)\.[^/]+$/u,
  /\.(md|mdx|html|txt)$/iu,
  /^\.github\//u,
  /^prisma\//u,
  /^emails\//u,
];

export interface PreviewScope {
  eligible: boolean;
  reason: string;
  uiFiles: string[];
  /** Next.js app-router pages touched by the diff, as URL patterns (may contain [params]). */
  candidateRoutes: string[];
}

/** Only PRs that change what a user sees get a preview check; docs/test/backend-only PRs are skipped. */
export function previewScope(files: readonly PullRequestFile[]): PreviewScope {
  const uiFiles = files
    .filter((file) => file.status !== "removed")
    .map((file) => file.filename)
    .filter((path) => !NOT_UI.some((pattern) => pattern.test(path)))
    .filter((path) => UI_EXTENSION.test(path) || /^src\/app\//u.test(path));
  const candidateRoutes = [...new Set(uiFiles.map(appRouteFor).filter((route): route is string => route !== null))].slice(0, 10);
  if (uiFiles.length === 0) {
    return { eligible: false, reason: "No user-facing UI files changed.", uiFiles, candidateRoutes };
  }
  return {
    eligible: true,
    reason: `${uiFiles.length} user-facing file(s) changed.`,
    uiFiles: uiFiles.slice(0, 40),
    candidateRoutes,
  };
}

/** `src/app/(signed-in)/(routes)/chat/[uuid]/page.tsx` -> `/chat/[uuid]`. */
export function appRouteFor(path: string): string | null {
  const match = /^(?:src\/)?app\/(?:(.*)\/)?(page|layout|loading|error)\.(tsx|jsx|ts|js)$/u.exec(path);
  if (!match) return null;
  const segments = (match[1] ?? "")
    .split("/")
    .filter(Boolean)
    .filter((segment) => !/^\(.*\)$/u.test(segment) && !segment.startsWith("@") && !segment.startsWith("_"));
  if (segments[0] === "api") return null;
  return `/${segments.join("/")}`;
}
