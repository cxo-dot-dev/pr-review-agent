import type { PullRequestFile } from "./types";

/** A changed line a human reviewer should look at, and why. */
export interface ReviewFocus {
  path: string;
  line: number;
  why: string;
}

export interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

/** Lines on the new side of a unified diff that GitHub accepts review comments on. */
export function commentableLines(patch: string | undefined): Set<number> {
  const lines = new Set<number>();
  if (!patch) return lines;
  let next = 0;
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(text);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (next === 0 || text.startsWith("-") || text.startsWith("\\")) continue;
    lines.add(next);
    next += 1;
  }
  return lines;
}

/**
 * Turns focus lines into inline review comments. A line GitHub would reject (not in
 * the diff, or an unknown file) is returned separately so the review body can still name it.
 */
export function inlineComments(focus: readonly ReviewFocus[], files: readonly PullRequestFile[]): { comments: InlineComment[]; unplaced: ReviewFocus[] } {
  const byPath = new Map(files.map((file) => [file.filename, commentableLines(file.patch)]));
  const comments: InlineComment[] = [];
  const unplaced: ReviewFocus[] = [];
  for (const item of focus.slice(0, 5)) {
    if (byPath.get(item.path)?.has(item.line)) {
      comments.push({ path: item.path, line: item.line, side: "RIGHT", body: `**Look here:** ${item.why.trim()}` });
    } else {
      unplaced.push(item);
    }
  }
  return { comments, unplaced };
}
