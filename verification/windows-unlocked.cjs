const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { chromium } = require("playwright-core");

const version = process.env.HW_WIN_VERSION;
const root = process.env.HW_WIN_SITE;
const wise = "https://wise.localhost:48852";
const debug = "http://127.0.0.1:9222";
const account = {
  id: "windows-qa", email: "windows-qa@example.test", name: "Windows QA",
  created_at: "2020-01-01T00:00:00Z", email_verified: true,
  plan: "max", wise: true, wise_open: true, wise_url: wise, pricing_unlocked: true,
  models: ["hemmingway-1.5", "hemmingway-1"],
};
const tiers = [
  { plan: "plus", name: "Plus", usd: 20, times: 1 },
  { plan: "pro", name: "Pro", usd: 60, times: 3 },
  { plan: "max", name: "Max", usd: 120, times: 6 },
];
const nativeToken = randomBytes(24).toString("base64url");
const browserToken = randomBytes(24).toString("base64url");
const issued = new Set();
const failedRequests = [];
let usedHandoffs = 0;
let mintedHandoffs = 0;
let currentPhase = "setup";

function phase(label) {
  currentPhase = label;
  console.log("WINDOWS_UNLOCKED_PHASE " + label);
}

function withDeadline(operation, label, ms = 15_000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out: " + label)), ms);
  });
  return Promise.race([Promise.resolve().then(operation), timeout]).finally(() => clearTimeout(timer));
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png",
  ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon",
};

function json(response, status, body, headers = {}) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  response.end(JSON.stringify(body));
}

async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function serve(request, response) {
  const pathname = new URL(request.url, "http://localhost").pathname;
  const native = request.headers.authorization === "Bearer " + nativeToken;
  const web = (request.headers.cookie || "").split("; ").includes("qa-session=" + browserToken);
  switch (pathname) {
    case "/api/auth/sign-in/email": {
      const requestBody = await bodyOf(request);
      if (request.socket.encrypted || requestBody.email !== account.email || requestBody.password !== "synthetic-qa-password") {
        return json(response, 401, {});
      }
      return json(response, 200, { user: account }, { "set-auth-token": nativeToken });
    }
    case "/api/auth/one-time-token/generate": {
      if (!native) return json(response, 401, {});
      const token = randomBytes(24).toString("base64url");
      issued.add(token);
      mintedHandoffs++;
      return json(response, 200, { token });
    }
    case "/api/auth/one-time-token/verify": {
      const requestBody = await bodyOf(request);
      if (!request.socket.encrypted || !issued.delete(requestBody.token)) return json(response, 401, {});
      usedHandoffs++;
      return json(response, 200, { user: account }, {
        "Set-Cookie": "qa-session=" + browserToken + "; Path=/; HttpOnly; Secure; SameSite=Lax",
      });
    }
    case "/api/me":
      return native || web ? json(response, 200, account) : json(response, 401, {});
    case "/api/client/storage-ready":
      return json(response, 200, { protocol: 1, ready: true });
    case "/api/providers":
      return json(response, 200, { providers: [] });
    case "/api/wise/credit":
      if (!web) return json(response, 401, {});
      return json(response, 200, {
        one_plan: true, membership: { plan: "max", name: "Max", source: "stitch" }, tiers,
      });
    case "/api/billing":
      return json(response, 200, {
        plan: "max", access_plan: "max", allowance_plan: "max", stitch_pay: false, plans: [
          { id: "free", name: "Free", price_usd: 0 },
          ...tiers.map(t => ({ id: t.plan, name: t.name, price_usd: t.usd, times: t.times })),
        ],
      });
    case "/api/sync":
      return json(response, 200, { chats: [], turns: [], people: [], memory: [], projects: [], cursor: 0 });
    case "/api/health":
    case "/health":
      return json(response, 200, { ok: true, models: account.models });
    case "/v1/chat/completions":
    case "/api/guest/chat":
      failedRequests.push(pathname);
      return json(response, 403, { error: "Acceptance cannot send a model request." });
  }
  if (pathname.startsWith("/api/")) return json(response, 200, {});
  if (pathname.startsWith("/app/") || pathname.startsWith("/media/")) {
    const relative = pathname === "/app/" ? "app/index.html" : pathname.slice(1);
    const target = path.resolve(root, relative);
    const within = path.relative(root, target);
    if (within.startsWith("..") || path.isAbsolute(within)) return json(response, 404, {});
    const data = await fs.readFile(target).catch(() => null);
    if (data) {
      response.writeHead(200, {
        "Content-Type": MIME[path.extname(target)] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      response.end(data);
      return;
    }
  }
  response.writeHead(404);
  response.end();
}

function handler(request, response) {
  serve(request, response).catch(error => {
    console.error("Fixture request failed", request.method, request.url, error.message);
    if (!response.headersSent) json(response, 500, {});
    else response.end();
  });
}

function listening(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
}

async function until(probe, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await withDeadline(probe, label + " probe", 8_000);
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  throw new Error("Timed out: " + label);
}

function osWindows(pid) {
  const script = [
    "Add-Type @'",
    'using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;',
    'public static class WindowProbe {',
    'private delegate bool Callback(IntPtr h, IntPtr p);',
    '[StructLayout(LayoutKind.Sequential)] private struct Rect { public int Left, Top, Right, Bottom; }',
    '[DllImport("user32.dll")] private static extern bool EnumWindows(Callback f, IntPtr p);',
    '[DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '[DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);',
    '[DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr h, StringBuilder name, int capacity);',
    '[DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr h, StringBuilder text, int capacity);',
    '[DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr h, out Rect r);',
    '[DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr(IntPtr h, int index);',
    '[DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr h, uint command);',
    '[DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr h, int attribute, out int value, int size);',
    'public class WindowInfo {',
    'public string handle { get; set; } public string title { get; set; } public string className { get; set; }',
    'public string style { get; set; } public string extendedStyle { get; set; } public string owner { get; set; }',
    'public int[] bounds { get; set; } public int? cloaked { get; set; }',
    '}',
    'private static string Hex(IntPtr h) { return "0x" + h.ToInt64().ToString("X"); }',
    'private static string Style(IntPtr h, int index) { return "0x" + unchecked((uint)GetWindowLongPtr(h,index).ToInt64()).ToString("X8"); }',
    'public static WindowInfo[] Visible(uint pid) { var found = new List<WindowInfo>();',
    'EnumWindows((h,p) => { uint got; GetWindowThreadProcessId(h,out got);',
    'if (got != pid || !IsWindowVisible(h)) return true;',
    'var title = new StringBuilder(512); var name = new StringBuilder(256);',
    'GetWindowText(h,title,title.Capacity); GetClassName(h,name,name.Capacity);',
    'Rect r; bool bounded = GetWindowRect(h,out r); int d = 0; bool cloaked = DwmGetWindowAttribute(h,14,out d,sizeof(int)) == 0;',
    'found.Add(new WindowInfo { handle = Hex(h), title = title.ToString(), className = name.ToString(),',
    'style = Style(h,-16), extendedStyle = Style(h,-20), owner = Hex(GetWindow(h,4)),',
    'bounds = bounded ? new int[] {r.Left,r.Top,r.Right,r.Bottom} : null, cloaked = cloaked ? (int?)d : null });',
    'return true; }, IntPtr.Zero); return found.ToArray(); } }',
    "'@",
    "ConvertTo-Json -InputObject @([WindowProbe]::Visible(" + pid + ")) -Depth 4 -Compress",
  ].join("\r\n");
  const output = execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  const details = JSON.parse(output.replace(/^\uFEFF/, "").trim());
  console.log("WINDOWS_UNLOCKED_HWND " + JSON.stringify({ phase: currentPhase, windows: details }));
  return details.map(win => win.handle).sort();
}

async function requireOnlyMainWindow(page, label) {
  const windows = await withDeadline(() => page.evaluate(async () =>
    (await window.__TAURI__.window.getAllWindows()).map(current => current.label).sort()
  ), label + " managed Tauri windows");
  console.log("WINDOWS_UNLOCKED_TAURI " + JSON.stringify({ label, windows }));
  assert.deepEqual(windows, ["main"], label + " must expose exactly one managed native window");
}

function allPages(browser) {
  return browser.contexts().flatMap(context => context.pages());
}

async function completeFirstVisit(hosted) {
  await hosted.locator(".sw-veil").waitFor({ state: "hidden" });
  if (await hosted.evaluate(() => localStorage.getItem("hemmingway.wise.18") !== "1")) {
    await hosted.getByRole("button", { name: "I'm 18 or over", exact: true }).click();
  }
  if (await hosted.evaluate(() => localStorage.getItem("hemmingway.wise.rules") !== "1")) {
    await hosted.getByRole("button", { name: "I understand", exact: true }).click();
    await hosted.locator("#dialog").waitFor({ state: "hidden" });
  }
  const info = hosted.locator(".wise-local-card").getByRole("button", { name: "Got it", exact: true });
  if (await info.isVisible()) await info.click();
}

async function test(browser, appPid) {
  phase("find native main WebView2 page");
  const main = await until(async () => {
    for (const page of allPages(browser)) {
      const native = await page.evaluate(() =>
        typeof window.__TAURI__?.core?.invoke === "function").catch(() => false);
      if (native) return page;
    }
    return null;
  }, "real Windows native main WebView2 target");
  main.setDefaultTimeout(25_000);
  phase("read native get_config");
  const initial = await withDeadline(() => main.evaluate(async () => {
    const config = await window.__TAURI__.core.invoke("get_config");
    return { os: config.os, version: config.version, signedIn: config.signed_in, ua: navigator.userAgent };
  }), "native get_config");
  assert.equal(initial.os, "windows");
  assert.equal(initial.version, version);
  assert.equal(initial.signedIn, false);
  assert.match(initial.ua, /Windows.*(?:Chrome|Edg)\//);
  phase("sign in to loopback account via native IPC");
  await withDeadline(() => main.evaluate(({ email }) =>
    window.__TAURI__.core.invoke("auth_sign_in", { email, password: "synthetic-qa-password" }), account), "native sign-in");
  phase("wait for original editor to finish booting");
  await main.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
  const mainInput = main.locator("#input");
  const nativeModel = main.locator("#model");
  await nativeModel.waitFor({ state: "visible" });
  await main.waitForFunction(() => document.activeElement?.id === "input" && document.querySelector("#onboard").hidden);
  phase("verify native account offers Unlocked");
  const nativeUnlocked = await withDeadline(
    () => main.evaluate(() => window.__TAURI__.core.invoke("wise_state")),
    "native Unlocked eligibility"
  );
  assert.equal(nativeUnlocked.open, true, "The synthetic signed-in account must be eligible for Unlocked");
  await main.waitForFunction(() => document.querySelector("#wise").hidden === false);
  phase("record baseline visible Windows HWNDs and managed Tauri windows");
  const win = osWindows(appPid);
  assert.ok(win.length >= 1, "One or more visible HWNDs must belong to the installed app process");
  await requireOnlyMainWindow(main, "before switching");
  const marker = randomBytes(8).toString("hex");
  await main.evaluate(m => { window.__unlockedQaOriginalView = m; }, marker);
  const draft = "Original unsent Windows draft " + marker;
  await mainInput.fill(draft);

  const childTarget = () => allPages(browser).find(page => page.url().startsWith(wise + "/app/"));
  for (const modelReturn of [false, true]) {
    const lap = modelReturn ? "model-return lap" : "explicit-exit lap";
    phase(lap + " enter Unlocked through the native model picker");
    await nativeModel.click();
    await main.getByRole("radio", { name: "Hemmingway-Unlocked", exact: true }).click();
    const hosted = await until(childTarget, "real HTTPS hosted WebView2 child");
    phase(lap + " wait for hosted controls and first-use gates");
    hosted.setDefaultTimeout(25_000);
    const header = hosted.locator("#bar");
    const exit = header.getByRole("button", { name: "Exit Unlocked", exact: true });
    await exit.waitFor();
    await completeFirstVisit(hosted);
    assert.deepEqual(osWindows(appPid), win, "Unlocked must leave the OS window set unchanged");
    await requireOnlyMainWindow(main, lap + " while Unlocked is open");
    phase(lap + " verify hosted IPC isolation");
    const surface = await withDeadline(() => hosted.evaluate(async () => ({
      host: new URL(location.href).origin,
      tauriWindow: window.__TAURI_INTERNALS__.metadata.currentWindow.label,
      tauriView: window.__TAURI_INTERNALS__.metadata.currentWebview.label,
      nativeCommandDenied: await window.__TAURI_INTERNALS__.invoke("get_config").then(() => false, () => true),
    })), lap + " remote IPC denial");
    assert.deepEqual(surface, { host: wise, tauriWindow: "main", tauriView: "unlocked", nativeCommandDenied: true });
    phase(lap + " open Max plans and use Back");
    const max = header.getByRole("button", { name: "Unlocked Max", exact: true });
    await max.waitFor();
    const hostedInput = hosted.locator("#input");
    await hosted.locator("#onboard").waitFor({ state: "hidden" });
    await hostedInput.waitFor({ state: "visible" });
    const hostedDraft = modelReturn ? "Retained hosted Windows draft, second pass." : "Retained hosted Windows draft, first pass.";
    await hostedInput.fill(hostedDraft);
    await max.click();
    await hosted.locator("#pad.plans h1").waitFor();
    const back = header.getByRole("button", { name: "Back from plans", exact: true });
    await back.click();
    await hosted.locator("#pad.plans").waitFor({ state: "hidden" });
    assert.equal(await hostedInput.inputValue(), hostedDraft, "Plans Back must preserve Unlocked draft");
    assert.deepEqual(osWindows(appPid), win, "Opening Plans and returning must keep the native window set");
    await requireOnlyMainWindow(main, lap + " after Plans Back");
    phase(lap + " leave Unlocked and verify original editor");
    if (modelReturn) {
      await hosted.locator("#model").click();
      await hosted.getByRole("radio", { name: "Hemmingway-1", exact: true }).click();
    } else {
      await exit.click();
    }
    await until(() => !childTarget(), "hosted WebView2 child closes");
    assert.equal(await main.evaluate(() => window.__unlockedQaOriginalView), marker, "Standard WebView2 document must remain the original");
    assert.equal(await mainInput.inputValue(), draft, "Standard draft must survive Unlocked");
    assert.deepEqual(osWindows(appPid), win, "Returning to Standard must keep the native window set");
    await requireOnlyMainWindow(main, lap + " after returning to Standard");
  }
  phase("verify active model and both one-time handoffs");
  const model = await withDeadline(() => main.evaluate(() => window.__TAURI__.core.invoke("models")), "native models");
  assert.equal(model.pick, "hemmingway-1");
  assert.equal(mintedHandoffs, 2);
  assert.equal(usedHandoffs, 2);
  assert.deepEqual(failedRequests, []);
  phase("sign out synthetic account");
  await withDeadline(() => main.evaluate(() => window.__TAURI__.core.invoke("auth_sign_out")), "native sign-out");
  console.log("WINDOWS_UNLOCKED_EVIDENCE " + JSON.stringify({
    result: "PASS", version, installerSha256: process.env.HW_WIN_INSTALLER_SHA,
    installedExeSha256: process.env.HW_WIN_EXE_SHA, generatedWebSha256: process.env.HW_WIN_WEB_SHA,
    nativeWindows: process.getSystemVersion?.() || require("node:os").release(),
    browser: "WebView2", originalVisibleHwndCount: win.length, managedNativeWindows: ["main"],
    handoffs: usedHandoffs, model: model.pick,
    checks: ["native model picker on both entries", "isolated hosted app", "Max plans and Back",
      "explicit Exit Unlocked", "return and select Standard model", "both drafts retained", "same native window"],
    limits: "Synthetic localhost account and billing, exact public web snapshot, no paid or production model usage.",
  }));
}

(async () => {
  const guard = setTimeout(() => {
    console.error("WINDOWS_UNLOCKED_TIMEOUT last phase: " + currentPhase);
    process.exit(124);
  }, 165_000);
  const local = http.createServer(handler);
  const hosted = https.createServer({
    pfx: await fs.readFile(process.env.HW_WIN_TEST_PFX), passphrase: "isolated-windows-qa-loopback",
  }, handler);
  let app;
  let browser;
  try {
    phase("start isolated HTTP and HTTPS fixture");
    await listening(local, 48851);
    await listening(hosted, 48852);
    phase("launch installed app and attach WebView2 CDP");
    app = spawn(process.env.HW_WIN_EXE, [], { stdio: "ignore" });
    app.on("error", error => console.error("Could not start the installed candidate", error.message));
    browser = await until(() => chromium.connectOverCDP(debug, { timeout: 2_000 }).catch(() => null), "WebView2 debugging endpoint");
    await test(browser, app.pid);
  } finally {
    try {
      if (browser) await withDeadline(() => browser.close(), "disconnect CDP", 5_000);
    } finally {
      if (app && app.exitCode === null) app.kill();
      local.closeAllConnections();
      hosted.closeAllConnections();
      local.close();
      hosted.close();
      clearTimeout(guard);
    }
  }
})().catch(error => {
  console.error("WINDOWS_UNLOCKED_FAIL phase: " + currentPhase);
  console.error(error);
  process.exitCode = 1;
});
