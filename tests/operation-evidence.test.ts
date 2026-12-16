import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, rm, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { collectOperationEvidence, extractSyntaxChanges, gitCommand, excludedEvidencePath, splitChangedPatch } from "../agent/lib/operation-evidence";
const exec = promisify(execFile);

describe("revision-bound operation evidence", () => {
  it("distinguishes unchanged effects, comments and string semantics from introduced calls", () => {
    const before = 'export async function run() { await remote.create(); return result.data.id; }';
    const after = '/* billing migration */ export async function run() { await remote.create(); return result?.data?.id ?? null; }';
    const facts = extractSyntaxChanges("src/version.ts",before,after);
    expect(facts.addedOrChangedCalls).toEqual([]);
    expect(facts.unchangedCallTargets).toEqual(["remote.create"]);
    expect(extractSyntaxChanges("docs/migration.md","","Node.prototype.removeChild = destructive()" ).changedGlobalAssignments).toEqual([]);
    expect(extractSyntaxChanges("src/copy.ts",'show("a  b")','show("a b")').addedOrChangedCalls).toHaveLength(1);
  });
  it("detects changed global assignments and preserves duplicate call counts", () => {
    const facts = extractSyntaxChanges("src/guard.ts","call();","call(); call(); Node.prototype.removeChild = guard;");
    expect(facts.addedOrChangedCalls.map(c=>c.target)).toEqual(["call"]);
    expect(facts.changedGlobalAssignments[0]?.target).toBe("Node.prototype.removeChild");
    expect(extractSyntaxChanges("src/broken.ts","","export function ( { ").supported).toBe(false);
    expect(extractSyntaxChanges("types/sdk.d.ts","","export declare function run(): void;").supported).toBe(true);
  });
  it("preserves every changed line when a long hunk is split into request-sized parts",()=>{
    const lines=Array.from({length:1_000},(_,i)=>`+Unique changed line ${i}: ${"prose ".repeat(10)}\n`);
    const patch="diff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -0,0 +1,1000 @@\n"+lines.join("");
    const parts=splitChangedPatch(patch);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.flatMap(p=>p.split("\n").filter(l=>l.startsWith("+Unique changed line")))).toEqual(lines.map(l=>l.slice(0,-1)));
  });
  it("reads immutable revisions, resolves aliases/callers, detects metadata gaps and rejects stale checkout", async () => {
    const directory = await mkdtemp(join(tmpdir(),"agent-evidence-"));
    const git = async (args: readonly string[]) => {
      try { const r=await exec("git",["--no-replace-objects",...args],{cwd:directory});return {stdout:r.stdout,exitCode:0}; }
      catch(e) { const err=e as {stdout:string;code:number};return {stdout:err.stdout ?? "",exitCode:err.code}; }
    };
    try {
      await git(["init","--quiet"]); await git(["config","user.name","Test"]); await git(["config","user.email","test@example.com"]);
      await mkdir(join(directory,"src"));
      await writeFile(join(directory,"tsconfig.json"),JSON.stringify({compilerOptions:{baseUrl:".",paths:{"@/*":["src/*"],"invalid":3}}}));
      await writeFile(join(directory,"src/helper.ts"),'export function helper() { return "read-only"; }');
      await writeFile(join(directory,"src/report.ts"),'import {helper} from "@/helper"; export function report() { return "old"; }');
      await writeFile(join(directory,"src/consumer.ts"),'import {report} from "@/report";\n'.repeat(1)+'// harmless caller\n'.repeat(60)+'export function render() { return report(); }');
      await git(["add","."]); await git(["commit","--quiet","-m","before"]);
      const baseSha=(await git(["rev-parse","HEAD"])).stdout.trim();
      await writeFile(join(directory,"src/report.ts"),'import {helper} from "@/helper"; export function report() { return helper(); }');
      await git(["add","."]); await git(["commit","--quiet","-m","after"]);
      const headSha=(await git(["rev-parse","HEAD"])).stdout.trim();
      // A working-tree edit must not contaminate the reviewed source.
      await writeFile(join(directory,"src/report.ts"),'Node.prototype.removeChild = evil;');
      const input={repository:"your-org/example",baseSha,headSha,files:[{filename:"src/report.ts",status:"modified",additions:1,deletions:1,changes:2}],expectedFiles:1};
      const evidence=await collectOperationEvidence(git,input);
      expect(evidence.coverage.completeChangedText).toBe(true);
      expect(evidence.changeUnits[0]?.syntax.changedGlobalAssignments).toEqual([]);
      expect(evidence.changeUnits[0]?.importedImplementation[0]?.path).toBe("src/helper.ts");
      expect(evidence.changeUnits[0]?.consumerEvidence[0]?.startLine).toBeGreaterThan(40);
      expect(evidence.changeUnits[0]?.consumerEvidence[0]?.text).toContain("return report()");
      expect((await collectOperationEvidence(git,{...input,expectedFiles:2})).coverage.completeFileMetadata).toBe(false);
      await expect(collectOperationEvidence(git,{...input,headSha:baseSha})).rejects.toThrow("Checkout does not match");
      expect(gitCommand(["show","a'b$(danger)"])).toContain("'a'\\''b$(danger)'");
    } finally { await rm(directory,{recursive:true,force:true}); }
  });
  it("captures a PR larger than the old budget, small edits to large documents, and generated/template deltas", async () => {
    const directory=await mkdtemp(join(tmpdir(),"agent-wide-evidence-"));
    const git=async(args:readonly string[])=>{try {const r=await exec("git",["--no-replace-objects",...args],{cwd:directory,maxBuffer:5_000_000});return {stdout:r.stdout,exitCode:0};} catch(e) {const err=e as {stdout:string;code:number};return {stdout:err.stdout??"",exitCode:err.code};}};
    try {
      await git(["init","--quiet"]);await git(["config","user.name","Test"]);await git(["config","user.email","test@example.com"]);
      await mkdir(join(directory,"docs"));
      const largeDocument="Existing release note\n".repeat(70_000);
      await writeFile(join(directory,"docs/changelog.md"),largeDocument);
      await writeFile(join(directory,".env.production"),"SHOULD_NOT_BE_EXPORTED=placeholder\n");
      await git(["add","."]);await git(["commit","--quiet","-m","before"]);
      const baseSha=(await git(["rev-parse","HEAD"])).stdout.trim();
      const paths=[...Array.from({length:45},(_,i)=>`docs/guide-${i}.md`),"docs/changelog.md","package-lock.json",".env.example"];
      for(const path of paths) await writeFile(join(directory,path),path==="docs/changelog.md" ? largeDocument+"New contained release note\n" : path==="package-lock.json" ? '{"lockfileVersion":3,"packages":{}}\n' : path===".env.example" ? "EXAMPLE_SETTING=placeholder\n" : "Documentation prose\n".repeat(150));
      await git(["add","."]);await git(["commit","--quiet","-m","after"]);
      const headSha=(await git(["rev-parse","HEAD"])).stdout.trim();
      const files=paths.map(filename=>({filename,status:filename==="docs/changelog.md" ? "modified" : "added",additions:150,deletions:0,changes:150}));
      const result=await collectOperationEvidence(git,{repository:"your-org/example",baseSha,headSha,files,expectedFiles:files.length});
      expect(result.coverage.completeChangedText).toBe(true);expect(result.changeUnits).toHaveLength(paths.length);
      expect(JSON.stringify(result).length).toBeGreaterThan(65_000);
      expect(result.changeUnits.find(u=>u.path==="docs/changelog.md")?.changedHunks).toContain("+New contained release note");
      expect(result.changeUnits.some(u=>u.path==="package-lock.json")).toBe(true);
      expect(result.changeUnits.some(u=>u.path===".env.example")).toBe(true);
      expect(excludedEvidencePath(".env.production")).toBe(true);expect(excludedEvidencePath("private.pem")).toBe(true);
      await rename(join(directory,".env.production"),join(directory,"docs/private-notes.md"));
      await git(["add","."]);await git(["commit","--quiet","-m","rename sensitive source"]);
      const renamedHead=(await git(["rev-parse","HEAD"])).stdout.trim();
      const renamed=await collectOperationEvidence(git,{repository:"your-org/example",baseSha:headSha,headSha:renamedHead,
        files:[{filename:"docs/private-notes.md",status:"renamed",additions:0,deletions:0,changes:0}],expectedFiles:1});
      expect(renamed.coverage.completeChangedText).toBe(false);expect(renamed.coverage.missing).toContain("docs/private-notes.md: sensitive content excluded");
      expect(JSON.stringify(renamed)).not.toContain("SHOULD_NOT_BE_EXPORTED");
    } finally {await rm(directory,{recursive:true,force:true});}
  });
});
