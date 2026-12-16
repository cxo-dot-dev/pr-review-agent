import { createHash } from "node:crypto";
import { posix } from "node:path";
import ts from "typescript";
import type { PullRequestFile } from "./types";

export const OPERATION_EVIDENCE_VERSION = "operation-evidence-3";
export type GitReader = (args: readonly string[]) => Promise<{ stdout: string; exitCode: number }>;
export interface SourceExcerpt { path: string; revision: string; startLine: number; text: string }
export interface SyntaxOperation { target: string; line: number; source: string }
export interface OperationUnit {
  id: string; path: string; previousPath: string; status: string;
  surfaceHint: "reference_text" | "test_or_diagnostic" | "implementation" | "configuration_or_unknown";
  changedHunks: string;
  patchPart?: { index: number; count: number };
  syntax: { supported: boolean; addedOrChangedCalls: SyntaxOperation[]; removedOrChangedCalls: SyntaxOperation[];
    unchangedCallTargets: string[]; changedGlobalAssignments: SyntaxOperation[]; exports: string[] };
  importedImplementation: SourceExcerpt[]; consumerEvidence: SourceExcerpt[];
  contextLimits: string[];
}
export interface OperationEvidence {
  version: string; repository: string; baseSha: string; headSha: string; comparisonBaseSha: string;
  files: readonly PullRequestFile[]; changeUnits: OperationUnit[];
  coverage: { completeFileMetadata: boolean; completeChangedText: boolean; missing: string[];
    callerSearch: "bounded static import search; dynamic and transitive consumers are not established";
    testsExecuted: false };
  hash: string;
}
const SHA = /^[a-f0-9]{40}$/u;
export const evidenceLimits = {
  maxSourceBytes: 120_000, maxPatchPartChars: 16_000, maxUnitChars: 50_000,
  maxCollectedChars: 2_000_000, maxUnits: 400,
} as const;
const codePath = (path: string) => /\.[cm]?[jt]sx?$/u.test(path);
const diagnosticPath = (path: string) => /(?:^|\/)(?:tests?|__tests__|fixtures?|scripts)(?:\/|$)|\.(?:test|spec)\.[^/]+$/u.test(path);
export const excludedEvidencePath = (path: string) => /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]+\.(?:pem|key|p12|pfx))$/iu.test(path) && !/(?:^|\/)\.env\.example$/u.test(path);
const safePath = (path: string) => path.length > 0 && !path.startsWith("/") && !path.includes("\0") && !path.split("/").includes("..") && !path.startsWith(".git/");
const printer = ts.createPrinter({ removeComments: true });
const canonical = (node: ts.Node, file: ts.SourceFile) => printer.printNode(ts.EmitHint.Unspecified, node, file).trim();

function sourceFile(path: string, text: string) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true,
    /\.[jt]sx$/u.test(path) ? ts.ScriptKind.TSX : /\.[cm]?js$/u.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
}
function importsForSource(path: string, text: string) {
  return sourceFile(path,text).statements.filter(ts.isImportDeclaration).flatMap(node => {
    if (!ts.isStringLiteral(node.moduleSpecifier)) return [];
    const clause=node.importClause, names=clause?.name ? [clause.name.text] : [], originals=[...names];
    if (clause?.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {names.push(clause.namedBindings.name.text);originals.push(clause.namedBindings.name.text);}
      else for (const e of clause.namedBindings.elements) {names.push(e.name.text);originals.push(e.propertyName?.text ?? e.name.text);}
    }
    return [{specifier:node.moduleSpecifier.text,names,originals}];
  });
}
function syntax(path: string, text: string) {
  const file = sourceFile(path, text);
  const calls: SyntaxOperation[] = [], assignments: SyntaxOperation[] = [], exports: string[] = [], imports: Array<{ specifier: string; names: string[] }> = [];
  const visit = (node: ts.Node) => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) calls.push({ target: canonical(node.expression, file), line, source: canonical(node, file) });
    if (ts.isCallExpression(node) && /^(?:Object\.(?:defineProperty|defineProperties|assign)|Reflect\.(?:set|deleteProperty))$/u.test(canonical(node.expression,file)) && node.arguments[0] && /\b(?:prototype|globalThis|window|document)\b/u.test(canonical(node.arguments[0],file))) {
      assignments.push({target:canonical(node.arguments[0],file),line,source:canonical(node,file)});
    }
    if (ts.isDeleteExpression(node) && /\b(?:prototype|globalThis|window|document)\b/u.test(canonical(node.expression,file))) assignments.push({target:canonical(node.expression,file),line,source:canonical(node,file)});
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const target = canonical(node.left, file);
      if (/\b(?:prototype|globalThis|window|document)\b/u.test(target)) assignments.push({ target, line, source: canonical(node, file) });
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause; const names = clause?.name ? [clause.name.text] : [];
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) names.push(clause.namedBindings.name.text);
        else names.push(...clause.namedBindings.elements.map(e => e.name.text));
      }
      imports.push({ specifier: node.moduleSpecifier.text, names });
    }
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) exports.push(node.name.text);
      if (ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) if (ts.isIdentifier(d.name)) exports.push(d.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  // Syntactic facts are observations, never proof of a callee's authority/effects.
  // Parse without emitting (transpileModule throws for .d.ts inputs). The host
  // can read only this supplied blob, never runtime files or package configs.
  const host: ts.CompilerHost = { getSourceFile: name => name === path ? file : undefined,
    getDefaultLibFileName: () => "", writeFile: () => {}, getCurrentDirectory: () => "",
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    fileExists: name => name === path, readFile: name => name === path ? text : undefined };
  const diagnostics = ts.createProgram([path], { noResolve: true, noLib: true, noEmit: true, allowJs: true }, host).getSyntacticDiagnostics(file);
  return { calls, assignments, exports, imports, supported: !diagnostics.some(d => d.category === ts.DiagnosticCategory.Error) };
}
function difference(a: SyntaxOperation[], b: SyntaxOperation[]) {
  const counts = new Map<string, number>();
  for (const item of b) counts.set(item.source, (counts.get(item.source) ?? 0) + 1);
  return a.filter(item => { const n = counts.get(item.source) ?? 0; if (!n) return true; counts.set(item.source, n - 1); return false; });
}
export function extractSyntaxChanges(path: string, before: string, after: string): OperationUnit["syntax"] {
  if (!codePath(path)) return { supported: false, addedOrChangedCalls: [], removedOrChangedCalls: [], unchangedCallTargets: [], changedGlobalAssignments: [], exports: [] };
  const a = syntax(path, before), b = syntax(path, after);
  const added = difference(b.calls, a.calls), removed = difference(a.calls, b.calls);
  return { supported: a.supported && b.supported,
    addedOrChangedCalls: added.map(c => ({ ...c, source: c.source.slice(0, 700) })),
    removedOrChangedCalls: removed.map(c => ({ ...c, source: c.source.slice(0, 700) })),
    unchangedCallTargets: [...new Set(b.calls.filter(c => !added.includes(c)).map(c => c.target))].sort(),
    changedGlobalAssignments: difference(b.assignments, a.assignments).map(c => ({ ...c, source: c.source.slice(0, 900) })), exports: b.exports };
}
export function shellQuote(value: string) { return `'${value.replaceAll("'", "'\\''")}'`; }
export function gitCommand(args: readonly string[]) {
  return ["git", "--no-pager", "--no-replace-objects", ...args].map(shellQuote).join(" ");
}

// Split at hunk boundaries when possible. Long hunks continue verbatim, with
// their original header repeated; no changed lines are sampled or discarded.
export function splitChangedPatch(patch: string): string[] {
  const start = patch.search(/^@@ /mu);
  if (start < 0 || patch.length <= evidenceLimits.maxPatchPartChars) return [patch];
  const header = patch.slice(0, start), hunks = patch.slice(start).split(/(?=^@@ )/mu), parts: string[] = [];
  let current = header;
  for (const hunk of hunks) {
    if (current.length + hunk.length <= evidenceLimits.maxPatchPartChars) { current += hunk; continue; }
    if (current !== header) { parts.push(current); current = header; }
    if (header.length + hunk.length <= evidenceLimits.maxPatchPartChars) { current += hunk; continue; }
    const end = hunk.indexOf("\n") + 1, hunkHeader = hunk.slice(0,end), prefix = header + hunkHeader;
    current = prefix;
    for (const line of hunk.slice(end).split(/(?<=\n)/u)) {
      if (current.length + line.length > evidenceLimits.maxPatchPartChars && current !== prefix) { parts.push(current); current = prefix; }
      current += line;
    }
    parts.push(current); current = header;
  }
  if (current !== header) parts.push(current);
  return parts;
}

export async function collectOperationEvidence(git: GitReader, input: {
  repository: string; baseSha: string; headSha: string; files: readonly PullRequestFile[]; expectedFiles: number;
  verifyCheckout?: boolean;
}): Promise<OperationEvidence> {
  if (!SHA.test(input.baseSha) || !SHA.test(input.headSha) || !/^[\w.-]+\/[\w.-]+$/u.test(input.repository)) throw new Error("Invalid revision-bound evidence target");
  const required = async (args: readonly string[]) => {
    const r = await git(args); if (r.exitCode) throw new Error(`Git evidence command failed: ${args[0]}`); return r.stdout;
  };
  if (input.verifyCheckout !== false && (await required(["rev-parse", "HEAD"])).trim() !== input.headSha) throw new Error("Checkout does not match the reviewed head");
  const comparisonBaseSha = (await required(["merge-base", input.baseSha, input.headSha])).trim();
  if (!SHA.test(comparisonBaseSha)) throw new Error("Comparison base is unavailable");
  const tree = new Set((await required(["ls-tree", "-rz", "--name-only", input.headSha])).split("\0").filter(Boolean));
  const rawNames = (await required(["diff", "--name-status", "-z", "--find-renames", comparisonBaseSha, input.headSha])).split("\0");
  const changed = new Map<string, { status: string; previousPath: string }>();
  for (let i = 0; i < rawNames.length && rawNames[i];) {
    const status = rawNames[i++]!; const first = rawNames[i++]; if (!first) throw new Error("Incomplete changed-file metadata");
    const path = /^[RC]/u.test(status) ? rawNames[i++] : first;
    if (!path || !safePath(path) || !safePath(first)) throw new Error("Invalid changed path");
    changed.set(path, { status, previousPath: first });
  }
  const expected = new Set(input.files.map(f => f.filename));
  const completeFileMetadata = input.files.length === input.expectedFiles && changed.size === expected.size && [...changed.keys()].every(p => expected.has(p));
  const missing: string[] = completeFileMetadata ? [] : ["Git diff and GitHub file metadata do not agree"];
  const contentCache = new Map<string, string | null>();
  const read = async (revision: string, path: string): Promise<string | null> => {
    if (!safePath(path) || excludedEvidencePath(path)) return null;
    const key = `${revision}:${path}`; if (contentCache.has(key)) return contentCache.get(key)!;
    const size = await git(["cat-file", "-s", key]);
    if (size.exitCode || !/^\d+\s*$/u.test(size.stdout) || Number(size.stdout) > evidenceLimits.maxSourceBytes) { contentCache.set(key, null); return null; }
    const r = await git(["show", key]);
    const text = !r.exitCode && !r.stdout.includes("\0") ? r.stdout : null; contentCache.set(key, text); return text;
  };
  const configText = await read(input.headSha, "tsconfig.json");
  const parsedConfig = configText ? ts.parseConfigFileTextToJson("tsconfig.json", configText).config : undefined;
  const options = parsedConfig && typeof parsedConfig === "object" ? parsedConfig.compilerOptions : undefined;
  const baseUrl = typeof options?.baseUrl === "string" ? options.baseUrl : ".";
  const aliases: Array<[string, string[]]> = options?.paths && typeof options.paths === "object"
    ? Object.entries(options.paths).filter((pair): pair is [string, string[]] => Array.isArray(pair[1]) && pair[1].every(v => typeof v === "string")) : [];
  const resolveImport = (from: string, specifier: string): string | undefined => {
    const roots: string[] = [];
    if (specifier.startsWith(".")) roots.push(posix.normalize(posix.join(posix.dirname(from), specifier)));
    else for (const [pattern, targets] of aliases) {
      const [prefix, suffix] = pattern.split("*");
      if (pattern.includes("*") && specifier.startsWith(prefix!) && specifier.endsWith(suffix ?? "")) {
        const middle = specifier.slice(prefix!.length, suffix ? -suffix.length : undefined);
        roots.push(...targets.map(t => posix.normalize(posix.join(baseUrl, t.replace("*",middle)))));
      } else if (pattern === specifier) roots.push(...targets.map(t => posix.normalize(posix.join(baseUrl,t))));
    }
    for (const root of roots) for (const candidate of [root, ...[".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx", "/index.js"].map(ext => root + ext)]) if (safePath(candidate) && tree.has(candidate)) return candidate;
    return undefined;
  };
  const excerpt = (path: string, text: string, needles: string[]): SourceExcerpt => {
    const file = sourceFile(path, text); let location: number | undefined;
    const find = (node: ts.Node) => {
      if (ts.isImportDeclaration(node)) return;
      if (location === undefined && ts.isIdentifier(node) && needles.includes(node.text)) location = node.getStart(file);
      ts.forEachChild(node, find);
    };
    find(file);
    const lines = text.split("\n"); const at = location === undefined ? 0 : file.getLineAndCharacterOfPosition(location).line;
    return { path, revision: input.headSha, startLine: Math.max(0, at - 6) + 1, text: lines.slice(Math.max(0, at - 6), at + 45).join("\n") };
  };
  const consumerExcerpts = (path: string, text: string, names: string[]): SourceExcerpt[] => {
    const file=sourceFile(path,text), bindings=new Set(names), locations:number[]=[];
    const bindingVisit=(node:ts.Node)=>{
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isCallExpression(node.initializer) && names.includes(canonical(node.initializer.expression,file).split(".")[0]!)) bindings.add(node.name.text);
      ts.forEachChild(node,bindingVisit);
    };
    bindingVisit(file);
    const visit=(node:ts.Node)=>{
      if (ts.isImportDeclaration(node)) return;
      if (ts.isIdentifier(node) && bindings.has(node.text)) locations.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line);
      ts.forEachChild(node,visit);
    };
    visit(file);
    const lines=text.split("\n"), ranges:Array<{start:number;end:number}>=[];
    for(const at of locations) {
      const start=Math.max(0,at-10),end=Math.min(lines.length,at+18),last=ranges.at(-1);
      if(last && start<=last.end) last.end=Math.max(last.end,end); else ranges.push({start,end});
    }
    const selected=ranges.length>3 ? [ranges[0]!,...ranges.slice(-2)] : ranges;
    return selected.map(r=>({path,revision:input.headSha,startLine:r.start+1,text:lines.slice(r.start,Math.min(r.end,r.start+80)).join("\n")}));
  };
  const changeUnits: OperationUnit[] = [];
  let collectedChars = JSON.stringify(input.files).length;
  // Prioritize executable evidence over fixtures/changelogs; ordering is canonical.
  const paths = [...changed.keys()].sort((a,b) => Number(diagnosticPath(a)||a.startsWith("docs/"))-Number(diagnosticPath(b)||b.startsWith("docs/")) || a.localeCompare(b));
  for (const path of paths) {
    if (changeUnits.length >= evidenceLimits.maxUnits) { missing.push(`${path}: change-unit budget exceeded`); continue; }
    const entry = changed.get(path)!;
    if (excludedEvidencePath(path) || excludedEvidencePath(entry.previousPath)) { missing.push(`${path}: sensitive content excluded`); continue; }
    const patch = await required(["diff", "--no-ext-diff", "--no-textconv", "-U3", comparisonBaseSha, input.headSha, "--", `:(literal)${entry.previousPath}`, `:(literal)${path}`]);
    if (/^Binary files .+ differ$/mu.test(patch) || /^GIT binary patch$/mu.test(patch)) { missing.push(`${path}: binary changed content requires human inspection`); continue; }
    // Text coverage is about the diff, not the size of an unchanged source blob.
    // Large changelogs, lockfiles and snapshots need no TypeScript AST parsing.
    const before = !codePath(path) || entry.status.startsWith("A") ? "" : await read(comparisonBaseSha, entry.previousPath);
    const after = !codePath(path) || entry.status.startsWith("D") ? "" : await read(input.headSha, path);
    const facts = extractSyntaxChanges(path, before ?? "", after ?? "");
    const contextLimits: string[] = [];
    if (before === null || after === null) { facts.supported = false; contextLimits.push("Whole implementation unavailable or exceeds syntax budget; inspect surrounding code before clearing low"); }
    const importedImplementation: SourceExcerpt[] = [], consumerEvidence: SourceExcerpt[] = [];
    if (codePath(path) && after !== null && before !== null) {
      const imports = importsForSource(path, after);
      const changedCallRoots = new Set(facts.addedOrChangedCalls.map(c => c.target.split(/[.?[(]/u)[0]));
      for (const imp of imports.filter(i => i.names.some(n => changedCallRoots.has(n)))) {
        const resolved = resolveImport(path, imp.specifier);
        if (!resolved) { contextLimits.push(`Introduced call uses ${imp.specifier}; implementation not supplied`); continue; }
        const text = importedImplementation.length < 3 ? await read(input.headSha,resolved) : null;
        if (text === null) contextLimits.push(`Introduced call import ${resolved} exceeds context budget`);
        else importedImplementation.push(excerpt(resolved,text,imp.originals));
      }
      if (facts.exports.length) {
        const stem = posix.basename(path).replace(/\.[^.]+$/u,"");
        const candidates = await git(["grep", "-l", "-F", "-e", `/${stem}`, "-e", `./${stem}`, input.headSha, "--", "*.ts", "*.tsx", "*.js", "*.mjs"]);
        if (candidates.exitCode > 1) contextLimits.push("Static consumer search unavailable");
        const candidatePaths = candidates.stdout.split("\n").filter(Boolean).map(p => p.slice(input.headSha.length+1)).filter(p => p !== path).sort((a,b) => Number(diagnosticPath(a))-Number(diagnosticPath(b)) || a.localeCompare(b));
        for (const p of candidatePaths.slice(0,6)) {
          const text = await read(input.headSha,p); if (text === null) { contextLimits.push(`${p}: possible consumer unavailable`); continue; }
          const imports = importsForSource(p,text).filter(i => resolveImport(p,i.specifier)===path);
          if (imports.length && consumerEvidence.length<3) consumerEvidence.push(...consumerExcerpts(p,text,imports.flatMap(i=>i.names)).slice(0,3-consumerEvidence.length));
        }
        if (candidatePaths.length > 6) contextLimits.push("Static consumer candidates exceed search budget");
        if (!consumerEvidence.length) contextLimits.push("No direct static consumer established; dynamic/transitive consumers unverified");
      }
    }
    const unit: OperationUnit = { id: `unit-${createHash("sha256").update(path).digest("hex").slice(0,12)}`, path, previousPath: entry.previousPath, status: entry.status,
      surfaceHint: /(?:^|\/)(?:docs?|README|CHANGELOG)(?:\/|\.|$)/iu.test(path) ? "reference_text" : diagnosticPath(path) ? "test_or_diagnostic" : codePath(path) ? "implementation" : "configuration_or_unknown",
      changedHunks: patch, syntax: facts, importedImplementation, consumerEvidence, contextLimits };
    const patches = splitChangedPatch(patch);
    const fileUnits = patches.map((changedHunks,index): OperationUnit => ({...unit, changedHunks,
      id: patches.length === 1 ? unit.id : `${unit.id}-part-${index+1}`,
      ...(patches.length > 1 ? {patchPart:{index:index+1,count:patches.length}} : {})}));
    // Optional surrounding snippets can be reduced, but retain the complete
    // diff and syntax facts, especially global mutations, or report a gap.
    for (const part of fileUnits) {
      if (JSON.stringify(part).length > evidenceLimits.maxUnitChars) {
        part.importedImplementation = []; part.consumerEvidence = [];
        part.contextLimits = [...part.contextLimits,"Surrounding implementation/consumer snippets exceed unit budget; inspect in source"];
      }
      if (JSON.stringify(part).length > evidenceLimits.maxUnitChars) {
        // Repetitive nested call facts can be much larger than the actual diff.
        // Preserve changed text and all global mutations, and explicitly mark
        // syntax context unavailable instead of claiming the file was omitted.
        part.syntax = {...part.syntax,supported:false,addedOrChangedCalls:[],removedOrChangedCalls:[],unchangedCallTargets:[]};
        part.contextLimits = [...part.contextLimits,"Call syntax facts exceed unit budget; inspect changed calls in source before clearing low"];
      }
    }
    const fileChars = fileUnits.reduce((sum,part)=>sum+JSON.stringify(part).length,0);
    if (fileUnits.some(part=>JSON.stringify(part).length > evidenceLimits.maxUnitChars) || collectedChars+fileChars > evidenceLimits.maxCollectedChars || changeUnits.length+fileUnits.length > evidenceLimits.maxUnits) {
      missing.push(`${path}: collected evidence budget exceeded`); continue;
    }
    collectedChars += fileChars; changeUnits.push(...fileUnits);
  }
  const body = { version: OPERATION_EVIDENCE_VERSION, repository: input.repository, baseSha: input.baseSha, headSha: input.headSha, comparisonBaseSha,
    files: [...input.files].sort((a,b) => a.filename.localeCompare(b.filename)), changeUnits, coverage: { completeFileMetadata, completeChangedText: missing.length===0, missing,
      callerSearch: "bounded static import search; dynamic and transitive consumers are not established" as const, testsExecuted: false as const } };
  return { ...body, hash: createHash("sha256").update(JSON.stringify(body)).digest("hex") };
}
