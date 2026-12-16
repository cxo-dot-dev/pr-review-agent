import type { GitHubRequester } from "./types";

export interface PreviewDeployment {
  url: string;
  host: string;
  /** `deployment`: GitHub deployment status for this exact commit. `bot_comment`: Vercel's branch alias. */
  source: "deployment" | "bot_comment";
}

interface Deployment {
  id: number;
  sha: string;
  environment?: string | null;
  created_at?: string;
}

interface DeploymentStatus {
  state: string;
  environment_url?: string | null;
  created_at?: string;
}

interface IssueComment {
  body?: string | null;
  user?: { login?: string; type?: string } | null;
  updated_at?: string;
}

/**
 * Find the Vercel preview URL for the exact head commit. GitHub deployment
 * statuses (needs the app's Deployments: read permission) are tied to the
 * commit; Vercel's PR comment is the fallback and names the branch alias,
 * which serves the latest deployment once the Vercel status is green.
 */
export async function findPreviewDeployment(input: {
  request: GitHubRequester;
  owner: string;
  repo: string;
  pullNumber: number;
  sha: string;
  hostSuffixes: readonly string[];
}): Promise<PreviewDeployment | null> {
  const prefix = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
  try {
    const deployments = await input.request<Deployment[]>(
      "GET",
      `${prefix}/deployments?sha=${encodeURIComponent(input.sha)}&per_page=20`,
    );
    const ordered = deployments
      .filter((deployment) => deployment.sha === input.sha && !/production/iu.test(deployment.environment ?? ""))
      .sort((left, right) => (right.created_at ?? "").localeCompare(left.created_at ?? ""));
    for (const deployment of ordered) {
      const statuses = await input.request<DeploymentStatus[]>(
        "GET",
        `${prefix}/deployments/${deployment.id}/statuses?per_page=20`,
      );
      const success = statuses.find((status) => status.state === "success" && status.environment_url);
      const url = success?.environment_url ? allowedPreviewUrl(success.environment_url, input.hostSuffixes) : null;
      if (url) return { url: url.origin, host: url.host, source: "deployment" };
    }
  } catch {
    // Missing Deployments permission or API error: fall back to the Vercel comment.
  }

  try {
    const comments = await input.request<IssueComment[]>(
      "GET",
      `${prefix}/issues/${input.pullNumber}/comments?per_page=100`,
    );
    const vercelComments = comments
      .filter((comment) => /^vercel(\[bot\])?$/iu.test(comment.user?.login ?? ""))
      .sort((left, right) => (right.updated_at ?? "").localeCompare(left.updated_at ?? ""));
    for (const comment of vercelComments) {
      const url = previewUrlFromComment(comment.body ?? "", input.hostSuffixes);
      if (url) return { url: url.origin, host: url.host, source: "bot_comment" };
    }
  } catch {
    // No preview evidence available.
  }
  return null;
}

export function previewUrlFromComment(body: string, hostSuffixes: readonly string[]): URL | null {
  for (const match of body.matchAll(/https:\/\/[a-z0-9.-]+[^\s)"'<>\]]*/giu)) {
    const url = allowedPreviewUrl(match[0], hostSuffixes);
    // Prefer the branch alias (`-git-`), which tracks the newest deployment.
    if (url && url.host.includes("-git-")) return url;
  }
  return null;
}

export function allowedPreviewUrl(raw: string, hostSuffixes: readonly string[]): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (host === "vercel.com" || host.endsWith(".vercel.com")) return null;
  return hostSuffixes.some((suffix) => host.endsWith(suffix.toLowerCase())) ? url : null;
}
