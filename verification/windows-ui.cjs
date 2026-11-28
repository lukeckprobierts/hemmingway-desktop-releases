const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

const endpoint = process.env.WEBVIEW_CDP || "http://127.0.0.1:9222";
const version = process.env.HEMMINGWAY_TEST_VERSION;
assert.match(version || "", /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/, "HEMMINGWAY_TEST_VERSION must be an X.Y.Z release version");
const checks = [];
function checked(name) { checks.push(name); console.log("UI PASS " + name); }
const title = `Windows native acceptance ${Date.now()}`;

async function until(probe, message, timeout = 30000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  throw new Error(message);
}

async function installFixture(page) {
  await page.addInitScript(() => {
    function wrap(api) {
      if (!api?.core?.invoke) return api;
      const nativeInvoke = api.core.invoke;
      const update = window.__acceptanceUpdate = {
        actualChecks: 0,
        simulatedChecks: 0,
        simulatedRestarts: 0,
        fixture: null,
      };
      let model = "hemmingway-1.5";
      return {
        ...api,
        event: {
          ...api.event,
          listen(name, listener, options) {
            if (name !== "update") return api.event.listen(name, listener, options);
            update.emit = view => listener({ event: name, payload: view });
            return api.event.listen(name, event => {
              if (!update.fixture) listener(event);
            }, options);
          },
        },
        core: {
          ...api.core,
          async invoke(command, args, options) {
            if (command === "get_config") {
              const config = await nativeInvoke(command, args, options);
              return {
                ...config, onboarding: "done", own_server: true,
                signed_in: false, user: "Native acceptance",
              };
            }
            if (command === "health") return { ok: true, models: [] };
            if (command === "status_notice") return null;
            if (command === "models") return { ids: ["hemmingway-1.5", "hemmingway-1"], pick: model };
            if (command === "set_model") { model = args.id; return model; }
            if (command === "check_for_updates") {
              if (update.fixture) {
                update.simulatedChecks++;
                return new Promise(resolve => { update.complete = resolve; });
              }
              update.actualChecks++;
              const result = await nativeInvoke(command, args, options);
              update.actualResult = result;
              return result;
            }
            if (update.fixture && command === "update_state") return update.fixture;
            if (update.fixture && command === "restart_to_update") {
              update.simulatedRestarts++;
              throw new Error("Hemmingway is still working. Restart when it is done.");
            }
            const result = await nativeInvoke(command, args, options);
            if (command === "save_generated_document") window.__acceptanceSavedFile = result;
            return result;
          },
        },
      };
    }
    if (window.__TAURI__) {
      window.__TAURI__ = wrap(window.__TAURI__);
    } else {
      let bridge;
      Object.defineProperty(window, "__TAURI__", {
        configurable: true,
        get: () => bridge,
        set: api => { bridge = wrap(api); },
      });
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });
}

async function verifyUpdates(page, screenshotDir) {
  const checkButton = page.locator("#s-check-updates");
  const settingsStatus = page.locator("#s-update-status");
  const banner = page.locator("#update-banner");
  const bannerTitle = page.locator("#update-banner-title");
  const restart = page.locator("#update-banner-action");
  const input = page.locator("#input");
  const hiddenRail = page.locator("#unfold");
  const visibleRail = page.locator("#fold");
  const see = async (locator, text, message) => {
    await locator.waitFor({ state: "visible" });
    await until(async () => text.test(await locator.innerText()), message);
  };

  if (!(await hiddenRail.isVisible())) await visibleRail.click();
  await hiddenRail.waitFor();
  await page.keyboard.press("Control+,");
  await page.locator("#sheet").waitFor({ state: "visible" });
  if (!(await checkButton.isVisible())) {
    await page.locator("#s-nav").getByRole("button", { name: "General", exact: true }).click();
  }
  await checkButton.click();
  const nativeResult = await until(() => page.evaluate(() => window.__acceptanceUpdate.actualResult),
    "Manual check did not return from the real Windows updater.", 60000);
  assert.equal(await page.evaluate(() => window.__acceptanceUpdate.actualChecks), 1);
  assert.equal(nativeResult.state, "current", JSON.stringify(nativeResult));
  await see(settingsStatus, /up to date/i, "The app did not show that the manual check found no update.");
  await page.keyboard.press("Escape");
  await page.locator("#sheet").waitFor({ state: "hidden" });
  checked("manual Check for updates reached the native Windows updater and reported current");

  await page.evaluate(() => {
    const update = window.__acceptanceUpdate;
    update.fixture = { state: "current", version: "", message: "" };
  });
  await hiddenRail.click();
  await page.locator("#profile").click();
  await page.locator("#menu").getByText("Check for updates", { exact: true }).click();
  await until(() => page.evaluate(() => window.__acceptanceUpdate.simulatedChecks === 1),
    "The account-menu updater did not start.");

  const paint = async (state, version = "", message = "", complete = false) => {
    await page.evaluate(({ state, version, message, complete }) => {
      const update = window.__acceptanceUpdate;
      update.fixture = { state, version, message };
      update.emit(update.fixture);
      if (complete) update.complete(update.fixture);
    }, { state, version, message, complete });
  };

  if (!(await hiddenRail.isVisible())) await visibleRail.click();
  await hiddenRail.waitFor();
  await paint("checking");
  await see(bannerTitle, /checking/i, "Checking status not visible outside the collapsed sidebar.");
  await paint("downloading", "99.0.0");
  await see(bannerTitle, /downloading/i, "Download status not visible outside the collapsed sidebar.");
  await paint("error", "", "Could not check for updates. Try again.", true);
  await see(banner, /could(?: not|n[’']t) check/i, "Check failure did not show an explanation.");
  await banner.getByRole("button", { name: "Try again" }).click();
  await until(() => page.evaluate(() => window.__acceptanceUpdate.simulatedChecks === 2),
    "Retry did not start a new manual check.");

  const width = await page.evaluate(() => innerWidth);
  const height = await page.evaluate(() => innerHeight);
  await page.setViewportSize({ width: 640, height: 480 });
  await paint("ready", "99.0.0", "", true);
  await see(banner, /99\.0\.0/, "The ready banner did not identify the downloaded version.");
  assert.match(await restart.innerText(), /restart/i);
  assert.ok(await restart.isEnabled());
  const bounds = await banner.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 640, "Update banner must fit the narrow window with the sidebar collapsed");
  const bannerScreenshot = await page.screenshot({ path: path.join(screenshotDir, "update-ready-collapsed-sidebar.png") });
  assert.ok(bannerScreenshot.length < 500000, "Acceptance screenshot unexpectedly large");
  console.log("UPDATE_BANNER_PNG " + bannerScreenshot.toString("base64"));

  const draft = "Save the last change before restarting.";
  await input.evaluate((element, value) => { element.value = value; }, draft);
  await restart.click();
  await until(() => page.evaluate(() => window.__acceptanceUpdate.simulatedRestarts === 1),
    "Restart did not issue the guarded native command.");
  await page.getByText(/still working/i).filter({ visible: true }).first().waitFor();
  await page.locator("#update-banner[data-state=ready]").waitFor({ state: "visible" });
  await until(() => restart.isEnabled(), "Busy refusal should leave the ready update actionable");
  assert.equal(await input.inputValue(), draft);
  assert.equal(await page.evaluate(() => Drafts.get(draftKey())), draft,
    "Restart must synchronously persist unsent text before calling the native command");
  await page.setViewportSize({ width, height });
  checked("WebView2 update progress, retryable error, collapsed-sidebar ready banner and busy draft recovery (synthetic update states)");
}

async function run(browser) {
  const page = await until(async () => {
    for (const page of browser.contexts().flatMap(context => context.pages())) {
      const hasNativeBridge = await page.evaluate(() =>
        typeof window.__TAURI__?.core?.invoke === "function").catch(() => false);
      if (hasNativeBridge) return page;
    }
    return null;
  }, "Installed Hemmingway WebView2 page did not expose its native bridge.");
  page.setDefaultTimeout(15000);
  const config = await page.evaluate(async () => {
    const { os, version, signed_in } = await window.__TAURI__.core.invoke("get_config");
    return { os, version, signed_in, userAgent: navigator.userAgent };
  });
  assert.equal(config.os, "windows");
  assert.equal(config.version, version);
  assert.equal(config.signed_in, false);
  assert.match(config.userAgent, /Windows.*(?:Chrome|Edg)\//);
  checked("unmodified installed Windows bridge and signed-out configuration");

  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await installFixture(page);
  await page.locator("html.native-refined.win").waitFor();
  await page.getByRole("heading", { name: "What are you writing today?" }).waitFor();
  await page.locator("#onboard").waitFor({ state: "hidden" });
  const screenshotDir = path.join(process.env.RUNNER_TEMP || require("node:os").tmpdir(), "hemmingway-windows-ui");
  await fs.mkdir(screenshotDir, { recursive: true });

  const input = page.locator("#input");
  const draft = "Keep this draft.";
  await input.fill(draft);
  await page.locator(".surprise-starter").click();
  const seeded = await input.inputValue();
  assert.ok(seeded.startsWith(draft) && seeded.length > draft.length, "Surprise should append without replacing the draft");
  checked("native writing home and Surprise draft preservation");

  const modelButton = page.locator("#model");
  await until(async () => (await modelButton.getAttribute("aria-label") || "").includes("Hemmingway-1.5"),
    "The synthetic model catalogue did not reach the installed UI.");
  await modelButton.click();
  assert.equal(await page.locator(".compact-thinking-choice").count(), 4);
  const model = page.getByRole("radio", { name: "Hemmingway-1", exact: true });
  await model.click();
  await until(async () => await model.getAttribute("aria-checked") === "true", "The selected model was not reflected.");
  const thinking = page.getByRole("radio", { name: "Low", exact: true });
  await thinking.click();
  await until(async () => await thinking.getAttribute("aria-checked") === "true", "The selected thinking level was not reflected.");
  await page.getByRole("button", { name: "Close model options" }).click();
  assert.match(await modelButton.getAttribute("aria-label"), /Hemmingway-1.*Low/);
  checked("compact model and native thinking selection");

  const rail = page.locator("#rail");
  if (await page.locator("#unfold").isVisible()) await page.locator("#unfold").click();
  await rail.locator("[data-view=inbox]").waitFor();
  await rail.locator("[data-view=automations]").waitFor();
  await rail.locator("[data-view=activity]").waitFor();
  const projects = rail.locator(".rail-group").filter({ has: page.locator("summary", { hasText: "Projects" }) });
  const projectsHeading = projects.locator("summary");
  const wasOpen = await projects.evaluate(element => element.open);
  await projectsHeading.click();
  assert.equal(await projects.evaluate(element => element.open), !wasOpen);
  await projectsHeading.click();
  assert.equal(await projects.evaluate(element => element.open), wasOpen);
  for (const theme of ["dark", "light", "system"]) {
    const control = rail.locator(`#web-appearance [data-appearance=${theme}]`);
    await control.click();
    await until(async () => await control.getAttribute("aria-pressed") === "true", `Theme selection did not update to ${theme}.`);
  }
  await page.locator("#fold").click();
  await page.locator("#unfold").waitFor();
  assert.equal(await input.inputValue(), seeded);
  await page.locator("#unfold").click();
  checked("native sidebar navigation, collapsible Projects, theme selection and draft retention");

  await page.keyboard.press("Control+,");
  await page.locator("#sheet").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await page.locator("#sheet").waitFor({ state: "hidden" });
  await page.keyboard.press("Control+n");
  await until(() => input.evaluate(element => document.activeElement === element), "New chat keyboard shortcut did not focus the composer.");
  checked("Windows keyboard shortcuts and Settings dismissal");
  await page.screenshot({ path: path.join(screenshotDir, "writing-home.png") });

  await verifyUpdates(page, screenshotDir);

  await page.evaluate(documentTitle => {
    S.turns = [{
      asked: "Draft a report.", said: "The Windows acceptance paragraph can be annotated.",
      steps: [{
        name: "create_document", ok: true,
        result: JSON.stringify({ document: { format: "pdf", title: documentTitle, sections: [{ type: "paragraph", text: "Native PDF export." }] } }),
      }],
    }];
    render();
  }, title);
  const paragraph = page.locator(".reply[data-annotation-turn] p").first();
  await paragraph.scrollIntoViewIfNeeded();
  await paragraph.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    document.dispatchEvent(new Event("pointerup"));
  });
  await page.locator("#annotation-selection").getByRole("button", { name: "Add comment" }).click();
  const comment = "Tighten this introduction.";
  await page.getByLabel("What would you like to change?").fill(comment);
  await page.getByRole("dialog", { name: "Add a comment" }).getByRole("button", { name: "Add comment" }).click();
  await page.getByRole("button", { name: "1 annotation", exact: true }).click();
  await page.getByRole("dialog", { name: "Annotations" }).getByText(comment, { exact: true }).waitFor();
  await page.screenshot({ path: path.join(screenshotDir, "annotation.png") });
  await page.getByRole("dialog", { name: "Annotations" }).getByRole("button", { name: "Close" }).click();
  checked("installed WebView2 passage selection, comment, and annotation review");

  await page.getByRole("button", { name: "Download .pdf", exact: true }).click();
  const saved = await until(() => page.evaluate(() => window.__acceptanceSavedFile), "Native PDF save did not return a path.");
  assert.ok(path.win32.isAbsolute(saved), "Native save must return an absolute Windows path");
  assert.match(path.win32.basename(saved), /^Hemmingway windows-native-acceptance-\d+\.pdf$/i);
  const pdf = await fs.readFile(saved);
  assert.equal(pdf.subarray(0, 5).toString("ascii"), "%PDF-");
  checked("real Rust save command created a PDF from the document preview card");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({
    result: "PASS", version, checks,
    limits: "Synthetic document, reply, model catalogue and update UI states besides the real manual current-version check. No account sign-in, live model request or simulated-version installation.",
  }));
}

(async () => {
  const browser = await until(() => chromium.connectOverCDP(endpoint, { timeout: 3000 }).catch(() => null),
    "Could not connect to the installed app's WebView2 debugging endpoint.");
  try { await run(browser); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
