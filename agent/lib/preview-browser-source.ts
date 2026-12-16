/**
 * Browser daemon run inside the review sandbox while the reviewer model drives
 * the preview. It is fixed code owned by this repository; the model only picks
 * actions. Usage:
 *
 *   node browser.mjs <workDir> <port>
 *
 * Reads <workDir>/config.json ({ baseUrl, startPath, maxMs }), opens the
 * preview, and answers one JSON action per POST on 127.0.0.1:<port>. Each
 * answer describes the page (URL, title, visible text, numbered interactive
 * elements) and names a JPEG of the viewport in <workDir>/out. Evidence
 * screenshots, a recording and <workDir>/out/result.json are written when it
 * gets { "action": "finish" } or its time runs out, and then it exits.
 *
 * Sign-in values arrive only through this process's environment
 * (PREVIEW_LOGIN_EMAIL / PREVIEW_LOGIN_PASSWORD / PREVIEW_LOGIN_CODE). The model asks for one
 * by name ({ "action": "type", "secret": "password" }); the password and the
 * code are removed from every text answer and blurred in every screenshot.
 *
 * Do not use backticks or "${" inside this source: it is a template string.
 */
export const PREVIEW_BROWSER_SOURCE = String.raw`
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile, readdir, rm, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const workDir = process.argv[2];
const port = Number(process.argv[3]);
const require = createRequire(path.join(workDir, "package.json"));
const { chromium } = require("playwright-core");
const config = JSON.parse(await readFile(path.join(workDir, "config.json"), "utf8"));
const outDir = path.join(workDir, "out");
const framesDir = path.join(outDir, "frames");
await rm(outDir, { recursive: true, force: true });
await mkdir(framesDir, { recursive: true });

const started = Date.now();
const ACTION_TIMEOUT = 10000;
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const MAX_ELEMENTS = 80;
const SECRETS = {
  email: process.env.PREVIEW_LOGIN_EMAIL || "",
  password: process.env.PREVIEW_LOGIN_PASSWORD || "",
  code: process.env.PREVIEW_LOGIN_CODE || "",
};
// One-time Clerk sign-in token: opening the sign-in page with it signs the QA user in.
const TICKET = process.env.PREVIEW_CLERK_TICKET || "";
// Never shown to the model. The QA email is not secret: Clerk prints it on screen.
const HIDDEN = [SECRETS.password, SECRETS.code, TICKET].filter((value) => value.length >= 4);

const PROXY_CA_PATHS = [
  process.env.PREVIEW_PROXY_CA_PATH,
  "/etc/pki/ca-trust/source/anchors/vercel-proxy-ca.pem",
  "/usr/local/share/ca-certificates/vercel-proxy-ca.crt",
].filter(Boolean);

/**
 * The sandbox firewall terminates TLS for the preview host so it can add the
 * protection headers, and re-signs it with a per-sandbox CA that Chromium on
 * Linux does not trust. When that CA is present the browser skips certificate
 * checks: the firewall has already verified the real origin.
 */
function behindSandboxFirewall() {
  return PROXY_CA_PATHS.some((file) => existsSync(file));
}

async function launchOptions() {
  if (process.env.PREVIEW_CHROMIUM_PATH) return { executablePath: process.env.PREVIEW_CHROMIUM_PATH, headless: true };
  // Vercel Sandbox is Amazon Linux 2023 but sets none of the env vars
  // @sparticuz/chromium looks for; opt in to its bundled libraries before the require.
  if (!process.env.AWS_LAMBDA_JS_RUNTIME) process.env.AWS_LAMBDA_JS_RUNTIME = "nodejs22.x";
  const sparticuz = require("@sparticuz/chromium");
  const chromiumPkg = sparticuz.default || sparticuz;
  // --single-process suits Lambda but crashes once a run opens several contexts.
  const args = chromiumPkg.args.filter((arg) => arg !== "--single-process");
  return { executablePath: await chromiumPkg.executablePath(), args, headless: true };
}

function ffmpegPath() {
  if (process.env.PREVIEW_FFMPEG_PATH) return process.env.PREVIEW_FFMPEG_PATH;
  try { return require("ffmpeg-static"); } catch { return "ffmpeg"; }
}

/** Start Chromium once outside Playwright after a failed launch, to say how it died. */
function probeChromium(options) {
  const probe = spawnSync(options.executablePath, [...(options.args || []), "--headless=new", "--no-sandbox", "--dump-dom", "about:blank"], {
    encoding: "utf8", timeout: 20000, env: process.env,
  });
  const stderr = String(probe.stderr || "").split("\n").map((line) => line.trim()).filter(Boolean).slice(-3).join(" / ");
  const how = probe.error ? "error " + probe.error.message : probe.signal ? "signal " + probe.signal : "exit " + probe.status;
  const libs = process.env.LD_LIBRARY_PATH ? "LD_LIBRARY_PATH set" : "LD_LIBRARY_PATH unset";
  return "[probe] chromium " + how + "; " + libs + (stderr ? "; stderr: " + stderr : "");
}

/** Playwright's launch error starts with a long command line; the cause is in the [err] and [probe] lines. */
function fatalSummary(message) {
  const lines = String(message || "").replace(/\u001b\[[0-9;]*m/g, "").split("\n");
  const seen = new Set();
  const errors = [];
  let probe = "";
  for (const line of lines) {
    const match = line.match(/\[err\]\s*(.+)$/);
    if (match && !seen.has(match[1])) { seen.add(match[1]); errors.push(match[1]); }
    if (line.startsWith("[probe] ")) probe = line.slice(8);
  }
  const head = lines[0].split(":")[0];
  if (!errors.length && !probe) return short(message, 300);
  return short(head + ": " + [...errors.slice(0, 2), probe].filter(Boolean).join(" | "), 500);
}

function short(value, max) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function redact(value) {
  let text = String(value == null ? "" : value);
  for (const secret of HIDDEN) text = text.split(secret).join("[hidden]");
  return text;
}

// Console errors and failed requests, grouped by the flow the model said it was on.
let currentFlow = "Sign-in";
// The recording starts at the first step outside sign-in, so reviewers see the
// change being validated rather than the login. Null keeps the whole session,
// which is what a failed sign-in needs.
let recordFromMs = null;
const SIGN_IN_FLOW = /^(sign|log)[ -]?in$/iu;
const sinks = {};
function sink() {
  if (!sinks[currentFlow]) sinks[currentFlow] = { consoleErrors: [], failedRequests: [] };
  return sinks[currentFlow];
}

function watch(target) {
  target.on("console", (message) => {
    if (message.type() === "error" && sink().consoleErrors.length < 10) sink().consoleErrors.push(short(redact(message.text()), 240));
  });
  target.on("pageerror", (error) => {
    if (sink().consoleErrors.length < 10) sink().consoleErrors.push(short("Uncaught: " + redact(error.message), 240));
  });
  target.on("requestfailed", (request) => {
    if (sink().failedRequests.length < 10) sink().failedRequests.push(short(request.method() + " " + redact(request.url().split("?")[0]) + " (" + (request.failure() && request.failure().errorText) + ")", 240));
  });
  target.on("response", (response) => {
    if (response.status() >= 500 && sink().failedRequests.length < 10) sink().failedRequests.push(short(response.request().method() + " " + response.url().split("?")[0] + " (HTTP " + response.status() + ")", 240));
  });
}

async function settle(target) {
  await target.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => {});
  await target.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
}

function pathOf(target) {
  const url = target.url();
  return url.startsWith(config.baseUrl) ? url.slice(config.baseUrl.length) || "/" : url.split("?")[0];
}

// Blur any field holding the password or the code, and the box around it, so
// screenshots never show them. Clerk's code field draws each digit in sibling
// elements, hence the parent.
async function maskSecrets(target) {
  if (!HIDDEN.length) return;
  await target.evaluate((hidden) => {
    for (const field of document.querySelectorAll("input, textarea")) {
      const value = field.value || "";
      if (!value || field.type === "password" || !hidden.some((secret) => value.includes(secret))) continue;
      field.style.setProperty("color", "transparent", "important");
      const box = field.parentElement || field;
      box.style.setProperty("filter", "blur(8px)", "important");
    }
  }, HIDDEN).catch(() => {});
}

// Numbers the visible interactive elements in the viewport (data-preview-ref) so
// the model can name one by its number.
async function listElements(target) {
  return target.evaluate((max) => {
    const selector = "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=checkbox], [role=radio], [role=switch], [role=option], [role=combobox], [role=textbox], [contenteditable=true]";
    for (const old of document.querySelectorAll("[data-preview-ref]")) old.removeAttribute("data-preview-ref");
    const items = [];
    for (const el of document.querySelectorAll(selector)) {
      const box = el.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) continue;
      if (box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none") continue;
      const ref = items.length + 1;
      el.setAttribute("data-preview-ref", String(ref));
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute("role") || (tag === "a" ? "link" : tag === "input" ? "input:" + (el.type || "text") : tag);
      const label = el.labels && el.labels[0] ? el.labels[0].innerText : "";
      const name = el.getAttribute("aria-label") || label || (tag === "input" || tag === "textarea" ? "" : el.innerText)
        || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name")
        || (el.getAttribute("autocomplete") === "one-time-code" ? "verification code" : "") || "";
      const item = { ref, role, name: name.replace(/\s+/g, " ").trim().slice(0, 80) };
      if (tag === "input" || tag === "textarea" || tag === "select") {
        item.value = el.type === "password" ? (el.value ? "(filled)" : "") : String(el.value || "").slice(0, 60);
        if (el.getAttribute("placeholder") && item.name !== el.getAttribute("placeholder")) item.placeholder = el.getAttribute("placeholder").slice(0, 60);
      }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") item.disabled = true;
      if (el.getAttribute("aria-expanded")) item.expanded = el.getAttribute("aria-expanded") === "true";
      if (el.checked || el.getAttribute("aria-checked") === "true") item.checked = true;
      items.push(item);
      if (items.length >= max) break;
    }
    return items;
  }, MAX_ELEMENTS).catch(() => []);
}

let browser;
let context;
let page;
let cdp;
let ignoreHTTPSErrors = false;
let observationCount = 0;
let evidenceCount = 0;
let finished = null;
const evidence = [];

async function startScreencast(target) {
  if (cdp) await cdp.send("Page.stopScreencast").catch(() => {});
  cdp = await context.newCDPSession(target);
  cdp.on("Page.screencastFrame", async (frame) => {
    const stamp = String(Date.now() - started).padStart(9, "0");
    await writeFile(path.join(framesDir, "f-" + stamp + ".jpg"), Buffer.from(frame.data, "base64")).catch(() => {});
    await cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: 1280, maxHeight: 800 });
}

async function usePage(target) {
  page = target;
  await target.bringToFront().catch(() => {});
  await startScreencast(target).catch(() => {});
}

async function observe(note) {
  await settle(page);
  await maskSecrets(page);
  observationCount += 1;
  const file = "view-" + String(observationCount).padStart(3, "0") + ".jpg";
  let shot = null;
  try {
    await page.screenshot({ path: path.join(outDir, file), type: "jpeg", quality: 55, timeout: ACTION_TIMEOUT });
    shot = file;
  } catch {}
  const text = await page.locator("body").innerText({ timeout: 3000 }).catch(() => "");
  const elements = (await listElements(page)).map((item) => ({
    ...item,
    name: redact(item.name),
    ...(item.value !== undefined ? { value: redact(item.value) } : {}),
  }));
  const tabs = context.pages().length;
  return {
    ok: true,
    ...(note ? { note: redact(note) } : {}),
    path: redact(pathOf(page)),
    title: short(redact(await page.title().catch(() => "")), 120),
    ...(tabs > 1 ? { tabs } : {}),
    text: short(redact(text), 1500),
    elements,
    shot,
    elapsedMs: Date.now() - started,
  };
}

function target(action) {
  if (action.ref) return page.locator("[data-preview-ref=\"" + Number(action.ref) + "\"]").first();
  if (action.text) return page.getByText(action.text, { exact: false }).filter({ visible: true }).first();
  throw new Error(action.action + " needs ref (an element number) or text");
}

async function screenshot(action) {
  evidenceCount += 1;
  const caption = short(action.caption || "Screenshot", 80);
  const flow = currentFlow;
  const base = "shot-" + String(evidenceCount).padStart(2, "0");
  await maskSecrets(page);
  await page.screenshot({ path: path.join(outDir, base + "-desktop.png"), timeout: ACTION_TIMEOUT });
  evidence.push({ flow, caption, viewport: "desktop", file: base + "-desktop.png", path: pathOf(page) });
  if (action.mobile) {
    const mobile = await browser.newContext({ viewport: MOBILE, ignoreHTTPSErrors, isMobile: true, hasTouch: true, deviceScaleFactor: 2, storageState: await context.storageState() });
    try {
      const mobilePage = await mobile.newPage();
      await mobilePage.goto(page.url(), { waitUntil: "domcontentloaded", timeout: 30000 });
      await settle(mobilePage);
      await maskSecrets(mobilePage);
      await mobilePage.screenshot({ path: path.join(outDir, base + "-mobile.png"), timeout: ACTION_TIMEOUT });
      evidence.push({ flow, caption, viewport: "mobile", file: base + "-mobile.png", path: pathOf(page) });
    } finally {
      await mobile.close().catch(() => {});
    }
  }
  return "Saved screenshot \"" + caption + "\" for flow \"" + flow + "\"" + (action.mobile ? " (desktop and mobile)." : ".");
}

// Signs the current user out and signs in as another test account with a one-time
// Clerk sign-in token. The token comes from the tool, never from the model.
async function signInAs(action) {
  if (typeof action.ticket !== "string" || action.ticket.length < 8) throw new Error("No sign-in token for that account.");
  HIDDEN.push(action.ticket);
  const signInPath = config.signInPath || config.startPath || "/sign-in";
  await context.clearCookies();
  await page.goto(config.baseUrl + signInPath + (signInPath.includes("?") ? "&" : "?") + "__clerk_ticket=" + encodeURIComponent(action.ticket), { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForURL((url) => !url.pathname.startsWith(signInPath) && !url.searchParams.has("__clerk_ticket"), { timeout: 20000 }).catch(() => {});
  if (page.url().includes("__clerk_ticket") || new URL(page.url()).pathname.startsWith(signInPath)) {
    throw new Error("The sign-in token for the " + short(action.label || "other", 40) + " account was not accepted; the page is still the sign-in page.");
  }
  return "Signed in as the " + short(action.label || "other", 40) + " account.";
}

async function act(action) {
  if (action.flow) currentFlow = short(action.flow, 80);
  if (recordFromMs === null && !SIGN_IN_FLOW.test(currentFlow)) recordFromMs = Date.now() - started;
  switch (action.action) {
    case "look":
      return "";
    case "goto": {
      if (typeof action.path !== "string" || !/^\/(?!\/)/.test(action.path)) throw new Error("goto needs a same-origin path that starts with /");
      await page.goto(config.baseUrl + action.path, { waitUntil: "domcontentloaded", timeout: 30000 });
      return "";
    }
    case "click":
      // Like computer use: click where the model saw something in the screenshot.
      if (!action.ref && !action.text && Number.isFinite(action.x) && Number.isFinite(action.y)) {
        await page.mouse.click(Math.min(Math.max(Number(action.x), 0), DESKTOP.width - 1), Math.min(Math.max(Number(action.y), 0), DESKTOP.height - 1));
        return "";
      }
      await target(action).click({ timeout: ACTION_TIMEOUT });
      return "";
    case "type": {
      let value = action.text;
      if (action.secret) {
        value = SECRETS[action.secret];
        if (!value) throw new Error("No " + action.secret + " is configured for the preview sign-in.");
      }
      if (typeof value !== "string") throw new Error("type needs text or secret");
      // Without ref, type into whatever has focus (for example a field Clerk focused itself).
      const field = action.ref ? target({ action: "type", ref: action.ref }) : null;
      if (field) {
        await field.click({ timeout: ACTION_TIMEOUT });
        if (action.clear !== false) {
          await page.keyboard.press("ControlOrMeta+A").catch(() => {});
          await page.keyboard.press("Backspace").catch(() => {});
        }
      }
      await page.keyboard.type(value, { delay: 30 });
      if (action.submit) await page.keyboard.press("Enter");
      return action.secret ? "Typed the configured " + action.secret + "." : "";
    }
    case "press":
      if (typeof action.key !== "string" || !/^[A-Za-z0-9+]{1,30}$/.test(action.key)) throw new Error("press needs a key like Enter, Escape or Tab");
      await page.keyboard.press(action.key);
      return "";
    case "scroll":
      if (action.ref) await target(action).scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT });
      else await page.mouse.wheel(0, action.direction === "up" ? -700 : 700);
      return "";
    case "sign_in_as":
      return signInAs(action);
    case "back":
      await page.goBack({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
      return "";
    case "wait":
      await page.waitForTimeout(Math.min(Math.max(Number(action.seconds) || 2, 1), 10) * 1000);
      return "";
    case "switch_tab": {
      const pages = context.pages();
      const next = pages[Math.min(Math.max(Number(action.tab) || pages.length, 1), pages.length) - 1];
      if (next !== page) await usePage(next);
      return "";
    }
    case "screenshot":
      return screenshot(action);
    default:
      throw new Error("Unknown action " + action.action);
  }
}

async function encodeVideo() {
  const video = {};
  const all = (await readdir(framesDir).catch(() => [])).filter((name) => name.endsWith(".jpg")).sort();
  const stampOf = (name) => Number(name.split("-")[1].replace(".jpg", ""));
  // Keep the last frame before the cut too: it shows the page the first step starts from.
  const cut = recordFromMs === null ? 0 : all.findIndex((name) => stampOf(name) >= recordFromMs);
  const trimmed = cut > 0 ? all.slice(cut - 1) : all;
  // A page that barely changed after sign-in yields too few frames; then keep everything.
  const frames = trimmed.length >= 2 ? trimmed : all;
  if (frames.length < 2) return { error: "Too few frames were captured to make a recording." };
  const times = frames.map(stampOf);
  if (frames !== all) video.startsAfterMs = times[0];
  const lines = [];
  for (let index = 0; index < frames.length; index += 1) {
    const next = times[index + 1] ?? times[index] + 1500;
    const seconds = Math.min(Math.max((next - times[index]) / 1000, 0.04), 2);
    lines.push("file '" + path.join(framesDir, frames[index]) + "'", "duration " + seconds.toFixed(3));
  }
  lines.push("file '" + path.join(framesDir, frames[frames.length - 1]) + "'");
  const list = path.join(framesDir, "frames.txt");
  await writeFile(list, lines.join("\n"));
  const ffmpeg = ffmpegPath();
  const mp4 = spawnSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list,
    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=12", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-movflags", "+faststart",
    path.join(outDir, "recording.mp4")], { encoding: "utf8", timeout: 120000 });
  if (mp4.status === 0) video.mp4 = "recording.mp4";
  const gif = spawnSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list,
    "-vf", "fps=6,scale=720:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer",
    path.join(outDir, "recording.gif")], { encoding: "utf8", timeout: 120000 });
  if (gif.status === 0) {
    // GitHub's image proxy refuses large files; shrink long recordings.
    if ((await stat(path.join(outDir, "recording.gif"))).size > 4500000) {
      spawnSync(ffmpeg, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list,
        "-vf", "fps=3,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse",
        path.join(outDir, "recording.gif")], { encoding: "utf8", timeout: 120000 });
    }
    if ((await stat(path.join(outDir, "recording.gif"))).size <= 4500000) video.gif = "recording.gif";
  }
  if (!video.mp4 && !video.gif) video.error = short("Could not encode the recording: " + (mp4.stderr || mp4.error || gif.stderr || ""), 200);
  return video;
}

// Writes result.json once, closes the browser and lets the process exit.
function finish(reason) {
  if (finished) return finished;
  finished = (async () => {
    if (cdp) await cdp.send("Page.stopScreencast").catch(() => {});
    let lastView = null;
    if (page) {
      await maskSecrets(page);
      lastView = await page.screenshot({ path: path.join(outDir, "last-view.png"), timeout: ACTION_TIMEOUT }).then(() => "last-view.png", () => null);
    }
    const video = await encodeVideo().catch((error) => ({ error: short("Could not encode the recording: " + error.message, 200) }));
    if (browser) await browser.close().catch(() => {});
    await rm(framesDir, { recursive: true, force: true });
    const result = { reason, evidence, sinks, video, lastView, lastPath: page ? redact(pathOf(page)) : null, durationMs: Date.now() - started };
    await writeFile(path.join(outDir, "result.json"), JSON.stringify(result, null, 2));
    setTimeout(() => process.exit(0), 200);
    return result;
  })();
  return finished;
}

let queue = Promise.resolve();
async function handle(body) {
  const action = JSON.parse(body || "{}");
  if (finished || action.action === "finish") {
    const result = await finish(finished ? "already finished" : "finished");
    return { ok: true, finished: true, result };
  }
  let note = "";
  try {
    note = await act(action);
  } catch (error) {
    const view = await observe("");
    return { ...view, ok: false, error: short(redact(String(error.message || error).split("\n")[0]), 300) };
  }
  return observe(note);
}

try {
  const options = await launchOptions();
  try {
    browser = await chromium.launch(options);
  } catch (error) {
    error.message = String(error.message || "") + "\n" + probeChromium(options);
    throw error;
  }
  ignoreHTTPSErrors = behindSandboxFirewall();
  context = await browser.newContext({ viewport: DESKTOP, ignoreHTTPSErrors });
  context.on("page", (opened) => watch(opened));
  const first = await context.newPage();
  await usePage(first);
  const startPath = config.startPath || "/";
  const startUrl = config.baseUrl + startPath + (TICKET ? (startPath.includes("?") ? "&" : "?") + "__clerk_ticket=" + encodeURIComponent(TICKET) : "");
  await first.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  if (TICKET) {
    // Clerk redirects away from the sign-in page once the ticket is accepted.
    await first.waitForURL((url) => !url.pathname.startsWith(startPath) && !url.searchParams.has("__clerk_ticket"), { timeout: 20000 }).catch(() => {});
  }
} catch (error) {
  await writeFile(path.join(outDir, "result.json"), JSON.stringify({ fatal: fatalSummary(error.message), evidence: [], sinks: {}, video: {} }));
  await writeFile(path.join(workDir, "ready.json"), JSON.stringify({ fatal: fatalSummary(error.message) }));
  process.exit(1);
}

setTimeout(() => { finish("time limit reached"); }, Number(config.maxMs) || 600000).unref();

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    const run = queue.then(() => handle(body));
    queue = run.catch(() => {});
    run.then(
      (answer) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(answer)); },
      (error) => { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, error: short(redact(error.message), 300) })); },
    );
  });
});
server.listen(port, "127.0.0.1", async () => {
  await writeFile(path.join(workDir, "ready.json"), JSON.stringify({ ok: true }));
});
`;

/**
 * Sends one action to the daemon and prints its JSON answer. Usage:
 *
 *   node client.mjs <port> <requestFile>
 */
export const PREVIEW_CLIENT_SOURCE = String.raw`
import { readFile } from "node:fs/promises";
const [port, file] = process.argv.slice(2);
try {
  const response = await fetch("http://127.0.0.1:" + port + "/", {
    method: "POST",
    body: await readFile(file, "utf8"),
    signal: AbortSignal.timeout(170000),
  });
  process.stdout.write(await response.text());
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, unreachable: true, error: String(error && error.message || error) }));
}
`;
