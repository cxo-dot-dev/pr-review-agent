import { describe, expect, it } from "vitest";
import { evaluateCheckGate, isDocsOnly, onlyMissingDocsOptional } from "../agent/lib/check-gate";
import { RISK_CHECK_NAME } from "../agent/lib/config";

const policy = {
  requiredSuccessChecks: ["lint", "Vercel"],
  allowedNeutralChecks: ["Cursor Bugbot"],
  allowedSkippedChecks: ["Process Merged PR Documentation"],
};

describe("evaluateCheckGate", () => {
  it("accepts required successes and explicitly allowlisted terminal conclusions", () => {
    const result = evaluateCheckGate(
      [
        { id: 1, name: "lint", status: "completed", conclusion: "success" },
        { id: 2, name: "Vercel", status: "completed", conclusion: "success" },
        { id: 3, name: "Cursor Bugbot", status: "completed", conclusion: "neutral" },
        {
          id: 4,
          name: "Process Merged PR Documentation",
          status: "completed",
          conclusion: "skipped",
        },
        { id: 5, name: RISK_CHECK_NAME, status: "queued", conclusion: null },
      ],
      [],
      policy,
    );
    expect(result.ready).toBe(true);
    expect(result.blocking).toEqual([]);
  });

  it("fails closed when a required check is absent", () => {
    const result = evaluateCheckGate(
      [{ id: 1, name: "lint", status: "completed", conclusion: "success" }],
      [],
      policy,
    );
    expect(result.ready).toBe(false);
    expect(result.missing).toEqual(["Vercel"]);
  });

  it("waits for running required checks without telling the author to fix them", () => {
    const result = evaluateCheckGate([
      { id: 1, name: "lint", status: "completed", conclusion: "success" },
      { id: 2, name: "Vercel", status: "in_progress", conclusion: null },
    ], [], policy);
    expect(result).toMatchObject({ ready: false, pending: ["Vercel"], blocking: [] });
  });

  it("waits for pending required commit statuses without reporting a failure", () => {
    const result = evaluateCheckGate([
      { id: 1, name: "lint", status: "completed", conclusion: "success" },
    ], [{ id: 2, context: "Vercel", state: "pending" }], policy);
    expect(result).toMatchObject({ ready: false, pending: ["Vercel"], blocking: [] });
  });

  it("accepts Vercel's per-project status name for a required \"Vercel\" check", () => {
    // Vercel reports "Vercel – my-app" once a repo has more than one linked project.
    const result = evaluateCheckGate([
      { id: 1, name: "lint", status: "completed", conclusion: "success" },
      { id: 3, name: "Vercel Preview Comments", status: "completed", conclusion: "success" },
    ], [{ id: 2, context: "Vercel – my-app", state: "success" }], policy);
    expect(result).toMatchObject({ ready: true, missing: [], blocking: [] });
    expect(result.accepted).toContain("Vercel");
  });

  it("waits on and blocks on a per-project Vercel status like the plain one", () => {
    const lint = { id: 1, name: "lint", status: "completed", conclusion: "success" } as const;
    expect(evaluateCheckGate([lint], [{ id: 2, context: "Vercel – my-app", state: "pending" }], policy))
      .toMatchObject({ ready: false, pending: ["Vercel"], missing: [] });
    expect(evaluateCheckGate([lint], [{ id: 2, context: "Vercel – my-app", state: "failure" }], policy))
      .toMatchObject({ ready: false, blocking: expect.arrayContaining(["Vercel (failure)"]), missing: [] });
  });

  it("still blocks an allowlisted neutral check when its policy requires success", () => {
    const result = evaluateCheckGate([
      { id: 1, name: "lint", status: "completed", conclusion: "success" },
      { id: 2, name: "Vercel", status: "completed", conclusion: "neutral" },
    ], [], { ...policy, allowedNeutralChecks: ["Vercel"] });
    expect(result.ready).toBe(false);
    expect(result.blocking).toContain("Vercel (required success)");
  });

  it("blocks pending, failing, and unknown neutral checks", () => {
    const result = evaluateCheckGate(
      [
        { id: 1, name: "lint", status: "completed", conclusion: "success" },
        { id: 2, name: "Vercel", status: "in_progress", conclusion: null },
        { id: 3, name: "security", status: "completed", conclusion: "failure" },
        { id: 4, name: "mystery", status: "completed", conclusion: "neutral" },
      ],
      [],
      policy,
    );
    expect(result.ready).toBe(false);
    expect(result.pending).toContain("Vercel");
    expect(result.blocking).toContain("security (failure)");
    expect(result.blocking).toContain("mystery (neutral, not on the allowed list)");
  });

  it("uses the latest check run with a given name", () => {
    const result = evaluateCheckGate(
      [
        { id: 1, name: "lint", status: "completed", conclusion: "failure" },
        { id: 5, name: "lint", status: "completed", conclusion: "success" },
        { id: 2, name: "Vercel", status: "completed", conclusion: "success" },
      ],
      [],
      policy,
    );
    expect(result.ready).toBe(true);
  });

  const file = (filename: string) => ({ filename, status: "modified", additions: 1, deletions: 1, changes: 2 });
  const gatePolicy = { ...policy, ignoredChecks: ["Merge gate"], docsOnlyOptionalChecks: ["Vercel"] };
  const green = [
    { id: 1, name: "lint", status: "completed", conclusion: "success" },
    { id: 2, name: "Vercel", status: "completed", conclusion: "success" },
  ] as const;

  it("never waits on the Merge gate status, which waits on this bot", () => {
    const pending = [{ id: 9, context: "Merge gate", state: "pending" }];
    expect(evaluateCheckGate([...green], pending as never, gatePolicy).ready).toBe(true);
    expect(evaluateCheckGate([...green], pending as never, policy).ready).toBe(false);
  });

  it("does not require Vercel on a docs-only PR, and still requires it otherwise", () => {
    const lintOnly = [green[0]];
    const docs = [file("docs/guides/merge-gate.md"), file("docs/guides/merge-gate.html"), file("README.md")];
    expect(isDocsOnly(docs)).toBe(true);
    expect(evaluateCheckGate([...lintOnly], [], gatePolicy, docs).ready).toBe(true);
    const mixed = [...docs, file("src/app/page.tsx")];
    expect(isDocsOnly(mixed)).toBe(false);
    expect(evaluateCheckGate([...lintOnly], [], gatePolicy, mixed).missing).toEqual(["Vercel"]);
    expect(onlyMissingDocsOptional(evaluateCheckGate([...lintOnly], [], gatePolicy), gatePolicy)).toBe(true);
    expect(onlyMissingDocsOptional(evaluateCheckGate([], [], gatePolicy), gatePolicy)).toBe(false);
  });

  describe("skipped jobs", () => {
    // A Quality workflow skips its heavy jobs on docs-only PRs.
    const docs = [file("docs/changelog.md"), file("docs/guides/merge-gate.md")];
    const quality = { id: 77 };
    const run = (id: number, name: string, conclusion: string | null, suite: { id: number } | null = quality) => ({
      id, name, status: conclusion === null ? "in_progress" : "completed", conclusion, check_suite: suite,
    });
    const skippedQuality = [
      run(10, "Detect docs-only changes", "success"),
      run(11, "Workflow validation", "success"),
      run(12, "Static checks", "skipped"),
      run(13, "Typecheck", "skipped"),
      run(14, "Tests (${{ matrix.shard }}/3)", "skipped"),
    ];

    it("accepts jobs CI skipped on a docs-only PR", () => {
      const result = evaluateCheckGate([green[0], ...skippedQuality], [], gatePolicy, docs);
      expect(result.blocking).toEqual([]);
      expect(result.ready).toBe(true);
      expect(result.accepted).toContain("Typecheck (skipped)");
    });

    it("blocks a skip whose workflow run had a failure", () => {
      const runs = [green[0], ...skippedQuality.map((item) =>
        item.name === "Detect docs-only changes" ? { ...item, conclusion: "failure" } : item)];
      const result = evaluateCheckGate(runs, [], gatePolicy, docs);
      expect(result.ready).toBe(false);
      expect(result.blocking).toContain("Detect docs-only changes (failure)");
      expect(result.blocking).toContain("Typecheck (skipped, its workflow run did not pass)");
    });

    it("blocks a skip while its workflow run is still going", () => {
      const runs = [green[0], ...skippedQuality, run(15, "Workflow validation", null)];
      const result = evaluateCheckGate(runs, [], gatePolicy, docs);
      expect(result.ready).toBe(false);
      expect(result.pending).toContain("Workflow validation");
      expect(result.blocking).toContain("Static checks (skipped, its workflow run did not pass)");
    });

    it("ignores failures in other workflow runs, and checks every run when the suite is unknown", () => {
      const other = run(20, "security", "failure", { id: 88 });
      const scoped = evaluateCheckGate([green[0], ...skippedQuality, other], [], gatePolicy, docs);
      expect(scoped.blocking).toEqual(["security (failure)"]);
      const unknown = evaluateCheckGate(
        [green[0], { ...run(12, "Static checks", "skipped"), check_suite: null }, other], [], gatePolicy, docs);
      expect(unknown.blocking).toContain("Static checks (skipped, its workflow run did not pass)");
    });

    it("accepts jobs CI skipped because they don't apply to a code PR", () => {
      const result = evaluateCheckGate(
        [...green, ...skippedQuality], [], gatePolicy, [...docs, file("src/app/page.tsx")]);
      expect(result.blocking).toEqual([]);
      expect(result.ready).toBe(true);
    });

    it("accepts a required check that was skipped cleanly", () => {
      const result = evaluateCheckGate([run(1, "lint", "skipped"), ...skippedQuality], [], gatePolicy, docs);
      expect(result.blocking).toEqual([]);
      expect(result.ready).toBe(true);
    });

    it("blocks a required check skipped after a failure in its workflow run", () => {
      const result = evaluateCheckGate([
        run(1, "lint", "skipped"), run(2, "Install", "failure"), green[1],
      ], [], gatePolicy);
      expect(result.ready).toBe(false);
      expect(result.blocking).toEqual([
        "Install (failure)",
        "lint (required success)",
        "lint (skipped, its workflow run did not pass)",
      ]);
    });

    it("still blocks a workflow run waiting on approval", () => {
      const result = evaluateCheckGate([...green, run(3, "Static checks", "action_required")], [], gatePolicy);
      expect(result.blocking).toEqual(["Static checks (action_required)"]);
    });
  });
});
