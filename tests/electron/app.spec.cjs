const { test, expect, _electron: electron } = require("@playwright/test");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  readline = require("node:readline");
const { spawn } = require("node:child_process");
const root = path.resolve(__dirname, "../..");
let app, page, temp, server, port, certificate, count, errors, preferences;
test.beforeEach(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "vpnwatch-e2e-"));
  count = 0;
  server = spawn(
    path.join(root, ".build-env/Scripts/python.exe"),
    ["-u", path.join(root, "tests/tls_fixture.py"), temp],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Local TLS server did not start")),
      10000,
    );
    server.stderr.on("data", (data) => reject(new Error(data.toString())));
    readline.createInterface({ input: server.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.port) {
        clearTimeout(timer);
        resolve(message);
      }
      if (message.event === "probe") count++;
    });
  });
  port = ready.port;
  certificate = ready.certificate;
  const profile = path.join(temp, "profile");
  fs.mkdirSync(profile);
  preferences = {
    targets: [`localhost:${port}`],
    interval_sec: 1,
    timeout_sec: 1,
    flap_min_count: 2,
    flap_window_min: 5,
    notify: false,
    sound: false,
    start_minimized: false,
    paused: true,
    theme: "light",
  };
  fs.writeFileSync(
    path.join(profile, "preferences.json"),
    JSON.stringify(preferences),
  );
  app = await electron.launch({
    executablePath: process.env.VPNWATCH_EXECUTABLE || require("electron"),
    args: [
      ...(process.env.VPNWATCH_EXECUTABLE ? [] : [root]),
      `--profile-dir=${profile}`,
    ],
    env: { ...process.env, SSL_CERT_FILE: certificate },
  });
  page = await app.firstWindow();
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await expect(
    page.getByRole("heading", { name: "Всё под наблюдением" }),
  ).toBeVisible();
});
test.afterEach(async () => {
  if (app) await app.close();
  expect(errors).toEqual([]);
  if (server) {
    const finished = new Promise((resolve) => server.once("exit", resolve));
    server.stdin.end();
    await finished;
  }
  const resolved = path.resolve(temp);
  if (
    !resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) ||
    !path.basename(resolved).startsWith("vpnwatch-e2e-")
  )
    throw new Error("Unsafe fixture cleanup");
  fs.rmSync(resolved, { recursive: true, force: true });
});
async function snapshot() {
  return page.evaluate(
    async () => (await window.vpnwatch.bootstrap()).snapshot,
  );
}
async function resume() {
  await page.getByRole("button", { name: "Продолжить", exact: true }).click();
  await expect.poll(async () => (await snapshot()).status).toBe("up");
}
function serverAvailable(available) {
  server.stdin.write(JSON.stringify({ available }) + "\n");
}

test("real trusted TLS, live chart, first failure, outage and recovery history", async () => {
  await resume();
  await expect.poll(() => count).toBeGreaterThan(0);
  await expect(
    page.getByRole("heading", { name: "Соединение в порядке" }),
  ).toBeVisible();
  serverAvailable(false);
  await expect.poll(async () => (await snapshot()).status).toBe("warning");
  await expect(
    page.getByRole("heading", { name: "Одна проверка не прошла" }),
  ).toBeVisible();
  await expect.poll(async () => (await snapshot()).status).toBe("down");
  serverAvailable(true);
  await expect.poll(async () => (await snapshot()).status).toBe("up");
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "История", exact: true })
    .click();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.getByText("Обрыв", { exact: true })).toBeVisible();
  expect((await snapshot()).stats.outages).toBe(1);
});
test("pause stops probes and settings validate without losing saved values", async () => {
  await resume();
  await page.getByRole("button", { name: "Пауза", exact: true }).click();
  const pausedCount = count;
  await new Promise((resolve) => setTimeout(resolve, 1400));
  expect(count).toBe(pausedCount);
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Настройки", exact: true })
    .click();
  await page
    .getByLabel("Проверяемые сайты", { exact: true })
    .fill("https://invalid.example");
  await page
    .getByRole("button", { name: "Сохранить настройки", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("без https://");
  expect(
    (await page.evaluate(() => window.vpnwatch.bootstrap())).preferences
      .targets,
  ).toEqual(preferences.targets);
  await page
    .getByLabel("Проверяемые сайты", { exact: true })
    .fill(`localhost:${port}`);
  await page
    .getByRole("combobox", { name: "Интервал проверок", exact: true })
    .selectOption("4");
  await page
    .getByRole("button", { name: "Сохранить настройки", exact: true })
    .click();
  await expect(
    page.getByText("Настройки сохранены", { exact: true }),
  ).toBeVisible();
  expect(
    (await page.evaluate(() => window.vpnwatch.bootstrap())).preferences
      .interval_sec,
  ).toBe(4);
});
test("window is unloaded in tray and monitoring resumes in a new renderer", async () => {
  await resume();
  const before = count;
  await page.getByRole("button", { name: "В трей", exact: true }).click();
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length),
    )
    .toBe(0);
  await expect.poll(() => count, { timeout: 5000 }).toBeGreaterThan(before);
  const backgroundMetrics = await app.evaluate(({ app }) =>
    app.getAppMetrics().map((item) => ({
      type: item.type,
      memory: item.memory.workingSetSize,
      cpu: item.cpu.percentCPUUsage,
    })),
  );
  expect(backgroundMetrics.some((item) => item.type === "Tab")).toBe(false);
  console.log("Background app metrics", JSON.stringify(backgroundMetrics));
  const newWindow = app.waitForEvent("window");
  await app.evaluate(({ app }) => app.emit("second-instance"));
  page = await newWindow;
  await expect(
    page.getByRole("heading", { name: "Соединение в порядке" }),
  ).toBeVisible();
  expect((await snapshot()).stats.checks).toBeGreaterThan(1);
  const processes = await app.evaluate(({ app }) =>
    app.getAppMetrics().map((item) => ({
      type: item.type,
      memory: item.memory.workingSetSize,
      cpu: item.cpu.percentCPUUsage,
    })),
  );
  console.log("Visible app metrics", JSON.stringify(processes));
});
test("history survives renderer restart, CSV export and folder opening", async () => {
  await resume();
  serverAvailable(false);
  await expect.poll(async () => (await snapshot()).status).toBe("down");
  serverAvailable(true);
  await expect.poll(async () => (await snapshot()).status).toBe("up");
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "История", exact: true })
    .click();
  const exported = path.join(temp, "export.csv");
  await app.evaluate(({ dialog, shell }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    shell.openPath = async () => "";
  }, exported);
  await page.getByRole("button", { name: "Экспорт CSV", exact: true }).click();
  await expect.poll(() => fs.existsSync(exported)).toBe(true);
  expect(fs.readFileSync(exported, "utf8")).toContain("Обрыв");
  await page
    .getByRole("button", { name: "Папка журналов", exact: true })
    .click();
  await app.close();
  app = null;
  const profile = path.join(temp, "profile");
  const saved = JSON.parse(
    fs.readFileSync(path.join(profile, "preferences.json"), "utf8"),
  );
  saved.paused = true;
  fs.writeFileSync(
    path.join(profile, "preferences.json"),
    JSON.stringify(saved),
  );
  app = await electron.launch({
    executablePath: process.env.VPNWATCH_EXECUTABLE || require("electron"),
    args: [
      ...(process.env.VPNWATCH_EXECUTABLE ? [] : [root]),
      `--profile-dir=${profile}`,
    ],
    env: { ...process.env, SSL_CERT_FILE: certificate },
  });
  page = await app.firstWindow();
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "История", exact: true })
    .click();
  await expect(page.locator("tbody tr")).toHaveCount(1);
});
test("light dark responsive layout, zoom and keyboard focus", async () => {
  await resume();
  for (const [width, height, zoom] of [
    [1160, 820, 1],
    [1024, 720, 1],
    [760, 600, 1],
    [1160, 820, 1.5],
  ]) {
    await app.evaluate(
      ({ BrowserWindow }, size) => {
        const window = BrowserWindow.getAllWindows()[0];
        window.setSize(size[0], size[1]);
        window.webContents.setZoomFactor(size[2]);
      },
      [width, height, zoom],
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await expect(
      page.getByRole("button", { name: "Пауза", exact: true }),
    ).toBeVisible();
  }
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setSize(1160, 820);
    window.webContents.setZoomFactor(1);
  });
  await page.keyboard.press("Tab");
  expect(
    await page.evaluate(
      () => getComputedStyle(document.activeElement).outlineStyle,
    ),
  ).toBe("solid");
  await expect
    .poll(async () => (await snapshot()).stats.checks)
    .toBeGreaterThanOrEqual(4);
  await page.evaluate(() => {
    document.activeElement?.blur();
    document.querySelector("main").scrollTop = 0;
  });
  const screenshots = path.join(root, "docs/screenshots");
  fs.mkdirSync(screenshots, { recursive: true });
  await page.screenshot({
    path: path.join(screenshots, "overview-light.png"),
    animations: "disabled",
  });
  await page.getByLabel("Включить тёмную тему").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.screenshot({
    path: path.join(screenshots, "overview-dark.png"),
    animations: "disabled",
  });
});
test("bundled backend, sandbox and full quit releases own processes", async () => {
  const boot = await page.evaluate(() => window.vpnwatch.bootstrap());
  expect(boot.bundled).toBe(!!process.env.VPNWATCH_EXECUTABLE);
  expect(await page.evaluate(() => typeof window.require)).toBe("undefined");
  const pid = await app.evaluate(
    () =>
      process
        ._getActiveHandles()
        .find((handle) =>
          handle.spawnargs?.some((arg) =>
            /worker\.py|vpnwatch-backend\.exe/.test(arg),
          ),
        )?.pid,
  );
  expect(pid).toBeGreaterThan(0);
  const closed = app.waitForEvent("close");
  await page
    .getByRole("button", { name: "Завершить работу", exact: true })
    .click();
  await closed;
  app = null;
  await expect
    .poll(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    })
    .toBe(false);
});

test("startup in tray, saved theme and reopen from second launch", async () => {
  await page.getByLabel("Включить тёмную тему").click();
  await app.close();
  app = null;
  const profile = path.join(temp, "profile");
  const saved = JSON.parse(
    fs.readFileSync(path.join(profile, "preferences.json"), "utf8"),
  );
  saved.start_minimized = true;
  fs.writeFileSync(
    path.join(profile, "preferences.json"),
    JSON.stringify(saved),
  );
  app = await electron.launch({
    executablePath: process.env.VPNWATCH_EXECUTABLE || require("electron"),
    args: [
      ...(process.env.VPNWATCH_EXECUTABLE ? [] : [root]),
      `--profile-dir=${profile}`,
    ],
    env: { ...process.env, SSL_CERT_FILE: certificate },
  });
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length),
    )
    .toBe(0);
  await expect
    .poll(() =>
      app.evaluate(() =>
        process
          ._getActiveHandles()
          .some((handle) =>
            handle.spawnargs?.some((arg) =>
              /worker\.py|vpnwatch-backend\.exe/.test(arg),
            ),
          ),
      ),
    )
    .toBe(true);
  const created = app.waitForEvent("window");
  await app.evaluate(({ app }) => app.emit("second-instance"));
  page = await created;
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(
    page.getByRole("button", { name: "Продолжить", exact: true }),
  ).toBeVisible();
});
test("autostart adapter and outage notification without changing Windows settings", async () => {
  test.skip(
    !process.env.VPNWATCH_EXECUTABLE,
    "Autostart is enabled only in packaged application",
  );
  await app.evaluate(({ app, Notification }) => {
    globalThis.testLogin = null;
    globalThis.testNotifications = [];
    app.getLoginItemSettings = () => ({
      openAtLogin: !!globalThis.testLogin?.openAtLogin,
    });
    app.setLoginItemSettings = (value) => {
      globalThis.testLogin = value;
    };
    Notification.prototype.show = function () {
      globalThis.testNotifications.push(this.body);
    };
  });
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Настройки", exact: true })
    .click();
  await page.getByLabel(/Запускать вместе с Windows/).check();
  const startup = await app.evaluate(() => globalThis.testLogin);
  expect(startup.openAtLogin).toBe(true);
  expect(startup.name).toBe("VpnWatch");
  expect(startup.path.endsWith("VpnWatch.exe")).toBe(true);
  await page.evaluate(() =>
    window.vpnwatch.preferences({ notify: true, sound: false }),
  );
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Обзор", exact: true })
    .click();
  await resume();
  serverAvailable(false);
  await expect.poll(async () => (await snapshot()).status).toBe("down");
  await expect
    .poll(() =>
      app.evaluate(() =>
        globalThis.testNotifications.includes("Связь пропала"),
      ),
    )
    .toBe(true);
  serverAvailable(true);
  await expect.poll(async () => (await snapshot()).status).toBe("up");
  await expect
    .poll(() =>
      app.evaluate(() =>
        globalThis.testNotifications.includes("Связь восстановлена"),
      ),
    )
    .toBe(true);
});

