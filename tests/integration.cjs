const fs = require("fs"),
  path = require("path"),
  os = require("os"),
  net = require("net"),
  http = require("http"),
  cp = require("child_process"),
  assert = require("assert/strict"),
  { createHash, randomBytes } = require("crypto");
const root = path.resolve(__dirname, ".."),
  exe =
    process.env.WORKFLOW_TEST_EXE ||
    path.join(root, "target/debug/workflow.exe");
const playwright = require(
  process.env.WORKFLOW_PLAYWRIGHT || "playwright-core",
);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-test-")),
  data = path.join(temporary, "data"),
  project = path.join(temporary, "sample"),
  gitProject = path.join(temporary, "repository");
const usageRoot = path.join(data, "usage");
const fixtureCredential = randomBytes(24).toString("hex");
const managedFixtureCredential = randomBytes(24).toString("hex");
fs.mkdirSync(usageRoot, { recursive: true });
const usageAuth = {
  loggedIn: true,
  authMethod: "claude.ai",
  email: "fixture@localhost",
  orgId: "fixture",
  configDirectory: usageRoot,
};
fs.writeFileSync(
  path.join(usageRoot, "auth-status.json"),
  JSON.stringify(usageAuth),
);
fs.writeFileSync(
  path.join(usageRoot, ".credentials.json"),
  JSON.stringify({
    claudeAiOauth: {
      accessToken: fixtureCredential,
      expiresAt: Date.now() + 86400000,
    },
  }),
);
let usageStatus = 200,
  usageSwitch = false,
  usageRequests = 0;
fs.mkdirSync(project);
fs.mkdirSync(gitProject);
fs.writeFileSync(path.join(project, "sample.txt"), "alpha\nbeta\n");
const fixtureExe = path.join(temporary, "provider-fixture.exe");
cp.execFileSync(
  "rustc",
  [
    path.join(root, "tests/provider-fixture.rs"),
    "-o",
    fixtureExe,
    "-C",
    "target-feature=+crt-static",
  ],
  {
    cwd: process.env.WORKFLOW_TEST_WORKDIR || root,
    windowsHide: true,
    stdio: "pipe",
  },
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 60000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const r = await fn();
      if (r) return r;
    } catch (e) {
      last = e;
    }
    await sleep(150);
  }
  throw Error("Timeout: " + label + " " + (last?.message || ""));
}
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}
let child,
  browser,
  page,
  server,
  pids = [],
  calls = 0;
async function start(missingProviders = "", profile = data, environment = {}) {
  const port = await freePort();
  const env = {
    ...process.env,
    WORKFLOW_DATA_DIR: profile,
    CODEX_HOME: path.join(profile, "test-codex-home"),
    CLAUDE_CONFIG_DIR: path.join(profile, "test-claude-home"),
    COPILOT_HOME: path.join(profile, "test-copilot-home"),
    GEMINI_CLI_HOME: path.join(profile, "test-gemini-home"),
    WORKFLOW_TEST_MODE: "1",
    WORKFLOW_TEST_PROVIDER: fixtureExe,
    WORKFLOW_TEST_RPC_EXE: exe,
    WORKFLOW_TEST_MISSING_PROVIDERS: missingProviders,
    WORKFLOW_TEST_USAGE_DIR: usageRoot,
    WORKFLOW_TEST_MANAGED_CREDENTIAL: managedFixtureCredential,
    WORKFLOW_TEST_USAGE_URL:
      "http://127.0.0.1:" + server.address().port + "/usage",
    WORKFLOW_TEST_INPUT_DIR: path.join(data, "test-input"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + port,
    ...environment,
  };
  child = cp.spawn(exe, [], {
    cwd: process.env.WORKFLOW_TEST_WORKDIR || root,
    env,
    windowsHide: true,
    stdio: "ignore",
  });
  let errors = "";
  child.on("error", (e) => {
    errors = e.message;
  });
  await until(() => {
    if (errors || child.exitCode !== null)
      throw Error(errors || "Application exited: " + child.exitCode);
    return fs.existsSync(path.join(profile, "ready.json"));
  }, "startup");
  browser = await until(
    () => playwright.chromium.connectOverCDP("http://127.0.0.1:" + port),
    "CDP",
  );
  page = await until(async () => {
    const pages = browser.contexts().flatMap((c) => c.pages());
    for (const p of pages)
      if (await p.evaluate(() => !!window.workflow).catch(() => false))
        return p;
    return null;
  }, "Workflow UI");
  page.on("pageerror", (e) => console.error("UI ERROR", e.message));
  return { port, errors };
}
async function api(domain, action, args = {}) {
  calls++;
  return page.evaluate(
    ({ domain, action, args }) => window.workflow.api(domain, action, args),
    { domain, action, args },
  );
}
async function mcp(sid, method, params = {}, override) {
  const lease = JSON.parse(
    fs.readFileSync(path.join(data, "leases", sid + ".json")),
  );
  return new Promise((resolve, reject) => {
    const socket = net.connect(
      Number(lease.endpoint.split(":").pop()),
      "127.0.0.1",
      () =>
        socket.write(
          JSON.stringify({ ...lease, method, params, ...override }) + "\n",
        ),
    );
    let raw = "";
    socket.setTimeout(25000, () => socket.destroy(Error("MCP timeout")));
    socket.on("data", (b) => {
      raw += b;
      if (raw.includes("\n")) {
        socket.end();
        try {
          resolve(JSON.parse(raw.trim()));
        } catch (e) {
          reject(e);
        }
      }
    });
    socket.on("error", reject);
    socket.on("end", () => {
      if (!raw) resolve({ closed: true });
    });
  });
}
async function stdioMcp(sid, unavailable = false) {
  let leaseFile = path.join(data, "leases", sid + ".json");
  if (unavailable) {
    const lease = JSON.parse(fs.readFileSync(leaseFile, "utf8"));
    lease.endpoint = "127.0.0.1:" + await freePort();
    leaseFile = path.join(temporary, "unavailable-lease.json");
    fs.writeFileSync(leaseFile, JSON.stringify(lease));
  }
  const c = cp.spawn(exe, ["mcp", leaseFile], {
    env: { ...process.env },
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let buffer = "",
    messages = [];
  c.stdout.on("data", (b) => {
    buffer += b;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        messages.push(JSON.parse(line));
      } catch {}
    }
  });
  for (const request of [
    { id: 1, method: "initialize", params: {} },
    { id: 2, method: "tools/list", params: {} },
    {
      id: 3,
      method: "tools/call",
      params: { name: "session_catalog", arguments: {} },
    },
    { id: 4, method: "ping" },
  ])
    c.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n");
  try {
    await until(() => {
      if (c.exitCode !== null)
        throw Error(
          "MCP process exited: " +
            c.exitCode +
            "; responses: " +
            messages.map((m) => m.id).join(","),
        );
      return messages.length >= 4;
    }, "MCP stdio");
  } catch (error) {
    c.stdin.end();
    c.kill();
    throw error;
  }
  assert.equal(
    messages.find((v) => v.id === 1).result.serverInfo.name,
    "workflow",
  );
  assert(
    messages
      .find((v) => v.id === 2)
      .result.tools.some((t) => t.name === "browser_action"),
  );
  const call = messages.find((v) => v.id === 3).result;
  if (unavailable) {
    assert.equal(call.isError, true);
    assert.match(call.content[0].text, /bağlantısı kurulamadı/);
  } else {
    assert.equal(JSON.parse(call.content[0].text).length, 1);
  }
  assert.deepEqual(messages.find((v) => v.id === 4).result, {});
  c.stdin.end();
  await until(() => c.exitCode !== null, "MCP exit");
}
async function stop() {
  if (child && child.exitCode === null) {
    try {
      await api("app", "quit");
    } catch {}
    await until(() => child.exitCode !== null, "window close", 10000);
  }
  try {
    await browser?.close();
  } catch {}
  browser = null;
  page = null;
  child = null;
}
// Opt-in network test. Only the disposable profile receives the real package.
async function testPortableSetup() {
  const profile = path.join(temporary, "portable-profile");
  const launch = () => start("codex,claude,copilot", profile, {WORKFLOW_TEST_RPC_EXE:undefined});
  await launch();
  const dialog=page.locator("#dialog");
  await dialog.getByRole("button",{name:"Next",exact:true}).click();
  const row=dialog.locator(".setup-row").filter({hasText:"Gemini"});
  await row.getByRole("button",{name:"Download",exact:true}).click();
  await dialog.getByText(/google-gemini\/gemini-cli\/releases/).waitFor();
  const status=dialog.locator(".setup-status");
  await dialog.getByRole("button",{name:"Download",exact:true}).click();
  await until(async()=>{
    assert.equal(await dialog.locator(".dialog-error").count(),0);
    return (await status.textContent({timeout:200})).includes("%");
  },"real download progress",60000);
  await row.getByText(/● Installed/).waitFor({timeout:320000});
  const selection=async()=>(await api("app","providers")).find(p=>p.id==="gemini").executable;
  const saved=await selection();
  assert(saved.startsWith(path.join(profile,"portable-cli")+path.sep));
  assert.equal(path.basename(saved),"gemini.js");
  await stop();
  await launch();
  assert.equal(await selection(),saved);
  assert.equal((await api("app","state")).active.length,0);
  await stop();
  console.log("PASS official Gemini package, download progress, verified selection and restart");
}
// Exercise the real setup UI without opening personal browser windows or downloading binaries.
async function testBrowserDownloadLinks(dialog) {
  const urls = {
    Codex: "https://github.com/openai/codex/releases/latest/download/codex-x86_64-pc-windows-msvc.exe.zip",
    "GitHub Copilot": "https://github.com/github/copilot-cli/releases/latest/download/copilot-win32-x64.zip",
    "Gemini CLI": "https://github.com/google-gemini/gemini-cli/releases/latest/download/gemini-cli-bundle.zip",
  };
  const claude = "https://downloads.claude.ai/claude-code-releases";
  await page.evaluate(() => {
    const original = api;
    const test = window.manualLinks = { original, opened: [], installs: 0, lookups: 0 };
    api = async (domain, action, args) => {
      if (domain === "app") {
        if (action === "external") return test.opened.push(args.url);
        if (action === "provider_install") return test.installs++;
        if (action === "claude_download_url" && !args.version) {
          if (test.lookups++) throw Error("version service unavailable");
          return original(domain, action, {version: "1.2.3"});
        }
      }
      return original(domain, action, args);
    };
  });
  try {
    const links = dialog.locator(".setup-downloads .setup-download-link");
    assert.equal(await links.count(), 4);
    assert(await links.evaluateAll(nodes => nodes.every(link =>
      link.getBoundingClientRect().top >= link.previousElementSibling.getBoundingClientRect().bottom)));
    const link = name => dialog.getByLabel(name + " · Download in browser", {exact: true});
    for (const [name, url] of Object.entries(urls)) {
      assert.equal(await link(name).getAttribute("href"), url);
      await link(name).click();
    }
    const direct = link("Claude Code");
    await direct.click();
    await until(async () => (await page.evaluate(() => window.manualLinks.opened.length)) === 4, "Claude download link");
    await direct.click();
    await dialog.getByText("View latest version", {exact:false}).click();
    const version = dialog.getByLabel("Claude Code version");
    await version.fill("../1.2.3");
    await direct.click();
    assert.equal(await version.evaluate(input => input.validity.valid), false);
    await version.fill("1.2.4");
    await direct.click();
    await until(async () => (await page.evaluate(() => window.manualLinks.opened.length)) === 6, "manual Claude version");
    assert.deepEqual(await page.evaluate(() => window.manualLinks.opened), [
      ...Object.values(urls), claude + "/1.2.3/win32-x64/claude.exe", claude + "/latest", claude + "/1.2.4/win32-x64/claude.exe",
    ]);
    assert.equal(await page.evaluate(() => window.manualLinks.installs), 0);
    assert.equal(await links.count(), 4);
    console.log("PASS direct browser links for four providers, Claude fallback and no managed installation");
  } finally {
    await page.evaluate(() => { api = window.manualLinks.original; delete window.manualLinks; });
  }
}
async function testCopilotNpm() {
  const base = path.join(temporary, "copilot-npm");
  const roaming = path.join(base, "roaming");
  const defaultShim = path.join(roaming, "npm", "copilot.cmd");
  const prefix = path.join(base, "global dizin " + String.fromCodePoint(0x131));
  const customShim = path.join(prefix, "copilot.cmd");
  const bin = path.join(base, "bin");
  const editor = path.join(base,"Code","User","globalStorage","github.copilot-chat","copilotCli");
  const helper = path.join(editor,"copilot.ps1");
  fs.mkdirSync(editor,{recursive:true});
  fs.writeFileSync(helper,"throw 'VS Code helper must never be launched'");
  const setupProfile=path.join(base, "test-profile");
  fs.mkdirSync(setupProfile);
  const proxyPort=await freePort();
  const proxy="http://127.0.0.1:"+proxyPort+"/";
  fs.writeFileSync(path.join(setupProfile,"network-fixture.json"),JSON.stringify({mode:"proxy",proxy}));
  const launcher = [
    "@echo off",
    'if not "%~1"=="--version" echo Copilot npm fixture',
    'if not "%~1"=="--version" exit /b 0',
    'if defined WORKFLOW_TEST_MANAGED_CREDENTIAL exit /b 4',
    'if "%~n0"=="codex" echo codex-cli 1.2.3',
    'if "%~n0"=="claude" echo 1.2.3 ^(Claude Code^)',
    'if "%~n0"=="copilot" echo GitHub Copilot CLI 1.2.3.',
    'if "%~n0"=="gemini" echo 1.2.3',
    'exit /b 0', ''
  ].join("\r\n");
  const editorShim=path.join(base,"Code","bin","copilot-shim");
  fs.mkdirSync(editorShim,{recursive:true});
  fs.copyFileSync(fixtureExe,path.join(editorShim,"copilot.exe"));
  for (const dir of [bin, prefix, path.dirname(defaultShim), path.join(base, "local")])
    fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(defaultShim, launcher);
  fs.writeFileSync(customShim, launcher);
  // Shadow other installed CLIs so discovery never runs a personal installation.
  for (const id of ["claude","codex","gemini"])
    fs.writeFileSync(path.join(bin,id+".cmd"),launcher);
  fs.writeFileSync(path.join(bin, "npm.cmd"), '@echo off\r\nnode "%~dp0npm-fixture.cjs" %*\r\nexit /b %errorlevel%\r\n');
  fs.writeFileSync(path.join(bin, "npm-fixture.cjs"), [
    'const fs = require("node:fs"), path = require("node:path");',
    'const args = process.argv.slice(2).join(" ");',
    'const prefix = process.env.NPM_CONFIG_PREFIX;',
    'if (args === "prefix -g") console.log(prefix);',
    'else if (args.startsWith("config get ")) console.log("registry=https://registry.invalid/");',
    'else if (args.startsWith("install -g ")) {',
    '  const id = {"@github/copilot":"copilot","@openai/codex":"codex","@anthropic-ai/claude-code":"claude","@google/gemini-cli":"gemini"}[args.slice(11)];',
    '  if (!id || process.env.HTTPS_PROXY !== ' + JSON.stringify(proxy) + ' || !process.env.NO_PROXY.includes("localhost")) process.exit(2);',
    '  fs.writeFileSync(path.join(prefix, id+".cmd"), ' + JSON.stringify(launcher) + ');',
    '}',
    'else process.exitCode = 1;',
  ].join("\n"));
  await start("", setupProfile, {
    HTTP_PROXY:"", HTTPS_PROXY:"", ALL_PROXY:"", NO_PROXY:"",
    HOME:base,
    PATH: [
      editor,
      editorShim,
      bin,
      path.dirname(process.execPath),
      path.join(process.env.SystemRoot, "System32"),
      path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0"),
    ].join(path.delimiter),
    APPDATA: roaming,
    LOCALAPPDATA: path.join(base, "local"),
    NPM_CONFIG_PREFIX: prefix,
    WORKFLOW_TEST_PROVIDER: undefined,
    WORKFLOW_TEST_RPC_EXE: undefined,
  });
  const dialog = page.locator("#dialog");
  await dialog.getByRole("heading", { name: "Provider setup" }).waitFor();
  await dialog.getByRole("button", { name: "Skip", exact: true }).click();
  const copilot = async () => (await api("app", "providers")).find(p => p.id === "copilot");
  await assert.rejects(api("app","provider_path",{provider:"copilot",path:helper}),/VS Code/);
  assert.equal((await copilot()).executable, defaultShim);
  fs.unlinkSync(defaultShim);
  assert.equal((await copilot()).executable, customShim);
  const login = await api("provider_login", "start", { provider: "copilot" });
  await until(async () => {
    const result = await api("provider_login", "poll", { runId: login.runId, since: 0 });
    return Buffer.from(result.data, "base64").toString().includes("Copilot npm fixture");
  }, "npm Copilot launcher runs");
  await api("provider_login", "close", { runId: login.runId });
  fs.unlinkSync(customShim);
  assert.equal((await copilot()).installed, false);
  const native=path.join(base,"local","GitHubCopilotCLI","copilot.exe");
  fs.mkdirSync(path.dirname(native),{recursive:true});
  fs.copyFileSync(fixtureExe,native);
  assert.equal((await copilot()).executable,native,"native installation without PATH");
  fs.unlinkSync(native);
  const options = (await api("app", "provider_install_options")).copilot;
  assert.equal(options.find(method => method.id === "winget").available, false);
  const nodeSupported = Number(process.versions.node.split(".")[0]) >= 22;
  assert.equal(options.find(method => method.id === "npm").available, nodeSupported);
  await assert.rejects(api("app", "provider_install", { provider: "copilot", method: "npm" }), /önce onayla/);
  for(const provider of ["codex","claude","copilot","gemini"]) {
    await assert.rejects(api("app","provider_install",{provider,method:"portable"}),/önce onayla/);
  }
  await page.locator("#app-settings").click();
  await dialog.getByRole("button", { name: "Provider setup", exact: true }).click();
  await dialog.getByRole("button", { name: "Rescan", exact: true }).click();
  await dialog.locator(".setup-row").filter({ hasText: "GitHub Copilot" })
    .getByText(/Not installed/).waitFor();
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await dialog.getByText(/Windows proxy/).waitFor();
  assert.equal(await dialog.locator(".setup-package").count(),4);
  await testBrowserDownloadLinks(dialog);
  const download = dialog.locator(".setup-row").filter({hasText:"GitHub Copilot"})
    .getByRole("button",{name:"Download",exact:true});
  await download.click();
  await dialog.getByText("https://github.com/github/copilot-cli/releases",{exact:true}).waitFor();
  await dialog.getByRole("button",{name:"Cancel",exact:true}).click();
  assert.equal(fs.existsSync(path.join(setupProfile,"portable-cli")),false);
  const requests = [];
  const gateway=http.createServer();
  gateway.on("connect",(req,socket)=>{
    requests.push(req.url);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  await new Promise((resolve,reject)=>gateway.once("error",reject).listen(proxyPort,"127.0.0.1",resolve));
  try {
    for(const provider of ["codex","claude","copilot","gemini"]) {
      if (provider==="gemini" && !nodeSupported) continue;
      const first=requests.length;
      await assert.rejects(api("app","provider_install",{provider,method:"portable",confirmed:true}),/indirilemedi|407/);
      assert.equal(requests[first],provider==="claude" ? "downloads.claude.ai:443" : "github.com:443");
      assert(!requests.includes("api.github.com:443"));
    }
    assert.equal(fs.existsSync(path.join(setupProfile,"portable-cli")),false);
  } finally {await new Promise(resolve=>gateway.close(resolve));}
  await page.locator("#app-settings").click();
  await dialog.getByRole("button",{name:"Provider setup",exact:true}).click();
  await dialog.getByRole("button",{name:"Next",exact:true}).click();
  const npmRow = dialog.locator(".setup-command").filter({ hasText: "npm.cmd install -g @github/copilot" });
  await npmRow.waitFor();
  const install = npmRow.getByRole("button", { name: "Install", exact: true });
  assert.equal(await install.isEnabled(), nodeSupported);
  if (nodeSupported) {
    await install.click();
    await dialog.getByRole("button", { name: "Install", exact: true }).click();
    await until(() => fs.existsSync(customShim), "confirmed npm installation");
    assert.equal((await copilot()).executable, customShim);
    await dialog.getByText(/Confirm installation/).waitFor({state:"hidden"});
    for (const provider of ["codex","claude","gemini"]) {
      await api("app","provider_install",{provider,method:"npm",confirmed:true});
    }
    for(const p of await api("app","providers")) {
      assert.equal(p.executable,path.join(prefix,p.id+".cmd"));
    }
    const winget = path.join(bin,"winget.cmd");
    fs.writeFileSync(winget,'@echo off\r\nnode "%~dp0winget-fixture.cjs" %*\r\nexit /b %errorlevel%\r\n');
    fs.writeFileSync(path.join(bin,"winget-fixture.cjs"), [
      'const fs = require("node:fs"), path = require("node:path");',
      'const args = process.argv.slice(2);',
      'const id = {"GitHub.Copilot":"copilot","Anthropic.ClaudeCode":"claude","OpenAI.Codex":"codex"}[args[5]];',
      'if (!id || args[0]!=="install" || args.at(-2)!=="--proxy" || args.at(-1)!==' + JSON.stringify(proxy) + ') process.exit(2);',
      'fs.writeFileSync(path.join(__dirname, id+".cmd"), ' + JSON.stringify(launcher) + ');',
      'fs.writeFileSync(path.join(__dirname, id+".installed"), "");',
    ].join("\n"));
    for(const provider of ["codex","claude","copilot"]) {
      await api("app","provider_install",{provider,method:"winget",confirmed:true});
      assert(fs.existsSync(path.join(bin,provider+".installed")));
    }
    // Only WinGet's two "already present" results may trigger recovery.
    for(const [provider,packageName,file] of [
      ["copilot","GitHub.Copilot","copilot.exe"],
      ["claude","Anthropic.ClaudeCode","claude.exe"],
      ["codex","OpenAI.Codex","codex-x86_64-pc-windows-msvc.exe"]
    ]) {
      const installed=path.join(base,"local","Microsoft","WinGet","Packages",
        packageName+"_Microsoft.Winget.Source_8wekyb3d8bbwe",file);
      fs.mkdirSync(path.dirname(installed),{recursive:true});
      fs.copyFileSync(fixtureExe,installed);
      const runInstall=()=>api("app","provider_install",{provider,method:"winget",confirmed:true});
      const selected=async()=>(await api("app","providers")).find(p=>p.id===provider).executable;
      const before=await selected();
      fs.writeFileSync(winget,"@exit /b -1978335215\r\n");
      await assert.rejects(runInstall(),/0x8A150011/);
      assert.equal(await selected(),before);
      fs.writeFileSync(winget,"@exit /b -1978335189\r\n");
      await runInstall();
      assert.equal(await selected(),installed);
      const bad=path.join(bin,provider+".cmd");
      fs.writeFileSync(bad,"@echo unrelated tool 2.3.4\r\n");
      fs.writeFileSync(installed,"not a program");
      await assert.rejects(runInstall(),/WinGet paketi kurulu/);
      assert.equal(await selected(),installed,"failed recovery must not replace the previous selection");
      fs.copyFileSync(fixtureExe,installed);
      fs.writeFileSync(winget,"@exit /b -1978335135\r\n");
      await runInstall();
      assert.equal(await selected(),installed);
    }
    await assert.rejects(api("app","provider_install",{provider:"gemini",method:"winget",confirmed:true}),/geçersiz/);
    fs.writeFileSync(path.join(bin,"npm-fixture.cjs"), [
      'if (process.argv[2]==="config") console.log("registry=https://registry.invalid/");',
      'else { console.error("E407 private-test-detail"); process.exit(1); }',
    ].join("\n"));
    const before=await copilot();
    await assert.rejects(api("app","provider_install",{provider:"copilot",method:"npm",confirmed:true}),
      e=>String(e).includes("407")&&!String(e).includes("private-test-detail"));
    assert.equal((await copilot()).executable,before.executable);
    const bundle=path.join(prefix,"gemini.js");
    fs.writeFileSync(bundle,'console.log("Gemini bundle running")');
    await api("app","provider_path",{provider:"gemini",path:bundle});
    const geminiLogin=await api("provider_login","start",{provider:"gemini"});
    await until(async()=>{
      const poll=await api("provider_login","poll",{runId:geminiLogin.runId,since:0});
      return Buffer.from(poll.data,"base64").toString().includes("Gemini bundle running");
    },"Gemini portable launch via Node");
    await api("provider_login","close",{runId:geminiLogin.runId});
  }
  await stop();
  console.log("PASS editor shim exclusion, native discovery, Copilot login, portable UI, no GitHub REST, four npm, three WinGet installs and verified recovery, redacted failures");
}

async function testVerification() {
  await start();
  const setup = page.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
  if (await setup.isVisible()) await setup.click();
  const sessions = [];
  const items = [{ title: "Build", check: "Run the build and record its exit status." },
    { title: "Browser", check: "Open the sample form, enter text and check the visible result." }];
  const state = id => api("verification", "state", { id });
  const perform = async (id, action, extra = {}) => api("verification", action, { id, revision: (await state(id)).revision, ...extra });
  const select = async id => page.evaluate(async id => { await window.workflow.refresh(); window.workflow.selectSession(id, true); }, id);
  const ready = id => until(async () => !!(await api("chat", "read", { id })).ticket, "verification composer");
  const captureCount = provider => fs.readdirSync(path.join(data, "test-input")).filter(name => name.startsWith(provider + "-verification-")).length;
  const propose = async (s, operation, proposal = items) => {
    const response = await mcp(s.id, "verification_propose", { operation, items: proposal });
    assert(!response.error, response.error);
    assert.deepEqual(Object.keys(response.result).sort(), ["count", "phase"]);
    return state(s.id);
  };
  for (const provider of ["codex", "claude", "copilot"]) {
    const folder = path.join(temporary, provider + "-verification");
    fs.mkdirSync(folder);
    for (const marker of ["chat-terminal-fixture", "verification-terminal-fixture", "verification-tool-approval-fixture"]) fs.writeFileSync(path.join(folder, marker), "");
    if (provider === "codex") fs.writeFileSync(path.join(folder,"codex-mcp-permission-fixture"),"");
    fs.mkdirSync(path.join(folder, "src", "bin"), { recursive: true });
    fs.writeFileSync(path.join(folder, "src", "bin", "sample.txt"), "before\n");
    const project = await api("app", "add_project", { directory: folder });
    const s = await api("app", "create_session", { projectId: project.id, provider, workspaceMode: "isolated", tools: true });
    fs.mkdirSync(path.join(s.directory, "src", "bin"), { recursive: true });
    fs.writeFileSync(path.join(s.directory, "src", "bin", "sample.txt"), "before\n");
    sessions.push(s);
    await select(s.id);
    assert.equal(await page.locator("#verification-panel").isVisible(), false);
    const beforeActive = (await api("app", "state")).active;
    await page.locator("#session-verification-view").click();
    await page.locator("#verification-panel").getByText("Not prepared", { exact: true }).waitFor();
    await page.locator("#session-chat-view").click();
    await page.locator("#session-terminal-view").click();
    await page.locator("#verification-close").click();
    assert.deepEqual((await api("app", "state")).active, beforeActive, "view controls never start a CLI");
    assert.equal((await state(s.id)).phase, "idle");
    await assert.rejects(perform(s.id, "prepare"), /hazır değil/);
    const terminal = await api("terminal", "start", { id: s.id });
    await ready(s.id);
    await select(s.id);
    await page.locator("#session-verification-view").click();
    await until(() => page.locator("#verification-panel").getByRole("button", { name: "Prepare verification", exact: true }).isEnabled(), "prepare enabled");
    await page.locator("#verification-panel").getByRole("button", { name: "Prepare verification", exact: true }).click();
    await until(async () => (await state(s.id)).phase === "preparing", "preparation request");
    const prepared = await state(s.id);
    assert.equal((await api("terminal", "attach", { id: s.id })).runId, terminal.runId);
    await until(()=>captureCount(provider)===1,"prepare reaches the provider");
    assert.equal(captureCount(provider), 1);
    const request = await mcp(s.id, "verification_request", { operation: prepared.operation });
    assert.equal(request.result.phase, "preparing");
    assert.match(request.result.instructions, /Do NOT run checks/);
    if (provider === "codex") {
      await page.locator("#session-chat-view").click();
      const permission = page.locator("#chat-terminal-prompt");
      await permission.getByText("Approval required",{exact:true}).waitFor();
      await permission.getByRole("button",{name:"2 · Allow for this session",exact:true}).waitFor();
      assert(await page.locator("#chat-terminal-output").isHidden(),"permission is independent of collapsed output");
      const interaction = await api("chat","interaction",{id:s.id});
      assert.equal(interaction.terminalPrompt.kind,"approval");
      assert.equal(interaction.terminalPrompt.menu.choices[2],"Always allow");
      if (process.env.WORKFLOW_TEST_CHAT_CAPTURE === "1") {
        const directory=path.join(root,"target","verification-development");
        fs.mkdirSync(directory,{recursive:true});
        await permission.screenshot({path:path.join(directory,"mcp-approval.png")});
      }
      await assert.rejects(api("chat","answer_prompt",{id:s.id,runId:terminal.runId,...interaction.terminalPrompt.menu,key:"outdated",choice:2}),/Soru değişti/);
      await permission.getByRole("button",{name:"2 · Allow for this session",exact:true}).click();
      await permission.waitFor({state:"hidden"});
      await until(()=>fs.existsSync(path.join(data,"test-input",provider+"-tool-approval.bin")),"native MCP choice captured");
      assert.equal(fs.readFileSync(path.join(data,"test-input",provider+"-tool-approval.bin"),"utf8"),"\x1b[B\r","the exact session-scoped choice is submitted once");
    } else {
      await page.locator("#session-chat-view").click();
      const permission=page.locator("#chat-terminal-prompt");
      await permission.getByText("Approval required",{exact:true}).waitFor();
      await permission.getByRole("button",{name:"1 · Allow once",exact:true}).waitFor();
      assert(await page.locator("#chat-terminal-output").isHidden(),"native MCP approval does not require Terminal output");
      await permission.getByRole("button",{name:"1 · Allow once",exact:true}).click();
      await permission.waitFor({state:"hidden"});
      await until(()=>fs.existsSync(path.join(data,"test-input",provider+"-tool-approval.bin")),"native MCP approval captured");
      assert.equal(fs.readFileSync(path.join(data,"test-input",provider+"-tool-approval.bin"),"utf8"),"\r","native MCP approval is sent once from Chat");
    }
    await ready(s.id);
    assert.equal((await state(s.id)).operation, prepared.operation, "permission Enter keeps the preparation valid");
    assert.equal((await mcp(s.id,"verification_request",{operation:prepared.operation})).result.phase,"preparing");
    assert((await mcp(s.id, "verification_report", { operation: prepared.operation, results: [] })).error);
    if (sessions.length > 1) {
      await api("terminal", "start", { id: sessions[0].id });
      await ready(sessions[0].id);
      assert((await mcp(sessions[0].id, "verification_request", { operation: prepared.operation })).error, "another live authenticated session cannot read this operation");
    }
    const seven = [...items, ...Array.from({length:5},(_,index)=>({title:"Regression " + (index+1),check:"Record the relevant actual outcome without changing implementation."}))];
    assert.equal((await propose(s, prepared.operation, seven)).items.length,7,"seven checks survive the tool permission response");
    await perform(s.id,"edit",{items});
    await page.locator("#verification-panel").getByRole("button", { name: "Start verification", exact: true }).waitFor();
    await sleep(350);
    assert.equal(captureCount(provider), 1, "proposal never starts tests");
    await page.locator("#verification-panel").getByRole("button", { name: "Edit list", exact: true }).click();
    await page.getByLabel("Check title 1", { exact: true }).fill("Build and regression");
    await page.getByLabel("Check procedure 1", { exact: true }).fill("Run build and regression checks; record actual output.");
    await page.getByRole("button", { name: "Remove check 2", exact: true }).click();
    await page.locator("#verification-panel").getByRole("button", { name: "Add check", exact: true }).click();
    await page.getByLabel("Check title 2", { exact: true }).fill("Failure path");
    await page.getByLabel("Check procedure 2", { exact: true }).fill("Check failure handling without changing source.");
    await page.locator("#verification-panel").getByRole("button", { name: "Save list", exact: true }).click();
    await until(async () => (await state(s.id)).items?.[0].title === "Build and regression", "saved checks");
    assert.equal(captureCount(provider), 1, "editing never sends input");
    await page.locator("#session-chat-view").click();
    assert.equal(await page.locator("#chat-view > #verification-panel").count(), 1);
    await page.locator("#session-terminal-view").click();
    assert.equal(await page.locator(".main > #verification-panel").count(), 1);
    assert.equal(await page.locator("#fit").isVisible(), true, "terminal footer remains available");
    await page.locator("#focus-card").click();
    assert.equal(await page.locator("#fit").isVisible(), true, "focused terminal keeps its footer");
    const panelBox = await page.locator("#verification-panel").boundingBox();
    const footerBox = await page.locator(".main > .footer").boundingBox();
    assert(panelBox && footerBox && panelBox.y + panelBox.height <= footerBox.y + 1, "verification does not cover the footer");
    if (process.env.WORKFLOW_TEST_VERIFICATION_CAPTURE === "1" && provider === "codex") {
      const capture = path.join(root, "target", "verification-development");
      fs.mkdirSync(capture, { recursive: true });
      await page.screenshot({ path: path.join(capture, "terminal.png") });
      await page.locator("#session-chat-view").click();
      await page.screenshot({ path: path.join(capture, "chat.png") });
      await page.locator("#session-terminal-view").click();
    }
    // Same-size source edit in a source/bin folder must revoke approval.
    fs.writeFileSync(path.join(s.directory, "src", "bin", "sample.txt"), "after!\n");
    await assert.rejects(perform(s.id, "start"), /yeniden hazırla/);
    assert.equal((await state(s.id)).phase, "stale");
    assert.equal((await state(s.id)).reason, "sourceChanged");
    await ready(s.id);
    const cancelled = await perform(s.id, "prepare");
    await ready(s.id);
    await perform(s.id, "cancel");
    const current = await perform(s.id, "prepare");
    await ready(s.id);
    assert((await mcp(s.id, "verification_propose", { operation: cancelled.operation, items })).error, "late same-run callback rejected after cancel and new prepare");
    const approved = await propose(s, current.operation);
    await assert.rejects(api("verification", "edit", { id: s.id, revision: approved.revision - 1, items }), /değişti/);
    const running = await perform(s.id, "start");
    await ready(s.id);
    assert.equal((await api("terminal", "attach", { id: s.id })).runId, terminal.runId, "prepare/start share the same CLI process");
    const execution = await mcp(s.id, "verification_request", { operation: running.operation });
    assert.deepEqual(execution.result.items, approved.items);
    assert((await mcp(s.id, "verification_report", { operation: running.operation, results: [] })).error);
    const reports = approved.items.map((item, index) => ({ id: item.id, status: index ? "blocked" : "passed", evidence: index ? "The test requires a signed-in account; not performed." : "Controlled fixture report; no real project build was executed." }));
    const reported = await mcp(s.id, "verification_report", { operation: running.operation, results: reports });
    assert.equal(reported.result.phase, "reported");
    assert.deepEqual(Object.keys(reported.result).sort(), ["count", "phase"]);
    assert((await state(s.id)).results.every(result => result.source === "model-report"));
    await page.locator("#verification-panel").getByText("Reported passed", { exact: true }).waitFor();
    await page.locator("#verification-panel").getByText("Not verified", { exact: true }).waitFor();
    assert((await mcp(s.id, "verification_report", { operation: running.operation, results: reports })).error, "replayed result rejected");
    // Ordinary development input supersedes old evidence in both views.
    await api("chat", "send", { id: s.id, ...(await api("chat", "read", { id: s.id })).ticket, text: "Change the sample preference." });
    await ready(s.id);
    assert.equal((await state(s.id)).phase, "stale");
    assert.equal((await state(s.id)).reason, "newMessage");
    const terminalPreparation = await perform(s.id, "prepare");
    await ready(s.id);
    await api("terminal", "write", { id: s.id, runId: terminal.runId, data: "Another development request" });
    await sleep(200);
    await api("terminal", "write", { id: s.id, runId: terminal.runId, data: "\r" });
    await ready(s.id);
    assert((await mcp(s.id, "verification_propose", { operation: terminalPreparation.operation, items })).error, "new ordinary Terminal input revokes pending callbacks");
    const finalPreparation = await perform(s.id, "prepare");
    await ready(s.id);
    await propose(s, finalPreparation.operation);
    const finalRun = await perform(s.id, "start");
    await ready(s.id);
    await api("terminal", "stop", { id: s.id });
    const stoppedReport = await mcp(s.id, "verification_report", { operation: finalRun.operation, results: reports });
    assert(!stoppedReport.result, "stopped run cannot report");
    assert.equal((await state(s.id)).items.length, items.length);
    await api("terminal", "start", { id: s.id });
    await ready(s.id);
    const nextRequest = await perform(s.id, "prepare");
    await ready(s.id);
    await assert.rejects(api("terminal", "stop", { id: s.id, runId: terminal.runId }));
    assert.equal((await state(s.id)).operation, nextRequest.operation, "late old Stop cannot invalidate a newer operation");
    await propose(s, nextRequest.operation);
    await api("terminal", "stop", { id: s.id });
    console.log("PASS " + provider + " user-initiated verification, editable checks, one CLI run, guarded MCP callbacks, stale source/input and honest model evidence");
  }
  const persisted = require("./profile-records.cjs").read(data);
  assert.equal(Object.keys(persisted.verifications).length, 3);
  for (const s of sessions) assert.equal(fs.existsSync(path.join(s.directory, "verification.json")), false, "verification data never enters the project");
  await stop();
  await start();
  assert.equal((await api("app", "state")).active.length, 0, "restart never resumes providers");
  for (const s of sessions) {
    assert.equal((await state(s.id)).items.length, 2);
    await select(s.id);
    assert.equal(await page.locator("#verification-panel").isVisible(), false, "panel starts collapsed");
  }
  await stop();
  console.log("PASS verification private persistence, collapsed restart and no automatic providers");
}

async function testCodexChat() {
  const profile = path.join(temporary, "chat-test-profile");
  const folder = path.join(temporary, "chat-project");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "chat-terminal-fixture"), "");
  fs.writeFileSync(path.join(folder, "preferences.txt"), "enabled=true\n");
  await start("claude,copilot", profile);
  await api("app","preferences",{rollbackBackup:true});
  const project = await api("app", "add_project", { directory: folder });
  const s = await api("app", "create_session", {
    projectId: project.id, provider: "codex", workspaceMode: "direct",
    name: "Notification preferences", tools: false,
  });
  const logs = path.join(profile, "test-codex-home", "sessions");
  fs.mkdirSync(logs, { recursive: true });
  const log = path.join(logs, "rollout-chat-test.jsonl");
  const event = (type, fields = {}) => ({ type: "event_msg", payload: { type, ...fields } });
  const response = (type, fields = {}) => ({ type: "response_item", payload: { type, ...fields } });
  const append = (...entries) => fs.appendFileSync(log, entries.map(x => JSON.stringify(x) + "\n").join(""));
  append(
    { type: "session_meta", payload: { id: "chat-test-thread", cwd: s.directory, timestamp: new Date().toISOString() } },
    event("task_started", { turn_id: "first" }),
    event("user_message", { message: "Fix the notification preference." }),
    response("message", { role: "assistant", phase: "commentary", content: [{ text: "Checking the saved value" }] }),
    response("function_call", { name: "apply_patch", call_id: "patch" }),
    response("message", { role: "assistant", phase: "final_answer", content: [{ text: "**Fixed.**\n\n- The saved value is preserved.\n\n\x60\x60\x60ts\nconst enabled = saved ?? true;\n\x60\x60\x60" }] }),
    event("task_complete"),
  );
  await api("history", "bind", { id: s.id, conversationId: "chat-test-thread" });
  fs.writeFileSync(path.join(folder, "preferences.txt"), "enabled=false\n");
  const setup = page.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
  if (await setup.isVisible()) await setup.click();
  await page.evaluate(async id => {
    await window.workflow.refresh();
    window.workflow.selectSession(id, true);
  }, s.id);
  await page.locator("#session-chat-view").click();
  const chat = page.locator("#chat-view");
  await chat.getByText("Fixed.", { exact: true }).waitFor();
  assert.equal(await chat.locator("pre code").textContent(), "const enabled = saved ?? true;\n");
  const steps = chat.locator("details");
  assert.equal(await steps.evaluate(node => node.open), false);
  await steps.locator("summary").click();
  await steps.getByText("apply_patch", { exact: true }).waitFor();
  await page.evaluate(() => window.workflow.openPanel("changes", true, "session"));
  await page.locator("#panel-changes").getByRole("button", { name: /preferences\.txt/ }).waitFor();
  assert.deepEqual((await api("app", "state")).active, [], "opening Chat does not start a terminal");

  const input = chat.locator("textarea");
  const screenshot = fs.readFileSync(path.join(root, "icons", "icon.png"));
  const pasteScreenshot = selector => page.locator(selector).evaluate((node, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(bytes)], "screenshot.png", { type: "image/png" }));
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [...screenshot]);
  const dropFiles = (selector, paths) => page.locator(selector).evaluate((node, paths) => {
    const box = node.getBoundingClientRect();
    return window.__TAURI__.event.emit("tauri://drag-drop", {
      paths,
      position: { x: (box.left + box.width / 2) * devicePixelRatio, y: (box.top + box.height / 2) * devicePixelRatio },
    });
  }, paths);
  const screenshots = path.join(profile, "attachments", s.id);
  await pasteScreenshot("#chat-input");
  const chips = page.locator("#chat-images button");
  await chips.filter({ hasText: "Screenshot" }).waitFor();
  const [capture] = fs.readdirSync(screenshots);
  assert.deepEqual(fs.readFileSync(path.join(screenshots, capture)), screenshot);
  await chips.filter({ hasText: "Screenshot" }).click();
  await until(() => !fs.existsSync(path.join(screenshots, capture)), "removing an unsent screenshot deletes its local copy");
  const dropped = [path.join(folder, "preferences.txt"), path.join(root, "icons", "icon.png")];
  await dropFiles("#chat-view", dropped);
  for (const file of dropped) {
    const chip = chips.filter({ hasText: path.basename(file) });
    await chip.waitFor();
    await chip.click();
  }
  const prompt = "Retest the preference.\nInclude the reload case.";
  await input.fill(prompt);
  const modelMenu = page.locator("#chat-model-menu");
  await page.locator("#chat-model").click();
  await modelMenu.getByRole("button", { name: "Fixture Chat", exact: true }).click();
  const selectedModel = async () => (await api("app", "state")).sessions.find(row => row.id === s.id);
  await until(async () => (await selectedModel()).model === "fixture-chat", "model selection saved before startup");
  await page.locator("#chat-effort").click();
  await modelMenu.getByRole("button", { name: "High", exact: true }).click();
  await until(async () => (await selectedModel()).effort === "high", "reasoning effort saved before startup");
  assert.deepEqual((await api("app", "state")).active, [], "choosing settings does not start Codex");
  assert.equal(await input.inputValue(), prompt);
  await page.locator("#chat-start").click();
  await until(async () => !!(await api("chat", "read", { id: s.id })).ticket, "native Codex composer ready", 12000);
  await page.evaluate(id => {
    collectChatAttachments(id, () => new Promise(resolve => { window.finishTestAttachment = () => resolve([]); }));
    document.querySelector("#chat-composer").requestSubmit();
  }, s.id);
  assert.equal(await page.locator("#chat-send").isDisabled(), true);
  assert(!fs.existsSync(path.join(data, "test-input", "codex-chat.bin")));
  await page.evaluate(() => window.finishTestAttachment());
  await until(async () => !await page.locator("#chat-send").isDisabled(), "attachment selection finished");
  await page.evaluate(id => {
    window.workflow.views.get(id).inputDraft = "obsolete terminal estimate";
    document.querySelector("#chat-input").dispatchEvent(new Event("input"));
  }, s.id);
  assert.equal(await page.locator("#chat-send").isDisabled(), false);
  await page.evaluate(id => { window.workflow.views.get(id).inputDraft = ""; }, s.id);
  const runId = (await api("terminal", "attach", { id: s.id })).runId;
  await assertChatBlocksDelayedTerminalDraft(s,folder);
  const ticketBeforeModel = (await api("chat", "read", { id: s.id })).ticket;
  await assert.rejects(api("models", "apply", { id: s.id, surface: "chat", model: "fixture-chat", effort: "ultra", ...ticketBeforeModel }), /Düşünme seviyesi geçersiz/);
  // The backend can observe the cleared draft before the next Chat poll.
  // Require the same live revision in the UI before applying a model setting.
  await page.waitForFunction(({ id, runId, inputRevision }) => {
    const current = chatView(id).ticket;
    return current?.runId === runId && current.inputRevision === inputRevision;
  }, { id: s.id, ...ticketBeforeModel });
  await page.locator("#chat-effort").click();
  await modelMenu.getByRole("button", { name: "Medium", exact: false }).click();
  await until(async () => (await selectedModel()).effort === "medium", "live reasoning effort confirmed by Codex");
  await until(async () => !!(await api("chat", "read", { id: s.id })).ticket, "Codex ready after model change");
  assert.equal((await api("terminal", "attach", { id: s.id })).runId, runId);
  assert.equal(await input.inputValue(), prompt);
  const submitted = path.join(data, "test-input", "codex-chat.bin");
  await page.locator("#session-terminal-view").click();
  assert(await chat.isHidden());
  await page.locator("#session-chat-view").click();
  assert.equal(await input.inputValue(), prompt);
  assert.equal((await api("terminal", "attach", { id: s.id })).runId, runId);
  assert(!fs.existsSync(submitted), "view switching sends no terminal input");
  const ticket = (await api("chat", "read", { id: s.id })).ticket;
  await assert.rejects(api("chat", "send", { id: s.id, ...ticket, runId: "stale", text: prompt }), /çalıştırması değişti/);
  await assert.rejects(api("chat", "send", { id: s.id, ...ticket, text: "/new" }), /kabuk komutlarını/);
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  await until(() => fs.existsSync(submitted), "same Codex process received the chat input", 12000);
  const received = fs.readFileSync(submitted);
  assert.equal(received[received.length - 1], 13);
  assert.match(received.toString(), /^\x1b\[200~Retest the preference\.\x1b\[201~/);
  assert.match(received.toString(), /\x1b\[200~Include the reload case\.\x1b\[201~\r$/);
  await until(async () => {
    const snapshot = await api("terminal", "attach", { id: s.id });
    return Buffer.from(snapshot.data, "base64").toString().includes("Working (test)");
  }, "Codex displays a running task next to its composer");
  assert.equal((await api("chat", "read", { id: s.id })).ticket, null);
  append(
    event("task_started", { turn_id: "second" }),
    response("message", {
      role: "user",
      content: [{ text: "Environment context" }, { text: prompt }],
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: ["environments.environment_context", "user.text"],
        content_item_metadata: [{ provenance: { type: "harness" } }, { provenance: { type: "user" } }],
      },
    }),
    event("task_complete", { last_agent_message: "Reload test passed." }),
  );
  await chat.getByText("Reload test passed.", { exact: true }).waitFor();
  assert.equal(await chat.locator(".chat-prompt").count(), 2);
  assert.equal(await chat.locator(".chat-prompt").last().textContent(), prompt);
  assert.equal((await api("terminal", "attach", { id: s.id })).runId, runId);
  await page.locator("#session-terminal-view").click();
  const terminal = `.session-card[data-id="${s.id}"] .terminal-host`;
  await page.locator(terminal).waitFor();
  await pasteScreenshot(terminal);
  await dropFiles(terminal, dropped);
  await page.waitForFunction(id => {
    const draft = window.workflow.views.get(id)?.inputDraft;
    return draft?.includes(".png") && draft.includes("preferences.txt") && draft.includes("icon.png");
  }, s.id);
  const [terminalCapture] = fs.readdirSync(screenshots);
  assert.deepEqual(fs.readFileSync(path.join(screenshots, terminalCapture)), screenshot);
  assert.deepEqual(fs.readFileSync(submitted), received, "pasting or dropping does not submit the prompt");
  await api("terminal", "stop", { id: s.id, runId });
  await until(async () => (await api("terminal", "attach", { id: s.id })).exited, "Codex fixture stopped");
  await page.locator("#session-chat-view").click();
  await input.fill("First conversation only");
  await pasteScreenshot("#chat-input");
  await chips.filter({ hasText: "Screenshot" }).waitFor();
  fs.writeFileSync(path.join(logs, "rollout-second-chat.jsonl"), JSON.stringify({
    type: "session_meta", payload: { id: "second-chat-test-thread", cwd: s.directory, timestamp: new Date().toISOString() },
  }) + "\n");
  await api("history", "bind", { id: s.id, conversationId: "second-chat-test-thread" });
  await page.evaluate(() => window.workflow.refresh());
  assert.equal(await input.inputValue(), "");
  assert.equal(await chips.count(), 0, "rebinding drops unsent attachments from the prior conversation");
  const leaked = await page.evaluate(async id => {
    const current = window.workflow.state().sessions.find(row => row.id === id);
    current.conversationId = null;
    renderChatView();
    let complete;
    const pending = collectChatAttachments(id, () => new Promise(resolve => { complete = resolve; }));
    current.conversationId = "first-bound-thread";
    renderChatView();
    current.conversationId = "replacement-thread";
    renderChatView();
    complete([{ name: "sample.png", reference: "sample.png", kind: "image" }]);
    await pending;
    return chatViews.get(id).images.length;
  }, s.id);
  assert.equal(leaked, 0, "an attachment started before the first bind cannot reach a later conversation");
  await page.evaluate(() => window.workflow.refresh());
  await stop();
  console.log("PASS Codex Chat and Terminal share one run, render structured messages and steps, and review files in the inspector");
}

async function assertChatBlocksDelayedTerminalDraft(s, folder) {
  const hold=path.join(folder,"chat-delay-echo-fixture");
  const capture=path.join(data,"test-input",`${s.provider}-delayed-echo.bin`);
  const ticket=(await api("chat","read",{id:s.id})).ticket;
  assert(ticket,"initial composer is ready");
  fs.writeFileSync(hold,"");
  try {
    await api("terminal","write",{id:s.id,runId:ticket.runId,data:"x"});
    await until(()=>fs.existsSync(capture),"fixture holds a terminal key before echo");
    assert.equal((await api("chat","read",{id:s.id})).ticket,null,"unreflected Terminal input cannot mint a Chat ticket");
    await assert.rejects(api("chat","send",{id:s.id,runId:ticket.runId,inputRevision:ticket.inputRevision+1,text:"Do not paste into the draft."}),/Sağlayıcı hazır değil/);
    assert.equal(fs.readFileSync(capture,"utf8"),"x");
  } finally {fs.rmSync(hold,{force:true});}
  await until(async()=>Buffer.from((await api("terminal","attach",{id:s.id})).data,"base64").toString().includes(s.provider==="codex"?"› x":"❯ x"),"the typed draft was actually drawn");
  await api("terminal","write",{id:s.id,runId:ticket.runId,data:"\x17"});
  await until(()=>fs.existsSync(path.join(data,"test-input",`${s.provider}-delayed-echo-cleared`)),"fixture observed explicit draft clearing");
  await until(async()=>!!(await api("chat","read",{id:s.id})).ticket,"explicitly cleared terminal draft restores Chat readiness");
}

async function testSidebarQuotas() {
  const profile=path.join(temporary,"toolbar-quota-profile");
  await start("",profile);
  await page.evaluate(()=>localStorage.setItem("workflow-language","tr"));await page.reload();
  await until(()=>page.evaluate(()=>!!window.workflow),"localized toolbar initialized");
  const quotaErrors=[];
  const catchQuotaError=message=>{if(message.type()==="error")quotaErrors.push(message.text());};
  page.on("console",catchQuotaError);
  const quotaRoot=page.locator("#toolbar-quota"),popup=page.locator("#toolbar-quota-popover");
  const isOpen=()=>popup.evaluate(node=>node.matches(":popover-open"));
  await until(()=>page.locator('.toolbar-quota-toggle').count().then(count=>count===3),'all connected provider quotas load without a session');
  assert(await quotaRoot.isVisible());
  const quotaLayouts=await page.evaluate(()=>{
    const main=document.querySelector('.main'),previous=main.style.width;
    const saved=providers.map(p=>({account:providerAccount(p.id),usage:providerAccount(p.id).usage}));
    const layouts=[];
    try{
      for(const entry of saved)entry.account.usage={connection:'connected',state:'ready',windows:[{label:'Generated',remainingPercent:95.6}]};
      renderProviderCards();
      const style=getComputedStyle(main),padding=parseFloat(style.paddingLeft)+parseFloat(style.paddingRight);
      for(const width of [1060,640,420,392,379]){
        main.style.width=(width+padding)+'px';
        const header=document.querySelector('.main-header'),box=header.getBoundingClientRect(),items=document.querySelector('#toolbar-quota-items'),bounds=items.getBoundingClientRect();
        const buttons=[...items.querySelectorAll('.toolbar-quota-toggle')];
        const controls=[...header.children].filter(node=>node.getClientRects().length&&!node.classList.contains('grow'));
        layouts.push({width,allQuotasVisible:buttons.length===3&&buttons.every(node=>{const r=node.getBoundingClientRect();return r.left>=bounds.left-.5&&r.right<=bounds.right+.5;}),
          noQuotaScroll:items.scrollWidth<=Math.ceil(bounds.width)+1,
          controlsContained:controls.every(node=>{const r=node.getBoundingClientRect();return r.left>=box.left-.5&&r.right<=box.right+.5;})});
      }
    }finally{main.style.width=previous;for(const entry of saved)entry.account.usage=entry.usage;renderProviderCards();}
    return layouts;
  });
  for(const layout of quotaLayouts)assert(layout.allQuotasVisible&&layout.noQuotaScroll&&layout.controlsContained,'all three quotas and header controls fit without scrolling: '+JSON.stringify(layout));
  assert.equal(await page.locator("#sidebar-quotas").count(),0,"sidebar quota row is removed");
  const folder=path.join(temporary,"toolbar-project");fs.mkdirSync(folder);
  const project=await api("app","add_project",{directory:folder}),sessions=[];
  for(const provider of ["codex","claude","copilot"])sessions.push(await api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false}));
  await until(()=>page.evaluate(()=>usageInFlight.size===0),'initial account quotas settled');
  await page.evaluate(()=>{
    window.toolbarQuotaTest={api,reads:0,nodes:[...document.querySelectorAll('.toolbar-quota-toggle')]};
    api=(domain,action,args)=>{if(domain==='app'&&action==='provider_usage')window.toolbarQuotaTest.reads++;return window.toolbarQuotaTest.api(domain,action,args);};
  });
  for(const session of sessions) {
    const provider=session.provider;
    const anchor=page.locator('.toolbar-quota-toggle[data-provider="'+provider+'"]');
    const before=await page.evaluate(()=>window.toolbarQuotaTest.reads);
    await page.evaluate(async id=>{await window.workflow.refresh();window.workflow.selectSession(id,true);},session.id);
    assert.equal(await page.evaluate(()=>window.toolbarQuotaTest.reads),before,'session selection does not request quotas');
    assert(await page.evaluate(()=>window.toolbarQuotaTest.nodes.every(node=>node.isConnected)),"session selection retains the same quota buttons");
    await anchor.hover();await until(isOpen,provider+" hover opens quota without clicking");
    assert.equal(await popup.getAttribute("data-account-id"),"default");
    assert.equal(await popup.getAttribute("data-usage-provider"),provider);
    const expected=provider==="codex"?75:provider==="claude"?85:40;
    assert.equal(Number(await popup.locator('[role=progressbar]').first().getAttribute('aria-valuenow')),expected);
    assert.equal(await anchor.locator('.toolbar-quota-summary').textContent(),'%'+expected);
    assert.equal(await anchor.locator('.toolbar-quota-mini-meter i').evaluate(n=>n.style.width),expected+'%');
    assert(!(await anchor.textContent()).includes('Kota'),"toolbar shows the icon, measured percentage and bar without a quota label");
    await page.mouse.move(10,10);await until(async()=>!await isOpen(),"hover closes when leaving");
    await anchor.focus();await until(isOpen,"keyboard focus opens quota");
    await anchor.press("Enter");await page.mouse.move(10,10);await page.waitForTimeout(250);assert(await isOpen(),"click or Enter pins the quota");
    await page.locator("#toolbar-quota-refresh").click();
    await until(async()=>await popup.getAttribute("aria-busy")==="false",provider+" refresh finished");
    assert(await page.locator("#toolbar-quota-refresh").evaluate(n=>n===document.activeElement),"refresh retains keyboard focus");
    await page.keyboard.press("Escape");await until(async()=>!await isOpen(),"Escape closes quota");
    await anchor.click();await page.locator("#project-title").click();await until(async()=>!await isOpen(),"outside click closes quota");
    await page.evaluate(provider=>{const account=providerAccount(provider);window.savedQuota=account.usage;account.usage={connection:'connected',state:"unavailable",windows:[]};renderProviderCards();},provider);
    await anchor.hover();await until(isOpen,"unavailable quota can still be inspected");
    assert.equal(await popup.locator('[role=progressbar]').count(),0);assert.equal(await popup.locator('.toolbar-quota-missing').textContent(),"—");
    assert.equal(await anchor.locator('.toolbar-quota-summary').textContent(),'—');assert(await anchor.locator('.toolbar-quota-mini-meter').isHidden());
    await page.evaluate(provider=>{providerAccount(provider).usage=window.savedQuota;delete window.savedQuota;renderProviderCards();},provider);
    await page.locator("#show-providers").click();assert(await quotaRoot.isHidden());assert(!await isOpen(),"opening full providers closes the quota");
    await page.locator("#show-providers").click();assert(await quotaRoot.isVisible());assert(!await isOpen());
  }
  // A delayed response from a previous provider cannot replace the current selection.
  const anchor=page.locator('.toolbar-quota-toggle[data-provider="copilot"]');
  await anchor.click();
  const reads=await page.evaluate(()=>window.toolbarQuotaTest.reads);
  for(const session of [...sessions,...sessions])await page.evaluate(id=>window.workflow.selectSession(id,true),session.id);
  assert(await isOpen(),'session changes preserve the open quota details');
  assert.equal(await popup.getAttribute('data-usage-provider'),'copilot');
  assert.equal(await page.evaluate(()=>window.toolbarQuotaTest.reads),reads,'repeated session switches never reload quota data');
  await page.keyboard.press('Escape');
  await page.evaluate(()=>{providerAccount('codex').usage={connection:'connected',state:'ready',windows:[{label:'Generated',remainingPercent:1}]};renderProviderCards();});
  assert.equal(await popup.getAttribute('data-usage-provider'),'copilot');
  assert.equal(Number(await popup.locator('[role=progressbar]').first().getAttribute('aria-valuenow')),40);
  for(const appearance of ["dark","light"]) {
    await page.evaluate(value=>window.workflowTheme.setPreference(value),appearance);await page.mouse.move(10,10);await anchor.hover();await until(isOpen,"themed quota popup");
    const geometry=await popup.evaluate(n=>{const r=n.getBoundingClientRect();return {left:r.left,right:r.right,width:innerWidth,top:r.top,bottom:r.bottom,height:innerHeight}});
    assert(geometry.left>=0 && geometry.right<=geometry.width && geometry.top>=0 && geometry.bottom<=geometry.height);
    await page.screenshot({path:path.join(root,"target/toolbar-quota/Toolbar-"+appearance+".png")});
    await page.mouse.move(10,10);await until(async()=>!await isOpen(),"theme hover closes");
  }
  assert.deepEqual((await api("app","state")).active,[],"quota inspection never starts provider sessions");
  page.off("console",catchQuotaError);assert.equal(quotaErrors.length,0,"popover transitions do not produce UI errors");
  await page.evaluate(()=>{api=window.toolbarQuotaTest.api;delete window.toolbarQuotaTest;});
  await stop();console.log("PASS stable connected-provider quota icons side by side: no session-switch reads or remounts, hover/focus/click/Escape/outside, refresh, failure, panel visibility and themes");
}

async function testAdditionalProviderChats() {
  for (const provider of ["claude", "copilot"]) {
    const claude = provider === "claude";
    const profile = path.join(temporary, provider + "-chat-profile");
    const folder = path.join(temporary, provider + "-chat-workspace");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "chat-terminal-fixture"), "");
    if(claude)fs.writeFileSync(path.join(folder,"chat-hint-fixture"),"");
    const picture = path.join(temporary, provider + " sample.png");
    fs.copyFileSync(path.join(root, "icons", "icon.png"), picture);
    await start("", profile);
    const p = await api("app", "add_project", { directory: folder });
    const s = await api("app", "create_session", { projectId: p.id, provider, workspaceMode: "direct", tools: false });
    const logs = claude ? path.join(profile, "test-claude-home/projects/example")
      : path.join(profile, "test-copilot-home/session-state", s.id);
    fs.mkdirSync(logs, { recursive: true });
    const log = path.join(logs, claude ? `${s.id}.jsonl` : "events.jsonl");
    const entry = (kind, content, extra = {}) => claude
      ? { type: kind, sessionId: s.id, cwd: s.directory, message: { content }, ...extra }
      : { type: kind, data: { content, ...extra } };
    const append = (...rows) => fs.appendFileSync(log, rows.map(row => JSON.stringify(row) + "\n").join(""));
    if (!claude) append(entry("session.start", "", { sessionId: s.id, context: { cwd: s.directory } }));
    append(entry(claude ? "user" : "user.message", "Check the selected setting."));
    append(claude
      ? entry("assistant", [{ type: "thinking", thinking: "Private thought" }, { type: "tool_use", name: "Edit", id: "tool-1", input: { old: "Tool contents" } }])
      : entry("tool.execution_start", "", { toolName: "edit", toolCallId: "tool-1", arguments: { old: "Tool contents" } }));
    append(entry(claude ? "assistant" : "assistant.message", [{ type: "text", text: "The setting is ready." }]));
    await api("history", "bind", { id: s.id, conversationId: s.id });
    const setup = page.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
    if (await setup.isVisible()) await setup.click();
    await page.evaluate(async id => { await window.workflow.refresh(); window.workflow.selectSession(id, true); }, s.id);
    await page.locator("#session-chat-view").click();
    await page.locator("#chat-view").getByText("The setting is ready.").waitFor();
    await page.locator("#chat-view details summary").click();
    assert.equal(await page.locator("#chat-view").getByText("Tool contents").count(), 0);
    const attach = await api("chat", "image_reference", { id: s.id, path: picture });
    assert.equal(attach.name, provider + " sample.png");
    assert.match(attach.reference, /sample\.png"$/);
    await assert.rejects(api("chat", "image_reference", { id: s.id, path: "relative.png" }), /PNG/);
    const approval = page.locator("#chat-approval");
    if (claude) await approval.selectOption("plan");
    await page.locator("#chat-start").click();
    await until(async () => !!(await api("chat", "read", { id: s.id })).ticket, provider + " idle composer");
    if (!claude) {
      assert.equal((await api("chat", "read", { id: s.id })).liveApprovalMode, "manual");
      await until(async () => await approval.inputValue() === "manual", "observed Copilot manual mode displayed");
    }
    const runId = (await api("terminal", "attach", { id: s.id })).runId;
    await assertChatBlocksDelayedTerminalDraft(s,folder);
    if (!claude) {
      const oldTicket = (await api("chat", "read", { id: s.id })).ticket;
      await page.locator("#session-terminal-view").click();
      await page.evaluate(id => window.workflow.views.get(id).model.click(), s.id);
      const settings = page.locator("#dialog");
      await until(async () => !await settings.getByLabel("Model", { exact: true }).isDisabled(), "Copilot terminal model controls");
      const terminalApproval = settings.getByLabel("Approval level", { exact: true });
      await until(async () => await terminalApproval.inputValue() === "manual", "terminal dialog observes live Copilot permission mode");
      await terminalApproval.selectOption("auto");
      await settings.getByRole("button", { name: "Apply", exact: true }).click();
      await settings.waitFor({ state: "hidden" });
      assert.equal((await api("chat", "read", { id: s.id })).liveApprovalMode, "auto");
      await assert.rejects(api("chat", "approval", { id: s.id, mode: "manual", ...oldTicket }));
      assert.equal((await api("chat", "read", { id: s.id })).liveApprovalMode, "auto");
      assert.equal((await api("terminal", "attach", { id: s.id })).runId, runId);
      await page.locator("#session-chat-view").click();
      await until(async () => await approval.inputValue() === "auto", "Chat shows terminal permission change");
      await approval.selectOption("manual");
      await until(async () => (await api("chat", "read", { id: s.id })).liveApprovalMode === "manual", "Copilot returns to manual approval from Chat");
      assert(await page.locator("#chat-effort").isVisible());
    }
    if (!claude) await approval.selectOption("auto");
    await until(async () => {
      const row = (await api("app", "state")).sessions.find(row => row.id === s.id);
      return row.approvalMode === (claude ? "plan" : "auto");
    }, provider + " approval preference");
    if (!claude) {
      assert.equal((await api("chat", "read", { id: s.id })).liveApprovalMode, "auto");
      await until(async () => await approval.inputValue() === "auto", "observed Copilot assisted mode displayed");
    }
    await page.locator("#chat-input").fill("Check again.");
    await page.locator("#session-terminal-view").click();
    await page.locator("#session-chat-view").click();
    assert.equal(await page.locator("#chat-input").inputValue(), "Check again.");
    await page.locator("#chat-send").click();
    const output = path.join(data, "test-input", `${provider}-chat.bin`);
    await until(() => fs.existsSync(output), provider + " receives chat prompt");
    assert.equal(fs.readFileSync(output, "utf8"), "\x1b[200~Check again.\x1b[201~\r");
    fs.unlinkSync(output);
    assert.equal((await api("terminal", "attach", { id: s.id })).runId, runId);
    await stop();
  }
  console.log("PASS Claude and Copilot Chat retain native conversation, file references, draft and approval settings");
}

const notificationNativeSource = `using System; using System.Runtime.InteropServices;
    public static class NotificationWindowFixture {
      [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
      [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int n);
      [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
      [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h,uint m,IntPtr w,IntPtr l);
      [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,IntPtr p);
      [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a,uint b,bool join);
      [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
      public static bool Activate(IntPtr target) {
        uint current = GetCurrentThreadId();
        uint foreground = GetWindowThreadProcessId(GetForegroundWindow(),IntPtr.Zero);
        uint destination = GetWindowThreadProcessId(target,IntPtr.Zero);
        if (destination == 0) return false;
        bool joinedForeground = foreground != 0 && foreground != current && AttachThreadInput(current,foreground,true);
        bool joinedDestination = destination != current && destination != foreground && AttachThreadInput(current,destination,true);
        try { ShowWindow(target,9); return SetForegroundWindow(target); }
        finally {
          if (joinedDestination) AttachThreadInput(current,destination,false);
          if (joinedForeground) AttachThreadInput(current,foreground,false);
        }
      }
    }`;

async function testSessionNotifications() {
  const profile = path.join(temporary, "notification-profile");
  const folder = path.join(temporary, "notification-project");
  const other = path.join(temporary, "notification-other-project");
  for (const directory of [folder, other]) {
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "chat-terminal-fixture"), "");
  }
  await start("", profile);
  const skip = page.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
  if (await skip.isVisible()) await skip.click();
  const p = await api("app", "add_project", { directory: folder });
  const q = await api("app", "add_project", { directory: other });
  const followed = await api("app", "create_session", { projectId: q.id, provider: "codex", workspaceMode: "direct", tools: false });
  await page.evaluate(async id => { await window.workflow.refresh(); window.workflow.selectSession(id, true); setMode("focus"); }, followed.id);
  const notificationMainHandle = cp.execFileSync("powershell", ["-NoProfile", "-Command",
    '(Get-Process -Id ' + child.pid + ').MainWindowHandle.ToInt64()'], { windowsHide: true, encoding: "utf8" }).trim();
  assert(/^\d+$/.test(notificationMainHandle) && Number(notificationMainHandle) > 0);
  // Focus the synthetic application window, never an existing user terminal.
  const focusWindow = () => cp.execFileSync("powershell", ["-NoProfile", "-Command",
    "Add-Type -TypeDefinition '" + notificationNativeSource + "'; [NotificationWindowFixture]::Activate([IntPtr]" + notificationMainHandle + ") | Out-Null"
  ], { windowsHide: true, stdio: "pipe" });
  const followForeground = async () => {
    focusWindow();
    await page.locator("#project-title").click();
    let stableAt = 0;
    await until(async () => {
      const native = await api("notifications", "read");
      const ready = await page.evaluate(() => notificationState.foreground === true && notificationReady
        && !document.querySelector("#dialog").open && notificationFollowing() === focusId);
      if (!native.foreground || !ready) { stableAt = 0; return false; }
      if (!stableAt) stableAt = Date.now();
      return Date.now() - stableAt > 1500;
    }, "native and renderer foreground stable across two notification heartbeats");
  };
  await followForeground();
  await until(() => page.evaluate(() => document.hasFocus()), "native notification test window focused");
  assert.equal((await api("notifications", "read")).enabled, true, "notifications default to enabled");
  const nativePage = await api("browser", "open", {
    sessionId: followed.id, url: "http://127.0.0.1:" + server.address().port, newTab: true,
  });
  await page.evaluate(() => window.workflow.openPanel("browser"));
  await until(async () => (await api("browser", "read", { sessionId: followed.id, pageId: nativePage.id })).elements.some(element => element.text === "Save"), "native child browser active during notification test");

  const cases = [];
  for (const provider of ["codex", "claude", "copilot"]) {
    const s = await api("app", "create_session", { projectId: p.id, provider, workspaceMode: "direct", tools: false });
    const logs = provider === "codex" ? path.join(profile, "test-codex-home/sessions")
      : provider === "claude" ? path.join(profile, "test-claude-home/projects/notice")
      : path.join(profile, "test-copilot-home/session-state", s.id);
    fs.mkdirSync(logs, { recursive: true });
    const log = path.join(logs, provider === "copilot" ? "events.jsonl" : s.id + ".jsonl");
    const append = (...rows) => fs.appendFileSync(log, rows.map(row => JSON.stringify(row) + "\n").join(""));
    const row = (type, payload = {}) => provider === "codex" ? { type: "event_msg", timestamp: new Date().toISOString(), payload: { type, ...payload } }
      : provider === "claude" ? { type, timestamp: new Date().toISOString(), sessionId: s.id, cwd: s.directory, message: { content: payload.text || "" }, ...payload }
      : { type, timestamp: new Date().toISOString(), data: { ...payload, content: payload.text || "" } };
    if (provider === "codex") append({ type: "session_meta", payload: { id: s.id, cwd: s.directory, timestamp: new Date().toISOString() } });
    if (provider === "copilot") append(row("session.start", { sessionId: s.id, context: { cwd: s.directory } }));
    const work = text => provider === "codex" ? append(row("task_started"), row("user_message", { message: text }))
      : append(row(provider === "claude" ? "user" : "user.message", { text }));
    const finish = answer => provider === "codex" ? append(row("task_complete", { last_agent_message: answer }))
      : provider === "claude" ? append(row("assistant", { message: { content: [{ type: "text", text: answer }], stop_reason: "end_turn" } }))
      : append(row("assistant.message", { text: answer }), row("assistant.turn_end"));
    work("An earlier synthetic request."); finish("An earlier result.");
    await api("history", "bind", { id: s.id, conversationId: s.id });
    const run = await api("terminal", "start", { id: s.id });
    await page.evaluate(id => window.workflow.selectSession(id, true), followed.id);
    cases.push({ s, run, work, finish, append, row });
  }
  await sleep(2200);
  assert.deepEqual((await api("notifications", "read")).entries, [], "old history and initial ready prompts never notify");
  const first = cases[0];
  await followForeground();
  first.work("Perform the synthetic change.");
  await sleep(1100);
  first.finish("The requested change is ready.");
  const entries = async () => (await api("notifications", "read")).entries;
  const notice = await until(async () => (await entries()).find(entry => entry.sessionId === first.s.id), "unattached session completion notification");
  assert.equal(notice.kind, "completed");
  await page.locator("#session-notification").getByRole("button", { name: "View result", exact: true }).waitFor();
  assert(await page.evaluate(() => {
    const card = document.querySelector("#session-notification").getBoundingClientRect();
    const child = document.querySelector("#browser-surface").getBoundingClientRect();
    return card.right <= child.left;
  }), "notification is outside the native child browser and cannot be occluded by it");
  assert.equal(await page.locator('.rail-project[data-project-id="' + p.id + '"] .project-attention').textContent(), "✓");
  const captures = path.join(root, "target/notification-qa");
  fs.mkdirSync(captures, { recursive: true });
  await page.screenshot({ path: path.join(captures, "single-card.png") });
  await sleep(9500);
  assert(await page.locator("#session-notification").isHidden(), "context heartbeat does not restart the completion-card timer");
  assert((await entries()).some(entry => entry.id === notice.id), "transient-card expiry leaves the unseen completion marker");
  await page.locator("#notifications-toggle").click();
  await page.locator("#notification-list .notification-row-open").first().click();
  assert.equal(await page.evaluate(() => focusId), first.s.id);
  assert.equal((await api("terminal", "attach", { id: first.s.id })).runId, first.run.runId, "opening a notification keeps the same run");
  await until(async () => !(await entries()).length, "viewing completion clears its badge");

  await followForeground();
  first.work("A foreground request."); await sleep(1100); first.finish("The foreground request is ready.");
  await sleep(1800);
  assert(await page.locator("#session-notification").isHidden(), "followed foreground session never shows a card");
  assert(!(await entries()).some(entry => entry.sessionId === first.s.id), "followed result is already seen");
  await page.evaluate(id => window.workflow.selectSession(id, true), followed.id);
  await followForeground();
  for (const item of cases.slice(1)) {
    const background = item.s.provider === "copilot";
    const nativeBefore = (await api("notifications", "read")).diagnostics;
    assert.equal(nativeBefore.desktopAttempts, 0, "embedded browser does not make a foreground window look like background");
    if (background) {
      cp.execFileSync("powershell", ["-NoProfile", "-Command", 'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class WorkflowMinimizeFixture { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n); }\'; [WorkflowMinimizeFixture]::ShowWindow([IntPtr]' + notificationMainHandle + ',6) | Out-Null'], { windowsHide: true, stdio: "pipe" });
      await until(async () => !(await api("notifications", "read")).foreground, "minimized native window is not foreground");
    }
    item.work("Check this synthetic change."); await sleep(1100); item.finish("The check passed.");
    await until(async () => (await entries()).some(entry => entry.sessionId === item.s.id && entry.kind === "completed"), item.s.provider + " completion");
    if (background) {
      const native = await until(async () => {
        const snapshot = await api("notifications", "read");
        return snapshot.diagnostics.desktopShown > nativeBefore.desktopShown && snapshot.diagnostics.popupVisible && snapshot.diagnostics.overlayApplied && snapshot;
      }, "visible independent Windows notification card and taskbar overlay");
      assert.equal(native.diagnostics.overlayKind, "completed");
      assert.equal(native.diagnostics.mainMinimized, true);
      assert.equal(native.diagnostics.popupMinimized, false);
      await until(() => page.locator("#session-notification").isHidden(), "background native alert has no duplicate in-app card");
      await followForeground();
    }
  }
  await page.locator("#notifications-toggle").click();
  assert.equal(await page.locator("#notification-list .notification-row").count(), 2);
  await page.keyboard.press("Escape");
  const idsBeforeReload = (await entries()).map(entry => entry.id).sort();
  await page.reload();
  await page.waitForFunction(() => !!window.workflow);
  await sleep(1000);
  assert.deepEqual((await entries()).map(entry => entry.id).sort(), idsBeforeReload, "reattaching UI does not duplicate history");
  assert(await page.locator("#session-notification").isHidden(), "reload does not replay cards");
  await page.locator("#app-settings").click();
  const enabled = page.getByRole("checkbox", { name: "Session notifications", exact: true });
  assert(await enabled.isChecked());
  await enabled.uncheck();
  await until(async () => !(await api("notifications", "read")).enabled, "master notification toggle saves");
  assert.equal(await page.locator(".project-attention").count(), 0);
  assert(await page.locator("#notifications-count").isHidden());
  await page.locator("#dialog-close").click();
  first.work("Muted synthetic request."); await sleep(1100); first.finish("Muted result.");
  await sleep(1300);
  assert(await page.locator("#session-notification").isHidden());
  await page.locator("#app-settings").click();
  await enabled.check();
  await page.locator("#dialog-close").click();
  await sleep(1700);
  assert.deepEqual(await entries(), [], "re-enable does not replay results completed while muted");
  assert(await page.locator("#session-notification").isHidden());
  await followForeground();
  await until(async () => (await api("notifications", "read")).foreground, "main window focused for the in-app question card");
  first.work("Choose the files for this synthetic check.");
  await sleep(1100);
  first.finish("Which files should I check?\n1. One file\n2. All files");
  const question = await until(async () => (await entries()).find(entry => entry.sessionId === first.s.id && entry.kind === "question"), "structured response question is actionable attention");
  await until(async () => (await api("notifications", "read")).diagnostics.overlayKind === "attention", "pending attention has taskbar priority");
  if (!(await page.locator("#session-notification").isVisible())) {
    console.log("In-app question presentation", JSON.stringify(await page.evaluate(() => ({ foreground:notificationState.foreground,
      dialog:document.querySelector('#dialog').open, queued:notificationState.entries.map(e=>({kind:e.kind,presentation:e.presentation,presented:e.presented,silent:e.silent,dismissed:e.dismissed})),
      hasCard:!!notificationCardId }))));
  }
  await page.locator("#session-notification").getByRole("button", { name: "Dismiss notification", exact: true }).click();
  assert((await entries()).some(entry => entry.id === question.id), "closing pending card keeps its marker");
  await page.evaluate(id => window.workflow.selectSession(id, true), first.s.id);
  assert((await entries()).some(entry => entry.id === question.id), "opening a question keeps pending attention");
  first.work("I choose one file.");
  await until(async () => !(await entries()).some(entry => entry.id === question.id), "next user turn resolves the structured question");
  await page.locator("#app-settings").click();
  await enabled.uncheck();
  await page.locator("#dialog-close").click();
  await stop();
  await start("", profile);
  assert.equal((await api("notifications", "read")).enabled, false, "notification preference persists after application restart");
  assert.equal((await api("app", "state")).active.length, 0, "notification support does not restart providers");
  await stop();
  console.log("PASS notification cards, all-provider completions, project badges, focused-session suppression, deduplication, routing and persistent master switch");
}

async function testMinimizedSelectedNotifications() {
  const profile = path.join(temporary, "minimized-selected-profile");
  const folder = path.join(temporary, "minimized-selected-workspace");
  fs.mkdirSync(folder);
  for (const marker of ["chat-terminal-fixture", "notification-terminal-fixture"]) fs.writeFileSync(path.join(folder, marker), "");
  await start("", profile);
  const skip = page.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
  if (await skip.isVisible()) await skip.click();
  const project = await api("app", "add_project", { directory: folder });
  const s = await api("app", "create_session", { projectId: project.id, provider: "codex", workspaceMode: "direct", tools: false });
  await page.evaluate(async id => { await window.workflow.refresh(); window.workflow.selectSession(id, true); setMode("focus"); }, s.id);
  const run = await api("terminal", "start", { id: s.id });
  await page.evaluate(() => window.workflow.refresh());
  const nativeWindow = (operation, handle = 0) => cp.execFileSync("powershell", ["-NoProfile", "-Command",
    "Add-Type -TypeDefinition '" + notificationNativeSource + "'; "
      + (operation === "handle" ? '(Get-Process -Id ' + child.pid + ').MainWindowHandle.ToInt64()'
        : operation === "external" ? '(Get-Process -Name msedge | Where-Object { $_.MainWindowTitle.StartsWith(\'' + externalTitle + '\') } | Select-Object -First 1).MainWindowHandle.ToInt64()'
        : operation === "foreground" ? '[NotificationWindowFixture]::GetForegroundWindow().ToInt64()'
        : operation === "minimize" ? '[NotificationWindowFixture]::ShowWindow([IntPtr]' + handle + ',6) | Out-Null'
        : operation === "close" ? '[NotificationWindowFixture]::PostMessageW([IntPtr]' + handle + ',16,[IntPtr]::Zero,[IntPtr]::Zero) | Out-Null'
        : '[NotificationWindowFixture]::Activate([IntPtr]' + handle + ') | Out-Null')
  ], { windowsHide: true, encoding: "utf8", stdio: "pipe" }).trim();
  const mainHandle = nativeWindow("handle");
  assert(Number(mainHandle) > 0);
  nativeWindow("restore", mainHandle);
  await page.locator("#project-title").click();
  await until(() => page.evaluate(() => notificationFollowing() === focusId), "selected live session is being followed");
  assert((await api("app", "state")).sessions.find(item => item.id === s.id).conversationId == null);
  const popupPage = await until(() => browser.contexts().flatMap(c => c.pages()).find(p => /\/notification\.html$/.test(p.url())), "isolated popup WebView");
  for (const [domain, action] of [["app", "state"], ["terminal", "start"], ["files", "list"], ["teams", "send"]]) {
    await assert.rejects(popupPage.evaluate(({ domain, action }) => window.__TAURI__.core.invoke("dispatch", { domain, action, args: {} }), { domain, action }), /erişemez/);
  }
  const externalTitle = "Workflow notification focus fixture " + randomBytes(6).toString("hex");
  const externalBrowser = await playwright.chromium.launch({ channel: "msedge", headless: false, args: ["--no-first-run", "--no-default-browser-check"] });
  try {
    const external = await externalBrowser.newPage();
    await external.setContent("<!doctype html><title>" + externalTitle + "</title><h1>Notification focus fixture</h1>");
    const externalHandle = await until(() => {
      const handle = nativeWindow("external");
      return Number(handle) > 0 && handle;
    }, "native external notification test window");
    const followExternal = async () => {
      await external.bringToFront();
      // Activating a CDP tab does not guarantee native foreground activation.
      // Verify the actual separate test window before checking focus stealing.
      nativeWindow("restore", externalHandle);
      await until(() => nativeWindow("foreground") === externalHandle,
        "native external window has foreground focus");
    };
    const send = text => api("terminal", "write", { id: s.id, runId: run.runId, data: text + "\r" });
    const entries = async () => (await api("notifications", "read")).entries;
    const waitPopup = async kind => {
      const state = await until(async () => {
        const state = await api("notifications", "read");
        return state.diagnostics.popupVisible && !state.diagnostics.popupMinimized && state.entries.some(entry => entry.sessionId === s.id && entry.kind === kind && entry.presented) && state;
      }, "visible desktop " + kind + " card while main remains minimized");
      assert.equal(state.diagnostics.mainMinimized, true);
      await popupPage.locator('#card[data-kind="' + kind + '"]').waitFor();
      const content = await popupPage.locator("body").textContent();
      assert(!content.includes(folder) && !content.includes(s.id) && !content.includes(project.name), "desktop card contains no session paths or project identity");
      return state.entries.find(entry => entry.sessionId === s.id && entry.kind === kind);
    };
    nativeWindow("restore", mainHandle);
    await page.locator("#project-title").click();
    await page.evaluate(() => updateNotificationContext(true));
    const stale = await page.evaluate(() => ({ sessionId: focusId, focused: true, contextToken: notificationContextToken, contextRevision: ++notificationContextRevision, language: uiLanguage }));
    await send("short");
    nativeWindow("minimize", mainHandle);
    await followExternal();
    const externalFocus = nativeWindow("foreground");
    assert.notEqual(externalFocus, mainHandle);
    const completed = await waitPopup("completed");
    assert.equal(nativeWindow("foreground"), externalFocus, "desktop card never steals foreground focus");
    await api("notifications", "context", stale);
    await api("notifications", "seen", { id: completed.id });
    assert((await entries()).some(entry => entry.id === completed.id), "stale foreground context or seen cannot consume a minimized selected session result");
    const captures = path.join(root, "target/notification-qa");
    fs.mkdirSync(captures, { recursive: true });
    await popupPage.screenshot({ path: path.join(captures, "desktop-completed.png") });
    await popupPage.locator("#open").click();
    await until(async () => !(await api("notifications", "read")).diagnostics.mainMinimized, "popup opens the existing main window");
    await until(() => page.evaluate(id => focusId === id, s.id), "popup selects the same existing session");
    assert.equal((await api("terminal", "attach", { id: s.id })).runId, run.runId);
    assert(!(await entries()).some(entry => entry.id === completed.id));

    for (const kind of ["approval", "question"]) {
      await send(kind);
      nativeWindow("minimize", mainHandle);
      await followExternal();
      const foregroundBefore = nativeWindow("foreground");
      const pending = await waitPopup(kind);
      assert.equal(nativeWindow("foreground"), foregroundBefore);
      await popupPage.screenshot({ path: path.join(captures, "desktop-" + kind + ".png") });
      if (kind === "approval") {
        console.log("PASS independent approval card visibly displayed without restoring main or taking focus");
        await sleep(process.env.WORKFLOW_TEST_NOTIFICATION_CAPTURE === "1" ? 30000 : 10500);
        assert((await api("notifications", "read")).diagnostics.popupVisible, "approval card does not expire like a completed card");
        await popupPage.locator("#dismiss").click();
        assert((await entries()).some(entry => entry.id === pending.id), "desktop dismiss preserves approval marker");
        await send("answer");
        await waitPopup("completed");
        await popupPage.locator("#open").click();
        await until(async () => !(await api("notifications", "read")).diagnostics.mainMinimized, "restore after approval answer");
      } else {
        nativeWindow("close", mainHandle);
        await until(() => child.exitCode !== null, "closing main also destroys the independent question card", 10000);
        let alive = true;
        try { process.kill(run.pid, 0); } catch { alive = false; }
        assert.equal(alive, false, "main close stops its provider even while popup is visible");
      }
    }
  } finally { await externalBrowser.close(); await stop(); }
  console.log("PASS actual selected-session minimize order, short Codex reply without duration footer, stale acknowledgement rejection, visible completion/approval/question cards, exact routing and main-close lifecycle");
}

async function testPendingChatInteraction() {
  const longQuestions=process.env.WORKFLOW_TEST_LONG_QUESTIONS==="1";
  const cases = [["codex", "choice"], ["claude", "choice"], ["copilot", "choice"], ["codex", "custom"], ["codex", "composer"]];
  for (const [provider, replyMode] of cases.filter(([,mode]) => process.env.WORKFLOW_TEST_MAIN_COMPOSER_ONLY !== "1" || mode === "composer")) {
    const profile = path.join(temporary, provider + "-" + replyMode + "-interaction-profile");
    const folder = path.join(temporary, provider + "-" + replyMode + "-interaction-workspace");
    for (const name of [`${provider}-interaction.bin`, `${provider}-custom.txt`]) {
      fs.rmSync(path.join(data, "test-input", name), { force: true });
    }
    fs.mkdirSync(folder);
    for (const name of ["chat-terminal-fixture", "chat-interaction-fixture"]) {
      fs.writeFileSync(path.join(folder, name), "");
    }
    if(longQuestions)fs.writeFileSync(path.join(folder,"long-question-fixture"),"");
    await start("", profile);
    assert(await page.evaluate(() => {
      const valid = chatReplyQuestion("  - Existing detail\n\nWhich change should I make?\n1. **One**\n   Keep other files.\n2. Everything?");
      if (!valid || valid.before !== "  - Existing detail" || valid.choices[1].label !== "Everything?") return false;
      if (questionOption("One — first — second").description !== "first — second") return false;
      return ["Why did it fail?\n1. A timeout\n2. Invalid input", "Which change?\n1. One\n2. Both\n\nUnrelated paragraph", "Which change?\n1.   \n2. Both"]
        .every(text => chatReplyQuestion(text) === null);
    }), "question parser preserves content and rejects ordinary explanations");
    const p = await api("app", "add_project", { directory: folder });
    const s = await api("app", "create_session", { projectId: p.id, provider, tools: false });
    if (provider === "codex") {
      const logs = path.join(profile, "test-codex-home", "sessions");
      fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(path.join(logs, "rollout-choice-test.jsonl"), [
        { type: "session_meta", payload: { id: "chat-choice-test", cwd: s.directory, timestamp: new Date().toISOString() } },
        { type: "event_msg", payload: { type: "task_started" } },
        { type: "event_msg", payload: { type: "user_message", message: "What can I change?" } },
        { type: "event_msg", payload: { type: "task_complete", last_agent_message: "Which changes should I make?\n\n1 - **Only one**\n   Leave the remaining files unchanged.\n2 - **All of them**\n   Apply the change to every file." } },
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      await api("history", "bind", { id: s.id, conversationId: "chat-choice-test" });
    }
    const skip = page.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
    if (await skip.isVisible()) await skip.click();
    await page.evaluate(async id => {
      await window.workflow.refresh();
      window.workflow.selectSession(id, true);
    }, s.id);
    await page.locator("#session-chat-view").click();
    await page.locator("#chat-start").click();
    await until(async () => !!(await api("chat", "read", { id: s.id })).ticket, provider + " composer ready");
    const runId = (await api("terminal", "attach", { id: s.id })).runId;
    const input = page.locator("#chat-input");
    const send = page.locator("#chat-send");
    const card = page.locator("#chat-terminal-prompt");
    assert(await page.evaluate(async () => {
      const view = {};
      let result = false, attempts = 0;
      const demo = createChatQuestion(view, "local-retry-test", "Which file?", [{ label: "One" }, { label: "All" }], async () => { attempts++; return result; });
      document.body.append(demo);
      updateQuestionControls(demo, false);
      const field = demo.querySelector(".chat-custom-input");
      field.value = "Keep my typed response";
      field.dispatchEvent(new Event("input"));
      demo.querySelector(".chat-custom-send").click();
      await new Promise(resolve => setTimeout(resolve, 0));
      const retained = view.questionReply?.text === field.value;
      updateQuestionControls(demo, false);
      result = true;
      demo.querySelector(".chat-custom-send").click();
      await new Promise(resolve => setTimeout(resolve, 0));
      const done = retained && attempts === 2 && view.questionReply === null;
      demo.remove();
      return done;
    }), "unsubmitted custom answer is retained for retry");
    if (provider === "codex") {
      await input.fill("Keep my original draft.");
      const plainChoice = page.locator(".chat-reply-question").getByRole("radio", { name: /All of them/ });
      await plainChoice.waitFor();
      assert(await page.evaluate(id => {
        const view = chatView(id);
        view.loadError = true;
        paintChatComposer(session(id), view);
        const controls = [...document.querySelectorAll(".chat-reply-question input, .chat-reply-question button")];
        const disabled = controls.length > 0 && controls.every(control => control.disabled);
        return disabled;
      }, s.id));
      const reply = replyMode !== "choice" ? "Use the shared validator." : "2";
      if (replyMode === "composer") {
        await input.fill(reply);
        await send.click();
        await until(()=>page.locator(".chat-reply-question").count().then(count=>count===0),"main composer reply closes the old question");
      } else if (replyMode === "custom") {
        const plainCard = page.locator(".chat-reply-question");
        await plainCard.getByRole("textbox", { name: "Your own answer", exact: true }).fill(reply);
        const captures = path.join(root, "target", "question-card-qa");
        fs.mkdirSync(captures, { recursive: true });
        await plainCard.screenshot({ path: path.join(captures, "chat-question.png") });
        await plainCard.getByRole("button", { name: "Send answer", exact: true }).click();
      } else {
        await plainChoice.click();
        await page.locator(".chat-reply-question").getByRole("button", { name: "Send selection", exact: true }).click();
      }
      const submitted = path.join(data, "test-input", "codex-interaction.bin");
      await until(() => fs.existsSync(submitted), "clicking the plain chat option sends the chosen number");
      assert.equal(fs.readFileSync(submitted, "utf8"), "\x1b[200~" + reply + "\x1b[201~\r");
      assert.equal(await input.inputValue(), replyMode === "composer" ? "" : "Keep my original draft.");
    } else {
      await input.fill("Prepare the sample output.");
      await send.click();
    }
    await card.getByText("Approval required", { exact: true }).waitFor();
    const attentionEntries = async () => (await api("notifications", "read")).entries.filter(entry => entry.sessionId === s.id);
    const approvalNotice = await until(async () => (await attentionEntries()).find(entry => entry.kind === "approval"), provider + " approval notification independent of terminal rendering");
    await api("notifications", "dismiss", { id: approvalNotice.id });
    assert((await attentionEntries()).some(entry => entry.id === approvalNotice.id), "dismissing the card does not resolve approval");
    await api("notifications", "seen", { id: approvalNotice.id });
    assert((await attentionEntries()).some(entry => entry.id === approvalNotice.id), "opening the session does not resolve approval");
    assert.match(await card.locator("pre").textContent(), /Read the sample notes/);
    assert.match(await card.textContent(), /2 · No/);
    const live = await api("chat", "read", { id: s.id });
    assert.equal(live.ticket, null);
    assert.equal(!!live.terminalPrompt.menu, true);
    if (live.terminalPrompt.menu) await assert.rejects(api("chat", "answer_prompt", { id: s.id, runId, ...live.terminalPrompt.menu, text: "Skip this operation" }), /özel yanıtı/);
    await input.fill("Keep this separate draft.");
    assert(await send.isDisabled());
    await card.getByRole("button", { name: "Respond in Terminal" }).click();
    assert(await page.locator("#chat-view").isHidden());
    assert.equal((await api("terminal", "attach", { id: s.id })).runId, runId);
    await page.locator("#session-chat-view").click();
    await card.getByText("Approval required", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "Keep this separate draft.");

    const answerFixture = () => api("terminal", "write", { id: s.id, runId, data: "1\r" });
    await page.waitForFunction(id => !chatView(id).reading, s.id);
    await page.evaluate(id => {
      const chat = chatView(id);
      clearTimeout(chatPollTimer);
      chatPollTimer = undefined;
      // Simulate transcript IO still in flight while the native renderer is detached.
      chat.reading = true;
      chat.terminalPrompt = null;
      chat.ticket = null;
      const terminal = views.get(id);
      window.interactionRendererState = { runId: terminal.runId, ready: terminal.ready, replaying: terminal.replaying };
      terminal.runId = null;
      terminal.ready = false;
      terminal.replaying = true;
      paintChatComposer(session(id), chat);
    }, s.id);
    await answerFixture();
    await card.getByRole("radiogroup", { name: "Apply the change where?" }).waitFor();
    assert(await page.evaluate(id => chatView(id).reading, s.id), "live question appears while transcript loading remains pending");
    const questionNotice = await until(async () => (await attentionEntries()).find(entry => entry.kind === "question"), provider + " question replaces answered approval");
    assert(!(await attentionEntries()).some(entry => entry.id === approvalNotice.id), "answered approval clears its marker");
    await sleep(1000);
    assert.equal((await attentionEntries()).find(entry => entry.kind === "question")?.id, questionNotice.id, "question redraw does not duplicate notifications");
    const choiceMenu = async () => (await api("chat", "read", { id: s.id })).terminalPrompt?.menu;
    const first = await choiceMenu();
    assert.deepEqual(first.choices, ["Only one", "All of them"]);
    assert.deepEqual(first.descriptions, ["Leave the remaining files unchanged.", "Apply the change to every file."]);
    await card.getByText("Apply the change to every file.", { exact: true }).waitFor();
    assert(await send.isDisabled());
    const answerPrompt = (menu, choice, expectedRun = runId) =>
      api("chat", "answer_prompt", { id: s.id, ...menu, runId: expectedRun, choice });
    await assert.rejects(answerPrompt(first, 2, "stale"), /çalıştırması değişti/);
    await assert.rejects(answerPrompt(first, 8), /Soru değişti/);
    const radio = card.getByRole("radio", { name: /Only one/ });
    await radio.focus();
    await radio.press("ArrowDown");
    assert.equal(await card.getByRole("radio", { name: /All of them/ }).isChecked(), true);
    assert.equal((await choiceMenu()).key, first.key, "arrow navigation does not send a reply");
    await card.getByRole("button", { name: "Send selection", exact: true }).click();
    await card.getByRole("radiogroup", { name: "Apply the test where?" }).waitFor();
    await page.evaluate(id => {
      Object.assign(views.get(id), window.interactionRendererState);
      delete window.interactionRendererState;
      chatView(id).reading = false;
      scheduleChatRead();
    }, s.id);
    const second = await choiceMenu();
    if(longQuestions)assert(second.descriptions[0].includes("Generated continuation detail 15"),"the entire second question remains actionable after its long descriptions");
    assert.notEqual(first.key, second.key);
    await assert.rejects(answerPrompt({ ...second, key: first.key }, 2), /Soru değişti/);
    await assert.rejects(answerPrompt(first, 2), /Soru değişti/);
    await card.getByRole("radio", { name: /Only one/ }).click();
    await card.getByRole("button", { name: "Send selection", exact: true }).click();
    {
      await card.getByRole("radiogroup", { name: "What should I do instead?" }).waitFor();
      const customMenu = await choiceMenu();
      assert.equal(customMenu.customChoice, 3);
      assert.equal(await card.getByRole("radio").count(), 2);
      const customInput = card.getByRole("textbox", { name: "Your own answer", exact: true });
      const customAnswer = "Yalnızca yapılandırma dosyasını güncelle.";
      await customInput.fill(customAnswer);
      // The raw fixture does not implement a CLI's SIGWINCH redraw. Exercise
      // viewport shrinking with short menus, long complete menus separately.
      if(!longQuestions) {
      await page.setViewportSize({ width: 1100, height: 620 });
      await card.getByRole("textbox", { name: "Your own answer", exact: true }).scrollIntoViewIfNeeded();
      assert(await card.getByRole("textbox", { name: "Your own answer", exact: true }).evaluate(field => {
        const rect = field.getBoundingClientRect(), viewport = document.querySelector("#viewport").getBoundingClientRect();
        return rect.top >= viewport.top && rect.bottom <= viewport.bottom;
      }), provider + " question controls remain reachable in a short window");
      const metrics = await page.context().newCDPSession(page);
      await metrics.send("Emulation.clearDeviceMetricsOverride");
      await metrics.detach();
      }
      const captures = path.join(root, "target", "question-card-qa");
      fs.mkdirSync(captures, { recursive: true });
      await card.screenshot({ path: path.join(captures, provider + "-native-question.png") });
      await assert.rejects(api("chat", "answer_prompt", { id: s.id, runId, ...customMenu, text: "invalid\nreply" }), /Özel yanıt/);
      await assert.rejects(api("chat", "answer_prompt", { id: s.id, runId, ...customMenu, key: first.key, text: customAnswer }), /Soru değişti/);
      await customInput.press("Enter");
      await until(async () => !(await choiceMenu()), "answered custom menu stays consumed before provider redraw");
      await card.waitFor({state:"hidden"});
      const echoed = await api("chat", "read", { id: s.id });
      assert.equal(echoed.terminalPrompt?.menu, undefined);
      assert.equal(echoed.terminalPrompt, null, "submitted custom question is completely hidden during redraw");
      assert.equal(echoed.ticket, null, "hidden answered question does not imply the provider is ready");
      const received = path.join(data, "test-input", provider + "-custom.txt");
      await until(() => fs.existsSync(received), provider + " native question receives the custom answer");
      assert.equal(fs.readFileSync(received, "utf8"), customAnswer);
      await assert.rejects(api("chat", "answer_prompt", { id: s.id, runId, ...customMenu, text: customAnswer }), /Soru değişti/);
    }
    await card.waitFor({ state: "hidden" });
    assert(await page.locator("#chat-view").isVisible());
    assert.equal((await api("terminal", "attach", { id: s.id })).runId, runId);
    assert.equal(fs.readFileSync(path.join(data, "test-input", `${provider}-choice-0.txt`), "utf8"), "2");
    assert.equal(fs.readFileSync(path.join(data, "test-input", `${provider}-choice-1.txt`), "utf8"), "1");
    assert(await page.locator("#chat-terminal-output").isHidden(),"terminal output stays collapsed by default");
    if (process.env.WORKFLOW_TEST_CHAT_CAPTURE === "1" && provider === "codex" && replyMode === "choice") {
      const directory=path.join(root,"target","verification-development");
      fs.mkdirSync(directory,{recursive:true});
      await page.locator("#chat-composer").screenshot({path:path.join(directory,"composer-terminal-icon.png")});
    }
    await page.getByRole("button", { name: "Show live Terminal output" }).click();
    await page.locator("#chat-terminal-output").getByText("Fixture interaction uses a different layout.").waitFor();
    await page.getByRole("button", { name: "Hide live Terminal output" }).click();
    assert(await page.locator("#chat-terminal-output").isHidden());
    await page.getByRole("button", { name: "Show live Terminal output" }).click();
    await answerFixture();
    await page.locator("#chat-terminal-output").waitFor({ state: "hidden" });
    assert.equal(await input.inputValue(), "Keep this separate draft.");
    assert(await card.isHidden());
    await stop();
    console.log("PASS Chat interaction " + provider + " / " + replyMode);
  }
  console.log("PASS clickable Chat choices for text and native menus, stale choice rejection, approval display and fallback for all three providers");
}

async function testArchiveStorage() {
  const profile = path.join(temporary, "archive-storage-profile");
  const source = path.join(temporary, "archive-source");
  const repository = path.join(temporary, "archive-repository");
  const nested = path.join(repository, "component");
  fs.mkdirSync(source);
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(source, "source.txt"), "original workspace\n");
  fs.writeFileSync(path.join(nested, "tracked.txt"), "initial state\n");
  const git = (directory, ...args) => cp.execFileSync("git", args, {
    cwd: directory, encoding: "utf8", windowsHide: true,
  }).trim();
  git(repository, "init");
  git(repository, "add", ".");
  git(repository, "-c", "user.name=Workflow Test", "-c", "user.email=test@localhost",
    "commit", "-m", "Initial archive test");

  await start("", profile);
  await api("app","preferences",{rollbackBackup:true});
  const skip = page.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
  if (await skip.isVisible()) await skip.click();
  const plain = await api("app", "add_project", { directory: source });
  const project = await api("app", "add_project", { directory: nested });
  const makeSession = (projectId, workspaceMode) =>
    api("app", "create_session", { projectId, provider: "codex", workspaceMode, tools: false });
  const copy = await makeSession(plain.id, "isolated");
  const worktree = await makeSession(project.id, "isolated");
  const direct = await makeSession(plain.id, "direct");
  assert.equal(copy.workspaceKind, "copy");
  assert.equal(worktree.workspaceKind, "worktree");
  const slot = (s, archived) => path.join(profile, archived ? "archive" : "workspaces", s.id);
  const change = (s, archived) => api("app", "session_patch", { id: s.id, archived });
  const assertLocations = (s, archived) => {
    assert(fs.existsSync(path.join(slot(s, archived), "baseline.json")));
    assert(!fs.existsSync(slot(s, !archived)), "only one managed folder may exist");
  };
  const copyArchive = slot(copy, true);
  fs.mkdirSync(copyArchive, { recursive: true });
  await assert.rejects(change(copy, true), /oturum klasörü zaten var/);
  assert(fs.existsSync(copy.directory));
  assert(fs.existsSync(copyArchive));
  fs.rmdirSync(copyArchive);
  fs.writeFileSync(path.join(copy.directory, "copy-only.txt"), "preserved file\n");
  fs.writeFileSync(path.join(worktree.directory, "tracked.txt"), "staged edit\n");
  git(worktree.directory, "add", "tracked.txt");
  fs.writeFileSync(path.join(worktree.directory, "tracked.txt"), "unstaged edit\n");
  fs.writeFileSync(path.join(worktree.directory, "untracked.txt"), "preserved too\n");
  const originalStatus = git(worktree.directory, "status", "--porcelain");
  const originalAdmin = git(worktree.directory, "rev-parse", "--absolute-git-dir");
  const originalBranch = git(worktree.directory, "branch", "--show-current");
  const root = git(worktree.directory, "rev-parse", "--show-toplevel");
  git(repository, "worktree", "lock", root);
  await assert.rejects(change(worktree, true), /worktree kilitli/);
  assertLocations(worktree, false);
  git(repository, "worktree", "unlock", root);
  const logs = path.join(profile, "test-codex-home", "sessions");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, "rollout-archive-fixture.jsonl"), [
    { type: "session_meta", payload: { id: "archive-fixture", cwd: worktree.directory, timestamp: new Date().toISOString() } },
    { type: "response_item", payload: { role: "assistant", content: [{ text: "Archive history fixture" }] } },
  ].map(JSON.stringify).join("\n") + "\n");
  await api("history", "bind", { id: worktree.id, conversationId: "archive-fixture" });

  const archivedDirect = await change(direct, true);
  assert.equal(archivedDirect.directory, direct.directory);
  assert.equal(fs.readFileSync(path.join(source, "source.txt"), "utf8"), "original workspace\n");
  const archivedCopy = await change(copy, true);
  assertLocations(copy, true);
  assert.equal(fs.readFileSync(path.join(archivedCopy.directory, "copy-only.txt"), "utf8"), "preserved file\n");
  const archivedTree = await change(worktree, true);
  for (const session of [direct, copy, worktree]) {
    await assert.rejects(api("terminal", "start", { id: session.id }), /Arşivlenmiş|Restore the archived/);
    assert.equal((await api("app", "state")).active.some(run => run.id === session.id), false);
  }
  assertLocations(worktree, true);
  assert.equal(archivedTree.archivedFromDirectory, worktree.directory);
  assert.equal(fs.realpathSync(archivedTree.directory), fs.realpathSync(path.join(slot(worktree, true), "files", "component")));
  assert.equal(git(archivedTree.directory, "status", "--porcelain"), originalStatus);
  assert.equal(git(archivedTree.directory, "rev-parse", "--absolute-git-dir"), originalAdmin);
  assert.equal(git(archivedTree.directory, "branch", "--show-current"), originalBranch);
  assert.match((await api("history", "messages", { id: worktree.id })).messages[0].text, /Archive history fixture/);

  assert.equal((await change(copy, false)).directory, copy.directory);
  assertLocations(copy, false);
  assert.equal((await change(worktree, false)).directory, worktree.directory);
  assertLocations(worktree, false);
  assert.equal(git(worktree.directory, "status", "--porcelain"), originalStatus);
  const additional = await makeSession(plain.id, "isolated");
  const activeRun = await api("terminal", "start", { id: additional.id });
  pids.push(activeRun.pid);
  const dialog = page.locator("#dialog");
  const sidebar = page.locator("#project-sessions");
  const menu = page.locator("#workspace-action-menu");
  const archiveFolder = async (folderId) => {
    await sidebar.locator('[data-folder-menu="' + folderId + '"]').click();
    await menu.getByRole("menuitem", { name: "Move folder to archive", exact: true }).click();
  };
  const restoreFolder = async () => {
    await page.locator("#archive").click();
    const group = page.locator(".archive-folder-group").filter({
      has: page.locator('.archive-row[data-session-id="' + copy.id + '"]'),
    });
    await group.getByRole("button", { name: "Restore folder", exact: true }).click();
    await dialog.getByRole("button", { name: "Restore folder", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
  };
  const selectCopy = () => page.evaluate(async id => {
    await window.workflow.refresh();
    window.workflow.selectSession(id);
  }, copy.id);
  await selectCopy();
  const generalArchive = async () => {
    await sidebar.locator('[data-folder-menu=""]').click();
    await page.getByRole("menuitem", {name:"Move folder to archive",exact:true}).click();
  };
  await generalArchive();
  await dialog.getByRole("button", { name: "Move folder to archive", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert((await api("terminal", "attach", { id: additional.id })).exited);
  await sidebar.locator('[data-folder-id=""]').waitFor({ state: "hidden" });
  assertLocations(copy, true);
  assertLocations(additional, true);
  await restoreFolder();
  await sidebar.locator('[data-folder-id=""]').waitFor();
  assertLocations(copy, false);
  assertLocations(additional, false);
  await generalArchive();
  await sidebar.locator('[data-folder-id=""]').waitFor({ state: "hidden" });
  assert(await dialog.isHidden(), "a closed General folder archives directly");
  assertLocations(copy, true);
  assertLocations(additional, true);
  await restoreFolder();

  const topic = await api("app", "folder_create", { projectId: plain.id, name: "Archive test topic" });
  for (const s of [copy, additional]) {
    await api("app", "folder_move_session", { projectId: plain.id, folderId: topic.id, id: s.id });
  }
  fs.mkdirSync(slot(additional, true), { recursive: true });
  await selectCopy();
  const folderTrigger = sidebar.locator('[data-folder-menu="' + topic.id + '"]');
  await folderTrigger.click();
  assert.equal(await folderTrigger.getAttribute("aria-expanded"), "true");
  await page.keyboard.press("End");
  assert.equal(await page.locator(":focus").textContent(), "Delete folder and sessions");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert(await dialog.isHidden());
  await archiveFolder(topic.id);
  await page.locator("#toast span").filter({ hasText: /following sessions could not be moved/i }).waitFor();
  assertLocations(copy, true);
  assert(fs.existsSync(additional.directory));
  fs.rmdirSync(slot(additional, true));
  await archiveFolder(topic.id);
  await sidebar.locator('[data-folder-id="' + topic.id + '"]').waitFor({ state: "hidden" });
  await restoreFolder();
  await sidebar.locator('[data-folder-id="' + topic.id + '"]').waitFor();
  assertLocations(copy, false);
  assertLocations(additional, false);
  assert((await api("app", "state")).sessions.filter(s => [copy.id, additional.id].includes(s.id))
    .every(s => s.folderId === topic.id && !s.archived));
  await stop();

  // Simulate an interrupted move before the workspace database was updated.
  const journal = path.join(profile, "archive-transactions", worktree.id);
  fs.writeFileSync(journal, JSON.stringify(fs.realpathSync(originalAdmin)));
  const canonicalProfile = fs.realpathSync(profile);
  assert.equal(path.dirname(fs.realpathSync(path.dirname(slot(worktree, false)))), canonicalProfile);
  assert.equal(path.dirname(fs.realpathSync(path.dirname(slot(worktree, true)))), canonicalProfile);
  fs.renameSync(slot(worktree, false), slot(worktree, true));
  const previous = require("./profile-records.cjs").read(profile);
  previous.sessions.find(s => s.id === copy.id).archived = true;
  require("./profile-records.cjs").write(profile,previous);
  await start("", profile);
  assertLocations(worktree, false);
  assert.equal(fs.existsSync(journal), false);
  assert.equal(git(worktree.directory, "status", "--porcelain"), originalStatus);
  await page.locator("#archive").click();
  const legacy = page.locator('#session-history .archive-row[data-session-id="' + copy.id + '"]');
  await legacy.getByRole("button", { name: "Move folder to archive" }).click();
  await until(() => fs.existsSync(slot(copy, true)), "legacy archive folder moved");
  await legacy.getByRole("button", { name: "Move folder to archive" }).waitFor({ state: "hidden" });
  assertLocations(copy, true);
  await stop();
  console.log("PASS physical workspace archive and recovery, General and named folder archive and restore, and retry after a partial move");
}

async function testTargetBranchMerge() {
  const base = path.join(temporary, "target-merge");
  const folder = path.join(base, "project");
  const profile = path.join(base, "profile");
  fs.mkdirSync(folder, { recursive: true });
  const gitAt = (cwd, ...args) => cp.execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  const commit = (cwd, file, text) => {
    fs.writeFileSync(path.join(cwd, file), text);
    gitAt(cwd, "add", "--", file);
    gitAt(cwd, "commit", "-m", "Synthetic target merge check");
  };
  gitAt(folder, "init", "-b", "main");
  gitAt(folder, "config", "user.name", "Workflow Test");
  gitAt(folder, "config", "user.email", "test@localhost");
  gitAt(folder, "config", "commit.gpgsign", "false");
  gitAt(folder, "config", "core.autocrlf", "false");
  const hooks = path.join(base, "hooks");fs.mkdirSync(hooks);
  gitAt(folder, "config", "core.hooksPath", hooks);
  commit(folder, "feature.txt", "base\n");
  const baseline = gitAt(folder, "rev-parse", "HEAD").trim();
  await start("", profile);
  // Late results from a dismissed dialog must never close or alter its replacement.
  for (const rejected of [false, true]) {
    await page.evaluate(() => {
      const message = document.createElement("p");message.textContent = "Synthetic pending action";
      window.modal("Pending dialog", message, () => new Promise((resolve, reject) => {
        window.finishDialogFixture = { resolve, reject };
      }), "Apply fixture");
    });
    await page.locator("#dialog").getByRole("button", { name: "Apply fixture", exact: true }).click();
    await page.waitForFunction(() => !!window.finishDialogFixture);
    await page.locator("#dialog-footer").getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator("#app-settings").click();
    await page.locator("#dialog").getByRole("heading", { name: "Settings", exact: true }).waitFor();
    await page.evaluate(rejected => {
      if (rejected) window.finishDialogFixture.reject(new Error("Synthetic delayed failure"));
      else window.finishDialogFixture.resolve();
      delete window.finishDialogFixture;
    }, rejected);
    await page.waitForTimeout(150);
    assert(await page.locator("#dialog").getByRole("heading", { name: "Settings", exact: true }).isVisible());
    assert.equal(await page.locator("#dialog .dialog-error").count(), 0);
    await page.locator("#dialog-footer").getByRole("button", { name: "Close", exact: true }).click();
  }
  console.log("PASS dismissed modal success/failure leaves a replacement modal intact");
  const project = await api("app", "add_project", { directory: folder });
  const source = await api("app", "create_session", { projectId: project.id, provider: "codex", name: "Merge source" });
  const context = { projectId: project.id, sessionId: source.id };
  const dialog = page.locator("#dialog");
  await page.evaluate(async ({ project, source }) => {
    await window.sync();window.workflow.selectProject(project);window.workflow.selectSession(source, false, "changes");
  }, { project: project.id, source: source.id });
  await page.locator("#changes-mode-git").click();
  const open = async (target) => {
    await page.locator("#git-more").click();
    await dialog.getByRole("button", { name: "Merge into target branch", exact: true }).click();
    if (target) await dialog.getByLabel("Target branch", { exact: true }).selectOption(target);
  };
  const ready = async () => {
    const button = dialog.locator("#dialog-footer").getByRole("button", { name: "Merge", exact: true });
    await until(async () => await button.isEnabled(), "merge preview ready");return button;
  };
  const sourceBranch = gitAt(source.directory, "branch", "--show-current").trim();
  commit(source.directory, "feature.txt", "source change\n");
  await page.evaluate(() => window.refreshPanel());
  await open();
  assert.equal(await dialog.getByLabel("Target branch", { exact: true }).inputValue(), "main");
  await dialog.getByText(sourceBranch + " → main", { exact: true }).waitFor();
  await (await ready()).click();await dialog.waitFor({ state: "hidden" });
  assert.equal(fs.readFileSync(path.join(folder, "feature.txt"), "utf8"), "source change\n");
  assert.equal(gitAt(source.directory, "branch", "--show-current").trim(), sourceBranch);
  assert.equal((await api("app", "state")).sessions.length, 1);
  gitAt(folder, "branch", "release/test", baseline);
  await page.evaluate(() => window.refreshPanel());await open("release/test");
  await (await ready()).click();await dialog.waitFor({ state: "hidden" });
  assert.equal(gitAt(folder, "rev-parse", "release/test").trim(), gitAt(source.directory, "rev-parse", "HEAD").trim());
  fs.writeFileSync(path.join(folder, "uncommitted.txt"), "preserved draft");
  await open("main");await dialog.getByText(/The target branch has uncommitted changes/).waitFor();
  assert(await dialog.locator("#dialog-footer .primary").isDisabled());
  await dialog.locator("#dialog-footer button").first().click();fs.unlinkSync(path.join(folder, "uncommitted.txt"));
  const direct = await api("app", "create_session", { projectId: project.id, provider: "codex", workspaceMode: "direct", name: "Existing target session" });
  const run = await api("terminal", "start", { id: direct.id });
  await open("main");await dialog.getByText("Stop sessions using the target branch first.", { exact: true }).waitFor();
  assert(await dialog.locator("#dialog-footer .primary").isDisabled());
  await dialog.locator("#dialog-footer button").first().click();
  await api("terminal", "stop", { id: direct.id, runId: run.runId });
  await until(async () => !(await api("app", "state")).active.some(item => item.id === direct.id), "target session stopped");
  commit(folder, "feature.txt", "target change\n");commit(source.directory, "feature.txt", "conflicting source change\n");
  const targetBefore = gitAt(folder, "rev-parse", "HEAD").trim();
  await open("main");await (await ready()).click();
  await dialog.getByText("Conflicts found; the target branch was not changed. You can resolve them in this session.", { exact: true }).waitFor();
  assert.equal(gitAt(folder, "rev-parse", "HEAD").trim(), targetBefore);
  assert.equal(gitAt(folder, "status", "--porcelain").trim(), "");
  await dialog.getByRole("button", { name: "Resolve conflicts in this session", exact: true }).click();
  await until(async () => (await api("git", "state", context)).files.some(file => file.conflict), "source conflict review");
  let state = await api("git", "state", context);
  const details = await api("git", "conflict_details", { ...context, path: "feature.txt" });
  await api("git", "conflict_resolve", { ...context, stamp: state.stamp, fileStamp: details.hash, path: "feature.txt", choice: "ours" });
  state = await api("git", "state", context);
  await api("git", "merge_continue", { ...context, stamp: state.stamp });
  await page.evaluate(() => window.refreshPanel());await open("main");
  await (await ready()).click();await dialog.waitFor({ state: "hidden" });
  assert.equal(gitAt(folder, "rev-parse", "HEAD").trim(), gitAt(source.directory, "rev-parse", "HEAD").trim());
  assert.equal(gitAt(source.directory, "branch", "--show-current").trim(), sourceBranch);
  await open("main");
  gitAt(source.directory, "switch", "-c", "test/source-changed");
  await dialog.getByRole("button", { name: "Check again", exact: true }).click();
  await dialog.getByText("The source branch changed. Reopen the merge dialog.", { exact: true }).waitFor();
  assert(await dialog.locator("#dialog-footer .primary").isDisabled());
  await dialog.locator("#dialog-footer button").first().click();
  gitAt(source.directory, "switch", sourceBranch);
  const privateMerges = path.join(profile, "merge-workspaces");
  assert.equal(fs.readdirSync(privateMerges).length, 0);
  assert.equal(gitAt(folder, "worktree", "list", "--porcelain").match(/worktree /g).length, 2);
  await stop();
  // Simulate an older nested-project session whose checkout was placed at the repository root.
  const component = path.join(folder, "component");fs.mkdirSync(component, { recursive: true });
  const metadata = require("./profile-records.cjs").read(profile);
  metadata.projects.find(item => item.id === project.id).directory = component;
  require("./profile-records.cjs").write(profile,metadata);
  await start("", profile);
  const legacyHead = gitAt(folder, "rev-parse", "HEAD").trim();
  for (const action of ["merge_targets", "merge_target_preview", "merge_target_apply", "merge_target_resolve"])
    await assert.rejects(api("git", action, { ...context, target: "main", stamp: "0".repeat(64) }), /eski oturumun/);
  assert.equal(gitAt(folder, "rev-parse", "HEAD").trim(), legacyHead);
  await stop();
  console.log("PASS target-branch merge from one source session, unchecked branch, dirty/live target guards, in-session conflict resolution and legacy workspace rejection");
}

async function testRepositoryConcurrency() {
  const base = path.join(temporary, "repository-concurrency");
  const main = path.join(base, "main"), peer = path.join(base, "peer"), other = path.join(base, "other");
  const hooks = path.join(base, "hooks"), ready = path.join(base, "ready"), release = path.join(base, "release");
  fs.mkdirSync(hooks, { recursive: true });
  const gitAt = (cwd, ...args) => cp.execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  const initialize = folder => {
    fs.mkdirSync(folder);
    gitAt(folder, "init", "-b", "main");
    gitAt(folder, "config", "user.name", "Workflow Test");
    gitAt(folder, "config", "user.email", "test@localhost");
    gitAt(folder, "config", "commit.gpgsign", "false");
    gitAt(folder, "config", "core.autocrlf", "false");
    gitAt(folder, "config", "core.hooksPath", hooks);
    fs.writeFileSync(path.join(folder, "file.txt"), "base\n");
    gitAt(folder, "add", "file.txt");gitAt(folder, "commit", "-m", "Synthetic concurrency baseline");
  };
  for (const folder of [main, other]) initialize(folder);
  gitAt(main, "worktree", "add", "-b", "peer", peer);
  await start("", path.join(base, "profile"));
  const a = await api("app", "add_project", { directory: main });
  const aPeer = await api("app", "add_project", { directory: peer });
  const b = await api("app", "add_project", { directory: other });
  assert.notEqual(a.id, aPeer.id);
  const source = await api("app", "create_session", { projectId: a.id, provider: "codex" });
  const peerSession = await api("app", "create_session", { projectId: aPeer.id, provider: "codex", workspaceMode: "direct" });
  const bSession = await api("app", "create_session", { projectId: b.id, provider: "codex", workspaceMode: "direct" });
  fs.writeFileSync(path.join(source.directory, "file.txt"), "merged source\n");
  gitAt(source.directory, "add", "file.txt");gitAt(source.directory, "commit", "-m", "Synthetic concurrent merge");
  const context = { projectId: a.id };
  const peerContext = { projectId: aPeer.id, sessionId: peerSession.id, path: "file.txt" };
  const bContext = { projectId: b.id, sessionId: bSession.id, path: "file.txt" };
  const peerDraft = await api("files", "edit_read", peerContext), bDraft = await api("files", "edit_read", bContext);
  const plan = await api("git", "state", context);
  const sourceBranch = gitAt(source.directory, "branch", "--show-current").trim();
  const sh = text => "'" + text.replace(/'/g, "'\\''") + "'";
  const posix = file => file.replace(/\\/g, "/");
  fs.writeFileSync(path.join(hooks, "post-merge"), [
    "#!/bin/sh",
    `if [ "$(git rev-parse --show-toplevel)" = ${sh(posix(main))} ]; then`,
    `  printf ready > ${sh(posix(ready))}`,
    "  i=0",
    `  while [ ! -f ${sh(posix(release))} ] && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i+1)); done`,
    "fi", "",
  ].join("\n"));
  const requests = [];
  const request = (domain, action, args) => {
    const state = { done: false, value: undefined, error: null };
    state.promise = api(domain, action, args).then(value => { state.value = value; state.done = true; }, error => { state.error = error; state.done = true; });
    requests.push(state);return state;
  };
  const result = async state => { await state.promise;if (state.error) throw state.error;return state.value; };
  try {
    const merge = request("git", "merge", { ...context, target: sourceBranch, stamp: plan.stamp });
    await until(() => fs.existsSync(ready), "real target post-merge hook", 15000);
    assert.equal(merge.done, false);
    // Queue the same-repository operations first: they must not hold the app-wide lock.
    const peerStart = request("terminal", "start", { id: peerSession.id });
    const peerSave = request("files", "edit_save", { ...peerContext, revision: peerDraft.revision, text: "peer saved\n" });
    await sleep(150);
    const bStart = request("terminal", "start", { id: bSession.id });
    const bSave = request("files", "edit_save", { ...bContext, revision: bDraft.revision, text: "other saved\n" });
    await until(() => bStart.done && bSave.done, "unrelated terminal and editor while Git hook waits", 8000);
    assert((await result(bStart)).pid > 0);assert.equal(await result(bSave), true);
    assert.equal(fs.readFileSync(path.join(other, "file.txt"), "utf8"), "other saved\n");
    assert.equal(fs.existsSync(release), false);
    assert.equal(merge.done, false);assert.equal(peerStart.done, false);assert.equal(peerSave.done, false);
    fs.writeFileSync(release, "release\n");
    assert.equal((await result(merge)).state.head, gitAt(source.directory, "rev-parse", "HEAD").trim());
    assert((await result(peerStart)).pid > 0);assert.equal(await result(peerSave), true);
    assert.equal(gitAt(main, "rev-parse", "HEAD").trim(), gitAt(source.directory, "rev-parse", "HEAD").trim());
    assert.equal(fs.readFileSync(path.join(main, "file.txt"), "utf8"), "merged source\n");
    assert.equal(fs.readFileSync(path.join(peer, "file.txt"), "utf8"), "peer saved\n");
    const pendingFolder = path.join(base, "pending");initialize(pendingFolder);
    const pendingProject = await api("app", "add_project", { directory: pendingFolder });
    fs.unlinkSync(ready);fs.unlinkSync(release);
    fs.writeFileSync(path.join(hooks, "post-checkout"), [
      "#!/bin/sh", `printf ready > ${sh(posix(ready))}`, "i=0",
      `while [ ! -f ${sh(posix(release))} ] && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i+1)); done`, "",
    ].join("\n"));
    const creation = request("app", "create_session", { projectId: pendingProject.id, provider: "codex" });
    await until(() => fs.existsSync(ready), "workspace preparation hook", 15000);
    const removed = request("app", "remove_project", { id: pendingProject.id });
    await until(() => removed.done, "metadata while workspace hook waits", 8000);await result(removed);
    assert.equal(creation.done, false);
    fs.writeFileSync(release, "release\n");await creation.promise;
    assert(creation.error);assert.match(String(creation.error), /Projeyi önce|Add the project/);
    assert.equal((await api("app", "state")).sessions.filter(s => s.projectId === pendingProject.id).length, 0);
    assert.equal(gitAt(pendingFolder, "worktree", "list", "--porcelain").match(/worktree /g).length, 1);
    assert.equal(gitAt(pendingFolder, "for-each-ref", "--format=%(refname)", "refs/heads/workflow/"), "");
  } finally {
    fs.writeFileSync(release, "release\n");
    await Promise.all(requests.map(state => state.promise));
    await stop();
  }
  console.log("PASS repository-scoped Git locking: real target hook blocks linked-worktree writes, independent project terminal and save finish before release");
}

async function testRepositoryWithoutGit() {
  const base = path.join(temporary, "repository-without-git"), folder = path.join(base, "project"), emptyPath = path.join(base, "empty-path");
  fs.mkdirSync(folder, { recursive: true });fs.mkdirSync(emptyPath);
  const gitAt = (...args) => cp.execFileSync("git", args, { cwd: folder, encoding: "utf8", windowsHide: true });
  gitAt("init", "-b", "main");
  fs.writeFileSync(path.join(folder, "file.txt"), "source\n");
  gitAt("add", "file.txt");
  gitAt("-c", "core.hooksPath=" + emptyPath, "-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-m", "Synthetic Git optional baseline");
  await start("", path.join(base, "profile"), { PATH: emptyPath, Path: emptyPath });
  const project = await api("app", "add_project", { directory: folder });
  const session = await api("app", "create_session", { projectId: project.id, provider: "codex", tools: false });
  assert.equal(session.workspaceKind, "copy");
  const context = { projectId: project.id, sessionId: session.id, path: "file.txt" };
  const draft = await api("files", "edit_read", context);
  assert.equal(await api("files", "edit_save", { ...context, revision: draft.revision, text: "saved without Git\n" }), true);
  assert((await api("terminal", "start", { id: session.id })).pid > 0);
  assert.equal(fs.readFileSync(path.join(session.directory, "file.txt"), "utf8"), "saved without Git\n");
  assert.equal(fs.readFileSync(path.join(folder, "file.txt"), "utf8"), "source\n");
  assert.equal((await api("git", "state", context)).available, false);
  assert.equal((await api("git", "current_branch", context)).branch, null, "missing Git falls back without claiming a branch");
  await stop();
  console.log("PASS Git optional: missing executable preserves copy workspaces, terminal startup and editor saves in an existing repository");
}

async function testBaselineSnapshots() {
  const profile = path.join(temporary, "baseline-snapshot-profile");
  const original = Buffer.from("First line\r\nOriginal line\r\n", "utf8");
  const image = Buffer.from([0, 255, 42, 13, 10, 128]);
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const git = (folder, ...args) => cp.execFileSync("git", args, {
    cwd: folder, encoding: "utf8", windowsHide: true,
  }).trim();
  await start("", profile);
  await api("app","preferences",{rollbackBackup:true});
  const skip = page.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
  if (await skip.isVisible()) await skip.click();
  for (const repository of [false, true]) {
    const folder = path.join(temporary, repository ? "baseline-repository" : "baseline-plain");
    fs.mkdirSync(path.join(folder, "nested"), { recursive: true });
    fs.mkdirSync(path.join(folder, "generated"));
    fs.writeFileSync(path.join(folder, ".workflowignore"), "generated/\n");
    fs.writeFileSync(path.join(folder, "generated/omit.txt"), "generated data\n");
    fs.writeFileSync(path.join(folder, "sample.txt"), original);
    fs.writeFileSync(path.join(folder, "nested/data.bin"), image);
    fs.writeFileSync(path.join(folder, "empty.txt"), "");
    for (let index = 0; index < 96; index++) {
      fs.writeFileSync(path.join(folder, "nested", `source-${index}.txt`), `Synthetic source ${index}\n`);
    }
    if (repository) {
      git(folder, "init", "-b", "snapshot-main");
      git(folder, "add", ".");
      git(folder, "-c", "user.name=Workflow Test", "-c", "user.email=test@localhost", "commit", "-m", "Synthetic snapshot baseline");
    }
    const project = await api("app", "add_project", { directory: folder });
    for (const provider of ["codex", "claude", "copilot"]) {
      for (const workspaceMode of ["direct", "isolated"]) {
        const s = await api("app", "create_session", { projectId: project.id, provider, workspaceMode, tools: false });
        assert.equal(s.workspaceKind, workspaceMode === "direct" ? "direct" : repository ? "worktree" : "copy");
        const file = path.join(s.directory, "sample.txt");
        const baselinePath = path.join(profile, "workspaces", s.id, "baseline.json");
        const baselineBytes = fs.readFileSync(baselinePath);
        const baseline = JSON.parse(baselineBytes);
        assert.equal(baseline["sample.txt"], digest(original));
        assert.equal(baseline["nested/data.bin"], digest(image));
        assert.equal(baseline["empty.txt"], digest(Buffer.alloc(0)));
        assert.equal(Object.keys(baseline).length, 100);
        assert(!Object.keys(baseline).some(name => name.startsWith("generated/")));
        for (const [name, hash] of Object.entries(baseline)) {
          const stored = fs.readFileSync(path.join(profile, "objects", hash));
          assert.equal(digest(stored), hash);
          assert.deepEqual(fs.readFileSync(path.join(s.directory, name)), stored);
        }
        const changed = Buffer.from(`Changed by ${provider} in ${workspaceMode}\n`);
        fs.writeFileSync(file, changed);
        const diff = await api("files", "diff", { sessionId: s.id, path: "sample.txt" });
        const restore = { sessionId: s.id, path: "sample.txt", stamp: diff.stamp };
        if (!repository && provider === "codex" && workspaceMode === "direct") {
          const journal = path.join(profile, "undo");
          fs.writeFileSync(journal, "block journal creation");
          await assert.rejects(api("files", "restore", restore));
          assert.deepEqual(fs.readFileSync(file), changed, "failed undo journal preserves the current file");
          fs.unlinkSync(journal);
          const object = path.join(profile, "objects", baseline["sample.txt"]);
          fs.writeFileSync(object, "damaged synthetic backup");
          try {
            await assert.rejects(api("files", "restore", restore), /bütünlüğü/);
            assert.deepEqual(fs.readFileSync(file), changed, "corrupt backup cannot overwrite the current file");
          } finally { fs.writeFileSync(object, original); }
        }
        const undo = await api("files", "restore", restore);
        assert.deepEqual(fs.readFileSync(file), original);
        await api("files", "undo_restore", { sessionId: s.id, token: undo.id });
        assert.deepEqual(fs.readFileSync(file), changed);
        fs.writeFileSync(file, original);
        const binary = path.join(s.directory, "nested/data.bin");
        fs.writeFileSync(binary, Buffer.from([1, 2, 3]));
        const binaryDiff = await api("files", "diff", { sessionId: s.id, path: "nested/data.bin" });
        await api("files", "restore", { sessionId: s.id, path: "nested/data.bin", stamp: binaryDiff.stamp });
        assert.deepEqual(fs.readFileSync(binary), image);
        for (let attempt = 0; attempt < 2; attempt++) {
          const run = await api("terminal", "start", { id: s.id });
          await until(async () => Buffer.from((await api("terminal", "attach", { id: s.id })).data, "base64").toString().includes(`Workflow terminal test · ${provider}`), provider + " startup with captured baseline");
          await api("terminal", "stop", { id: s.id, runId: run.runId });
          await until(async () => !(await api("app", "state")).active.some(row => row.id === s.id), provider + " stopped");
        }
        assert.deepEqual(fs.readFileSync(baselinePath), baselineBytes, "starting and resuming never replaces the original baseline");
        assert.deepEqual(fs.readFileSync(path.join(folder, "sample.txt")), original);
      }
    }
  }
  await stop();
  const failedProfile = path.join(temporary, "baseline-failure-profile");
  const failedSource = path.join(temporary, "baseline-failure-source");
  fs.mkdirSync(failedSource);
  fs.writeFileSync(path.join(failedSource, "sample.txt"), "synthetic source\n");
  await start("", failedProfile);
  await api("app","preferences",{rollbackBackup:true});
  const project = await api("app", "add_project", { directory: failedSource });
  fs.writeFileSync(path.join(failedProfile, "objects"), "block backup storage");
  for (const provider of ["codex", "claude", "copilot"]) {
    await assert.rejects(api("app", "create_session", { projectId: project.id, provider, workspaceMode: "direct", tools: false }));
  }
  assert.equal((await api("app", "state")).sessions.length, 0, "failed capture never publishes a session");
  assert.deepEqual(fs.readFileSync(path.join(failedSource, "sample.txt")), Buffer.from("synthetic source\n"));
  await stop();
  console.log("PASS single-read snapshots for all providers across direct, copy and Git worktree modes; exact backups, text/binary restore, undo, restart and fail-closed persistence");
}

async function testTerminalLocations() {
  const profile = path.join(temporary, "terminal-location-profile");
  const base = path.join(temporary, "WorkspaceProjects");
  const repository = path.join(base, "Sample App");
  const plain = path.join(base, "Plain Project");
  fs.mkdirSync(repository, { recursive: true });
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(repository, "sample.txt"), "Synthetic workspace\n");
  const git = (directory, ...args) => cp.execFileSync("git", args, {
    cwd: directory, encoding: "utf8", windowsHide: true,
  }).trim();
  git(repository, "init", "-b", "feature/footer");
  git(repository, "add", "sample.txt");
  git(repository, "-c", "user.name=Workflow Test", "-c", "user.email=test@localhost", "commit", "-m", "Synthetic workspace");
  await start("", profile);
  const skip = page.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
  if (await skip.isVisible()) await skip.click();
  const p = await api("app", "add_project", { directory: repository });
  const rows = [];
  for (const provider of ["codex", "claude", "copilot"]) {
    rows.push(await api("app", "create_session", { projectId: p.id, provider, workspaceMode: "direct", tools: false }));
  }
  const refresh = async () => page.evaluate(async () => {
    await window.workflow.refresh();
    await refreshTerminalLocations(true);
  });
  const footer = id => page.evaluate(id => {
    const v = window.workflow.views.get(id);
    return { text: v?.pathValue.textContent, title: v?.path.title, kind: v?.path.dataset.kind, modeHidden: v?.pathMode.hidden };
  }, id);
  await refresh();
  for (const row of rows) {
    assert.deepEqual(await footer(row.id), { text: "feature/footer", title: row.directory, kind: "branch", modeHidden: false });
  }
  git(repository, "switch", "-c", "feature/new-footer");
  await until(async () => (await footer(rows[0].id)).text === "feature/new-footer", "footer follows external branch changes", 13000);
  for (const row of rows) assert.equal((await footer(row.id)).text, "feature/new-footer");
  const isolated = await api("app", "create_session", { projectId: p.id, provider: "claude", tools: false });
  await refresh();
  assert.equal((await footer(isolated.id)).text, git(isolated.directory, "symbolic-ref", "--short", "HEAD"), "isolated session shows its own worktree branch");
  git(repository, "checkout", "--detach");
  await refresh();
  for (const row of rows) {
    assert.deepEqual(await footer(row.id), { text: path.join("WorkspaceProjects", "Sample App"), title: row.directory, kind: "folder", modeHidden: true });
  }
  const plainProject = await api("app", "add_project", { directory: plain });
  for (const provider of ["codex", "claude", "copilot"]) {
    const row = await api("app", "create_session", { projectId: plainProject.id, provider, workspaceMode: "direct", tools: false });
    await page.evaluate(async id => { await window.workflow.refresh(); window.workflow.selectSession(id, true); await refreshTerminalLocations(true); }, row.id);
    assert.deepEqual(await footer(row.id), { text: path.join("WorkspaceProjects", "Plain Project"), title: row.directory, kind: "folder", modeHidden: true });
  }
  assert(!fs.existsSync(path.join(plain, ".git")), "footer lookup must never initialize Git");
  const copy = await api("app", "create_session", { projectId: plainProject.id, provider: "copilot", tools: false });
  await refresh();
  assert.deepEqual(await footer(copy.id), { text: path.join("WorkspaceProjects", "Plain Project"), title: copy.directory, kind: "folder", modeHidden: true }, "isolated copies retain project context while hovering shows the actual working folder");
  assert(await page.evaluate(() => {
    return shortTerminalPath("C:\\long\\Projects\\App\\src", "C:\\long\\Projects\\App") === "Projects\\App\\src"
      && shortTerminalPath("C:\\isolated\\copy", "C:\\long\\Projects\\App") === "Projects\\App"
      && shortTerminalPath("C:\\", "C:\\") === "C:\\"
      && shortTerminalPath("\\\\server\\share\\App", "\\\\server\\share\\App") === "share\\App";
  }), "short paths preserve useful parent context, nested folders, drive roots and network shares");
  await stop();
  console.log("PASS compact terminal footers for all providers, live branch changes, worktrees, detached HEAD, no Git and full-path hover");
}

async function testModelSettings() {
  const profile = path.join(temporary, "model-settings-profile");
  const folder = path.join(temporary, "model-settings-project");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "model-dialog-fixture"), "");
  await start("", profile);
  const setup = page.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
  if (await setup.isVisible()) await setup.click();
  const p = await api("app", "add_project", { directory: folder });
  const dialog = page.locator("#dialog");
  const open = async id => {
    await page.evaluate(async id => {
      await window.workflow.refresh();
      window.workflow.selectSession(id, true);
      window.workflow.views.get(id).model.click();
    }, id);
    await dialog.getByRole("heading", { name: "Select model", exact: true }).waitFor();
  };
  const requests = provider => fs.readFileSync(path.join(folder, `model-requests-${provider}.txt`), "utf8").trim().split("\n").length;
  let claude, copilot;
  for (const provider of ["codex", "claude", "copilot"]) {
    const s = await api("app", "create_session", { projectId: p.id, provider, workspaceMode: "direct", tools: false });
    if (provider === "claude") claude = s;
    if (provider === "copilot") copilot = s;
    await open(s.id);
    assert(await dialog.getByText("Loading model list…", { exact: true }).isVisible(), "dialog opens before the slow provider response");
    assert(await dialog.getByLabel("Model", { exact: true }).isDisabled());
    const efforts = dialog.getByLabel("Reasoning effort", { exact: true });
    assert.equal(await efforts.isVisible(), true);
    await page.locator("#dialog-close").click();
    await page.evaluate(() => modal("Replacement dialog", el("p", "", "Replacement content")));
    await api("models", "list", { id: s.id });
    await dialog.getByRole("heading", { name: "Replacement dialog" }).waitFor();
    assert.equal(requests(provider), 1, "concurrent requests share the same CLI lookup");
    await page.locator("#dialog-close").click();
    const warm = Date.now();
    await open(s.id);
    await until(async () => !await dialog.getByLabel("Model", { exact: true }).isDisabled(), "cached catalog visible");
    assert(Date.now() - warm < 1600, "cached dialog must not wait for the two-second provider lookup");
    assert.equal(requests(provider), 1);
    const approvals = dialog.getByLabel("Approval level", { exact: true });
    if (provider === "claude") {
      assert.equal(await efforts.inputValue(), "", "missing saved effort must preserve the provider default");
      await efforts.selectOption("high");
      await approvals.selectOption("plan");
    } else if (provider === "codex") {
      await approvals.selectOption("manual");
    } else {
      assert(await approvals.isDisabled(), "Copilot live permissions require a running ready terminal");
      assert.equal(await efforts.inputValue(), "medium");
      await dialog.getByLabel("Model", { exact: true }).selectOption("fixture-copilot-basic");
      assert(await efforts.isVisible());
      assert(await efforts.isDisabled(), "unsupported models must not invent effort options");
      await dialog.getByLabel("Model", { exact: true }).selectOption("fixture-copilot");
      await efforts.selectOption("high");
    }
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    const saved = (await api("app", "state")).sessions.find(row => row.id === s.id);
    if (provider !== "codex") assert.equal(saved.effort, "high");
    if (provider === "copilot") await assert.rejects(api("models", "apply", { id: s.id, model: "fixture-copilot", effort: "ultra" }), /Düşünme seviyesi geçersiz/);
    if (provider !== "copilot") assert.equal(saved.approvalMode, provider === "claude" ? "plan" : "manual");
    await open(s.id);
    await until(async () => !await dialog.getByLabel("Model", { exact: true }).isDisabled(), "saved model catalog");
    if (provider !== "codex") assert.equal(await efforts.inputValue(), "high");
    await page.locator("#dialog-close").click();
  }
  await page.evaluate(id => window.workflow.selectSession(id, true), claude.id);
  await page.locator("#session-chat-view").click();
  assert(await page.locator("#chat-effort").isVisible(), "Claude reasoning control is available in Chat too");
  await page.locator("#session-terminal-view").click();
  fs.writeFileSync(path.join(folder, "missing-effort-fixture"), "");
  await open(claude.id);
  await until(async () => !await dialog.getByLabel("Model", { exact: true }).isDisabled(), "cached Claude models");
  await dialog.getByRole("button", { name: "Refresh model list", exact: true }).click();
  await dialog.getByText(/The provider did not report reasoning efforts/).waitFor();
  assert(await dialog.getByLabel("Reasoning effort", { exact: true }).isVisible());
  assert(await dialog.getByLabel("Reasoning effort", { exact: true }).isDisabled());
  await assert.rejects(api("models", "apply", { id: claude.id, model: "fixture-claude", effort: "high" }), /Düşünme seviyesi geçersiz/);
  fs.unlinkSync(path.join(folder, "missing-effort-fixture"));
  await dialog.getByRole("button", { name: "Refresh model list", exact: true }).click();
  await until(async () => !await dialog.getByLabel("Reasoning effort", { exact: true }).isDisabled(), "explicit refresh restores reported efforts");
  await page.locator("#dialog-close").click();
  const config = path.join(profile, "test-claude-home", "settings.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ model: "fixture-claude" }));
  await assert.rejects(api("models", "apply", { id: claude.id, model: "fixture-claude", effort: "high" }), /Model listesi değişti/);
  await api("models", "list", { id: claude.id });
  fs.writeFileSync(path.join(folder, "model-error-fixture"), "");
  await assert.rejects(api("models", "list", { id: claude.id, refresh: true }), /seçilebilir model bulunamadı/);
  await assert.rejects(api("models", "apply", { id: claude.id, model: "fixture-claude", effort: "high" }), /Önce model listesini aç/);
  fs.unlinkSync(path.join(folder, "model-error-fixture"));
  await api("models", "list", { id: claude.id });
  await stop();
  await start("", profile);
  const restored = (await api("app", "state")).sessions.find(row => row.id === claude.id);
  assert.equal(restored.effort, "high");
  assert.equal(restored.approvalMode, "plan");
  assert.equal((await api("app", "state")).sessions.find(row => row.id === copilot.id).effort, "high");
  await stop();
  console.log("PASS immediate model dialog, scoped/coalesced cache, forced refresh, stale context rejection, terminal approval controls, Claude effort metadata and persistence");
}

async function testProviderNetwork() {
  const clear = Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"].map(key => [key, ""]));
  const providers = ["codex", "claude", "copilot", "gemini"];
  const proxy = "http://127.0.0.1:" + await freePort() + "/";
  const folder = path.join(temporary, "network-project");
  fs.mkdirSync(folder);
  for (const mode of ["proxy", "direct", "explicit", "saved", "fail", "timeout"]) {
    const profile = path.join(temporary, "network-" + mode);
    fs.mkdirSync(profile);
    const discovery = mode === "explicit" || mode === "saved" ? "fail" : mode;
    fs.writeFileSync(path.join(profile, "network-fixture.json"), JSON.stringify({ mode: discovery, proxy }));
    if (!["fail", "timeout"].includes(mode))
      fs.writeFileSync(path.join(profile, "network-expected-proxy.txt"), ["direct", "saved"].includes(mode) ? "DIRECT" : proxy);
    const settings = [];
    if (mode === "saved") {
      for (const [provider, value] of [["copilot", { proxyUrl: proxy }], ["claude", { env: { HTTPS_PROXY: proxy } }]]) {
        const file = path.join(profile, "test-" + provider + "-home", "settings.json");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const contents = JSON.stringify(value) + " // preserve explicit configuration\n";
        fs.writeFileSync(file, contents);
        settings.push([file, contents]);
      }
    }
    await start("", profile, { ...clear, ...(mode === "explicit" ? { HTTPS_PROXY: proxy, NO_PROXY: "localhost,127.0.0.1,::1" } : {}) });
    const p = await api("app", "add_project", { directory: folder });
    assert.equal((await api("app", "state")).active.length, 0, "opening a profile must not start providers");
    for (const provider of providers.filter(provider => mode !== "saved" || ["claude","copilot"].includes(provider))) {
      const session = await api("app", "create_session", { projectId: p.id, provider, workspaceMode: "direct", tools: false });
      if (["fail", "timeout"].includes(mode)) {
        const pending = api("terminal", "start", { id: session.id });
        const rejected = assert.rejects(pending, /Windows proxy|Windows proxy settings/);
        await sleep(100);
        const before = Date.now();
        const other = path.join(temporary, "network-unrelated-" + mode + "-" + provider);
        fs.mkdirSync(other);
        await api("app", "add_project", { directory: other });
        assert(Date.now() - before < 1500, "proxy discovery must not hold the global application lock");
        await rejected;
        assert.equal((await api("app", "state")).active.length, 0, "failed discovery must not start a provider");
        await assert.rejects(api("provider_login", "start", { provider }), /Windows proxy|Windows proxy settings/);
        if (provider === "gemini") {
          // Gemini's routing aliases are local even when the proxy fails.
          assert((await api("models","list",{id:session.id})).some(m=>m.id==="auto"));
        } else {
          await assert.rejects(api("models", "list", { id: session.id }), /proxy/);
        }
        continue;
      }
      const login = await api("provider_login", "start", { provider });
      await until(async () => Buffer.from((await api("provider_login", "poll", { runId: login.runId, since: 0 })).data, "base64").toString().includes("Automatic proxy environment verified"), provider + " login proxy");
      await api("provider_login", "close", { runId: login.runId });
      const models = await api("models", "list", { id: session.id });
      const usage = await api("app", "provider_usage", { provider });
      if(provider === "gemini"){
        assert(models.some(m=>m.id==="auto"));
        assert.equal(usage.state,"unavailable");
      } else {
        assert.equal(usage.connection, "connected", provider + " usage probe remains connected");
        assert(fs.existsSync(path.join(profile, "network-rpc-" + provider + ".ok")), provider + " read-only probes inherit the same network plan");
      }
      const run = await api("terminal", "start", { id: session.id });
      const output = async () => Buffer.from((await api("terminal", "attach", { id: session.id, screenOnly: true })).data, "base64").toString();
      await until(async () => (await output()).includes("Automatic proxy environment verified"), provider + " terminal proxy");
      assert.equal((await api("terminal", "start", { id: session.id })).runId, run.runId, "start must reuse the live provider without rediscovery or replacement");
      await api("terminal", "write", { id: session.id, runId: run.runId, data: "synthetic-network-check\r" });
      await until(async () => (await output()).includes("Received: synthetic-network-check"), provider + " live input");
      await api("terminal", "stop", { id: session.id, runId: run.runId });
      await until(async () => (await api("terminal", "attach", { id: session.id })).exited, "owned provider stopped");
      if (mode === "proxy" && provider!=="gemini") {
        const account = await api("app", "provider_account_add", { provider, name: "Synthetic network account" });
        const signIn = await api("provider_login", "start", { provider, accountId: account.id });
        await until(async () => Buffer.from((await api("provider_login", "poll", { runId: signIn.runId, since: 0 })).data, "base64").toString().includes("Automatic proxy environment verified"), provider + " isolated account login proxy");
        await api("provider_login", "write", { runId: signIn.runId, data: "connect\r" });
        await until(async () => (await api("provider_login", "poll", { runId: signIn.runId, since: 0 })).exited, "synthetic account login completes");
        await api("provider_login", "close", { runId: signIn.runId });
        await api("app", "provider_account_verify", { provider, accountId: account.id });
        assert.equal((await api("app", "provider_usage", { provider, accountId: account.id })).connection, "connected");
        const isolated = await api("app", "create_session", { projectId: p.id, provider, accountId: account.id, workspaceMode: "direct", tools: false });
        await api("models", "list", { id: isolated.id });
        const active = await api("terminal", "start", { id: isolated.id });
        await until(async () => Buffer.from((await api("terminal", "attach", { id: isolated.id, screenOnly: true })).data, "base64").toString().includes("Account: " + account.id), provider + " isolated account retained");
        await api("terminal", "stop", { id: isolated.id, runId: active.runId });
      }
    }
    for (const [file, contents] of settings) assert.equal(fs.readFileSync(file, "utf8"), contents, "saved provider settings remain unchanged");
    await stop();
    console.log("PASS Windows provider network " + mode + ": all applicable providers");
  }
}

async function testModelCatalogChurn() {
  const profile = path.join(temporary, "model-context-profile"), folder = path.join(temporary, "model-context-project");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "model-context-rewrite-fixture"), "");
  fs.writeFileSync(path.join(folder, "model-dialog-fixture"), "");
  await start("", profile);
  const project = await api("app", "add_project", { directory: folder });
  for (const provider of ["copilot", "codex", "claude"]) {
    const requests = () => fs.readFileSync(path.join(folder, `model-requests-${provider}.txt`), "utf8").trim().split("\n").length;
    const config = path.join(profile, "test-" + provider + "-home", provider === "codex" ? "config.toml" : provider === "claude" ? "settings.json" : "config.json");
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const contents = provider === "codex" ? "# synthetic configuration\n" : "{}";
    fs.writeFileSync(config, contents);
    const session = await api("app", "create_session", { projectId: project.id, provider, workspaceMode: "direct", tools: false });
    const models = await api("models", "list", { id: session.id });
    assert(models.length > 0, provider + " same-content provider rewrites must not invalidate its catalog");
    assert.equal(requests(), 1, "unchanged content requires only one CLI query");
    assert.equal(fs.readFileSync(config, "utf8"), contents);
    fs.writeFileSync(config, provider === "codex" ? "model = \"changed-model\"\n" : JSON.stringify({ model: "changed-model" }));
    await assert.rejects(api("models", "apply", { id: session.id, model: models[0].id }), /Model listesi değişti/);
    fs.unlinkSync(config);
    assert((await api("models", "list", { id: session.id, refresh: true })).length > 0, provider + " first-run settings creation must be retried with fresh context");
    assert.equal(requests(), 3, "first-run initialization retries only once");
    fs.writeFileSync(path.join(folder, "model-context-unstable-fixture"), "");
    await assert.rejects(api("models", "list", { id: session.id, refresh: true }), /Model listesi değişti/);
    assert.equal(requests(), 5, "unstable files must not create a retry loop");
    await assert.rejects(api("models", "apply", { id: session.id, model: models[0].id }), /Önce model listesini aç/);
    fs.unlinkSync(path.join(folder, "model-context-unstable-fixture"));
    const restored = await api("models", "list", { id: session.id, refresh: true });
    await api("models", "apply", { id: session.id, model: restored[0].id });
    const stable=fs.readFileSync(config), count=requests();
    fs.writeFileSync(path.join(folder,"model-context-once-fixture"),"");
    await api("models","list",{id:session.id,refresh:true});
    fs.writeFileSync(config,stable);
    await api("models","list",{id:session.id});
    assert.equal(requests(),count+3,"A to B to A never reuses a catalog fetched during the context change");
    assert.equal((await api("app", "state")).active.length, 0, "catalog reads never start a provider terminal");
  }
  await stop();
  console.log("PASS three-provider model catalogs tolerate same-content rewrites and first-run setup, reject unstable or changed settings, and never start terminals");
}

async function testProjectInstructionSize() {
  const profile = path.join(temporary, "instruction-profile");
  const directory = path.join(temporary, "instruction-project");
  fs.mkdirSync(directory);
  await start("", profile, { WORKFLOW_TEST_INPUT_DIR: path.join(profile, "test-input") });
  try {
    const dialog = page.locator("#dialog");
    const skip = dialog.getByRole("button", { name: "Skip", exact: true });
    if (await skip.isVisible()) await skip.click();
    const { id: projectId } = await api("app", "add_project", { directory });
    const read = () => api("app", "project_instructions_read", { projectId });
    const save = (text, revision) => api("app", "project_instructions_save", { projectId, text, revision });
    const initial = await read();
    assert.equal(initial.maxBytes, 64 * 1024);
    const tail = "\nRun the project checks.";
    const row = "Şğ🙂 ".repeat(7) + "\n";
    const prefix = row.repeat(Math.floor((initial.maxBytes - Buffer.byteLength(tail)) / Buffer.byteLength(row)));
    const rules = prefix + "x".repeat(initial.maxBytes - Buffer.byteLength(prefix + tail)) + tail;
    assert.equal(Buffer.byteLength(rules), initial.maxBytes);
    const open = async () => {
      await page.evaluate(async (id) => {
        await window.workflow.refresh();
        window.workflow.selectProject(id);
      }, projectId);
      await page.locator("#project-rules").click();
    };
    await open();
    const editor = dialog.getByLabel("Shared instructions", { exact: true });
    const size = dialog.locator("#instructions-size");
    const submit = dialog.locator("#dialog-footer .primary");
    const ascii = "x".repeat(initial.maxBytes + 1);
    await editor.fill(ascii);
    assert((await editor.inputValue()) === ascii, "pasting must not silently truncate");
    await editor.fill(rules + "a");
    assert.equal(await size.textContent(), "1 byte over the 64 KB limit");
    assert(await submit.isDisabled());
    await assert.rejects(save(rules + "a", initial.revision), /64 KB/);
    assert.deepEqual(await read(), initial);
    await editor.fill(rules);
    assert.equal(await size.textContent(), "64 / 64 KB");
    assert(await submit.isEnabled());
    await submit.click();
    await dialog.waitFor({ state: "hidden" });
    const saved = await read();
    assert(saved.text === rules);
    await assert.rejects(save("stale edit", initial.revision), /Editörü yeniden aç/);
    await page.evaluate(() => localStorage.setItem("workflow-language", "tr"));
    await page.reload();
    await page.waitForFunction(() => document.documentElement.lang === "tr" && !!window.workflow);
    await open();
    const turkish = dialog.getByLabel("Ortak talimatlar", { exact: true });
    assert((await turkish.inputValue()) === rules);
    await turkish.fill(rules + "ş");
    assert.match(await size.textContent(), /2 bayt/);
    assert(await submit.isDisabled());
    await dialog.getByRole("button", { name: "Vazgeç", exact: true }).click();
    console.log("PASS shared instruction counter, UTF-8 boundaries, persistence and stale editor");

    const sessions = [];
    for (const [provider, filename] of Object.entries({
      codex: "project.md", claude: "project.md", copilot: "copilot/workflow.instructions.md", gemini: "gemini/GEMINI.md",
    })) {
      const { id } = await api("app", "create_session", { projectId, provider, workspaceMode: "direct", tools: false });
      const { runId } = await api("terminal", "start", { id });
      const output = async () => Buffer.from((await api("terminal", "attach", { id })).data, "base64").toString();
      const marker = provider === "codex" ? "Codex received the external project file reference."
        : "Workflow shared instructions are present at process startup.";
      await until(async () => (await output()).includes(marker), provider + " full instructions", 15000);
      const file = path.join(profile, "workspaces", id, "instructions", filename);
      assert(fs.readFileSync(file, "utf8").endsWith(rules), provider + " full rules");
      sessions.push({ id, runId, provider, file, output });
    }
    await save("Run the updated project checks.", saved.revision);
    for (const { id, runId, provider, file, output } of sessions) {
      assert.equal((await api("terminal", "start", { id })).runId, runId);
      assert(fs.readFileSync(file, "utf8").endsWith(rules));
      await api("terminal", "write", { id, runId, data: "synthetic-instruction-check\r" });
      await until(async () => (await output()).includes("Received: synthetic-instruction-check"), provider + " live input");
      await api("terminal", "stop", { id, runId });
      await until(async () => !(await api("app", "state")).active.some((r) => r.id === id), provider + " stopped");
      const next = await api("terminal", "start", { id });
      assert.notEqual(next.runId, runId);
      await until(async () => (await output()).includes("Updated Workflow instructions are present"), provider + " updated rules", 15000);
      await api("terminal", "stop", { id, runId: next.runId });
    }
    await until(async () => !(await api("app", "state")).active.length, "rule sessions stopped");
    fs.writeFileSync(path.join(profile, "project-instructions", projectId + ".md"), rules + "a");
    for (const { id } of sessions)
      await assert.rejects(api("terminal", "start", { id }), /boyut sınırını/);
    assert.deepEqual(fs.readdirSync(directory), []);
    console.log("PASS four providers with 64 KB, reattach, input, reload and oversized file rejection");
  } finally {
    await stop();
  }
}
async function testCustomUsage() {
  const profile = path.join(temporary, "custom-usage-profile"), folder = path.join(temporary, "custom-usage-project");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "quota-terminal-fixture"), "");
  const spent = 10 + randomBytes(1)[0], budget = spent * 4;
  fs.writeFileSync(path.join(folder, "quota-values.txt"), spent + "\n" + budget);
  await start("", profile, { WORKFLOW_TEST_QUOTA_DIR: folder });
  const project = await api("app", "add_project", { directory: folder });
  const sessions = [];
  for (const provider of ["codex", "claude", "copilot"])
    sessions.push(await api("app", "create_session", { projectId: project.id, provider, workspaceMode: "isolated", tools: false }));
  fs.writeFileSync(path.join(folder,"quota-native-id.txt"),require("crypto").randomUUID());
  fs.writeFileSync(path.join(folder,"quota-timestamp.txt"),new Date().toISOString());
  const run = await api("terminal", "start", { id: sessions[1].id });
  await page.locator("#app-settings").click();
  await page.locator("#dialog").getByRole("button", { name: "Quota queries", exact: true }).click();
  for (const provider of ["codex", "claude", "copilot"]) assert.equal(await page.locator("#quota-command-" + provider).inputValue(), "");
  await page.locator("#quota-command-claude").fill("/usage-fixture:spend");
  await page.locator("#dialog-footer").getByRole("button", { name: "Save", exact: true }).click();
  await page.locator("#dialog").waitFor({ state: "hidden" });
  const saved = await api("app", "usage_commands_read");
  assert.equal(saved.claude.command, "/usage-fixture:spend");
  assert.equal(await page.evaluate(() => usagePollTimers.length), 2, "saving the Claude command activates separate polling without a restart");
  assert.equal(saved.copilot.command, "");
  const result = await api("app", "provider_usage", { provider: "claude" });
  assert.equal(result.source, "custom"); assert.equal(result.windows[0].spent, spent); assert.equal(result.windows[0].budget, budget);
  await page.evaluate(async () => { document.querySelector("#providers-section").hidden = false; await scanProviders(); await refreshProviderUsage("claude"); });
  await until(async () => (await page.locator('[data-provider="claude"] .provider-usage').innerText()).includes("Spend / Budget"), "custom budget amounts rendered");
  const live = await api("terminal", "attach", { id: sessions[1].id });
  assert.equal(live.runId, run.runId);
  assert(!Buffer.from(live.data, "base64").toString().includes("/usage-fixture:spend"), "quota commands never enter the development terminal");
  assert.equal((await api("app", "provider_usage", { provider: "copilot" })).source, undefined, "blank Copilot settings keep its native quota reader");
  await api("terminal", "stop", { id: sessions[1].id, runId: run.runId });
  for (const provider of ["codex", "claude", "copilot"]) {
    const commands = { [provider]: { kind: "provider", command: "/usage-fixture:spend" } };
    await api("app", "usage_commands_save", { commands });
    const quota = await api("app", "provider_usage", { provider, refresh: true });
    assert.equal(quota.state, "ready", provider + " slash command completes");
    assert.equal(quota.windows[0].remainingPercent, 75);
    if(provider!=="codex") {
      const selected=await api("app","create_session",{projectId:project.id,provider,workspaceMode:"isolated",tools:false});
      const scoped=await api("app","provider_usage",{provider,sessionId:selected.id,refresh:true});
      assert.equal(scoped.state,"ready",provider+" queries the selected project's plugin context");
      assert.equal(fs.realpathSync(fs.readFileSync(path.join(folder,`quota-cwd-${provider}.txt`),"utf8")),fs.realpathSync(selected.directory));
      const processFile=path.join(folder,`quota-process-${provider}.txt`),previousProcess=fs.readFileSync(processFile,"utf8");
      const invalidScope=await api("app","provider_usage",{provider,sessionId:sessions.find(s=>s.provider!==provider).id,refresh:true});
      assert.equal(invalidScope.state,"unavailable");assert.equal(fs.readFileSync(processFile,"utf8"),previousProcess,"mismatched context starts no quota process");
    }
    if(provider==="claude") {
      const plainHint = path.join(folder, "quota-plain-hint-fixture");
      const input = path.join(folder, "quota-input-claude.txt");
      const offset = fs.statSync(input).size;
      fs.writeFileSync(plainHint, "");
      try {
        const measured = await api("app", "provider_usage", { provider, refresh: true });
        assert.equal(measured.state, "ready", "plain Claude suggestions before and after a quota command");
        assert.equal(measured.windows[0].spent, spent);
        assert.equal(measured.windows[0].budget, budget);
        assert.equal(fs.readFileSync(input).subarray(offset).toString(), "/usage-fixture:spend\r",
          "the quota command is sent once without editing the suggestion");
        console.log("PASS Claude quota with plain suggestions before dispatch and after the response");
      } finally {
        fs.rmSync(plainHint, { force: true });
      }
      fs.writeFileSync(path.join(folder,"quota-delayed-fixture"),"");
      const delayedStart=Date.now();
      try {
        const delayed=await api("app","provider_usage",{provider,refresh:true});
        assert.equal(delayed.state,"ready","slow startup leaves a fresh bounded command result budget");
        assert.equal(delayed.windows[0].remainingPercent,75);
        assert(Date.now()-delayedStart>=31000,"Claude accepts a command after 27 seconds of startup and 4 seconds of processing");
      } finally {fs.rmSync(path.join(folder,"quota-delayed-fixture"),{force:true});}
    }
    for(const kind of ["changed","identical","partial"]) {
      fs.writeFileSync(path.join(folder,"quota-stale-fixture"),"");
      if(kind==="identical")fs.writeFileSync(path.join(folder,"quota-identical-fixture"),"");
      if(kind==="partial")fs.writeFileSync(path.join(folder,"quota-partial-fixture"),"");
      const refreshStart=Date.now();
      try {
        const refreshed=await api("app","provider_usage",{provider,refresh:true});
        assert.equal(refreshed.state,"ready");
        assert.equal(refreshed.windows[0].remainingPercent,75,"startup quota with cursor traffic is not a command response");
        assert(Date.now()-refreshStart>=1300,"identical values also require newly printed command output");
      } finally {
        fs.rmSync(path.join(folder,"quota-stale-fixture"),{force:true});
        fs.rmSync(path.join(folder,"quota-identical-fixture"),{force:true});
        fs.rmSync(path.join(folder,"quota-partial-fixture"),{force:true});
      }
    }
    fs.writeFileSync(path.join(folder,"quota-cursor-fixture"),"");
    if(provider==="claude")fs.writeFileSync(path.join(folder,"quota-hint-fixture"),"");
    const animatedStart=Date.now();
    try {
      const animated=await api("app","provider_usage",{provider,refresh:true});
      assert.equal(animated.state,"ready",provider+" stable quota survives continuous cursor redraws");
      assert.equal(animated.windows[0].remainingPercent,75);
      assert(Date.now()-animatedStart<15000,"a measured result does not wait for a silent terminal byte stream");
    } finally {
      fs.rmSync(path.join(folder,"quota-cursor-fixture"),{force:true});
      fs.rmSync(path.join(folder,"quota-hint-fixture"),{force:true});
    }
    fs.writeFileSync(path.join(folder,"quota-changing-fixture"),"");
    try {
      const changing=await api("app","provider_usage",{provider,refresh:true});
      assert.equal(changing.state,"ready");
      assert.equal(changing.windows[0].remainingPercent,25,"changing measurements settle again before acceptance");
    } finally {fs.rmSync(path.join(folder,"quota-changing-fixture"),{force:true});}
    const own=sessions.find(session=>session.provider===provider);
    assert.deepEqual(await api("history","list",{id:own.id}),[],"native quota logs never enter development history");
    assert.equal((await api("history","discover",{id:own.id})).found,false,"quota probe cannot bind the isolated card");
    await assert.rejects(api("history","bind",{id:own.id,conversationId:fs.readFileSync(path.join(folder,`quota-last-id-${provider}.txt`),"utf8")}));
    if(provider==="codex")assert.notEqual(fs.readFileSync(path.join(folder,"quota-cwd-codex.txt"),"utf8"),own.directory);
    fs.writeFileSync(path.join(folder,"quota-json-fixture"),"");
    const jsonQuota=await api("app","provider_usage",{provider,refresh:true});
    assert.equal(jsonQuota.state,"ready");assert.equal(jsonQuota.windows[0].remainingPercent,75);
    fs.unlinkSync(path.join(folder,"quota-json-fixture"));
    assert(!JSON.stringify(quota).includes("Synthetic hook result"), "raw output is never returned");
    const inputFile = path.join(folder, `quota-input-${provider}.txt`), before = fs.readFileSync(inputFile).length;
    await Promise.all([api("app", "provider_usage", { provider }), api("app", "provider_usage", { provider })]);
    assert.equal(fs.readFileSync(inputFile).length, before, "cached queries do not start more terminals");
    const alternate=path.join(temporary,"quota-cli-"+provider+".exe");fs.copyFileSync(fixtureExe,alternate);
    await api("app","provider_path",{provider,path:alternate});
    await api("app","provider_usage",{provider});
    assert(fs.readFileSync(inputFile).length>before,"changing the configured CLI invalidates an existing quota cache");
    if(process.env.WORKFLOW_TEST_EXTENDED_QUOTA==="1") {
      const count=fs.readFileSync(inputFile).length;
      if(provider==="claude") {
        fs.writeFileSync(path.join(usageRoot,"auth-status.json"),JSON.stringify({...usageAuth,email:randomBytes(8).toString("hex")+"@localhost",orgId:require("crypto").randomUUID()}));
      }else fs.writeFileSync(path.join(profile,`quota-identity-${provider}.txt`),require("crypto").randomUUID());
      await api("app","provider_usage",{provider});
      assert(fs.readFileSync(inputFile).length>count,"live identity changes outside profile file stamps invalidate the quota cache");
      if(provider==="claude") {
        fs.writeFileSync(path.join(usageRoot,"auth-status.json"),JSON.stringify({...usageAuth,authMethod:"api_key",email:null,orgId:null}));
        await api("app","provider_usage",{provider});const unknownCount=fs.readFileSync(inputFile).length;
        await api("app","provider_usage",{provider});
        assert(fs.readFileSync(inputFile).length>unknownCount,"connected but unidentified accounts never reuse a quota cache");
        fs.writeFileSync(path.join(usageRoot,"auth-status.json"),JSON.stringify(usageAuth));
      }
    }
    const script = "Write-Output '" + JSON.stringify({ spent, budget }) + "'";
    await api("app", "usage_commands_save", { commands: { [provider]: { kind: "shell", command: script } } });
    const external = await api("app", "provider_usage", { provider, refresh: true });
    assert.equal(external.state, "ready", provider + " system command completes");
    assert.equal(external.windows[0].remainingPercent, 75);
    await api("app", "usage_commands_save", { commands: { [provider]: { kind: "shell", command: "Write-Output 'unrecognized synthetic output'" } } });
    const invalid = await api("app", "provider_usage", { provider, refresh: true });
    assert.equal(invalid.state, "unavailable"); assert.deepEqual(invalid.windows, []);
    assert(!JSON.stringify(invalid).includes("unrecognized synthetic output"));
    fs.writeFileSync(path.join(folder, "quota-deny-fixture"), "");
    await api("app", "usage_commands_save", { commands });
    const denied = await api("app", "provider_usage", { provider, refresh: true });
    assert.equal(denied.state, "unavailable");
    fs.unlinkSync(path.join(folder, "quota-deny-fixture"));
  }
  if(process.env.WORKFLOW_TEST_EXTENDED_QUOTA==="1") {
    await page.evaluate(()=>{document.querySelector("#providers-section").hidden=true;});
    await api("app","usage_commands_save",{commands:{codex:{kind:"provider",command:"/usage-fixture:spend"}}});
    fs.writeFileSync(path.join(profile,"quota-auth-pause-fixture"),"");
    const probes=Array.from({length:6},()=>api("app","provider_usage",{provider:"codex"}));
    await until(()=>fs.existsSync(path.join(profile,"quota-auth-preflight.txt")),"auth preflight began before quota process spawn");
    const state=await api("data_management","status");
    await assert.rejects(api("data_management","reset_records",{confirmation:"RESET",revision:state.revision}),/kota sorgusu/);
    const results=await Promise.all(probes);
    assert(results.filter(result=>result.state==="unavailable").length>=2,"only four queries may reserve auth/PAC/spawn work");
    assert(results.some(result=>result.state==="ready"));
    fs.unlinkSync(path.join(profile,"quota-auth-pause-fixture"));
  }
  await api("app", "usage_commands_save", { commands: {} });
  for (const provider of ["codex", "claude", "copilot"]) assert.equal((await api("app", "provider_usage", { provider })).source, undefined);
  await stop();
  await start("", profile, { WORKFLOW_TEST_QUOTA_DIR: folder });
  for(const session of sessions)assert.deepEqual(await api("history","list",{id:session.id}),[],"probe history remains excluded after restart");
  assert.deepEqual(await api("app", "usage_commands_read"), {}, "clearing settings persists across restarts");
  const commands = Object.fromEntries(["codex", "claude", "copilot"].map(provider => [provider, { kind: "provider", command: "/usage-fixture:spend" }]));
  await api("app", "usage_commands_save", { commands });
  fs.writeFileSync(path.join(folder, "quota-wait-fixture"), "");
  for (const provider of Object.keys(commands)) { const file = path.join(folder, `quota-process-${provider}.txt`); if (fs.existsSync(file)) fs.unlinkSync(file); }
  const pending = Object.keys(commands).map(provider => api("app", "provider_usage", { provider, refresh: true }).catch(() => null));
  await until(() => Object.keys(commands).every(provider => fs.existsSync(path.join(folder, `quota-process-${provider}.txt`))), "all query children started");
  const owned = Object.keys(commands).map(provider => Number(fs.readFileSync(path.join(folder, `quota-process-${provider}.txt`), "utf8")));
  await stop(); await Promise.all(pending);
  for (const pid of owned) { let alive = true; try { process.kill(pid, 0); } catch { alive = false; } assert.equal(alive, false, "application close stops custom quota processes"); }
  console.log("PASS custom quota settings UI, provider-scoped fallback, measured Spend/Budget and JSON, three-provider slash/system commands, caching, failure and permission handling, preserved live terminals and shutdown cleanup");
}

async function testSessionUsage() {
  const profile=path.join(temporary,'session-usage-profile'),folder=path.join(temporary,'session-usage-project');
  fs.mkdirSync(folder);
  await start('',profile,{WORKFLOW_TEST_CACHE_OVERRIDE:"1",CLAUDE_CODE_PROMPT_CACHE_TTL:undefined,CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL:undefined});
  const project=await api('app','add_project',{directory:folder}),sessions=[];
  const writeLines=(file,events)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,events.map(value=>JSON.stringify(value)).join('\n')+'\n');};
  for(const provider of ['codex','claude','copilot']) {
    const session=await api('app','create_session',{projectId:project.id,provider,workspaceMode:'direct',tools:false});
    const thread=require('node:crypto').randomUUID(),timestamp=new Date().toISOString();
    const file=provider==='codex'?path.join(profile,'test-codex-home','sessions','rollout-'+thread+'.jsonl')
      :provider==='claude'?path.join(profile,'test-claude-home','projects','synthetic',thread+'.jsonl')
      :path.join(profile,'test-copilot-home','session-state',thread,'events.jsonl');
    const records=provider==='codex'?[
      {type:'session_meta',payload:{id:thread,cwd:folder,timestamp}},
      {type:'event_msg',payload:{type:'token_count',info:{model_context_window:100,last_token_usage:{input_tokens:35,output_tokens:5,total_tokens:40},total_token_usage:{input_tokens:170,output_tokens:30,cached_input_tokens:50,total_tokens:200}}}}
    ]:provider==='claude'?[
      {type:'assistant',sessionId:thread,cwd:folder,timestamp,isSidechain:false,message:{id:'synthetic-message',role:'assistant',model:'synthetic-model',content:[],usage:{input_tokens:10,cache_read_input_tokens:20,cache_creation_input_tokens:10,cache_creation:{ephemeral_5m_input_tokens:3,ephemeral_1h_input_tokens:7}}}},
      {type:'cost-state',sessionId:thread,modelUsage:{'synthetic-model':{inputTokens:100,cacheReadInputTokens:50,cacheCreationInputTokens:20,outputTokens:30}}}
    ]:[
      {type:'session.start',timestamp,data:{sessionId:thread,context:{cwd:folder}}},
      {type:'session.usage_checkpoint',data:{accountingSnapshot:{modelMetrics:{'synthetic-model':{usage:{inputTokens:170,outputTokens:30,cacheReadTokens:50}}}}}}
    ];
    writeLines(file,records);
    await api('history','bind',{id:session.id,conversationId:thread});
    sessions.push({...session,conversationId:thread,file,records});
    const measured=await api('session_usage','read',{id:session.id});
    assert.equal(measured.available,true);assert.equal(measured.tokens.totalTokens,200);
    if(provider==="claude") {
      assert.deepEqual(measured.lastCache,{read:20,written:10,written5m:3,written1h:7});
      assert.equal(measured.tokens.cacheWriteTokens,20);
    } else assert.equal(measured.lastCache,null);
    assert.equal(measured.context.usedPercent,provider==='codex'?40:null);
    assert.equal(measured.context.limitTokens,provider==='codex'?100:null);
    assert.equal(measured.context.usedTokens,provider==='codex'||provider==='claude'?40:null);
  }
  await page.evaluate(async id=>{await window.workflow.refresh();await window.workflow.selectSession(id,true);},sessions[0].id);
  assert.equal((await api('app','state')).active.length,0,'Reading usage never starts providers');
  await page.locator('#app-settings').click();
  assert.equal(await page.locator('#session-usage-settings').count(),0,'Usage fields stay out of the main Settings window');
  await page.locator('#dialog').getByRole('button',{name:'Session usage',exact:true}).click();
  assert.equal(await page.locator('#usage-token-warning').inputValue(),'');
  assert.equal(await page.locator('#usage-context-warning').inputValue(),'');
  assert(await page.locator('#session-usage-visible').isChecked());
  const info=page.getByRole("button",{name:"About prompt cache duration",exact:true});
  const help=page.locator("#prompt-cache-help");
  assert.equal(await info.getAttribute("aria-controls"),"prompt-cache-help");
  assert.equal(await info.getAttribute("aria-expanded"),"false");
  assert(await help.isHidden());
  await info.click();
  assert.equal(await info.getAttribute("aria-expanded"),"true");
  assert(await help.isVisible());
  assert.deepEqual(await help.locator("dt").allTextContents(),["Provider default","5 minutes","1 hour"]);
  assert.equal(await page.locator("#session-usage-settings select").count(),2);
  assert((await help.innerText()).includes("Cache writes cost more."));
  await info.press("Space");
  assert(await help.isHidden());
  assert.equal(await info.getAttribute("aria-expanded"),"false");
  for(const [field,value] of [["claudePromptCacheTtl","1h"],["claudeSubagentPromptCacheTtl","5m"]]){
    const picker=page.locator("#"+field);
    assert.equal(await picker.inputValue(),"default");
    await picker.selectOption(value);
    await until(async()=>(await api("app","state")).preferences[field]===value,"cache setting saved");
    await assert.rejects(api("app","preferences",{[field]:"invalid"}));
  }
  if(process.env.WORKFLOW_TEST_SETTINGS_CAPTURE) await page.locator("#dialog").screenshot({path:path.join(root,"target/session-ux-dev/usage-settings.png")});
  await page.locator('#dialog-footer button').first().click();
  for(const s of sessions) {
    await page.evaluate(async id=>{await window.workflow.selectSession(id,true);await readSessionUsage(id);},s.id);
    const terminalMeter=page.locator('.session-card[data-id="'+s.id+'"] .session-usage-meter');
    await terminalMeter.waitFor({state:'visible'});await terminalMeter.click();
    await page.locator('#session-usage-popover').waitFor({state:'visible'});
    assert(await page.locator('#session-usage-popover').getByText('200',{exact:true}).isVisible());
    assert(!await page.locator('#session-usage-popover').innerText().then(value=>value.includes('≈')));
    const panel=page.locator('#session-usage-popover');
    assert.equal(await panel.getByText("1 hr · written",{exact:true}).count(),s.provider==="claude"?1:0);
    if(s.provider==="claude" && process.env.WORKFLOW_TEST_SETTINGS_CAPTURE) await panel.screenshot({path:path.join(root,"target/session-ux-dev/cache-details.png")});
    await page.locator('#session-usage-popover .usage-detail-head button').click();
    await page.locator('#session-chat-view').click();
    const chatMeter=page.locator('#chat-session-usage .session-usage-meter');
    await chatMeter.waitFor({state:'visible'});await chatMeter.click();
    await page.locator('#session-usage-popover').getByRole('button',{name:'Hide indicator',exact:true}).click();
    await until(async()=>!(await api('app','state')).preferences.sessionUsageVisible,'usage hidden preference');
    assert(await chatMeter.isHidden());
    await page.locator('#app-settings').click();
    await page.locator('#dialog').getByRole('button',{name:'Session usage',exact:true}).click();
    await page.locator('#session-usage-visible').check();
    await page.locator('#usage-token-warning').fill('200');
    await page.locator('#usage-context-warning').fill('');
    await page.locator('#save-usage-thresholds').click();
    await until(async()=>(await api('app','state')).preferences.usageTokenWarning===200,'saved threshold');
    await page.locator('#dialog-footer button').first().click();
    assert(!await chatMeter.evaluate(element=>element.classList.contains('usage-warning')),'equal threshold is not exceeded');
    await api('app','preferences',{usageTokenWarning:199,usageContextWarning:null});
    await page.evaluate(()=>window.workflow.refresh());
    await until(()=>chatMeter.evaluate(element=>element.classList.contains('usage-warning')),'token warning '+s.provider);
    assert.equal(await chatMeter.locator('.usage-meter-value').innerText(),'200','token alert never shows an unrelated percent');
    await api('app','preferences',{sessionUsageVisible:false});await page.evaluate(()=>window.workflow.refresh());
    assert(await chatMeter.isVisible(),'configured warning survives hiding the meter');
    await api('app','preferences',{sessionUsageVisible:true,usageTokenWarning:null,usageContextWarning:39});
    await page.evaluate(()=>window.workflow.refresh());
    assert.equal(await chatMeter.evaluate(element=>element.classList.contains('usage-warning')),s.provider==='codex','missing context never produces an estimated warning');
    await api('app','preferences',{usageContextWarning:null});await page.evaluate(()=>window.workflow.refresh());
    await page.locator('#session-terminal-view').click();
    const run=await api('terminal','start',{id:s.id});
    await until(async()=>Buffer.from((await api('terminal','attach',{id:s.id,screenOnly:true})).data,'base64').toString().includes('Ready'),'usage fixture ready');
    assert.equal((await api('session_usage','read',{id:s.id})).tokens.totalTokens,200);
    await page.locator('#session-chat-view').click();await page.locator('#session-terminal-view').click();
    const current=await api('app','state');assert.equal(current.active.length,1);assert.equal(current.active[0].runId,run.runId);
    assert.deepEqual(current.sessions.find(value=>value.id===s.id).requestedPromptCache,s.provider==="claude"?{main:"1h",subagent:"5m"}:undefined);
    assert.equal(current.sessions.find(value=>value.id===s.id).conversationId,s.conversationId);
    await api('terminal','write',{id:s.id,runId:run.runId,data:'synthetic-usage-check\r'});
    await until(async()=>Buffer.from((await api('terminal','attach',{id:s.id,screenOnly:true})).data,'base64').toString().includes('Received: synthetic-usage-check'),'provider input continuity');
    await api('terminal','stop',{id:s.id,runId:run.runId});
    await until(async()=>(await api('app','state')).active.length===0,'usage provider stop');
    fs.renameSync(s.file,s.file+'.held');
    assert.equal((await api('session_usage','read',{id:s.id})).available,false,'missing journal clears measurements');
    fs.renameSync(s.file+'.held',s.file);await api('data_management','clear_memory');
    assert.equal((await api('session_usage','read',{id:s.id})).tokens.totalTokens,200);
    console.log('PASS '+s.provider+' session usage, absent capacity, thresholds, hide/show, live continuity and missing-journal guard');
  }
  const gemini=await api("app","create_session",{projectId:project.id,provider:"gemini",workspaceMode:"direct",tools:false});
  const run=await api("terminal","start",{id:gemini.id});
  await until(async()=>Buffer.from((await api("terminal","attach",{id:gemini.id})).data,"base64").toString().includes("Cache scope verified"),"Gemini isolated from Claude cache settings");
  await api("terminal","stop",{id:gemini.id,runId:run.runId});
  await api('app','preferences',{usageTokenWarning:12345,usageContextWarning:75.5,sessionUsageVisible:false});
  for(const invalid of [{usageTokenWarning:-1},{usageTokenWarning:0},{usageTokenWarning:1.5},{usageContextWarning:101},{sessionUsageVisible:'true'}])
    await assert.rejects(api('app','preferences',invalid));
  await stop();await start('',profile);
  const restored=await api('app','state');assert.equal(restored.active.length,0);assert.equal(restored.preferences.usageTokenWarning,12345);
  assert.equal(restored.preferences.usageContextWarning,75.5);assert.equal(restored.preferences.sessionUsageVisible,false);
  assert.equal(restored.preferences.claudePromptCacheTtl,"1h");
  assert.equal(restored.preferences.claudeSubagentPromptCacheTtl,"5m");
  await page.evaluate(()=>localStorage.setItem("workflow-language","tr"));
  await page.reload();
  await until(()=>page.evaluate(()=>!!window.workflow),"localized usage settings");
  await page.locator("#app-settings").click();
  await page.locator("#dialog").getByRole("button",{name:"Oturum kullanımı",exact:true}).click();
  const about=page.getByRole("button",{name:"Önbellek süresi hakkında bilgi",exact:true});
  const tips=page.locator("#prompt-cache-help");
  assert(await tips.isHidden());
  await about.press("Enter");
  assert.deepEqual(await tips.locator("dt").allTextContents(),["Sağlayıcı varsayılanı","5 dakika","1 saat"]);
  for(const theme of ["dark","light"]) {
    await page.evaluate(t=>window.workflowTheme.setPreference(t),theme);
    assert(await tips.isVisible());
    assert(await tips.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    if(process.env.WORKFLOW_TEST_SETTINGS_CAPTURE) await page.locator("#dialog").screenshot({path:path.join(root,"target/session-ux-dev/cache-help-"+theme+".png")});
  }
  await about.click();
  assert(await tips.isHidden());
  assert.equal(await page.locator("#claudePromptCacheTtl").inputValue(),"1h");
  assert.equal(await page.locator("#claudeSubagentPromptCacheTtl").inputValue(),"5m");
  assert.equal((await api("app","state")).active.length,0);
  await page.locator("#dialog-footer button").first().click();
  console.log("PASS cache help opens and closes in Turkish and English, preserves settings and isolates all four providers");
  assert(!fs.existsSync(path.join(folder,'.git')),'usage never initializes project Git');
  await stop();
  console.log('PASS session usage settings persist, empty defaults, strict OR warnings, unknown values and no automatic providers; controlled fixtures only');
}

async function testDataManagement() {
  const profile=path.join(temporary,"data-management-profile"), folder=path.join(temporary,"data-management-source");
  fs.mkdirSync(folder);
  const sourceMarker=path.join(folder,"source-marker.txt"), marker="Synthetic original source must remain.\n";
  fs.writeFileSync(sourceMarker,marker);
  await start("",profile);
  const project=await api("app","add_project",{directory:folder});
  const direct=[];
  for(const provider of ["codex","claude","copilot"])
    direct.push(await api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false}));
  const copy=await api("app","create_session",{projectId:project.id,provider:"claude",tools:false});
  const archived=await api("app","create_session",{projectId:project.id,provider:"copilot",tools:false});
  await api("app","session_patch",{id:archived.id,archived:true});
  const archivedState=(await api("app","state")).sessions.find(s=>s.id===archived.id);
  const gitOwner=await api("app","add_project",{directory:gitProject});
  const worktree=await api("app","create_session",{projectId:gitOwner.id,provider:"codex",tools:false});
  assert.equal(worktree.workspaceKind,"worktree");
  const gitHead=cp.execFileSync("git",["rev-parse","HEAD"],{cwd:gitProject,encoding:"utf8",windowsHide:true}).trim();
  const copyMarker=path.join(copy.directory,"unmerged-change.txt");
  fs.writeFileSync(copyMarker,"Synthetic unmerged copy change.\n");
  const accountMarker=path.join(profile,"accounts","account-marker.txt");
  fs.mkdirSync(path.dirname(accountMarker),{recursive:true}); fs.writeFileSync(accountMarker,"synthetic account retained");
  const terminalMarker=path.join(profile,"transcripts",direct[0].id+".ansi");
  fs.mkdirSync(path.dirname(terminalMarker),{recursive:true}); fs.writeFileSync(terminalMarker,"synthetic saved output\r\n");
  await stop();
  const saved=require("./profile-records.cjs").read(profile);
  saved.verifications||={};
  for(let index=0;index<600;index++) {
    const id=require("node:crypto").randomUUID(), original=direct[index%3];
    saved.sessions.push({...original,id,name:"Synthetic session "+index,runId:null,state:"stopped",archived:index%2===0,
      position:{x:40+(index%2)*780,y:50+Math.floor(index/2)*580},size:{width:720,height:500}});
    saved.verifications[id]={phase:"reported",evidence:"synthetic note ".repeat(1024)};
  }
  require("./profile-records.cjs").write(profile,saved);
  await start("",profile);
  const initial=await api("app","state");
  assert.equal(initial.sessions.length,606);
  assert.equal(initial.verifications,undefined,"detailed reports do not travel in global workspace updates");
  assert(Buffer.byteLength(JSON.stringify(initial))<2*1024*1024);
  const accounts=JSON.stringify(initial.providers);
  await page.evaluate(id=>window.workflow.selectProject(id),project.id);
  for(const mode of ["map","grid","focus"]) {
    await page.evaluate(mode=>setMode(mode),mode);
    await sleep(180);
    const counts=await page.evaluate(()=>({views:views.size,cards:sessionCards.size,active:window.workflow.state().active.length}));
    assert(counts.views<=8); if(mode==="focus") assert.equal(counts.views,1);
    assert.equal(counts.active,0,"selecting a view never starts providers");
  }
  await page.evaluate(async id=>{await window.workflow.selectSession(id,true);chatView(id).draft="synthetic unsent draft";},direct[0].id);
  await page.locator("#app-settings").click();
  await page.getByRole("button",{name:"Data management",exact:true}).click();
  await page.locator("#data-reset-layout").waitFor();
  await page.locator("#data-reset-layout").click();
  await page.locator("#dialog-footer .primary").click();
  await page.locator("#dialog").waitFor({state:"hidden"});
  assert.equal(await page.evaluate(id=>chatViews.get(id).draft,direct[0].id),"synthetic unsent draft");
  assert.equal((await api("app","state")).sessions.length,606);
  const openData=async()=>{
    await page.locator("#app-settings").click();
    await page.getByRole("button",{name:"Data management",exact:true}).click();
    await page.locator("#data-reset-records").waitFor();
  };
  await openData();
  await page.locator("#data-clear-memory").click();
  assert.equal(await page.evaluate(id=>chatViews.get(id).draft,direct[0].id),"synthetic unsent draft");
  await page.locator("#data-reset-records").click();
  assert(await page.locator("#dialog-footer .primary").isDisabled());
  await page.locator("#data-reset-confirmation").fill("wrong");
  assert(await page.locator("#dialog-footer .primary").isDisabled());
  await page.locator("#dialog-footer button").first().click();
  let status=await api("data_management","status");
  await api("app","session_patch",{id:direct[0].id,name:"Synthetic renamed session"});
  await assert.rejects(api("data_management","reset_records",{confirmation:"RESET",revision:status.revision}),/Kayıtlar değişti/);
  assert(fs.existsSync(copyMarker)&&fs.existsSync(archivedState.directory));
  for(const s of direct) {
    const run=await api("terminal","start",{id:s.id});
    status=await api("data_management","status");
    await assert.rejects(api("data_management","reset_records",{confirmation:"RESET",revision:status.revision}),/terminalleri/);
    await api("terminal","write",{id:s.id,runId:run.runId,data:"exit\r"});
    await until(async()=>!(await api("app","state")).active.length,"fixture exit and final output drain");
    await until(async()=>(await api("data_management","status")).retainedTerminals===0,"native terminal resources released");
  }
  await openData(); await page.locator("#data-reset-records").click();
  await page.locator("#data-reset-confirmation").fill("SIFIRLA");
  await page.locator("#dialog-footer .primary").click();
  await page.locator("#dialog").waitFor({state:"hidden"});
  assert.equal((await api("app","state")).sessions.length,0);
  assert(fs.existsSync(copyMarker)&&fs.existsSync(archivedState.directory)&&fs.existsSync(worktree.directory));
  assert.equal(fs.readFileSync(sourceMarker,"utf8"),marker);
  assert(fs.existsSync(accountMarker)&&fs.existsSync(terminalMarker));
  assert.equal(JSON.stringify((await api("app","state")).providers),accounts);
  await api("app","preferences",{notificationsEnabled:false});
  await openData(); await page.locator("#data-restore-records").click();
  await page.locator("#dialog-footer .primary").click();
  await page.locator("#dialog").waitFor({state:"hidden"});
  const restored=await api("app","state");
  assert.equal(restored.sessions.length,606); assert.equal(restored.active.length,0);
  assert.equal(restored.preferences.notificationsEnabled,false);
  status=await api("data_management","status");
  let preview=await api("data_management","cleanup_preview");
  assert.equal(preview.blocked.length,0); assert.equal(preview.folders.length,3);
  await assert.rejects(api("data_management","reset_records",{confirmation:"RESET",revision:status.revision,deleteWorkspaces:true,cleanupFingerprint:preview.fingerprint}),/ayrı onay/);
  fs.appendFileSync(copyMarker,"changed after preview\n");
  await assert.rejects(api("data_management","reset_records",{confirmation:"RESET",revision:status.revision,deleteWorkspaces:true,fileConfirmation:"DELETE",cleanupFingerprint:preview.fingerprint}),/Önizlemeyi yenileyin/);
  assert(fs.existsSync(copyMarker));
  await openData(); await page.locator("#data-reset-records").click();
  await page.locator("#data-delete-workspaces").check();
  await page.getByText("3 isolated folders",{exact:false}).waitFor();
  await page.locator("#data-reset-confirmation").fill("SIFIRLA");
  assert(await page.locator("#dialog-footer .primary").isDisabled());
  await page.locator("#data-reset-confirmation").fill("SIL VE SIFIRLA");
  await page.locator("#dialog-footer .primary").click();
  await page.locator("#dialog").waitFor({state:"hidden"});
  assert.equal((await api("app","state")).sessions.length,0);
  assert(!fs.existsSync(copy.directory)&&!fs.existsSync(archivedState.directory)&&!fs.existsSync(worktree.directory));
  assert.equal(fs.readFileSync(sourceMarker,"utf8"),marker);
  assert(fs.existsSync(accountMarker)&&fs.existsSync(terminalMarker));
  assert.equal(cp.execFileSync("git",["rev-parse","HEAD"],{cwd:gitProject,encoding:"utf8",windowsHide:true}).trim(),gitHead);
  assert(cp.execFileSync("git",["branch","--list",worktree.branch],{cwd:gitProject,encoding:"utf8",windowsHide:true}).includes(worktree.branch));
  await assert.rejects(api("data_management","restore_records",{confirmation:"RESTORE"}),/geri alınamaz/);
  await assert.rejects(api("terminal","attach",{id:direct[0].id}),/Oturum bulunamadı/);
  await stop(); await start("",profile);
  assert.equal((await api("app","state")).active.length,0);
  assert.equal((await api("app","state")).sessions.length,0);
  await stop();
  console.log("PASS 606-session lazy rendering, three-provider final-output/resource release, safe reset/restore, confirmation and stale-preview guards, owned copy/archive/worktree deletion with source/accounts/branches preserved");
}

async function testTerminalMemory() {
  const profile = path.join(temporary, "terminal-memory-profile");
  const folder = path.join(temporary, "terminal-memory-project");
  const other = path.join(temporary, "terminal-memory-other");
  fs.mkdirSync(folder); fs.mkdirSync(other);
  fs.writeFileSync(path.join(folder, "terminal-memory-fixture"), "");
  await start("", profile);
  const p = await api("app", "add_project", { directory: folder });
  const alternate = await api("app", "add_project", { directory: other });
  const sessions = [];
  const transcriptFolder = path.join(profile, "transcripts");
  fs.mkdirSync(transcriptFolder, { recursive: true });
  for (const provider of ["codex", "claude", "copilot", "gemini"]) {
    const s = await api("app", "create_session", { projectId: p.id, provider, workspaceMode: "direct", tools: false });
    sessions.push(s);
    const file = path.join(transcriptFolder, s.id + ".ansi");
    const fd = fs.openSync(file, "w");
    try {
      fs.writeSync(fd, "synthetic transcript retained\r\n");
      fs.ftruncateSync(fd, 96 * 1024 * 1024);
      const row = Buffer.from("\x1b[0msynthetic archived output\r\n");
      const tail = Buffer.alloc(512 * 1024);
      for (let offset = 0; offset < tail.length; offset += row.length)
        row.copy(tail, offset, 0, Math.min(row.length, tail.length - offset));
      const marker = Buffer.from("\r\n" + provider + " latest saved line\r\n");
      marker.copy(tail, tail.length - marker.length);
      fs.writeSync(fd, tail, 0, tail.length, 96 * 1024 * 1024 - tail.length);
    } finally { fs.closeSync(fd); }
    const replay = await api("terminal", "attach", { id: s.id });
    assert.equal(replay.truncated, true);
    const bytes = Buffer.from(replay.data, "base64");
    assert(bytes.length <= 512 * 1024);
    assert(bytes.toString().includes(provider + " latest saved line"));
    assert.equal(fs.statSync(file).size, 96 * 1024 * 1024);
  }
  await page.evaluate(async ({ project, alternate }) => {
    await window.workflow.refresh();
    window.workflow.selectProject(alternate);
    window.workflow.selectProject(project);
  }, { project: p.id, alternate: alternate.id });
  // Scrolling a peer's history must not redirect the next key to its PTY.
  const [focusOwner, peerCard] = sessions;
  await page.evaluate(id => { setMode("grid"); window.workflow.selectSession(id, true); }, focusOwner.id);
  await until(() => page.evaluate(ids => ids.every(id => {
    const v = views.get(id);
    return v?.ready && !v.outputBusy && !v.queue.length && !v.earlier.hidden;
  }), [focusOwner.id, peerCard.id]), "two terminal cards ready");
  const savedZoom = await page.locator("#zoom").textContent();
  const surface = page.locator(".session-card.focused .terminal-host .xterm-screen");
  await page.evaluate(id => views.get(id).term.scrollToBottom(), focusOwner.id);
  await surface.hover();
  await page.keyboard.down("Shift");
  try { await page.mouse.wheel(0, -120); } finally { await page.keyboard.up("Shift"); }
  await until(() => page.evaluate(id => {
    const b = views.get(id).term.buffer.active;
    return b.viewportY < b.baseY;
  }, focusOwner.id), "Shift + wheel scrolls terminal history in Grid", 5000);
  assert.equal(await page.locator("#zoom").textContent(), savedZoom);
  for (const delayed of [false, true]) {
    const id = delayed ? focusOwner.id : peerCard.id;
    await page.evaluate(({ownerId, id, delayed}) => {
      const v = views.get(id);
      views.get(ownerId).term.focus();
      const wheel = deltaY => v.host.dispatchEvent(new WheelEvent("wheel", {deltaY, shiftKey:true, bubbles:true, cancelable:true}));
      v.term.scrollToTop();
      const scale = camera.gridZoom || 1;
      if (v.term.buffer.active.baseY > 0) {
        wheel(120);
        if (!v.term.buffer.active.viewportY) throw Error("Shift + wheel did not scroll terminal content");
        v.term.scrollToTop();
      }
      wheel(-120);
      if ((camera.gridZoom || 1) !== scale) throw Error("Shift + wheel changed workspace zoom");
      if (delayed) {
        const field = document.createElement("input");
        field.id = "history-focus-check";
        document.body.append(field);
        field.focus();
      }
    }, {ownerId:focusOwner.id, id, delayed});
    const reader = page.locator(".terminal-reader");
    await until(() => reader.isVisible(), "reader without focus transfer");
    const retained = () => page.evaluate(({ownerId, delayed}) => focusId === ownerId && (delayed
      ? document.activeElement.id === "history-focus-check" : views.get(ownerId).host.contains(document.activeElement)),
      {ownerId:focusOwner.id, delayed});
    assert(await retained(), "reading another card or a delayed page cannot take focus");
    await reader.evaluate(node => node.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape",bubbles:true})));
    assert(await retained(), "dismissing history cannot redirect input");
    await page.evaluate(() => document.querySelector("#history-focus-check")?.remove());
  }
  await page.evaluate(() => setMode("focus"));
  for (const s of sessions) {
    await page.evaluate(id=>window.workflow.selectSession(id,true),s.id);
    await until(()=>page.evaluate(id=>{
      const v=window.workflow.views.get(id); return v?.ready && !v.outputBusy && !v.queue.length;
    },s.id),"bounded archived terminal replay");
    const archived = await page.evaluate(id => {
      const v = window.workflow.views.get(id);
      return { lines: v.term.buffer.active.length, rows: v.term.rows, scrollback: v.term.options.scrollback };
    }, s.id);
    assert.equal(archived.scrollback, 2000);
    assert(archived.lines <= archived.rows + archived.scrollback);
    const pageBack = async (live) => {
      const previous = await page.evaluate(id => {
        const v=views.get(id);
        v.term.scrollToTop();
        const r=v.host.getBoundingClientRect();
        return {x:r.left+r.width/2,y:r.top+r.height/2,run:v.runId,subscription:v.subscription};
      },s.id);
      await page.mouse.move(previous.x,previous.y);
      await page.mouse.wheel(0,-450);
      const box = page.locator('.terminal-reader');
      await until(()=>box.isVisible(),"inline scrollback " + s.provider);
      const list=box.locator('.terminal-reader-pages');
      for(let n=0;n<4;n++) {
        await list.evaluate(node=>node.scrollTop=0);
        await until(()=>list.evaluate(node=>node.scrollTop>100),"read older window "+n);
        assert(await list.locator('pre').count()<=3);
      }
      await page.keyboard.press("Escape");
      await until(async()=>!(await box.count()),"return from history");
      assert(await page.evaluate(({id,previous})=>{
        const v=views.get(id);
        return !v.holder.inert && v.runId===previous.run && v.subscription===previous.subscription;
      },{id:s.id,previous}));
      assert.equal(!!previous.run,live);
      await page.evaluate(id=>views.get(id).term.scrollToBottom(),s.id);
    };
    await pageBack(false);
    const run = await api("terminal", "start", { id: s.id });
    await page.evaluate(async id => { await window.workflow.refresh(); await attach(window.workflow.views.get(id), session(id)); }, s.id);
    await until(async () => Buffer.from((await api("terminal", "attach", { id: s.id, screenOnly: true })).data, "base64").toString().includes("Ready"), "fixture ready " + s.provider);
    await page.evaluate(() => setMode("focus"));
    await page.locator("#session-chat-view").click();
    await page.locator("#session-terminal-view").click();
    await until(() => page.evaluate(id => {
      const v = views.get(id);
      return v?.ready && !v.chatOnly && v.normalizedScreen && !v.outputBusy && !v.resizeWork;
    },s.id),"large live reattach " + s.provider);
    const scroll = () => page.evaluate(id => {
      const v = views.get(id), b = v.term.buffer.active;
      return { base:b.baseY, y:b.viewportY, run:v.runId, subscription:v.subscription };
    },s.id);
    const initial = await scroll();
    assert.equal(initial.run,run.runId);
    assert(initial.base > 100 && initial.base <= 2000);
    await pageBack(true);
    const position = await page.evaluate(id => {
      const r = views.get(id).host.getBoundingClientRect();
      return [r.left + r.width/2,r.top + r.height/2];
    },s.id);
    await page.mouse.move(...position);
    await page.mouse.wheel(0,-720);
    await until(async () => (await scroll()).y < initial.base, "live wheel " + s.provider);
    const marker = await page.evaluate(id => {
      const v = views.get(id), b = v.term.buffer.active;
      const index = Array.from({length:b.baseY},(_,i)=>i).find(i =>
        b.getLine(i)?.translateToString(true) === "2. generated scroll item");
      if (index == null) return -1;
      v.term.scrollToLine(index);
      return index;
    },s.id);
    assert(marker >= 0,"second item retained after Chat " + s.provider);
    await page.locator("#focus-card").click();
    await until(() => page.evaluate(id => views.get(id).host.contains(document.activeElement), s.id), "restore focus");
    assert.equal((await scroll()).y,marker,"Focus keeps the selected row");
    await page.evaluate(id => views.get(id).earlier.click(),s.id);
    const viewer = page.locator(".terminal-output-history");
    const older = viewer.locator(".history-pagination button").last();
    await until(() => older.isEnabled(),"read-only history loaded");
    await older.click();
    await until(() => viewer.locator(".history-pagination button").first().isEnabled(),"previous disk page");
    await page.locator("#dialog-close").click();
    const after = await scroll();
    assert.equal(after.subscription,initial.subscription);
    assert.equal(after.run,initial.run);
    assert.equal(after.y,marker);
    await assert.rejects(api("terminal","output_page",{id:s.id,runId:run.runId+"-stale"}));
    await page.evaluate(id => views.get(id).term.scrollToBottom(),s.id);
    const input = "synthetic-memory-check";
    await api("terminal", "write", { id: s.id, runId: run.runId, data: input + "\r" });
    await until(async () => Buffer.from((await api("terminal", "attach", { id: s.id, screenOnly: true })).data, "base64").toString().includes("Received: " + input), "fixture interaction " + s.provider);
    const overflow = await page.evaluate(id => {
      const v = window.workflow.views.get(id);
      const data = btoa("x".repeat(4096));
      for (let index = 1; index <= 1000; index++) terminalPacket({ id, runId: v.runId, subscription:v.subscription, frame:v.frame+index, seq: v.seq + index, data });
      return { bytes: v.queuedBytes, recover: v.needsSnapshot };
    }, s.id);
    assert(overflow.bytes <= 768 * 1024);
    assert.equal(overflow.recover, true);
    await until(() => page.evaluate(id => {
      const v = window.workflow.views.get(id);
      return v.ready && !v.outputBusy && !v.needsSnapshot && !v.queue.length;
    }, s.id), "native screen recovery " + s.provider);
    const screen = await api("terminal", "attach", { id: s.id, screenOnly: true });
    assert.equal(screen.scrollback,undefined);
    assert((await scroll()).base > 100,"screen recovery restores history");
    assert.equal(screen.runId, run.runId);
    assert(Buffer.from(screen.data, "base64").toString().includes("Ready"));
    await api("terminal", "stop", { id: s.id, runId: run.runId });
  }
  await page.evaluate(id => window.workflow.selectProject(id), alternate.id);
  assert.equal(await page.evaluate(() => window.workflow.views.size), 0, "off-project renderers are released without deleting sessions");
  assert.equal((await api("app", "state")).sessions.filter(s => s.projectId === p.id).length, 4);
  // Distribution acceptance also exercises the embedded browser with no user data.
  const owner = sessions[0];
  await page.evaluate(async ({ project, id }) => {
    window.workflow.selectProject(project);
    window.workflow.selectSession(id, true);
    await window.workflow.openPanel("browser");
  }, { project: p.id, id: owner.id });
  for(const browserMode of ["embedded","chrome"]){
  const native = await api("browser", "open", { sessionId: owner.id, url: "http://127.0.0.1:" + server.address().port,mode:browserMode });
  const scope = { sessionId: owner.id, pageId: native.id };
  await page.evaluate(async () => { await loadBrowser(); await scheduleViewport(); });
  const document = await until(async () => {
    const read = await api("browser", "read", scope);
    return read.elements?.some(element => element.text === "Save") ? read : null;
  }, "browser smoke page");
  const input = document.elements.find(element => element.tag === "input" && element.type === "text");
  const save = document.elements.find(element => element.text === "Save");
  await api("browser", "action", { ...scope, action: "fill", ref: input.ref, documentId: document.documentId, text: "Synthetic browser check" });
  await api("browser", "action", { ...scope, action: "click", ref: save.ref, documentId: document.documentId });
  assert((await api("browser", "read", scope)).text.includes("Synthetic browser check"));
  await api("browser", "pick", scope);
  await api("browser", "action", { ...scope, action: "click", x: save.bounds.x + save.bounds.width / 2, y: save.bounds.y + save.bounds.height / 2 });
  const picked = await until(async () => {
    const result = await api("browser", "poll", scope);
    return result.picked || null;
  }, "browser smoke picker");
  assert(picked.html.includes("button"));
  await api("browser", "close", scope);
  console.log("PASS "+browserMode+" browser reading, fill/click actions and element selection");
  }
  await stop();
  await start("", profile);
  assert.equal((await api("app", "state")).active.length, 0, "reopen never starts providers");
  await stop();
  console.log("PASS bounded 96-MiB archived replay, output flood recovery, input and lifecycle for four controlled provider fixtures, browser actions and element selection; not signed-in provider acceptance");
}

async function test() {
  const git = (args) =>
    cp.execFileSync("git", args, {
      cwd: gitProject,
      encoding: "utf8",
      windowsHide: true,
    });
  git(["init"]);
  git(["config", "user.name", "Workflow Test"]);
  git(["config", "user.email", "test@localhost"]);
  fs.writeFileSync(path.join(gitProject, "a.txt"), "initial\n");
  git(["add", "--", "a.txt"]);
  git(["-c", "core.hooksPath=", "commit", "-m", "Initial test"]);
  const remote = path.join(temporary, "remote.git");
  git(["clone", "--bare", gitProject, remote]);
  git(["--git-dir=" + remote, "update-server-info"]);
  server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    if (pathname.startsWith("/repo.git/")) {
      const file = path.resolve(
        remote,
        decodeURIComponent(pathname.slice("/repo.git/".length)),
      );
      if (
        !file.startsWith(remote + path.sep) ||
        !fs.existsSync(file) ||
        !fs.statSync(file).isFile()
      ) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader("content-type", "application/octet-stream");
      res.end(fs.readFileSync(file));
      return;
    }
    if (req.url === "/usage") {
      usageRequests++;
      const managed = req.headers.authorization === "Bearer " + managedFixtureCredential;
      if (!managed)
        assert.equal(req.headers.authorization, "Bearer " + fixtureCredential);
      if (usageSwitch)
        fs.writeFileSync(
          path.join(usageRoot, "auth-status.json"),
          JSON.stringify({ ...usageAuth, orgId: "changed" }),
        );
      res.setHeader("content-type", "application/json");
      res.statusCode = usageStatus;
      res.end(
        JSON.stringify(
          usageStatus === 200
            ? {
                five_hour: {
                  utilization: managed ? 30 : 15,
                  resets_at: "2033-05-18T03:33:20Z",
                },
                seven_day: {
                  utilization: 45,
                  resets_at: "2033-05-18T03:33:20Z",
                },
              }
            : { error: "private-service-detail" },
        ),
      );
      return;
    }
    if (req.url === "/api") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ items: [{ id: 1, name: "Ada" }], ready: true }));
      return;
    }
    if (req.url.startsWith("/layout-long")) {
      res.setHeader("content-type","text/html; charset=utf-8");
      res.end('<!doctype html><meta charset="utf-8"><h1>Generated scroll document</h1><output style="position:fixed;right:0;top:0" id="offset">Generated offset 0 trusted false</output><script>let trusted=false;addEventListener("wheel",e=>{trusted=e.isTrusted},{passive:true});addEventListener("scroll",()=>{document.querySelector("#offset").textContent="Generated offset "+Math.round(scrollY)+" trusted "+trusted})</script>'+Array.from({length:150},(_,index)=>'<p>Generated line '+index+'</p>').join(''));
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(
      '<!doctype html><html><head><title>Workflow Browser Test</title></head><body style="font:18px sans-serif;padding:25px"><h1>Browser test</h1><label>Name <input id="name"></label><button id="save" onclick="document.querySelector(\'#result\').textContent=document.querySelector(\'#name\').value">Save</button><p id="result"></p><select id="role"><option>User</option><option>Admin</option></select><input id="check" type="checkbox"><input id="note" aria-label="Note"></body></html>',
    );
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  if (process.env.WORKFLOW_TEST_ISOLATED_PERF_ONLY === "1") {
    await require("./isolated-perf.cjs")({start,stop,api,page:()=>page,temporary});
    return;
  }
  if (process.env.WORKFLOW_TEST_SESSION_UX_ONLY === "1") {
    await require("./session-ux.cjs")({start,stop,api,until,page:()=>page,temporary});
    return;
  }
  if (process.env.WORKFLOW_TEST_BACKUP_CLEANUP_ONLY === "1") {
    await require("./backup-cleanup.cjs")({start,stop,api,until,page:()=>page,temporary});
    return;
  }
  if (process.env.WORKFLOW_TEST_ROLLBACK_ONLY === "1") {
    await require("./rollback-backup.cjs")({start,stop,api,until,page:()=>page,temporary,gitProject});
    return;
  }
  if (process.env.WORKFLOW_TEST_PROJECT_INSTRUCTIONS_ONLY === "1") {
    await testProjectInstructionSize();
    return;
  }
  if (process.env.WORKFLOW_TEST_PROVIDER_SETUP_ONLY === "1") {
    await testCopilotNpm();
    return;
  }
  if (process.env.WORKFLOW_TEST_PORTABLE_LIVE_ONLY === "1") {
    await testPortableSetup();
    return;
  }
  if (process.env.WORKFLOW_TEST_SESSION_SCALE_ONLY === "1") {
    await require("./session-scale.cjs")({start,stop,api,until,page:()=>page,temporary,data,gitProject,
      url:"http://127.0.0.1:"+server.address().port+"/scale"});
    return;
  }
  if (process.env.WORKFLOW_TEST_TERMINAL_LAYOUT_ONLY === "1") {
    await require("./terminal-layout-integration.cjs")({start,stop,api,until,page:()=>page,temporary});
    return;
  }
  if (process.env.WORKFLOW_TEST_GIT_PUSH_ONLY === "1") {
    await require("./git-push-integration.cjs")({start,stop,api,mcp,until,temporary,project,data,exe});
    return;
  }
  if (process.env.WORKFLOW_TEST_PROVIDER_HISTORY_DELETE_ONLY === "1") {
    await require("./provider-history-delete.cjs")({start,stop,api,until,page:()=>page,temporary});
    return;
  }
  if (process.env.WORKFLOW_TEST_RECORD_DELETE_ONLY === "1") {
    await require("./record-delete.cjs")({start,stop,api,until,page:()=>page,temporary});
    return;
  }
  if (process.env.WORKFLOW_TEST_UPDATE_DIAGNOSTICS_ONLY === "1") {
    await require("./update-diagnostics-integration.cjs")({start,stop,api,page:()=>page,data});
    return;
  }
  if (process.env.WORKFLOW_TEST_DIAGNOSTICS_ONLY === "1") {
    await require("./diagnostics-integration.cjs")({start,stop,api,until,page:()=>page,temporary,project,data});
    return;
  }
  if (process.env.WORKFLOW_TEST_SESSION_FOLDERS_ONLY === "1") {
    await require("./session-folders.cjs")({start,stop,api,until,page:()=>page,temporary,project,data});
    return;
  }
  if (process.env.WORKFLOW_TEST_CONNECTION_UI_ONLY === "1") {
    await require("./connection-ui-integration.cjs")({start,stop,api,page:()=>page});
    return;
  }
  if (process.env.WORKFLOW_TEST_DATABASE_RECOVERY_ONLY === "1") {
    await require("./database-recovery.cjs")({start,stop,api,mcp,until,page:()=>page,temporary,data,project});
    return;
  }
  if (process.env.WORKFLOW_TEST_DATABASE_ONLY === "1") {
    await require("./database-integration.cjs")({start,stop,api,mcp,until,page:()=>page,temporary,data,project});
    return;
  }
  if (process.env.WORKFLOW_TEST_THEME_ONLY === "1") {
    await require("./theme-integration.cjs")({start,stop,api,until,sleep,page:()=>page,pages:()=>browser.contexts().flatMap(c=>c.pages()),temporary,data});
    return;
  }
  if (process.env.WORKFLOW_TEST_BUTTON_LOADING_ONLY === "1") {
    await require("./button-loading.cjs")({start,stop,api,until,page:()=>page,temporary});
    return;
  }
  if (process.env.WORKFLOW_TEST_WORKSPACE_BRANCHES_ONLY === "1") {
    await require("./workspace-branches.cjs")({start,stop,api,until,page:()=>page,temporary});
    return;
  }
  if (process.env.WORKFLOW_TEST_STARTUP_REVIEWS_ONLY === "1") {
    await require("./startup-performance.cjs")({start,stop,api,until,page:()=>page,temporary});
    return;
  }
  if (process.env.WORKFLOW_TEST_SETTINGS_NAVIGATION_ONLY === "1") {
    await require("./settings-navigation.cjs")({start,stop,api,until,page:()=>page,temporary});
    return;
  }
  if (process.env.WORKFLOW_TEST_BROWSER_LAYOUT_ONLY === "1") {
    await require("./browser-layout.cjs")({start,stop,api,until,page:()=>page,pages:()=>browser.contexts().flatMap(context=>context.pages()),temporary,address:"http://127.0.0.1:"+server.address().port});
    return;
  }
  if (process.env.WORKFLOW_TEST_APPROVALS_ONLY === "1") {
    await require("./chat-approvals.cjs")({start,stop,api,until,sleep,page:()=>page,temporary,data,keyboardFallback:process.env.WORKFLOW_TEST_APPROVAL_KEYBOARD==='1'});
    return;
  }
  if (process.env.WORKFLOW_TEST_VERIFICATION_DELIVERY_ONLY === "1") {
    await require("./verification-delivery.cjs")({start,stop,api,mcp,until,sleep,page:()=>page,temporary,data});
    return;
  }
  if (process.env.WORKFLOW_TEST_ATLASSIAN_ONLY === "1") {
    await require("./atlassian-integration.cjs")({start,stop,api,mcp,until,getPage:()=>page,temporary,data,project});
    return;
  }
  if (process.env.WORKFLOW_TEST_CUSTOM_USAGE_ONLY === "1") {
    await testCustomUsage();
    return;
  }
  if (process.env.WORKFLOW_TEST_CHAT_DRAFT_ONLY === "1") {
    await require("./chat-draft-verification.cjs")({start,stop,api,until,sleep,page:()=>page,temporary,data});
    return;
  }
  if (process.env.WORKFLOW_TEST_CHAT_PRESENTATION_ONLY === "1" || process.env.WORKFLOW_TEST_CHAT_HISTORY_ONLY === "1") {
    await require("./chat-presentation-integration.cjs")({start,stop,api,until,page:()=>page,temporary,data,
      historyOnly:process.env.WORKFLOW_TEST_CHAT_HISTORY_ONLY === "1"});
    return;
  }
  if (process.env.WORKFLOW_TEST_MODEL_CONTEXT_ONLY === "1") {
    await testModelCatalogChurn();
    return;
  }
  if (process.env.WORKFLOW_TEST_NETWORK_ONLY === "1") {
    await testProviderNetwork();
    return;
  }
  if (process.env.WORKFLOW_TEST_SESSION_USAGE_ONLY === "1") {
    await testSessionUsage();
    return;
  }
  if (process.env.WORKFLOW_TEST_DATA_MANAGEMENT_ONLY === "1") {
    await testDataManagement();
    return;
  }
  if (process.env.WORKFLOW_TEST_TERMINAL_MEMORY_ONLY === "1") {
    await testTerminalMemory();
    return;
  }
  if (process.env.WORKFLOW_TEST_VERIFICATION_ONLY === "1") {
    await testVerification();
    return;
  }
  if (process.env.WORKFLOW_TEST_MODELS_ONLY === "1") {
    await testModelSettings();
    await testCodexChat();
    await testAdditionalProviderChats();
    return;
  }
  if (process.env.WORKFLOW_TEST_SIDEBAR_ONLY === "1") {
    await testSidebarQuotas();
    return;
  }
  if (process.env.WORKFLOW_TEST_BASELINE_ONLY === "1") {
    await testBaselineSnapshots();
    return;
  }
  if (process.env.WORKFLOW_TEST_INTERACTIONS_ONLY === "1") {
    await testPendingChatInteraction();
    return;
  }
  if (process.env.WORKFLOW_TEST_LOCATIONS_ONLY === "1") {
    await testTerminalLocations();
    await testRepositoryWithoutGit();
    return;
  }
  if (process.env.WORKFLOW_TEST_NOTIFICATIONS_ONLY === "minimized") {
    await testMinimizedSelectedNotifications();
    return;
  }
  if (process.env.WORKFLOW_TEST_NOTIFICATIONS_ONLY === "existing") {
    await testSessionNotifications();
    await testPendingChatInteraction();
    return;
  }
  if (process.env.WORKFLOW_TEST_NOTIFICATIONS_ONLY === "1") {
    await testMinimizedSelectedNotifications();
    await testSessionNotifications();
    await testPendingChatInteraction();
    return;
  }
  if (process.platform === "win32") {
    await require("./session-ux.cjs")({start,stop,api,until,page:()=>page,temporary});
    await require("./backup-cleanup.cjs")({start,stop,api,until,page:()=>page,temporary});
    await require("./rollback-backup.cjs")({start,stop,api,until,page:()=>page,temporary,gitProject});
    await testProjectInstructionSize();
    await testBaselineSnapshots();
    await testTerminalLocations();
    await testModelSettings();
    await testMinimizedSelectedNotifications();
    await testSessionNotifications();
    await testRepositoryWithoutGit();
    await testRepositoryConcurrency();
    await testCodexChat();
    await testAdditionalProviderChats();
    await testPendingChatInteraction();
    await testArchiveStorage();
    await testTargetBranchMerge();
  }
  if (process.platform === "win32") await testCopilotNpm();
  const address = "http://127.0.0.1:" + server.address().port;
  const started = Date.now();
  await start();
  console.log("PASS native UI ready", Date.now() - started, "ms");
  await api("app","preferences",{rollbackBackup:true});
  const language = page.locator("#language-select");
  const settings = page.locator("#app-settings");
  const changeLanguage = async (value) => {
    await settings.click();
    await language.selectOption(value);
    await page.waitForFunction(
      (expected) => document.documentElement.lang === expected && !!window.workflow,
      value,
    );
    assert.equal(await language.count(), 0);
  };
  assert.equal(await page.evaluate(() => localStorage.getItem("workflow-language")), null);
  await page.getByRole("button", { name: "+ New session", exact: true }).waitFor();
  await page.locator(".brand strong").click();
  assert(await page.locator("#dialog").isHidden());
  assert.equal(await settings.getAttribute("aria-label"), "Settings");
  await settings.click();
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  await page.getByRole("button", { name: "About and updates", exact: true }).click();
  const about = page.locator("#about-updates");
  const updateState = await api("updates", "status");
  await about.getByText("Installed version " + updateState.version, { exact: true }).waitFor();
  assert.equal(await about.getByRole("checkbox", { name: "Update automatically" }).isChecked(), updateState.supported);
  assert(await about.getByRole("button", { name: "Check for updates" }).isVisible());
  await page.evaluate(state => window.paintUpdate(state), { ...updateState, checkedAt: Math.floor(Date.now() / 1000), error: null });
  await about.getByText("No newer version found.", { exact: true }).waitFor();
  const limitedUpdate = { ...updateState, checkedAt: Math.floor(Date.now() / 1000),
    error: "GitHub istek sınırına ulaşıldı. Belirtilen zamandan sonra tekrar dene.",
    errorKind: "rate_limited", retryAt: Math.floor(Date.now() / 1000) + 3600, httpStatus: 429 };
  await page.evaluate(state => window.paintUpdate(state), limitedUpdate);
  await about.getByText("GitHub has limited requests. Try again after the time shown.", { exact: true }).waitFor();
  await about.getByText("Server response: HTTP 429", { exact: true }).waitFor();
  assert.match(await about.innerText(), /Retry after: /);
  assert(!await about.getByText("No newer version found.", { exact: true }).count());
  await page.evaluate(state => window.paintUpdate(state), { ...limitedUpdate,
    error: "İmzalı güncelleme bilgisi henüz yayımlanmamış. GitHub sürümlerini kontrol et.",
    errorKind: "not_published", retryAt: null, httpStatus: null });
  await about.getByText("Signed update information has not been published yet. Check GitHub releases.", { exact: true }).waitFor();
  assert(!await about.getByText("Server response: HTTP 429", { exact: true }).count());
  await page.evaluate(state => window.paintUpdate(state), updateState);
  console.log("PASS update errors show cause and retry time without a false up-to-date result");
  const pendingUpdate = { ...updateState, pendingVersion: "99.0.0" };
  await page.evaluate(state => window.paintUpdate(state), pendingUpdate);
  assert(await about.getByRole("button", { name: "Update and restart" }).isVisible());
  await page.locator("#dialog-footer").getByRole("button", { name: "Close", exact: true }).click();
  const updateNotice = page.locator("#update-notice");
  await updateNotice.getByText("Update 99.0.0 is ready.", { exact: true }).waitFor();
  await updateNotice.getByRole("button", { name: "Update and restart" }).click();
  await page.locator("#toast").getByText("No update has been downloaded yet.", { exact: true }).waitFor();
  await page.locator("#toast button").click();
  await updateNotice.getByRole("button", { name: "Dismiss notification" }).click();
  await page.evaluate(state => window.paintUpdate(state), pendingUpdate);
  assert(await updateNotice.isHidden());
  await page.evaluate(state => window.paintUpdate(state), updateState);
  console.log("PASS update preference, ready notice, and immediate installation action");
  await page.locator(".sidebar-actions").getByRole("button", { name: "Start from template" }).waitFor();
  await page.locator("#show-providers").click();
  await page.locator("#providers-section").getByRole("button", { name: "Refresh workspace" }).waitFor();
  await page.locator("#show-providers").click();
  await changeLanguage("tr");
  await page.getByRole("button", { name: "+ Yeni oturum", exact: true }).waitFor();
  const openTemplateMenu = async () => {
    await page.locator("#session-templates").click();
    await page.locator("#session-template-menu").waitFor({ state: "visible" });
  };
  const openTemplateManager = async () => {
    await openTemplateMenu();
    await page.locator("#manage-session-templates").click();
  };
  console.log("PASS English on first launch, Turkish available in Settings");
  assert.equal(
    await page
      .locator(".sidebar")
      .getByRole("button", { name: "Bağlantılar", exact: true })
      .count(),
    0,
  );
  const widths = () =>
    page.evaluate(() => {
      const rect = (selector) =>
        document.querySelector(selector).getBoundingClientRect();
      return {
        width: rect("#layout").width,
        left: rect(".sidebar").width,
        center: rect(".main").width,
        right: rect(".inspector").width,
        rightEdge: rect(".inspector").right,
        controlsEdge: rect(".panel-toggles").right,
        headerEdge: rect(".main-header").right,
        tabsFit:
          document.querySelector("#panel-tabs").scrollWidth <=
          document.querySelector("#panel-tabs").clientWidth + 1,
      };
    });
  const dragPanel = async (side, x) => {
    const handle = await page.locator("#" + side + "-resizer").boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + 120);
    await page.mouse.down();
    await page.mouse.move(x, handle.y + 120, { steps: 4 });
    await page.mouse.up();
  };
  const assertPanelsFit = ({
    width,
    center,
    rightEdge,
    controlsEdge,
    headerEdge,
    tabsFit,
  }) => {
    assert(center >= 399, "center panel minimum");
    assert(rightEdge <= width + 1, "inspector stays inside window");
    assert(
      controlsEdge <= headerEdge + 1,
      "workspace controls stay inside header",
    );
    assert(tabsFit, "inspector tabs fit without horizontal overflow");
  };
  const wide = await widths();
  await dragPanel("right", 4);
  assertPanelsFit(await widths());
  assert.equal((await widths()).left, wide.left);
  await dragPanel("right", wide.width - 3);
  assert.equal((await widths()).right, 310);
  await dragPanel("left", wide.width - 3);
  assertPanelsFit(await widths());
  await dragPanel("left", 3);
  assert.equal((await widths()).left, 180);
  await page.locator("#panel-expand").click();
  assertPanelsFit(await widths());
  await page.locator("#toggle-left").click();
  assert.equal((await widths()).left, 0);
  await page.locator(".rail-tools #app-settings").waitFor();
  await page.locator(".rail-tools #addons").click();
  await page.getByRole("heading", { name: "Eklenti kütüphanesi", exact: true }).waitFor();
  await page.locator("#dialog-close").click();
  await page.locator(".rail-tools #archive").click();
  await page.getByRole("heading", { name: "Oturum geçmişi", exact: true }).waitFor();
  await page.locator("#dialog-close").click();
  assertPanelsFit(await widths());
  await page.locator("#toggle-left").click();
  await page.locator("#toggle-right").click();
  assert.equal((await widths()).right, 0);
  await page.locator("#toggle-right").click();
  assertPanelsFit(await widths());
  await page.evaluate(() =>
    localStorage.setItem(
      "agentloom-widths",
      JSON.stringify({ left: "3000px", right: "3000px" }),
    ),
  );
  await page.reload();
  await until(
    () => page.evaluate(() => !!window.workflow),
    "restored panel widths",
  );
  assertPanelsFit(await widths());
  await page.setViewportSize({ width: 900, height: 740 });
  assertPanelsFit(await widths());
  assert.equal((await widths()).left, 132);
  assert.equal((await widths()).right, 310);
  await openTemplateMenu();
  await page.locator("#session-template-items [data-template-id='builtin:1']").waitFor();
  assert(await page.evaluate(() => {
    const primary = document.querySelector("#new-session").getBoundingClientRect();
    const arrow = document.querySelector("#session-templates").getBoundingClientRect();
    const menu = document.querySelector("#session-template-menu").getBoundingClientRect();
    return Math.abs(primary.top - arrow.top) < 1 && Math.abs(primary.height - arrow.height) < 1 &&
      Math.abs(primary.right - arrow.left) < 1 && Math.abs(menu.left - primary.left) < 1 &&
      menu.right <= innerWidth && menu.bottom <= innerHeight;
  }));
  await page.keyboard.press("Escape");
  await page.locator("#session-template-menu").waitFor({ state: "hidden" });
  const workspaceRefresh = page.locator("#providers-section #refresh");
  const providerToggle = page.locator("#show-providers");
  assert.equal(await page.locator(".main-header #refresh").count(), 0);
  await workspaceRefresh.waitFor({ state: "hidden" });
  await providerToggle.click();
  await workspaceRefresh.waitFor({ state: "visible" });
  assert.equal(await workspaceRefresh.innerText(), "Çalışma alanını yenile");
  await workspaceRefresh.click();
  await until(() => workspaceRefresh.isEnabled(), "workspace refresh finished");
  await providerToggle.click();
  await workspaceRefresh.waitFor({ state: "hidden" });
  const viewportSession = await page.context().newCDPSession(page);
  await viewportSession.send("Emulation.clearDeviceMetricsOverride");
  await viewportSession.detach();
  await page.evaluate(() => {
    localStorage.removeItem("agentloom-widths");
    document.documentElement.style.removeProperty("--sidebar");
    document.documentElement.style.removeProperty("--inspector");
  });
  console.log(
    "PASS panel width limits, restore, hidden panels and narrow layout",
  );
  await page.locator('#panel-tabs [data-tab="links"]').click();
  await page.locator(".inspector-header #panel-refresh").click();
  await page.locator("#panel-links").waitFor({ state: "visible" });
  await page.locator('#panel-tabs [data-tab="browser"]').click();
  await page.locator("#show-providers").click();
  const codexQuota = page.locator(
    '.provider-card[data-provider="codex"] [data-window="codex:primary"] [role="progressbar"]',
  );
  const claudeQuota = page.locator(
    '.provider-card[data-provider="claude"] [data-window="five_hour"] [role="progressbar"]',
  );
  const copilotQuota = page.locator(
    '.provider-card[data-provider="copilot"] [data-window="premium_interactions"] [role="progressbar"]',
  );
  await until(
    async () => (await codexQuota.getAttribute("aria-valuenow")) === "75",
    "Codex five-hour remaining quota",
  );
  await until(
    async () => (await claudeQuota.getAttribute("aria-valuenow")) === "85",
    "Claude OAuth quota",
  );
  await until(
    async () => (await copilotQuota.getAttribute("aria-valuenow")) === "40",
    "Copilot remaining quota",
  );
  assert.equal(
    await page
      .locator(
        '.provider-card[data-provider="codex"] [data-window="codex:secondary"] [role="progressbar"]',
      )
      .getAttribute("aria-valuenow"),
    "20",
  );
  assert(
    (await page.locator('.provider-card[data-provider="copilot"]').textContent()).includes(
      "Sınırsız",
    ),
  );
  for (const provider of ["codex", "claude", "copilot"]) {
    const card = page.locator('.provider-card[data-provider="' + provider + '"]');
    await card.getByText("Hesap bağlı").waitFor({ state: "visible" });
    assert.equal(
      await card.getByRole("button", { name: "Hesabı bağla" }).count(),
      0,
    );
  }
  const normalized = await api("app", "provider_usage", { provider: "claude" });
  assert.equal(normalized.state, "ready");
  assert.equal(normalized.connection, "connected");
  assert(!JSON.stringify(normalized).includes(fixtureCredential));
  const beforeRequests = usageRequests;
  fs.writeFileSync(
    path.join(usageRoot, "auth-status.json"),
    JSON.stringify({ ...usageAuth, authMethod: "api_key" }),
  );
  assert.equal(
    (await api("app", "provider_usage", { provider: "claude" })).state,
    "unsupported",
  );
  assert.equal(
    usageRequests,
    beforeRequests,
    "an API-key login must not use stale OAuth credentials",
  );
  fs.writeFileSync(
    path.join(usageRoot, "auth-status.json"),
    JSON.stringify(usageAuth),
  );
  usageSwitch = true;
  const switched = await api("app", "provider_usage", { provider: "claude" });
  assert.equal(switched.state, "unavailable");
  assert.equal(switched.connection, "unknown");
  assert.equal(switched.windows.length, 0);
  usageSwitch = false;
  fs.writeFileSync(
    path.join(usageRoot, "auth-status.json"),
    JSON.stringify(usageAuth),
  );
  usageStatus = 429;
  await page
    .locator('.provider-card[data-provider="claude"]')
    .getByTitle("Kullanımı yenile", { exact: true })
    .click();
  await until(
    async () =>
      (await page.locator('.provider-card[data-provider="claude"] .usage-window').count()) ===
        0 &&
      (await page.locator('.provider-card[data-provider="claude"]').textContent()).includes(
        "Biraz sonra",
      ),
    "rate-limited quota is unavailable rather than exhausted",
  );
  assert(
    !(await page.locator('.provider-card[data-provider="claude"]').textContent()).includes(
      "private-service-detail",
    ),
  );
  await page
    .locator('.provider-card[data-provider="claude"]')
    .getByText("Hesap bağlı")
    .waitFor({ state: "visible" });
  usageStatus = 200;
  await page
    .locator('.provider-card[data-provider="claude"]')
    .getByTitle("Kullanımı yenile", { exact: true })
    .click();
  await until(
    async () => (await claudeQuota.getAttribute("aria-valuenow")) === "85",
    "quota refresh recovery",
  );
  fs.writeFileSync(
    path.join(usageRoot, "auth-status.json"),
    JSON.stringify({ loggedIn: false }),
  );
  const claudeCard = page.locator('.provider-card[data-provider="claude"]');
  await claudeCard.getByTitle("Kullanımı yenile", { exact: true }).click();
  const connect = claudeCard.getByRole("button", {
    name: "Hesabı bağla",
    exact: true,
  });
  await connect.click();
  const dialog = page.locator("#dialog");
  await dialog.getByText("Sağlayıcının giriş adımlarını takip et.").waitFor();
  await dialog.locator("#dialog-footer button").click();
  await connect.click();
  await dialog.getByText("Sağlayıcının giriş adımlarını takip et.").waitFor();
  await dialog.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("connect");
  await page.keyboard.press("Enter");
  await dialog.getByText("Hesap bağlı.", { exact: true }).waitFor();
  await dialog.locator("#dialog-footer button").click();
  await claudeCard.getByText("Hesap bağlı").waitFor();
  const afterLogin = await api("app", "state");
  assert.equal(afterLogin.projects.length, 0);
  assert.equal(afterLogin.sessions.length, 0);
  assert.equal(afterLogin.active.length, 0);
  assert(!fs.existsSync(path.join(data, "transcripts")));
  console.log(
    "PASS project-free login, cancel and retry, verified connected state, no session or transcript",
  );
  fs.mkdirSync(path.join(root, "test-results"), { recursive: true });
  await page.screenshot({
    path: path.join(root, "test-results/Provider-quotas.png"),
  });
  await page.locator("#show-providers").click();
  console.log(
    "PASS provider quotas: three transports, five-hour/weekly/remaining/unlimited UI, account switch, API-key isolation, 429 and refresh recovery",
  );
  // Exercise the actual clone dialog and Git HTTP transport, not a mocked command.
  const cloneParent = path.join(temporary, "Clone parent ç");
  fs.mkdirSync(cloneParent);
  await page.locator("#add-project").click();
  const folderChoice = await page
    .getByRole("button", { name: "Klasörden ekle", exact: true })
    .boundingBox();
  const cloneChoice = await page
    .getByRole("button", { name: "Git’ten klonla", exact: true })
    .boundingBox();
  assert(
    cloneChoice.x - folderChoice.x - folderChoice.width >= 7,
    "project choices have a visible gap",
  );
  await page
    .getByRole("button", { name: "Git’ten klonla", exact: true })
    .click();
  const urlField = page.getByLabel("Git depo adresi", { exact: true });
  await urlField.fill(address + "/repo.git");
  await page
    .getByLabel("Kaydedilecek ana klasör", { exact: true })
    .fill(cloneParent);
  await page
    .getByLabel("Yeni klasör adı", { exact: true })
    .fill("kampüs clone");
  const inputWidth = (await urlField.boundingBox()).width;
  const contentWidth = (await page.locator("#dialog-body > div").boundingBox())
    .width;
  assert(
    inputWidth > contentWidth * 0.9,
    "clone address should fill the form width",
  );
  fs.mkdirSync(path.join(root, "test-results"), { recursive: true });
  await page.screenshot({
    path: path.join(root, "test-results/Clone-dialog.png"),
  });
  await page
    .locator("#dialog-footer")
    .getByRole("button", { name: "Ekle", exact: true })
    .click();
  await until(
    async () => !(await page.locator("#dialog").isVisible()),
    "clone dialog success",
  );
  const destination = path.join(cloneParent, "kampüs clone");
  assert.equal(
    fs
      .readFileSync(path.join(destination, "a.txt"), "utf8")
      .replace(/\r\n/g, "\n"),
    "initial\n",
  );
  assert.equal(
    cp
      .execFileSync("git", ["-C", destination, "rev-parse", "HEAD"], {
        encoding: "utf8",
        windowsHide: true,
      })
      .trim(),
    git(["rev-parse", "HEAD"]).trim(),
  );
  const clonedProject = (await api("app", "state")).projects.find(
    (p) => p.directory === destination,
  );
  assert(clonedProject, "clone stores the compatible Windows project path");
  await assert.rejects(
    api("app", "clone", {
      url: address + "/repo.git",
      parent: cloneParent,
      name: "kampüs clone",
    }),
  );
  assert.equal(
    fs
      .readFileSync(path.join(destination, "a.txt"), "utf8")
      .replace(/\r\n/g, "\n"),
    "initial\n",
  );
  const retainedSession = await api("app", "create_session", {
    projectId: clonedProject.id, provider: "codex", name: "Retained session",
  });
  await api("app", "remove_project", { id: clonedProject.id });
  const reopened = await api("app", "add_project", { directory: destination });
  assert.equal(reopened.id, clonedProject.id);
  assert.equal(reopened.removed, false);
  const savedWorkspace = require("./profile-records.cjs").read(data);
  assert.equal(savedWorkspace.projects.find((item) => item.id === reopened.id).removed, false);
  assert(savedWorkspace.sessions.some((item) => item.id === retainedSession.id && item.projectId === reopened.id));
  await page.locator(`#project-switcher [data-project-id="${reopened.id}"]`).click();
  await page.locator("#project-sessions").getByText(retainedSession.name, { exact: true }).waitFor();
  await api("app", "remove_project", { id: reopened.id });
  console.log(
    "PASS clone dialog, existing destination protection, and reopening a removed project with its sessions",
  );
  await assert.rejects(api("app", "add_project", { directory: data }), /veri klasörü/);
  const p = await api("app", "add_project", { directory: project }),
    gp = await api("app", "add_project", { directory: gitProject });
  const editName = "editor-check.txt";
  const editPath = path.join(project, editName);
  const sibling = path.join(project, "editor-check.previous");
  fs.writeFileSync(editPath, "\ufeffÖnce\r\nİkinci\r\n");
  fs.writeFileSync(sibling, "keep");
  const saveText = async (target, text) => {
    const { revision } = await api("files", "edit_read", target);
    await api("files", "edit_save", { ...target, revision, text });
  };
  await page.evaluate(async (id) => {
    await window.workflow.refresh();
    window.workflow.selectProject(id);
    await window.workflow.openPanel("files");
  }, p.id);
  const editButton = page.getByRole("button", { name: "Düzenle", exact: true });
  const editor = dialog.getByRole("textbox", { name: "Dosya içeriği" });
  await page.locator("#file-list").getByRole("button", { name: /editor-check\.txt/ }).click();
  await editButton.click();
  await dialog.getByText(/Proje klasörü/).waitFor();
  assert.equal(await editor.inputValue(), "Önce\nİkinci\n");
  await editor.fill("Yeni\nİkinci\n");
  await editor.press("Control+s");
  await dialog.waitFor({ state: "hidden" });
  await page.locator("#file-preview").getByText(/Yeni/).waitFor();
  assert.equal(fs.readFileSync(editPath, "utf8"), "\ufeffYeni\r\nİkinci\r\n");
  assert.equal(fs.readFileSync(sibling, "utf8"), "keep");
  await editButton.click();
  await editor.fill("Kullanıcının taslağı");
  fs.writeFileSync(editPath, "\ufeffAjanın düzenlemesi\r\n");
  await dialog.getByRole("button", { name: "Kaydet", exact: true }).click();
  await dialog.getByText(/Dosya veya seçili Git dalı değişti/).waitFor();
  assert.equal(await editor.inputValue(), "Kullanıcının taslağı");
  assert.equal(fs.readFileSync(editPath, "utf8"), "\ufeffAjanın düzenlemesi\r\n");
  await editor.press("Escape");
  await dialog.getByText("Kaydedilmemiş düzenlemeler var.").waitFor();
  await dialog.getByRole("button", { name: "Düzenlemeye dön" }).click();
  assert.equal(await editor.inputValue(), "Kullanıcının taslağı");
  await dialog.getByRole("button", { name: "Vazgeç" }).click();
  await dialog.getByRole("button", { name: "Taslağı sil" }).click();
  await dialog.waitFor({ state: "hidden" });
  await assert.rejects(api("files", "edit_read", {
    projectId: gp.id, path: ".git/config",
  }), /düzenlenemiyor/);
  console.log("PASS project file editor, Ctrl+S, UTF-8 BOM and CRLF, draft and external edit protection");
  const addonRoot = path.join(data, "addons/ponytail");
  fs.mkdirSync(addonRoot, { recursive: true });
  fs.writeFileSync(
    path.join(addonRoot, "manifest.json"),
    JSON.stringify({ version: "test" }),
  );
  const sessions = [];
  for (const provider of ["codex", "claude", "copilot"]) {
    const s = await api("app", "create_session", {
      projectId: p.id,
      provider,
      name: provider + " test",
      tools: true,
    });
    sessions.push(s);
    assert.equal(s.workspaceKind, "copy");
    if (provider === "codex") {
      const blockedLog = path.join(data, "transcripts", s.id + ".ansi");
      fs.mkdirSync(blockedLog, { recursive: true });
      try {
        await assert.rejects(api("terminal", "start", { id: s.id }));
        assert(!(await api("app", "state")).active.some((run) => run.id === s.id));
      } finally {
        fs.rmdirSync(blockedLog);
      }
    }
    const snap = await api("terminal", "start", { id: s.id });
    pids.push(snap.pid);
    await until(async () => {
      const t = await api("terminal", "attach", { id: s.id });
      return Buffer.from(t.data, "base64").toString().includes("Ready >");
    }, provider + " PTY");
    await api("terminal", "write", {
      id: s.id,
      runId: snap.runId,
      data: "marker-" + provider + "\r",
    });
  }
  const projectButton = (id) => page.locator(`#project-switcher [data-project-id="${id}"]`);
  const sessionList = page.locator("#project-sessions");
  await projectButton(p.id).click();
  const recentSession = sessionList.locator(`[data-session-id="${sessions[1].id}"]`);
  await recentSession.click();
  const activeRunIds = async () => (await api("app", "state")).active.map((run) => run.runId).sort();
  const beforeSwitch = await activeRunIds();
  assert.equal(await projectButton(p.id).getAttribute("data-running"), "true");
  await projectButton(gp.id).focus();
  await page.keyboard.press("Enter");
  assert.equal(await projectButton(gp.id).getAttribute("aria-pressed"), "true");
  assert.equal(await sessionList.locator(".session-entry").count(), 0);
  await projectButton(p.id).click();
  assert.equal(await sessionList.locator(".session-entry").count(), sessions.length);
  assert.equal(await recentSession.getAttribute("aria-pressed"), "true");
  assert.deepEqual(await activeRunIds(), beforeSwitch);
  console.log("PASS project rail switches projects, scopes sessions, and restores focus without restarting terminals");
  await page.locator("#add-session-folder").click();
  await page.locator("#dialog").getByLabel("Klasör adı").fill("API changes");
  await page.locator("#dialog").getByRole("button", { name: "Klasörü oluştur" }).click();
  const folderRow = sessionList.locator(".session-folder-select").filter({ hasText: "API changes" });
  await folderRow.waitFor();
  await until(async () => (await folderRow.getAttribute("aria-expanded")) === "true", "new folder selected");
  const folderId = await folderRow.getAttribute("data-folder-id");
  const folderEntries = () => sessionList.locator('#session-folder-children-' + folderId + ' .session-entry');
  const savedFolder = (await api("app", "state")).projects.find((entry) => entry.id === p.id)
    .sessionFolders.find((entry) => entry.id === folderId);
  assert.equal(savedFolder.name, "API changes");
  assert.equal(await folderEntries().count(), 0);
  assert(await page.locator("#session-tabs").isHidden());
  await assert.rejects(api("app", "folder_create", { projectId: p.id, name: " api CHANGES " }), /zaten var/);
  await assert.rejects(api("app", "folder_move_session", {
    projectId: p.id, id: sessions[0].id, folderId: "missing-folder",
  }), /bulunamadı/);
  await page.locator("#new-session").click();
  assert.equal(await page.locator("#dialog").getByLabel("Oturum klasörü").inputValue(), folderId);
  await page.locator("#dialog-close").click();
  await sessionList.locator('[data-session-id="' + sessions[0].id + '"]').click();
  await page.locator('[data-id="' + sessions[0].id + '"] .card-header')
    .getByTitle("Oturum seçenekleri").click();
  await page.locator("#workspace-action-menu").getByRole("menuitem", { name: "Klasöre taşı" }).click();
  await page.locator("#dialog").getByLabel("Oturum klasörü").selectOption(folderId);
  await page.locator("#dialog").getByRole("button", { name: "Taşı", exact: true }).click();
  await until(async () => (await folderRow.getAttribute("aria-expanded")) === "true", "moved session opened in its folder");
  await api("app", "folder_move_session", { projectId: p.id, id: sessions[1].id, folderId });
  await page.evaluate(() => window.workflow.refresh());
  const topicTabs = page.locator("#session-tabs").getByRole("tab");
  assert.equal(await topicTabs.count(), 2);
  assert.equal(await page.locator(".session-card:not([hidden])").count(), 2);
  assert.equal(await page.locator("#browser-session option").count(), 2);
  await topicTabs.first().focus();
  await page.keyboard.press("ArrowRight");
  const activeTab = page.locator('#session-tabs [aria-selected="true"]');
  assert.equal(await activeTab.getAttribute("data-session-id"), sessions[1].id);
  await page.locator("#view-grid").click();
  await page.locator("#viewport").evaluate((viewport) => { viewport.style.maxHeight = "400px"; });
  await page.locator("#cards").evaluate((cards) => { cards.style.gridTemplateColumns = "1fr"; });
  await topicTabs.first().click();
  const lastCard = page.locator('[data-id="' + sessions[1].id + '"].session-card');
  const lastCardVisible = () => lastCard.evaluate((card) => {
    const bounds = card.getBoundingClientRect();
    const viewport = document.querySelector("#viewport").getBoundingClientRect();
    return bounds.top < viewport.bottom && bounds.bottom > viewport.top;
  });
  assert(!(await lastCardVisible()), "the second card starts outside the Grid viewport");
  await topicTabs.last().click();
  assert(await lastCardVisible(), "selecting an offscreen tab reveals its card in Grid view");
  await page.locator("#cards").evaluate((cards) => cards.style.removeProperty("grid-template-columns"));
  await page.locator("#viewport").evaluate((viewport) => viewport.style.removeProperty("max-height"));
  await page.locator("#view-map").click();
  await folderRow.click();
  assert.equal(await folderRow.getAttribute("aria-expanded"), "false");
  assert.equal(await folderRow.getAttribute("aria-current"), "true");
  assert.equal(await folderEntries().count(), 0);
  assert.equal(await topicTabs.count(), 2);
  assert.equal(await activeTab.getAttribute("data-session-id"), sessions[1].id);
  assert.equal(await page.locator(".session-card:not([hidden])").count(), 2);
  assert.deepEqual(await activeRunIds(), beforeSwitch);
  await page.reload();
  await until(() => page.evaluate(() => !!window.workflow), "topic view reload");
  assert.equal(await folderRow.getAttribute("aria-expanded"), "false");
  assert.equal(await folderEntries().count(), 0);
  await folderRow.focus();
  await page.keyboard.press("Enter");
  assert.equal(await folderRow.getAttribute("aria-expanded"), "true");
  assert.equal(await folderEntries().count(), 2);
  assert.equal(await activeTab.getAttribute("data-session-id"), sessions[1].id);
  assert.deepEqual(await activeRunIds(), beforeSwitch);
  await sessionList.getByRole("button", { name: "Klasör ayarları", exact: true }).click();
  await page.locator("#workspace-action-menu").getByRole("menuitem", { name: "Klasörü yeniden adlandır" }).click();
  await page.locator("#dialog").getByLabel("Klasör adı").fill("API review");
  await page.locator("#dialog").getByRole("button", { name: "Kaydet" }).click();
  await sessionList.getByText("API review", { exact: true }).waitFor();
  await sessionList.getByRole("button", { name: "Klasör ayarları", exact: true }).click();
  await page.locator("#workspace-action-menu").getByRole("menuitem", { name: "Klasörü kaldır" }).click();
  await page.locator("#dialog").getByRole("button", { name: "Kaldır", exact: true }).click();
  await until(async () => (await topicTabs.count()) === 3, "removed folder restores sessions to General");
  const restored = (await api("app", "state")).sessions.filter((entry) => sessions.some((s) => s.id === entry.id));
  assert(restored.every((entry) => entry.folderId == null));
  const generalFolder = sessionList.locator('.session-folder-select[data-folder-id=""]');
  await generalFolder.click();
  assert.equal(await generalFolder.getAttribute("aria-expanded"), "false");
  assert.equal(await topicTabs.count(), 3);
  await generalFolder.click();
  assert.equal(await sessionList.locator(".session-entry").count(), 3);
  assert.deepEqual(await activeRunIds(), beforeSwitch);
  console.log("PASS session topic folders, native tabs and keyboard navigation, reload, move and removal without terminal restart");
  const isolatedFile = { sessionId: sessions[0].id, path: editName };
  const isolatedOriginal = (await api("files", "edit_read", isolatedFile)).text;
  await saveText(isolatedFile, "Sadece oturum\n");
  assert.equal(fs.readFileSync(path.join(sessions[0].directory, editName), "utf8"), "\ufeffSadece oturum\r\n");
  assert.equal(fs.readFileSync(editPath, "utf8"), "\ufeffAjanın düzenlemesi\r\n");
  await saveText(isolatedFile, isolatedOriginal);
  await page.evaluate(
    (id) => window.workflow.selectSession(id),
    sessions[0].id,
  );
  await until(
    async () => (await page.locator(".session-card:not([hidden])").count()) === 3,
    "cards",
  );
  await until(
    () => fs.existsSync(path.join(data, "test-input/codex.txt")),
    "fixture input",
  );
  const inputBefore = fs.readFileSync(
    path.join(data, "test-input/codex.txt"),
    "utf8",
  );
  const before = await api("terminal", "attach", { id: sessions[0].id });
  const mapLayout = await page.locator("#cards").evaluate(cards =>
    [...cards.children].map(card => [card.dataset.id, card.style.cssText]));
  const fillsWorkspace = async (id) => page.evaluate(id => {
    const viewport = document.querySelector("#viewport");
    const area = viewport.getBoundingClientRect();
    const card = window.workflow.views.get(id).card.getBoundingClientRect();
    return Math.abs(card.top - area.top - viewport.clientTop) < 2
      && Math.abs(card.left - area.left - viewport.clientLeft) < 2
      && Math.abs(card.width - viewport.clientWidth) < 2
      && Math.abs(card.height - viewport.clientHeight) < 2
      && viewport.scrollHeight === viewport.clientHeight;
  }, id);
  await page.locator("#focus-card").click();
  await until(() => fillsWorkspace(sessions[0].id), "Focus fills the workspace from its top edge");
  assert.equal(await page.locator("#cards .session-card:visible").count(), 1);
  for (const control of ["#zoom-out", "#zoom", "#zoom-in", "#fit", "#focus-card"]) {
    assert(await page.locator(control).isVisible(), "focused Terminal keeps the workspace toolbar visible");
  }
  await page.locator("#zoom-out").click();
  assert(await page.locator("#view-map").evaluate(button => button.classList.contains("selected")));
  const zoomedOut = await page.locator("#zoom").textContent();
  await page.locator("#focus-card").click();
  await page.locator("#zoom-in").click();
  assert(await page.locator("#view-map").evaluate(button => button.classList.contains("selected")));
  assert(parseInt(await page.locator("#zoom").textContent(), 10) > parseInt(zoomedOut, 10));
  await page.locator("#focus-card").click();
  await page.locator("#fit").click();
  assert(await page.locator("#view-map").evaluate(button => button.classList.contains("selected")));
  assert.equal(await page.locator("#cards .session-card:visible").count(), 3);
  await page.locator("#focus-card").click();
  assert(await fillsWorkspace(sessions[0].id));

  await page.locator("#session-chat-view").click();
  await page.locator("#chat-input").fill("Keep my focused session draft.");
  await page.locator("#session-terminal-view").click();
  assert(await fillsWorkspace(sessions[0].id));
  await page.locator(`#session-tabs [data-session-id="${sessions[1].id}"]`).click();
  await until(() => fillsWorkspace(sessions[1].id), "next focused session uses the same full area");
  await page.locator("#toggle-right").click();
  await until(() => fillsWorkspace(sessions[1].id), "focused Terminal fills the area after panel resize");
  await page.locator("#toggle-right").click();
  await page.locator(`#session-tabs [data-session-id="${sessions[0].id}"]`).click();
  await page.locator("#session-chat-view").click();
  assert.equal(await page.locator("#chat-input").inputValue(), "Keep my focused session draft.");
  await page.locator("#session-terminal-view").click();
  await page.locator("#view-map").click();
  assert.deepEqual(await page.locator("#cards").evaluate(cards =>
    [...cards.children].map(card => [card.dataset.id, card.style.cssText])), mapLayout);
  assert.deepEqual(await activeRunIds(), beforeSwitch);
  assert.equal(fs.readFileSync(path.join(data, "test-input/codex.txt"), "utf8"), inputBefore);
  console.log("PASS focused Terminal fills the workspace, follows tabs and panel resize, preserves Chat draft and map layout without input");
  await page.reload();
  await until(() => page.evaluate(() => !!window.workflow), "reload");
  const after = await api("terminal", "attach", { id: sessions[0].id });
  assert.equal(after.runId, before.runId);
  assert.equal(after.pid, before.pid);
  assert.equal(
    fs.readFileSync(path.join(data, "test-input/codex.txt"), "utf8"),
    inputBefore,
  );
  console.log("PASS three provider PTYs and renderer reattach without input");

  const clipboardSession = sessions[0].id;
  const clipboardTerminal = page.locator('[data-id="' + clipboardSession + '"] .xterm-helper-textarea');
  const receivedPath = path.join(data, "test-input", "codex.txt");
  const inputLog = () => fs.readFileSync(receivedPath, "utf8");
  const beforePaste = inputLog();
  assert.equal(await page.evaluate(id => window.workflow.views.get(id).term.modes.bracketedPasteMode, clipboardSession), false);
  const pasteInApp = async (text) => {
    await clipboardTerminal.focus();
    await clipboardTerminal.evaluate((target, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      target.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
    }, text);
  };
  const confirmation = page.getByRole("dialog", { name: "Terminale yapıştır" });
  await pasteInApp("");
  await page.locator("#toast").getByText("Windows panosundan yapıştırılabilir metin alınamadı.", { exact: true }).waitFor();
  assert.equal(inputLog(), beforePaste, "an empty paste must leave fixture input unchanged");
  await page.locator("#toast button").click();
  await pasteInApp("synthetic clipboard\r\nsecond line");
  await confirmation.getByRole("button", { name: "Vazgeç", exact: true }).click();
  await confirmation.waitFor({ state: "hidden" });
  assert.equal(inputLog(), beforePaste, "cancelling paste must leave the fixture input unchanged");
  await pasteInApp("synthetic clipboard\r\nsecond line\tend");
  await confirmation.getByRole("button", { name: "Tek satır olarak yapıştır", exact: true }).click();
  await confirmation.waitFor({ state: "hidden" });
  await until(() => page.evaluate(id => window.workflow.views.get(id).inputDraft === "synthetic clipboard second line end", clipboardSession), "single-line paste handed to PTY");
  assert.equal(inputLog(), beforePaste, "paste must not submit the terminal line");
  await clipboardTerminal.focus();
  await page.keyboard.press("Enter");
  await until(() => inputLog().slice(beforePaste.length).replace(/\r\n/g, "\n") === "synthetic clipboard second line end\n", "exactly one submitted line");
  console.log("PASS native Workflow WebView and provider PTY accept unbracketed multiline paste only as a confirmed single-line draft");
  await page.evaluate(() => document.documentElement.style.setProperty("--sidebar", "250px"));
  const teamsRow = page.locator(".teams-control");
  assert.equal(await teamsRow.locator("#teams-edit").count(), 0);
  assert.equal(await teamsRow.locator("#teams-state").textContent(), "Giriş gerekli");
  assert(await teamsRow.getByRole("button", { name: "Teams’e bağlan" }).isVisible());
  await page.evaluate(() => window.paintTeams({ state: "signing-in" }));
  assert.equal(await teamsRow.locator("#teams-state").textContent(), "Giriş bekleniyor");
  assert(await teamsRow.getByRole("button", { name: "Teams girişine devam et" }).isVisible());
  await page.evaluate(() => { clearTimeout(teamsTimer); window.paintTeams({ state: "connected" }); });
  assert.equal(await teamsRow.locator("#teams-state").textContent(), "Bağlı");
  await page.evaluate(() => { paintTeams({ state: "connected" }); document.querySelector("#teams").click(); });
  await page.locator("#toast").getByText("Önce Teams hesabına giriş yap.", { exact: true }).waitFor();
  assert(await page.locator("#dialog").isHidden());
  await page.evaluate(() => window.paintTeams({ state: "disconnected" }));
  await page.evaluate((id) => window.workflow.selectSession(id), sessions[0].id);
  const teamsDialog = page.locator("#dialog");
  const teamsLink = teamsDialog.locator('input[type="url"]');
  const saveTeamsTarget = teamsDialog.getByRole("button", { name: "Kaydet", exact: true });
  const openTeamsTarget = async (id = sessions[0].id) => {
    await page.locator('.session-card[data-id="' + id + '"]')
      .getByTitle("Oturum seçenekleri", { exact: true }).click();
    await page.locator("#workspace-action-menu").getByRole("menuitem", { name: "Teams hedefi", exact: true }).click();
    await teamsDialog.getByRole("heading", { name: "Teams hedefi · " + sessions.find(s => s.id === id).name, exact: true }).waitFor();
  };
  const savedTeamsTarget = async (id) =>
    (await api("app", "state")).sessions.find((s) => s.id === id).teamsChatLink;
  await openTeamsTarget();
  await teamsLink.fill("https://example.invalid/l/chat/48%3Anotes/conversations");
  await saveTeamsTarget.click();
  await teamsDialog.locator(".dialog-error").waitFor();
  assert(!await savedTeamsTarget(sessions[0].id));
  await teamsDialog.getByRole("button", { name: "Kendi sohbetim", exact: true }).click();
  await saveTeamsTarget.click();
  await teamsDialog.waitFor({ state: "hidden" });
  const savedLink = await savedTeamsTarget(sessions[0].id);
  assert.equal(decodeURIComponent(new URL(savedLink).pathname), "/l/chat/48:notes/conversations");
  assert(!await savedTeamsTarget(sessions[1].id));
  const teamsAttempt = { text: "Local Teams test" };
  assert.match((await mcp(sessions[0].id, "teams_send_message", teamsAttempt)).error, /Önce Teams hesabına giriş yap/);
  assert.match((await mcp(sessions[1].id, "teams_send_message", teamsAttempt)).error, /Teams hedefini kaydet/);
  assert.match((await mcp(sessions[0].id, "teams_open")).error, /Önce Teams hesabına giriş yap/);
  await page.evaluate(() => { clearTimeout(teamsTimer); window.paintTeams({ state: "connected" }); });
  await openTeamsTarget();
  assert.equal(await teamsDialog.locator("#dialog-title").textContent(), "Teams hedefi · " + sessions[0].name);
  assert.equal(await teamsLink.inputValue(), savedLink);
  assert.equal(await teamsDialog.locator("textarea").count(), 0);
  const newTeamsLink = "https://teams.microsoft.com/l/chat/19:example@thread.v2/conversations";
  await teamsLink.fill(newTeamsLink);
  await saveTeamsTarget.click();
  await teamsDialog.waitFor({ state: "hidden" });
  assert.equal(new URL(await savedTeamsTarget(sessions[0].id)).pathname, new URL(newTeamsLink).pathname);
  await page.evaluate((id) => window.workflow.selectSession(id), sessions[1].id);
  await openTeamsTarget(sessions[1].id);
  assert.equal(await teamsDialog.locator("#dialog-title").textContent(), "Teams hedefi · " + sessions[1].name);
  assert.equal(await teamsLink.inputValue(), "");
  await teamsDialog.getByRole("button", { name: "Vazgeç", exact: true }).click();
  await page.evaluate((id) => {
    window.paintTeams({ state: "disconnected" });
    checkTeams(0);
    window.workflow.selectSession(id);
  }, sessions[0].id);
  await api("teams", "set_target", { sessionId: sessions[0].id, link: "" });
  console.log("PASS Teams connection states, window open action and session-scoped MCP destination");
  for (const s of sessions) {
    const models = await api("models", "list", { id: s.id });
    assert(models.some((m) => m.id === "fixture-" + s.provider));
  }
  console.log("PASS Codex, Claude and Copilot model catalog protocols");
  const modelStartup = await api("app", "create_session", {
    projectId: p.id,
    provider: "codex",
    name: "Codex startup model",
  });
  fs.writeFileSync(
    path.join(modelStartup.directory, "model-startup-fixture"),
    "",
  );
  await page.evaluate(
    (id) => window.workflow.selectSession(id),
    modelStartup.id,
  );
  await page.locator("#view-focus").click();
  await page.locator("#toggle-right").click();
  const modelView = page.locator(
    '.session-card[data-id="' + modelStartup.id + '"]',
  );
  await modelView
    .getByTitle("Aynı konuşmaya devam et", { exact: true })
    .click();
  const modelScreenHas = (message) =>
    page.evaluate(
      ({ id, message }) => {
        const term = window.workflow.views.get(id)?.term;
        const buffer = term?.buffer.active;
        return (
          !!buffer &&
          Array.from({ length: term.rows }, (_, row) =>
            buffer.getLine(buffer.baseY + row)?.translateToString(true),
          ).some((line) => line?.includes(message))
        );
      },
      { id: modelStartup.id, message },
    );
  await until(
    () => modelScreenHas("Skip until next version"),
    "Codex update screen",
  );
  const modelRun = await api("terminal", "attach", { id: modelStartup.id });
  pids.push(modelRun.pid);
  const modelButton = modelView.getByTitle("Model seç", { exact: true });
  await modelButton.click();
  const modelDialog = page.locator("#dialog");
  await modelDialog.getByText(/Codex güncelleme ekranında bekliyor/).waitFor();
  await modelDialog
    .getByRole("button", { name: "Uygula", exact: true })
    .click();
  await modelDialog
    .locator(".dialog-error")
    .filter({ hasText: /Terminalde Esc/ })
    .waitFor();
  const modelInputs = () =>
    fs.readFileSync(path.join(data, "test-input/codex.txt"), "utf8");
  assert(!modelInputs().includes("/model fixture-codex"));
  await page.locator("#dialog-close").click();
  await modelView.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("Escape");
  assert.equal(
    await page.evaluate(
      (id) => window.workflow.views.get(id).inputDraft,
      modelStartup.id,
    ),
    "",
  );
  await api("terminal", "write", {
    id: modelStartup.id,
    runId: modelRun.runId,
    data: "skip-update\r",
  });
  await until(
    () => modelScreenHas("Ask Codex to do anything"),
    "Codex first prompt",
  );
  await modelButton.click();
  await modelDialog
    .getByRole("button", { name: "Uygula", exact: true })
    .click();
  await until(
    () => modelInputs().includes("/model fixture-codex"),
    "model sent at first empty prompt",
  );
  await modelDialog.waitFor({ state: "hidden" });
  await api("terminal", "stop", { id: modelStartup.id, runId: modelRun.runId });
  await until(
    async () =>
      (await api("terminal", "attach", { id: modelStartup.id })).exited,
    "model fixture stopped",
  );
  await api("app", "session_patch", { id: modelStartup.id, archived: true });
  await page.locator("#toggle-right").click();
  await page.locator("#view-map").click();
  console.log(
    "PASS model menu explains Codex update and accepts the first empty prompt",
  );
  const login = await api("app", "create_session", {
    projectId: p.id,
    provider: "codex",
    name: "Login regression",
    login: true,
    model: "fixture-codex",
  });
  const loginPath = login.directory;
  await page.evaluate((id) => window.workflow.selectSession(id), login.id);
  const loginCard = page.locator('.session-card[data-id="' + login.id + '"]');
  await until(
    () => loginCard.locator(".card-notice").isVisible(),
    "login notice",
  );
  assert(
    await loginCard
      .getByRole("button", { name: "Konuşmaya geç", exact: true })
      .isVisible(),
  );
  const loginRun = await api("terminal", "start", { id: login.id });
  pids.push(loginRun.pid);
  await assert.rejects(api("app", "conversation_from_login", { id: login.id }));
  await api("terminal", "stop", { id: login.id, runId: loginRun.runId });
  await until(
    async () => (await api("terminal", "attach", { id: login.id })).exited,
    "login stopped",
  );
  const archivedName = "UzunOturumAdı".repeat(18);
  await api("app", "session_patch", {
    id: login.id,
    name: archivedName,
  });
  await page.evaluate(() => window.workflow.refresh());
  await page.evaluate(id => window.workflow.selectSession(id), login.id);
  const loginOptions = page.locator('#project-sessions [data-session-options="' + login.id + '"]');
  await loginOptions.click();
  await page.locator("#workspace-action-menu").getByRole("menuitem", { name: "Arşive taşı", exact: true }).click();
  await loginCard.waitFor({ state: "hidden" });
  assert.equal((await api("app", "state")).sessions.find(s => s.id === login.id).archived, true);
  await page.locator("#archive").click();
  const archived = page
    .locator("#dialog .archive-row")
    .filter({ hasText: archivedName });
  const historyButton = archived.getByRole("button", {
    name: "Geçmiş",
    exact: true,
  });
  const restoreButton = archived.getByRole("button", {
    name: "Geri getir",
    exact: true,
  });
  const bounds = await Promise.all(
    [archived.locator("span"), historyButton, restoreButton, archived].map(
      (item) => item.boundingBox(),
    ),
  );
  const [title, historyBounds, restore, row] = bounds;
  assert(title && historyBounds && restore && row);
  assert(title.x + title.width <= historyBounds.x);
  assert(historyBounds.x + historyBounds.width <= restore.x);
  assert(restore.x + restore.width <= row.x + row.width + 1);
  assert(historyBounds.width > 55 && restore.width > 65);
  assert.match(await archived.locator("xpath=ancestor::details[@data-history-group='archive']").locator(":scope > summary").textContent(), /^Arşiv/);
  await historyButton.click();
  await until(
    async () =>
      (await page.locator("#dialog-title").textContent()) ===
      archivedName + " · Geçmiş",
    "archived conversation history",
  );
  await page.locator("#dialog").getByRole("button", { name: "Oturum geçmişine dön", exact: true }).click();
  await restoreButton.click();
  await loginCard.waitFor({ state: "visible" });
  assert.equal(
    (await api("app", "state")).active.some((a) => a.id === login.id),
    false,
  );
  await page.locator("#archive").click();
  const historyRow = page.locator('#session-history .archive-row[data-session-id="' + login.id + '"]');
  assert.match(await historyRow.locator("..").locator("summary").textContent(), /^Kapalı oturumlar/);
  await historyRow.getByRole("button", { name: "Arşive taşı", exact: true }).click();
  await historyRow.getByRole("button", { name: "Geri getir", exact: true }).waitFor();
  assert.match(await historyRow.locator("xpath=ancestor::details[@data-history-group='archive']").locator(":scope > summary").textContent(), /^Arşiv/);
  await historyRow.getByRole("button", { name: "Geri getir", exact: true }).click();
  await page.locator("#dialog").waitFor({ state: "hidden" });
  await loginCard.waitFor({ state: "visible" });
  assert.equal((await api("app", "state")).sessions.find(s => s.id === login.id).archived, false);
  const secondRun = await api("terminal", "start", { id: login.id });
  pids.push(secondRun.pid);
  await loginOptions.click();
  await page.locator("#workspace-action-menu").getByRole("menuitem", { name: "Arşive taşı", exact: true }).click();
  await page.locator("#dialog").getByRole("button", { name: "Durdur ve arşivle", exact: true }).click();
  await page.locator("#dialog").waitFor({ state: "hidden" });
  assert((await api("terminal", "attach", { id: login.id })).exited);
  await page.locator("#archive").click();
  await historyRow.getByRole("button", { name: "Geri getir", exact: true }).click();
  await loginCard.waitFor({ state: "visible" });
  console.log(
    "PASS session history groups closed and archived sessions, archives through both entry points and restores without launching the terminal",
  );

  await api("app", "session_patch", {
    id: login.id,
    name: "Login regression",
    browserAccess: false,
  });
  await page.evaluate(() => window.workflow.refresh());
  await loginCard
    .getByRole("button", { name: "Konuşmaya geç", exact: true })
    .click();
  await until(
    async () =>
      (await api("app", "state")).active.some((a) => a.id === login.id),
    "converted conversation started",
  );
  const converted = (await api("app", "state")).sessions.find(
    (s) => s.id === login.id,
  );
  assert.equal(converted.login, false);
  assert.equal(converted.directory, loginPath);
  assert.equal(converted.browserAccess, false);
  assert.equal(converted.model, "fixture-codex");
  assert.equal(converted.conversationId, undefined);
  assert(await loginCard.locator(".card-notice").isHidden());
  console.log(
    "PASS login card: explicit conversion, active-login guard, same workspace and permissions, normal conversation starts",
  );

  await assert.rejects(
    api("terminal", "write", {
      id: sessions[0].id,
      runId: "stale",
      data: "bad",
    }),
  );
  const addonSession = await api("app", "create_session", {
    projectId: p.id,
    provider: "codex",
    name: "Addon test",
    addons: ["ponytail"],
  });
  const warningBackup = path.join(addonSession.directory, "conn.php___");
  fs.writeFileSync(warningBackup, "private backup fixture\n");
  await page.evaluate((id) => window.workflow.selectSession(id), addonSession.id);
  const startAddon = page.locator('[data-id="' + addonSession.id + '"]')
    .getByTitle("Aynı konuşmaya devam et", { exact: true });
  const scanAddon = async () => {
    await page.locator('#project-sessions [data-session-options="' + addonSession.id + '"]').click();
    await page.locator("#workspace-action-menu").getByRole("menuitem", { name: "Çalışma alanını yeniden tara", exact: true }).click();
  };
  await scanAddon();
  const sharingWarning = dialog.filter({ has: page.getByRole("heading", { name: "Hassas olabilecek proje dosyaları", exact: true }) });
  await sharingWarning.getByText("conn.php___", { exact: true }).waitFor();
  assert(!(await sharingWarning.textContent()).includes("private backup fixture"));
  await sharingWarning.locator("#dialog-footer button").click();
  await sharingWarning.waitFor({ state: "hidden" });
  assert(!(await api("app", "state")).active.some((s) => s.id === addonSession.id));
  fs.unlinkSync(warningBackup);
  const largeScanFile = path.join(addonSession.directory, "large-scan-fixture.txt");
  fs.writeFileSync(largeScanFile, Buffer.alloc(64 * 1024, "a"));
  assert.deepEqual(await api("app", "sharing_warnings", { sessionId: addonSession.id }), {
    files: [],
    truncated: true,
  });
  await scanAddon();
  const partialWarning = dialog.filter({ has: page.getByRole("heading", { name: "Dosya taraması eksik kaldı", exact: true }) });
  await partialWarning.getByText("Taranan kısımda hassas olabilecek dosya bulunmadı.", { exact: true }).waitFor();
  await partialWarning.getByText("Bazı dosyalar tam olarak taranamadı.", { exact: true }).waitFor();
  await partialWarning.locator("#dialog-footer button").click();
  await partialWarning.waitFor({ state: "hidden" });
  assert(!(await api("app", "state")).active.some((s) => s.id === addonSession.id));
  await assert.rejects(api("terminal", "start", { id: addonSession.id }), /doğrulanmış sürüme yükselt/);
  await assert.rejects(api("addons", "install", { id: "ponytail", revision: "old" }), /kütüphaneden onayla/);
  const ponytail = (await api("addons", "list")).find((a) => a.id === "ponytail");
  assert.equal(ponytail.installed, false);
  assert.equal(ponytail.command, null);
  assert(ponytail.files.includes("ponytail-review/SKILL.md"));
  await page.locator("#addons").click();
  await dialog.getByRole("button", { name: "Yükselt", exact: true }).click();
  await dialog.getByText("ponytail-review/SKILL.md", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Vazgeç", exact: true }).click();
  assert(!fs.existsSync(path.join(addonRoot, "verified.json")));
  if (process.env.WORKFLOW_TEST_ADDON_DOWNLOADS === "1") {
    await api("addons", "install", { id: "ponytail", revision: ponytail.revision });
    const record = JSON.parse(fs.readFileSync(path.join(addonRoot, "verified.json"), "utf8"));
    const cached = path.join(addonRoot, record.generation, "skills/ponytail/SKILL.md");
    const original = fs.readFileSync(cached);
    fs.appendFileSync(cached, "\nTampered fixture\n");
    await assert.rejects(api("terminal", "start", { id: addonSession.id }), /bütünlük denetimi/);
    fs.writeFileSync(cached, original);
    const addonRun = await api("terminal", "start", { id: addonSession.id });
    assert(fs.existsSync(path.join(addonSession.directory, ".agents/skills/ponytail/SKILL.md")));
    await api("terminal", "stop", { id: addonSession.id, runId: addonRun.runId });
    await until(async () => !(await api("app", "state")).active.some((s) => s.id === addonSession.id), "addon stop");
    const openspec = (await api("addons", "list")).find((a) => a.id === "openspec");
    await api("addons", "install", { id: "openspec", revision: openspec.revision });
    await api("addons", "select", { id: addonSession.id, addons: ["openspec"] });
    const specRun = await api("terminal", "start", { id: addonSession.id });
    assert(fs.existsSync(path.join(addonSession.directory, ".agents/skills/openspec-propose/SKILL.md")));
    await api("terminal", "stop", { id: addonSession.id, runId: specRun.runId });
    await until(async () => !(await api("app", "state")).active.some((s) => s.id === addonSession.id), "openspec stop");
  }
  await api("addons", "select", { id: addonSession.id, addons: [] });
  await startAddon.click();
  const restartAddon = await until(
    async () => (await api("app", "state")).active.find((s) => s.id === addonSession.id),
    "session starts without an automatic scan dialog",
  );
  assert(await partialWarning.isHidden());
  fs.unlinkSync(largeScanFile);
  assert(
    !fs.existsSync(
      path.join(addonSession.directory, ".agents/skills/openspec-propose/SKILL.md"),
    ),
  );
  await api("terminal", "stop", {
    id: addonSession.id,
    runId: restartAddon.runId,
  });
  console.log("PASS manual scan reports sensitive paths and incomplete reads without starting a session");
  console.log("PASS addon review, explicit revision, legacy upgrade and optional pinned download checks");
  const s = sessions[0],
    working = path.join(s.directory, "sample.txt");
  fs.writeFileSync(working, "alpha\nchanged\n");
  const changes = await api("files", "changes", { sessionId: s.id });
  assert(changes.some((f) => f.path === "sample.txt"));
  const d = await api("files", "diff", { sessionId: s.id, path: "sample.txt" });
  assert(d.patch.includes("+changed"));
  const indices = d.lines.filter((l) => l.tag !== "equal").map((l) => l.index);
  const restoreArgs = {
    sessionId: s.id,
    path: "sample.txt",
    stamp: d.stamp,
    indices,
  };
  const undoFolder = path.join(data, "undo");
  fs.writeFileSync(undoFolder, "block creation of the undo journal");
  try {
    await assert.rejects(api("files", "restore", restoreArgs));
    assert.equal(fs.readFileSync(working, "utf8"), "alpha\nchanged\n");
  } finally {
    fs.unlinkSync(undoFolder);
  }
  const undo = await api("files", "restore", restoreArgs);
  assert.equal(fs.readFileSync(working, "utf8"), "alpha\nbeta\n");
  await api("files", "undo_restore", { sessionId: s.id, token: undo.id });
  assert.equal(fs.readFileSync(working, "utf8"), "alpha\nchanged\n");
  fs.writeFileSync(path.join(project, "sample.txt"), "main edit\n");
  let transfer = await api("files", "transfer_list", { sessionId: s.id });
  assert(transfer[0].conflict);
  await assert.rejects(
    api("files", "transfer", { sessionId: s.id, files: transfer }),
  );
  const applied = await api("files", "transfer", {
    sessionId: s.id,
    files: transfer.map((f) => ({ ...f, resolution: "session" })),
  });
  assert.equal(
    fs.readFileSync(path.join(project, "sample.txt"), "utf8"),
    "alpha\nchanged\n",
  );
  await api("files", "undo_transfer", { sessionId: s.id, token: applied.id });
  assert.equal(
    fs.readFileSync(path.join(project, "sample.txt"), "utf8"),
    "main edit\n",
  );
  assert(fs.existsSync(working));
  fs.writeFileSync(path.join(s.directory, "new.txt"), "new file\n");
  transfer = await api("files", "transfer_list", { sessionId: s.id });
  const sample = path.join(project, "sample.txt");
  const selections = ["new.txt", "sample.txt"].map((file) => ({
    ...transfer.find((entry) => entry.path === file),
    resolution: "session",
  }));
  fs.chmodSync(sample, 0o444);
  try {
    await assert.rejects(api("files", "transfer", { sessionId: s.id, files: selections }));
    assert(!fs.existsSync(path.join(project, "new.txt")), "first write rolled back");
    assert.equal(fs.readFileSync(sample, "utf8"), "main edit\n");
    assert.equal((await api("files", "transfer_history", { sessionId: s.id }))[0].state, "rolled_back");
  } finally {
    fs.chmodSync(sample, 0o644);
  }
  const interrupted = await api("files", "transfer", {
    sessionId: s.id,
    files: selections,
  });
  const journal = path.join(data, "transfers", interrupted.id + ".json");
  fs.writeFileSync(journal, JSON.stringify({ ...interrupted, state: "prepared" }));
  fs.writeFileSync(path.join(project, "sample.txt"), "main edit\n");
  const recovered = await api("files", "undo_transfer", {
    sessionId: s.id,
    token: interrupted.id,
  });
  assert.equal(recovered.state, "undone");
  assert.equal(fs.readFileSync(path.join(project, "sample.txt"), "utf8"), "main edit\n");
  assert(!fs.existsSync(path.join(project, "new.txt")));
  console.log(
    "PASS Git-free baseline, failed restore journal, selected-line undo, conflict transfer and transfer rollback",
  );
  const gs = await api("app", "create_session", {
    projectId: gp.id,
    provider: "codex",
    name: "Git test",
  });
  assert.equal(gs.workspaceKind, "worktree");
  await saveText({ sessionId: gs.id, path: "a.txt" }, "new\n");
  assert.equal(fs.readFileSync(path.join(gitProject, "a.txt"), "utf8").trim(), "initial");
  let state = await api("git", "state", { sessionId: gs.id });
  await api("git", "stage", {
    sessionId: gs.id,
    stamp: state.stamp,
    files: ["a.txt"],
  });
  state = await api("git", "state", { sessionId: gs.id });
  await api("git", "commit", {
    sessionId: gs.id,
    stamp: state.stamp,
    message: "Second test",
  });
  const history = await api("git", "history", { sessionId: gs.id });
  assert(history.length >= 2);
  const cf = await api("git", "commit_files", {
    sessionId: gs.id,
    commit: history[0].hash,
    from: history[1].hash,
  });
  assert(cf.some((f) => f.path === "a.txt"));
  const cd = await api("git", "commit_diff", {
    sessionId: gs.id,
    commit: history[0].hash,
    from: history[1].hash,
    path: "a.txt",
  });
  assert(cd.patch.includes("+new"));
  const inWorktree = (args) => git(["-C", gs.directory, ...args]);
  const changesPanel = page.locator("#panel-changes");
  const diff = changesPanel.locator("#change-diff");
  await page.evaluate(async (id) => {
    await window.workflow.refresh();
    window.workflow.selectSession(id);
    await window.workflow.openPanel("changes");
  }, gs.id);
  assert.equal(await page.locator('#panel-tabs button[data-tab="git"]').count(), 0);
  await changesPanel.locator("#changes-mode-git").click();
  await changesPanel.locator("#git-working").getByText("Değişiklik yok.").waitFor();
  await changesPanel.locator("#changes-mode-session").click();
  await diff.locator(".insert .review-code").getByText("new", { exact: true }).waitFor();
  assert.match(await changesPanel.locator("#change-comparison").textContent(), /Oturum başlangıcı/);
  assert(await changesPanel.locator("#restore-file").isVisible());
  await changesPanel.locator("#changes-mode-history").click();
  await diff.locator(".insert .review-code").getByText("new", { exact: true }).waitFor();
  await changesPanel.locator("#history-from").selectOption(history[1].hash);
  await changesPanel.locator("#history-swap").click();
  await diff.locator(".delete .review-code").getByText("new", { exact: true }).waitFor();
  assert(!(await changesPanel.locator("#restore-file").isVisible()));

  fs.writeFileSync(path.join(gs.directory, "a.txt"), "staged value\n");
  inWorktree(["add", "--", "a.txt"]);
  fs.writeFileSync(path.join(gs.directory, "a.txt"), "working value  ");
  fs.mkdirSync(path.join(gs.directory, "review-draft"));
  fs.writeFileSync(path.join(gs.directory, "review-draft/draft-review.txt"), "++untracked\n");
  await changesPanel.locator("#changes-mode-git").click();
  const stagedRow = changesPanel.locator("#git-staged .file-row").filter({ hasText: "a.txt" });
  const workingRow = changesPanel.locator("#git-working .file-row").filter({ hasText: "a.txt" });
  await stagedRow.locator(".change-path").click();
  await diff.locator(".insert .review-code").getByText("staged value", { exact: true }).waitFor();
  await workingRow.locator(".change-path").click();
  await diff.locator(".review-newline").waitFor();
  assert.equal(await diff.locator(".insert mark").textContent(), "working value  ");
  assert.match(await changesPanel.locator("#change-comparison").textContent(), /Hazırlanan içerik → Çalışma alanı/);
  await changesPanel.locator("#git-working .change-path").filter({ hasText: "draft-review.txt" }).click();
  await diff.locator(".insert .review-code").getByText("++untracked", { exact: true }).waitFor();
  await changesPanel.locator("#show-commit").click();
  assert(await changesPanel.locator("#commit-message").isVisible());
  await changesPanel.locator("#show-commit").click();
  const headBeforeReview = inWorktree(["rev-parse", "HEAD"]).trim();
  await stagedRow.getByTitle("Hazırlananlardan çıkar").click();
  await changesPanel.locator("#git-staged").getByText("Henüz hazırlanmış dosya yok.").waitFor();
  await workingRow.getByTitle("Commit için hazırla").click();
  await stagedRow.locator(".change-path").waitFor();
  assert.equal(inWorktree(["rev-parse", "HEAD"]).trim(), headBeforeReview);
  inWorktree(["restore", "--source=HEAD", "--staged", "--worktree", "--", "a.txt"]);
  fs.unlinkSync(path.join(gs.directory, "review-draft/draft-review.txt"));
  fs.rmdirSync(path.join(gs.directory, "review-draft"));

  const reviewLines = Array.from({ length: 60 }, (_, i) => "context " + (i + 1));
  const reviewName = "review-context.txt";
  fs.writeFileSync(path.join(project, reviewName), reviewLines.join("\n") + "\n");
  const visualReview = await api("app", "create_session", {
    projectId: p.id, provider: "codex", name: "Diff view test",
  });
  fs.unlinkSync(path.join(project, reviewName));
  const subject = [...reviewLines];
  subject[5] = "first review edit";
  subject[49] = "second review edit";
  fs.writeFileSync(path.join(visualReview.directory, reviewName), subject.join("\n") + "\n");
  await page.evaluate(async (id) => {
    await window.workflow.refresh();
    window.workflow.selectSession(id);
    await window.workflow.openPanel("changes");
  }, visualReview.id);
  await changesPanel.locator("#changes-mode-session").waitFor();
  assert(!(await changesPanel.locator("#changes-mode-git").isVisible()));
  await changesPanel.locator("#change-list .change-path").filter({ hasText: reviewName }).click();
  await diff.locator(".review-lines .insert").first().waitFor();
  const folded = diff.locator(".review-fold").first();
  assert(!(await folded.evaluate((el) => el.open)));
  await folded.locator("summary").click();
  assert(await folded.evaluate((el) => el.open));
  await diff.getByRole("button", { name: "Sonraki değişiklik" }).click();
  assert.equal(await diff.locator(".review-position").textContent(), "1 / 2");
  await diff.getByRole("button", { name: "Sonraki değişiklik" }).click();
  assert.equal(await diff.locator(".review-position").textContent(), "2 / 2");
  await dragPanel("right", wide.width - 3);
  assert(!(await diff.getByRole("button", { name: "Yan yana" }).isVisible()));
  await page.setViewportSize({ width: 1540, height: 820 });
  await page.locator("#panel-expand").click();
  await diff.getByRole("button", { name: "Yan yana" }).click();
  assert(await diff.locator(".review-diff.split").isVisible());
  await diff.locator(".insert input").last().check();
  await changesPanel.locator("#restore-lines").click();
  await page.locator("#dialog-footer button.primary").click();
  await until(() => !fs.readFileSync(path.join(visualReview.directory, reviewName), "utf8")
    .includes("second review edit"), "selected restore from a split diff");
  assert(fs.readFileSync(path.join(visualReview.directory, reviewName), "utf8").includes("first review edit"));
  const reviewViewport = await page.context().newCDPSession(page);
  await reviewViewport.send("Emulation.clearDeviceMetricsOverride");
  await reviewViewport.detach();
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--inspector");
    localStorage.removeItem("agentloom-widths");
  });
  await api("app", "session_patch", { id: visualReview.id, archived: true });
  await page.evaluate(async (id) => {
    await window.workflow.refresh();
    window.workflow.selectSession(id);
    await window.workflow.openPanel("browser");
  }, s.id);
  console.log("PASS unified changes, Git endpoints, commit comparison, staging and Git-free review");
  inWorktree(["switch", "-c", "test/conflict-ours"]);
  for (const file of ["[ab].txt", "b.txt"]) fs.writeFileSync(path.join(gs.directory, file), file);
  state = await api("git", "state", { sessionId: gs.id });
  const staged = await api("git", "stage", {
    sessionId: gs.id, stamp: state.stamp, files: ["[ab].txt"],
  });
  assert.equal(staged.state.files.find((f) => f.path === "[ab].txt").index, "A");
  assert(staged.state.files.find((f) => f.path === "b.txt").untracked);
  fs.unlinkSync(path.join(gs.directory, "b.txt"));
  inWorktree(["mv", "a.txt", "renamed.txt"]);
  state = await api("git", "state", { sessionId: gs.id });
  assert.equal(state.files.find((f) => f.path === "renamed.txt").oldPath, "a.txt");
  const unstaged = await api("git", "stage", {
    sessionId: gs.id, stamp: state.stamp, files: ["renamed.txt"], unstage: true,
  });
  assert.equal(inWorktree(["diff", "--cached", "--name-status"]).trim(), "A\t[ab].txt");
  assert(unstaged.state.files.find((f) => f.path === "renamed.txt").untracked);
  assert.equal(unstaged.state.files.find((f) => f.path === "a.txt").work, "D");
  inWorktree(["add", "--", "a.txt", "renamed.txt"]);
  inWorktree(["commit", "-m", "Rename fixture"]);
  const rename = await api("git", "commit_files", {
    sessionId: gs.id, commit: inWorktree(["rev-parse", "HEAD"]).trim(),
  });
  assert(rename.some((f) => f.path === "a.txt" && f.status === "D"));
  assert(rename.some((f) => f.path === "renamed.txt" && f.status === "A"));
  const binary = path.join(gs.directory, "conflict.bin");
  fs.writeFileSync(binary, Buffer.from([0, 1]));
  inWorktree(["add", "conflict.bin"]);
  inWorktree(["commit", "-m", "Binary base"]);
  inWorktree(["branch", "test/conflict-theirs"]);
  const exact = Buffer.from([0, 255, 32, 13, 10, 13, 10]);
  fs.writeFileSync(binary, exact);
  inWorktree(["commit", "-am", "Binary ours"]);
  inWorktree(["switch", "test/conflict-theirs"]);
  fs.writeFileSync(binary, Buffer.from([0, 7]));
  inWorktree(["commit", "-am", "Binary theirs"]);
  inWorktree(["switch", "test/conflict-ours"]);
  const merge = cp.spawnSync("git", ["merge", "--no-edit", "test/conflict-theirs"], {
    cwd: gs.directory, windowsHide: true,
  });
  assert.equal(merge.status, 1);
  state = await api("git", "state", { sessionId: gs.id });
  assert(state.files.some((f) => f.path === "conflict.bin" && f.conflict));
  const conflict = await api("git", "conflict_details", { sessionId: gs.id, path: "conflict.bin" });
  assert.equal(conflict.text, null);
  await api("git", "conflict_resolve", {
    sessionId: gs.id, stamp: state.stamp, path: "conflict.bin", choice: "ours",
    fileStamp: conflict.hash,
  });
  assert.deepEqual(fs.readFileSync(binary), exact);
  assert.deepEqual(cp.execFileSync("git", ["show", ":conflict.bin"], { cwd: gs.directory }), exact);
  inWorktree(["merge", "--abort"]);
  inWorktree(["switch", gs.branch]);
  console.log("PASS worktree, stage, commit, branches and two-commit diff");

  const shaRepo = path.join(temporary, "sha256-project");
  git(["init", "--object-format=sha256", shaRepo]);
  const inShaRepo = (args) => git(["-C", shaRepo, ...args]);
  inShaRepo(["config", "user.name", "Workflow Test"]);
  inShaRepo(["config", "user.email", "test@localhost"]);
  const frontend = path.join(shaRepo, "frontend");
  fs.mkdirSync(frontend);
  fs.writeFileSync(path.join(shaRepo, "root.txt"), "repository root\n");
  fs.writeFileSync(path.join(frontend, "app.txt"), "initial frontend\n");
  fs.writeFileSync(path.join(frontend, "deleted.txt"), "delete in working copy\n");
  inShaRepo(["add", "--", "."]);
  inShaRepo(["-c", "core.hooksPath=", "commit", "-m", "SHA-256 root"]);
  const shaHead = inShaRepo(["rev-parse", "HEAD"]).trim();
  assert.equal(shaHead.length, 64);
  fs.writeFileSync(path.join(frontend, "app.txt"), "dirty frontend\n");
  fs.unlinkSync(path.join(frontend, "deleted.txt"));
  const nestedProject = await api("app", "add_project", { directory: frontend });
  const nested = await api("app", "create_session", {
    projectId: nestedProject.id,
    provider: "codex",
    name: "Nested Git test",
  });
  assert.equal(nested.workspaceKind, "worktree");
  assert.equal(path.basename(nested.directory), "frontend");
  assert.equal(fs.readFileSync(path.join(nested.directory, "app.txt"), "utf8"), "dirty frontend\n");
  assert(!fs.existsSync(path.join(nested.directory, "deleted.txt")));
  assert(!fs.existsSync(path.join(nested.directory, "root.txt")));
  assert.equal(fs.readFileSync(path.join(nested.directory, "..", "root.txt"), "utf8").trim(), "repository root");
  const nestedContext = { sessionId: nested.id };
  const rootFiles = await api("git", "commit_files", { ...nestedContext, commit: shaHead });
  assert.deepEqual(rootFiles, [
    { path: "frontend/app.txt", status: "A" },
    { path: "frontend/deleted.txt", status: "A" },
    { path: "root.txt", status: "A" },
  ]);
  const rootDiff = await api("git", "commit_diff", {
    ...nestedContext, commit: shaHead, path: "frontend/app.txt",
  });
  assert(rootDiff.patch.includes("+initial frontend"));
  const nestedState = await api("git", "state", nestedContext);
  assert.deepEqual(nestedState.files.map((file) => file.path), ["frontend/app.txt", "frontend/deleted.txt"]);
  const stagedNested = await api("git", "stage", {
    ...nestedContext, stamp: nestedState.stamp, files: ["frontend/app.txt"],
  });
  const inNested = (args) => git(["-C", nested.directory, ...args]);
  inNested(["switch", "-c", "test/externally-switched"]);
  const externallySwitched = await api("git", "state", nestedContext);
  assert.equal(externallySwitched.head, stagedNested.state.head);
  assert.deepEqual(externallySwitched.files, stagedNested.state.files);
  assert.notEqual(externallySwitched.stamp, stagedNested.state.stamp);
  for (const action of ["commit", "push"]) {
    await assert.rejects(api("git", action, {
      ...nestedContext, stamp: stagedNested.state.stamp, message: "Wrong branch",
    }), /Git durumu değişti/);
  }
  assert.equal(inNested(["rev-parse", "HEAD"]).trim(), shaHead);
  assert.equal(externallySwitched.files[0].index, "M");
  console.log("PASS nested worktree layout, stale commit/push rejection and SHA-256 root diff");

  const originalBranch = git(["branch", "--show-current"]).trim();
  git(["switch", "-c", "feature/direct-mode"]);
  const worktrees = git(["worktree", "list", "--porcelain"]);
  await page.evaluate((id) => window.workflow.selectProject(id), gp.id);
  await page.locator("#new-session").click();
  const newSession = page.locator("#dialog");
  const workspaceChoice = newSession.getByLabel("Çalışma alanı", { exact: true });
  assert.equal(await workspaceChoice.inputValue(), "isolated");
  await workspaceChoice.selectOption("direct");
  await newSession.getByText(/Seçili dal feature\/direct-mode/).waitFor();
  await newSession.getByLabel("Oturum adı").fill("Direct folder test");
  await newSession.getByRole("button", { name: "Oturumu aç" }).click();
  await newSession.waitFor({ state: "hidden" });
  const direct = (await api("app", "state")).sessions.find(
    (item) => item.name === "Direct folder test",
  );
  assert.equal(direct.workspaceKind, "direct");
  assert.equal(fs.realpathSync(direct.directory), fs.realpathSync(gitProject));
  assert.equal(direct.branch, "feature/direct-mode");
  assert.equal(git(["worktree", "list", "--porcelain"]), worktrees);
  const directRun = await api("terminal", "start", { id: direct.id });
  pids.push(directRun.pid);
  await api("terminal", "write", {
    id: direct.id,
    runId: directRun.runId,
    data: "write-workspace-marker\r",
  });
  const directMarker = "direct-session-marker.txt";
  await until(() => fs.existsSync(path.join(gitProject, directMarker)), "direct terminal writes into project");
  assert.equal(fs.existsSync(path.join(gs.directory, directMarker)), false);
  assert((await api("files", "changes", { sessionId: direct.id })).some(
    (item) => item.path === directMarker && item.status === "A",
  ));
  await assert.rejects(api("files", "transfer_list", { sessionId: direct.id }), /zaten proje klasöründe/);
  await page.evaluate(() => window.workflow.openPanel("changes"));
  assert.equal(await page.locator("#transfer-open").isVisible(), false);
  assert.deepEqual(await api("history", "discover", { id: direct.id }), { found: false });
  let directGit = await api("git", "state", { sessionId: direct.id });
  assert.equal(directGit.branch, "feature/direct-mode");
  await api("git", "stage", {
    sessionId: direct.id,
    stamp: directGit.stamp,
    files: [directMarker],
  });
  directGit = await api("git", "state", { sessionId: direct.id });
  await api("git", "commit", {
    sessionId: direct.id,
    stamp: directGit.stamp,
    message: "Direct folder test commit",
  });
  assert.equal(git(["log", "-1", "--format=%s"]).trim(), "Direct folder test commit");
  assert.equal(git(["log", "-1", "--format=%s", gs.branch]).trim(), "Second test");
  const directFile = { sessionId: direct.id, path: "a.txt" };
  await saveText(directFile, "Doğrudan klasör\n");
  assert.equal(fs.readFileSync(path.join(gitProject, "a.txt"), "utf8").trim(), "Doğrudan klasör");
  await saveText(directFile, "initial\n");
  const { revision: directRevision } = await api("files", "edit_read", directFile);
  git(["switch", originalBranch]);
  await assert.rejects(api("files", "edit_save", {
    ...directFile, revision: directRevision, text: "wrong branch\n",
  }), /seçili Git dalı değişti/);
  assert.equal((await api("git", "state", { sessionId: direct.id })).branch, originalBranch);
  await assert.rejects(api("files", "restore", {
    sessionId: direct.id, path: directMarker, stamp: null,
  }), /oturumun açıldığı Git dalına dön/);
  const conversationLogs = path.join(data, "test-codex-home", "sessions");
  fs.mkdirSync(conversationLogs, { recursive: true });
  for (const id of ["conversation-a", "conversation-b"]) {
    fs.writeFileSync(path.join(conversationLogs, id + ".jsonl"), JSON.stringify({
      type: "session_meta", payload: { id, cwd: direct.directory, timestamp: new Date().toISOString() },
    }) + "\n");
  }
  const bindDirect = (conversationId) => api("history", "bind", { id: direct.id, conversationId });
  await bindDirect("conversation-a");
  await assert.rejects(bindDirect("conversation-b"), /önce oturumu durdur/);
  const bound = (await api("app", "state")).sessions.find((item) => item.id === direct.id);
  assert.equal(bound.conversationId, "conversation-a");
  assert.equal(bound.runId, directRun.runId);
  const linkArgs = { source: gs.id, target: direct.id, read: true, files: true, work: true };
  const outgoing = await api("app", "link", linkArgs);
  const incoming = await api("app", "link", { source: direct.id, target: gs.id, read: true, files: true, work: true });
  await api("app", "session_patch", { id: gs.id, position: { x: 40, y: 50 } });
  await api("app", "session_patch", { id: direct.id, position: { x: 40, y: 630 } });
  await page.locator("#view-map").click();
  await page.locator("#fit").click();
  const outgoingBadge = page.locator(`[data-link-id="${outgoing.id}"]`);
  const incomingBadge = page.locator(`[data-link-id="${incoming.id}"]`);
  await outgoingBadge.waitFor({ state: "visible" });
  await incomingBadge.waitFor({ state: "visible" });
  const linkTooltip = page.locator(".link-tooltip");
  await linkTooltip.waitFor({ state: "hidden" });
  await outgoingBadge.hover();
  await linkTooltip.getByText("Konuşma · Dosya · İş", { exact: true }).waitFor();
  await page.locator("#fit").hover();
  await linkTooltip.waitFor({ state: "hidden" });
  await outgoingBadge.click();
  await dialog.getByText("Oturum bağlantısı").waitFor();
  await dialog.getByRole("button", { name: "Vazgeç" }).click();
  await dialog.waitFor({ state: "hidden" });
  async function assertSeparateBadges() {
    const one = await outgoingBadge.boundingBox(), two = await incomingBadge.boundingBox();
    assert(one.x + one.width <= two.x || two.x + two.width <= one.x ||
      one.y + one.height <= two.y || two.y + two.height <= one.y, "reciprocal permission labels have separate hit areas");
  }
  await assertSeparateBadges();
  assert(!(await outgoingBadge.getAttribute("aria-label")).includes("Yeniden onay"));
  const mapLinkRun = await api("terminal", "start", { id: gs.id });
  pids.push(mapLinkRun.pid);
  const readLinkedFile = () => mcp(gs.id, "read_files", { target: direct.id, paths: ["a.txt"] });
  assert((await readLinkedFile()).result?.[0]?.content?.text);
  await api("terminal", "stop", { id: direct.id, runId: directRun.runId });
  await until(async () => !(await api("app", "state")).active.some((item) => item.id === direct.id), "direct session stop");
  assert.equal((await bindDirect("conversation-b")).conversationId, "conversation-b");
  const staleCatalog = await mcp(gs.id, "session_catalog");
  assert.equal(staleCatalog.result[0].needsReapproval, true);
  assert.match((await readLinkedFile()).error, /bağlantı izinlerini yeniden kaydet/);
  await outgoingBadge.locator(".link-warning-mark").waitFor();
  await incomingBadge.locator(".link-warning-mark").waitFor();
  while (parseInt(await page.locator("#zoom").textContent(), 10) > 40) {
    await page.locator("#zoom-out").click();
  }
  await assertSeparateBadges();
  await changeLanguage("en");
  await outgoingBadge.locator(".link-warning-mark").waitFor();
  await outgoingBadge.hover();
  await linkTooltip.getByText("Conversation · Files · Work", { exact: true }).waitFor();
  await linkTooltip.getByText("Reapproval required", { exact: true }).waitFor();
  assert.match(await outgoingBadge.getAttribute("aria-label"), /Reapproval required/);
  await page.keyboard.press("Escape");
  await linkTooltip.waitFor({ state: "hidden" });
  await assertSeparateBadges();
  await changeLanguage("tr");
  await outgoingBadge.locator(".link-warning-mark").waitFor();
  await outgoingBadge.press("Enter");
  await dialog.getByText(/bir oturumun konuşması değişti/).waitFor();
  await dialog.getByRole("button", { name: "Yeniden onayla" }).click();
  await dialog.waitFor({ state: "hidden" });
  const newLink = (await api("app", "state")).links.find((link) => link.source === gs.id && link.target === direct.id);
  assert.equal(newLink.needsReapproval, false);
  await until(async () => await page.evaluate(() => document.activeElement?.dataset.linkId) === newLink.id, "focus returns to the reapproved map link");
  assert.equal((await mcp(gs.id, "session_catalog")).result[0].needsReapproval, false);
  assert((await readLinkedFile()).result?.[0]?.content?.text);
  await incomingBadge.locator(".link-warning-mark").waitFor();
  await api("app", "unlink", { id: newLink.id });
  await api("app", "unlink", { id: incoming.id });
  await api("terminal", "stop", { id: gs.id, runId: mapLinkRun.runId });
  console.log("PASS directional map permissions, reapproval marker, MCP rejection and reapproval");
  console.log("PASS direct session UI, terminal, commit, checkout safety and conversation binding");

  await page.evaluate((id) => window.workflow.selectSession(id), s.id);
  await page.evaluate(() => window.workflow.openPanel("browser"));
  const previewPort = await freePort();
  const previewUrl = "http://127.0.0.1:" + previewPort + "/";
  const previewScript = path.join(s.directory, "workflow-preview-test.cjs");
  fs.writeFileSync(
    previewScript,
    'const fs = require("node:fs");' +
      'const marker = fs.readFileSync("workflow-preview-marker.txt", "utf8");' +
      'require("node:http").createServer((req,res) => res.end(marker)).listen(' +
      'Number(process.env.WORKFLOW_PREVIEW_PORT), "127.0.0.1");',
  );
  fs.writeFileSync(
    path.join(s.directory, "workflow-preview-marker.txt"),
    "Session workspace preview",
  );
  const previewCommand =
    "& '" +
    process.execPath.replaceAll("'", "''") +
    "' .\\workflow-preview-test.cjs";
  await page.evaluate((id) => window.workflow.selectSession(id), s.id);
  await page.locator("#view-focus").click();
  const previewButton = page.locator(
    '.session-card[data-id="' + s.id + '"] .preview-button',
  );
  await previewButton.click();
  const previewModal = page.locator("#dialog");
  await previewModal.getByLabel("Önizleme komutu").fill(previewCommand);
  await previewModal.getByLabel("Yerel adres").fill(address);
  await previewModal.getByRole("button", { name: "Önizlemeyi başlat" }).click();
  await previewModal
    .locator(".dialog-error")
    .filter({ hasText: /Port .* dolu/ })
    .waitFor();
  assert.equal(await api("preview", "status", { sessionId: s.id }), null);
  await previewModal.getByLabel("Yerel adres").fill(previewUrl);
  await previewModal.getByRole("button", { name: "Önizlemeyi başlat" }).click();
  const preview = await until(
    async () => {
      const run = await api("preview", "status", { sessionId: s.id });
      if (run?.state === "error") throw Error(run.message + "\n" + run.log);
      return run?.state === "ready" && run.pageId ? run : null;
    },
    "preview ready",
    15000,
  );
  await until(async () => {
    const read = await api("browser", "read", {
      sessionId: s.id,
      pageId: preview.pageId,
    });
    return read.text.includes("Session workspace preview");
  }, "preview belongs to session workspace");
  await page.evaluate(() => window.workflow.openPanel("browser"));
  await until(
    async () => (await page.locator("#address").inputValue()) === previewUrl,
    "preview shown in browser panel",
  );
  await previewButton.click();
  await previewModal.getByRole("button", { name: "Önizlemeyi durdur" }).click();
  assert.equal(
    (await api("preview", "status", { sessionId: s.id })).state,
    "stopped",
  );
  await until(async () => {
    try {
      await fetch(previewUrl);
      return false;
    } catch {
      return true;
    }
  }, "preview process and server stopped");
  await api("browser", "close", { sessionId: s.id, pageId: preview.pageId });
  console.log(
    "PASS session preview starts in its own workspace, opens its browser and protects occupied ports",
  );
  const browserPage = await api("browser", "open", {
    sessionId: s.id,
    url: address,
    newTab: true,
  });
  await until(async () => {
    const r = await api("browser", "read", {
      sessionId: s.id,
      pageId: browserPage.id,
    });
    return r.elements.some((e) => e.text === "Save");
  }, "embedded page");
  const read = await api("browser", "read", {
    sessionId: s.id,
    pageId: browserPage.id,
    screenshot: true,
  });
  assert(read.screenshot.startsWith("data:image/png;base64,"));
  const name = read.elements.find(
      (e) => e.tag === "input" && e.type === "text",
    ),
    save = read.elements.find((e) => e.text === "Save");
  await api("browser", "action", {
    sessionId: s.id,
    pageId: browserPage.id,
    action: "fill",
    ref: name.ref,
    documentId: read.documentId,
    text: "Native Rust",
  });
  await api("browser", "action", {
    sessionId: s.id,
    pageId: browserPage.id,
    action: "click",
    ref: save.ref,
    documentId: read.documentId,
  });
  let reread = await api("browser", "read", {
    sessionId: s.id,
    pageId: browserPage.id,
  });
  assert(reread.text.includes("Native Rust"));
  await assert.rejects(
    api("browser", "action", {
      sessionId: s.id,
      pageId: browserPage.id,
      action: "click",
      ref: save.ref,
      documentId: "stale",
    }),
  );
  const pickButton = page.locator("#browser-pick");
  await pickButton.click();
  await until(
    async () => (await pickButton.getAttribute("aria-pressed")) === "true",
    "picker button active",
  );
  await pickButton.click();
  await until(
    async () => (await pickButton.getAttribute("aria-pressed")) === "false",
    "picker button canceled",
    10000,
  );
  assert.equal(
    (await api("browser", "poll", { sessionId: s.id, pageId: browserPage.id }))
      .picking,
    false,
  );
  await pickButton.click();
  await until(
    async () => (await pickButton.getAttribute("aria-pressed")) === "true",
    "picker active for main Escape",
  );
  await page.keyboard.press("Escape");
  await until(
    async () =>
      !(
        await api("browser", "poll", {
          sessionId: s.id,
          pageId: browserPage.id,
        })
      ).picking,
    "main Escape canceled",
  );
  await api("browser", "pick", { sessionId: s.id, pageId: browserPage.id });
  await api("browser", "action", {
    sessionId: s.id,
    pageId: browserPage.id,
    action: "key",
    key: "Escape",
  });
  await until(
    async () =>
      !(
        await api("browser", "poll", {
          sessionId: s.id,
          pageId: browserPage.id,
        })
      ).picking,
    "native Escape canceled",
  );
  await api("browser", "pick", { sessionId: s.id, pageId: browserPage.id });
  await api("browser", "action", {
    sessionId: s.id,
    pageId: browserPage.id,
    action: "click",
    x: save.bounds.x + save.bounds.width / 2,
    y: save.bounds.y + save.bounds.height / 2,
  });
  const concurrentPicks = await Promise.all(
    Array.from({ length: 3 }, () =>
      api("browser", "poll", { sessionId: s.id, pageId: browserPage.id }),
    ),
  );
  assert(
    new Set(concurrentPicks.filter((p) => p.picked).map((p) => p.picked.id))
      .size <= 1,
    "parallel polls preserve the same selection identity",
  );
  const picked = await until(async () => {
    const r = await api("browser", "poll", {
      sessionId: s.id,
      pageId: browserPage.id,
    });
    return r.picked ? r : null;
  }, "native element selection");
  assert(picked.picked.html.includes("button"));
  assert.equal(picked.picking, false);
  const afterPickRead = await api("browser", "read", {
    sessionId: s.id,
    pageId: browserPage.id,
  });
  const afterPickName = afterPickRead.elements.find(
      (e) => e.tag === "input" && e.type === "text",
    ),
    afterPickSave = afterPickRead.elements.find((e) => e.text === "Save");
  await api("browser", "action", {
    sessionId: s.id,
    pageId: browserPage.id,
    action: "fill",
    ref: afterPickName.ref,
    documentId: afterPickRead.documentId,
    text: "After picker",
  });
  await api("browser", "action", {
    sessionId: s.id,
    pageId: browserPage.id,
    action: "click",
    ref: afterPickSave.ref,
    documentId: afterPickRead.documentId,
  });
  assert(
    (
      await api("browser", "read", { sessionId: s.id, pageId: browserPage.id })
    ).text.includes("After picker"),
    "native page receives ordinary clicks after selection",
  );
  await api("browser", "pick", { sessionId: s.id, pageId: browserPage.id });
  await api("browser", "cancel_pick", {
    sessionId: s.id,
    pageId: browserPage.id,
  });
  assert.equal(
    (await api("browser", "poll", { sessionId: s.id, pageId: browserPage.id }))
      .picked.id,
    picked.picked.id,
    "cancel keeps the prior selection",
  );
  await api("browser", "clear_pick", {
    sessionId: s.id,
    pageId: browserPage.id,
    pickId: picked.picked.id,
  });
  const cleared = await api("browser", "poll", {
    sessionId: s.id,
    pageId: browserPage.id,
  });
  assert.equal(cleared.picked, null);
  console.log(
    "PASS embedded WebView2 CDP, screenshot, fill, click, native element picker and clear",
  );
  const second = await api("browser", "open", {
    sessionId: s.id,
    url: address + "/api",
    newTab: true,
  });
  await until(async () => {
    const r = await api("browser", "read", {
      sessionId: s.id,
      pageId: second.id,
    });
    return r.json?.ready;
  }, "JSON page");
  assert.equal(
    (await api("browser", "tabs", { sessionId: s.id })).tabs.length,
    2,
  );
  await api("browser", "close", { sessionId: s.id, pageId: second.id });
  await api("app", "link", {
    source: s.id,
    target: sessions[1].id,
    read: true,
    files: true,
    work: true,
  });
  await stdioMcp(s.id);
  await stdioMcp(s.id, true);
  const catalog = await mcp(s.id, "session_catalog");
  assert.equal(catalog.result.length, 1);
  const context = await mcp(s.id, "read_files", {
    target: sessions[1].id,
    paths: ["sample.txt"],
  });
  assert(context.result[0].content.text.includes("beta"));
  const shareRoot = sessions[1].directory;
  const credentialFixture = randomBytes(16).toString("hex");
  fs.writeFileSync(path.join(project, ".workflowignore"), "/private-note.txt\n");
  fs.writeFileSync(path.join(shareRoot, "private-note.txt"), "ignored fixture\n");
  fs.writeFileSync(path.join(shareRoot, "conn.php___"), "backup fixture\n");
  fs.writeFileSync(path.join(shareRoot, "sample.conf"), "$password = '" + credentialFixture + "';\n");
  const warning = await api("app", "sharing_warnings", { sessionId: sessions[1].id });
  assert.deepEqual(warning.files, ["conn.php___", "sample.conf"]);
  assert(!JSON.stringify(warning).includes(credentialFixture));
  for (const name of ["private-note.txt", "conn.php___", "sample.conf"]) {
    const result = await mcp(s.id, "read_files", { target: sessions[1].id, paths: ["sample.txt", name] });
    assert(result.error && !result.result);
    assert(!JSON.stringify(result).includes(credentialFixture));
  }
  const visibleChanges = await mcp(s.id, "read_files", { target: sessions[1].id });
  assert(!visibleChanges.result.some((change) => ["private-note.txt", "conn.php___", "sample.conf"].includes(change.path)));
  for (const name of ["private-note.txt", "conn.php___", "sample.conf"])
    fs.unlinkSync(path.join(shareRoot, name));
  fs.unlinkSync(path.join(project, ".workflowignore"));
  console.log("PASS MCP denies protected paths and credential content, and local scan returns filenames only");
  const denied = await mcp(s.id, "read_context", { target: sessions[2].id });
  assert(denied.error);
  const bad = await mcp(s.id, "session_catalog", {}, { token: randomBytes(24).toString("hex") });
  assert(bad.closed);
  const job = await mcp(s.id, "request_work", {
    target: sessions[1].id,
    instruction: "Review the example",
  });
  assert.equal(job.result.state, "pending");
  const targetId = sessions[1].id;
  await page.evaluate(async (id) => {
    await window.workflow.refresh();
    window.workflow.selectSession(id);
    await window.workflow.openPanel("links");
  }, targetId);
  const targetInput = page.locator(`[data-id="${targetId}"] .xterm-helper-textarea`);
  const acceptJob = page.getByRole("button", { name: "Kabul et · taslağa ekle", exact: true });
  await until(() => page.evaluate(id => {
    const view = window.workflow.views.get(id);
    return view?.ready && !view.replaying && !view.hasPendingInput();
  }, targetId), "selected terminal view attached before typing");
  assert.equal(await page.evaluate(id => window.workflow.views.get(id).inputDraft, targetId), "");
  await targetInput.pressSequentially("Existing draft");
  await until(() => page.evaluate((id) => {
    const view = window.workflow.views.get(id);
    return view.inputDraft === "Existing draft" && !view.hasPendingInput();
  }, targetId), "queued terminal draft written");
  await acceptJob.click();
  await page.locator("#toast").getByText(/giriş taslağını temizle/).waitFor();
  assert.equal((await api("app", "state")).jobs.find((entry) => entry.id === job.result.id).state, "pending");
  assert.equal(await page.evaluate((id) => window.workflow.views.get(id).inputDraft, targetId), "Existing draft");
  await assert.rejects(api("app", "job", {
    id: job.result.id, decision: "accept", runId: "stale-run",
  }), /Oturum çalıştırması değişti/);
  await targetInput.press("Enter");
  await until(() => page.evaluate((id) => {
    const view = window.workflow.views.get(id);
    return !view.inputDraft && !view.hasPendingInput();
  }, targetId), "terminal draft submitted before accepting work");
  await acceptJob.click();
  await until(() => page.evaluate(
    (id) => window.workflow.views.get(id).inputDraft.includes("Review the example"), targetId,
  ), "accepted request inserted as a terminal draft");
  assert.equal((await api("app", "state")).jobs.find((entry) => entry.id === job.result.id).state, "accepted");
  const targetTranscript = path.join(data, "test-input", "claude.txt");
  assert(!fs.readFileSync(targetTranscript, "utf8").includes("Review the example"));
  await targetInput.press("Enter");
  await until(() => fs.readFileSync(targetTranscript, "utf8").includes("Review the example"), "submitted work request");
  const reported = await mcp(sessions[1].id, "report_result", {
    requestId: job.result.id,
    result: "Reviewed",
  });
  assert.equal(reported.result.state, "completed");
  const result = await mcp(s.id, "read_result", { requestId: job.result.id });
  assert.equal(result.result.result, "Reviewed");
  await page.evaluate(async (id) => {
    window.workflow.selectSession(id);
    await window.workflow.openPanel("browser");
  }, s.id);
  await api("app", "session_patch", { id: s.id, browserAccess: false });
  assert((await mcp(s.id, "browser_read", { pageId: browserPage.id })).error);
  await api("app", "session_patch", { id: s.id, browserAccess: true });
  const openedByAgent = await mcp(s.id, "browser_open", {
    url: address + "?trace=private-query",
  });
  assert(openedByAgent.result.id);
  const tracedPage = openedByAgent.result.id;
  const info = await until(async () => {
    const r = await mcp(s.id, "browser_read", { pageId: tracedPage });
    return r.result?.elements.some((e) => e.text === "Save") ? r.result : null;
  }, "agent browser page loaded");
  const traceInput = info.elements.find(
    (e) => e.tag === "input" && e.type === "text",
  );
  const traceSave = info.elements.find((e) => e.text === "Save");
  assert(
    (
      await mcp(s.id, "browser_action", {
        pageId: tracedPage,
        action: "fill",
        ref: traceInput.ref,
        documentId: info.documentId,
        text: "Trace secret input",
      })
    ).result.done,
  );
  assert(
    (
      await mcp(s.id, "browser_action", {
        pageId: tracedPage,
        action: "click",
        ref: traceSave.ref,
        documentId: info.documentId,
      })
    ).result.done,
  );
  assert.equal(
    (
      await mcp(s.id, "browser_assert", {
        pageId: tracedPage,
        check: "text_contains",
        expected: "Trace secret input",
        label: "Saved name is visible",
      })
    ).result.passed,
    true,
  );
  await page.evaluate(async (sid) => {
    window.workflow.selectSession(sid);
    await window.workflow.openPanel("browser");
  }, s.id);
  assert.equal(
    (
      await mcp(s.id, "browser_assert", {
        pageId: tracedPage,
        check: "text_contains",
        expected: "This text is absent",
        label: "Missing text",
        timeoutMs: 0,
      })
    ).result.passed,
    false,
  );
  const steps = await api("browser", "trace", { sessionId: s.id });
  assert.deepEqual(
    steps.map((step) => step.operation),
    ["open", "fill", "click", "text_contains", "text_contains"],
  );
  assert.equal(steps[2].detail, "Save");
  assert.equal(steps[4].hasImage, true);
  assert(!JSON.stringify(steps).includes("Trace secret input"));
  assert(!JSON.stringify(steps).includes("private-query"));
  await page.locator("#browser-trace").click();
  const timeline = page.locator("#dialog .trace-list");
  await timeline.getByText("✓ Doğrulandı", { exact: true }).waitFor();
  await timeline.getByText("× Başarısız", { exact: true }).waitFor();
  await timeline.getByRole("button", { name: "Hata ekranını göster" }).click();
  await timeline.locator("img").waitFor({ state: "visible" });
  await page.locator("#dialog-close").click();
  fs.writeFileSync(path.join(s.directory, "summary-test.txt"), "Oturum farkı\n");
  await page.locator("#view-map").click();
  await page.evaluate((sid) => window.workflow.selectSession(sid, true), s.id);
  await page.locator(`[data-id="${s.id}"]`).getByRole("button", { name: "Özet", exact: true }).click();
  const summary = page.locator("#panel-summary");
  await page.locator("#edge-lines .edge.edge-focused").waitFor({ state: "attached" });
  await summary.locator("#summary-links button").first().waitFor();
  await summary
    .getByText("1 başarılı · 1 başarısız · 5 tarayıcı adımı", { exact: true })
    .waitFor();
  await summary.getByRole("button", { name: /summary-test\.txt/ }).click();
  await summary.locator("#summary-diff .insert")
    .getByText("Oturum farkı", { exact: true }).waitFor();
  await summary.locator("#summary-trace")
    .getByRole("button", { name: "Hata ekranını göster" }).click();
  await summary.locator("#summary-trace img").waitFor();
  await api("browser", "close", { sessionId: s.id, pageId: tracedPage });
  console.log(
    "PASS agent browser timeline records actions, assertions and failure screenshot",
  );
  console.log(
    "PASS source-owned MCP access, links, task results, invalid token and browser revocation",
  );
  if (process.env.WORKFLOW_TEST_CHROME !== "0") {
    const chrome = await api("browser", "open", {
      sessionId: s.id,
      url: address,
      mode: "chrome",
      newTab: true,
    });
    const cr = await until(async () => {
      const r = await api("browser", "read", {
        sessionId: s.id,
        pageId: chrome.id,
      });
      return r.elements.length ? r : null;
    }, "Chrome");
    assert(cr.elements.some((e) => e.text === "Save"));
    const chromeName = cr.elements.find((e) => e.tag === "input" && e.type === "text");
    const chromeNote = cr.elements.find((e) => e.text === "Note");
    const target = { sessionId: s.id, pageId: chrome.id, documentId: cr.documentId };
    await api("browser", "action", { ...target, action: "click", ref: chromeName.ref });
    await api("browser", "action", { ...target, action: "type", ref: chromeNote.ref, text: "Targeted" });
    const focused = await api("browser", "read", { sessionId: s.id, pageId: chrome.id });
    assert.equal(focused.elements.find((e) => e.text === "Note").value, "Targeted");
    assert.equal(focused.elements.find((e) => e.tag === "input" && e.type === "text").value, "");
    await api("browser", "pick", { sessionId: s.id, pageId: chrome.id });
    const chromePort = fs
      .readFileSync(
        path.join(data, "chrome-profiles", s.id, "DevToolsActivePort"),
        "utf8",
      )
      .split(/\r?\n/)[0];
    const chromeDebug = await playwright.chromium.connectOverCDP(
      "http://127.0.0.1:" + chromePort,
    );
    const cp = chromeDebug
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => p.url().startsWith(address));
    await cp.locator("#save").click();
    const picked = await until(async () => {
      const r = await api("browser", "poll", {
        sessionId: s.id,
        pageId: chrome.id,
      });
      return r.picked ? r : null;
    }, "Chrome picker");
    await api("browser", "pick", { sessionId: s.id, pageId: chrome.id });
    await cp.keyboard.press("Escape");
    await until(
      async () =>
        !(await api("browser", "poll", { sessionId: s.id, pageId: chrome.id }))
          .picking,
      "Chrome Escape canceled",
    );
    await api("browser", "pick", { sessionId: s.id, pageId: chrome.id });
    const canceledChrome = await api("browser", "cancel_pick", {
      sessionId: s.id,
      pageId: chrome.id,
    });
    assert.equal(canceledChrome.picking, false);
    assert.equal(canceledChrome.picked.id, picked.picked.id);
    await cp.locator("#name").fill("After Chrome picker");
    await cp.locator("#save").click();
    assert.equal(
      await cp.locator("#result").textContent(),
      "After Chrome picker",
    );
    await api("browser", "clear_pick", {
      sessionId: s.id,
      pageId: chrome.id,
      pickId: picked.picked.id,
    });
    await api("browser", "close", { sessionId: s.id, pageId: chrome.id });
    await chromeDebug
      .newBrowserCDPSession()
      .then((c) => c.send("Browser.close"))
      .catch(() => {});
    await chromeDebug.close();
    console.log("PASS installed Chrome, page reading, picker and clear");
  }
  if (!(await page.locator("#provider-cards").isVisible()))
    await page.locator("#show-providers").click();
  fs.writeFileSync(path.join(usageRoot, "auth-status.json"), JSON.stringify(usageAuth));
  const addedAccounts = {};
  for (const [provider, defaultQuota, managedQuota] of [
    ["codex", 75, 60],
    ["claude", 85, 70],
    ["copilot", 40, 70],
  ]) {
    const card = page.locator(`.provider-card[data-provider="${provider}"]`);
    const accountName = "İş " + provider;
    await card.getByRole("button", { name: "Hesaplar", exact: true }).click();
    await dialog.getByPlaceholder("Örn. İş").fill(accountName);
    await dialog.getByRole("button", { name: "Hesap ekle", exact: true }).click();
    await dialog.getByText("Sağlayıcının giriş adımlarını takip et.").waitFor();
    const signingIn = (await api("app", "providers")).find(p => p.id === provider).accounts.find(a => a.name === accountName);
    await assert.rejects(api("app", "provider_account_remove", { provider, accountId: signingIn.id }), /giriş işlemini tamamla veya kapat/);
    await dialog.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type("connect");
    await page.keyboard.press("Enter");
    await dialog.getByText("Hesap bağlı.", { exact: true }).waitFor();
    await dialog.locator("#dialog-footer button").click();
    const { accounts } = (await api("app", "providers")).find((p) => p.id === provider);
    assert.equal(accounts[0].id, "default");
    const account = accounts.find((a) => a.name === accountName);
    assert(account?.verified);
    addedAccounts[provider] = account.id;
    const quota = async (accountId) =>
      (await api("app", "provider_usage", { provider, accountId })).windows[0].remainingPercent;
    assert.equal(await quota("default"), defaultQuota);
    assert.equal(await quota(account.id), managedQuota);
    await card.locator(`[data-account-id="${account.id}"] .usage-window`).first().waitFor();
    assert.equal(
      await card.locator(`[data-account-id="${account.id}"] [aria-valuenow]`).first().getAttribute("aria-valuenow"),
      String(managedQuota),
    );
    let session;
    if (provider === "claude") {
      await page.evaluate((id) => window.workflow.selectProject(id), p.id);
      await page.locator("#new-session").click();
      await dialog.getByRole("button", { name: /Claude Code/ }).click();
      const choice = dialog.getByLabel("Hesap", { exact: true });
      assert.equal(await choice.inputValue(), "default");
      await choice.selectOption(account.id);
      await dialog.getByLabel("Oturum adı").fill(accountName);
      await dialog.getByRole("button", { name: "Oturumu aç" }).click();
      await dialog.waitFor({ state: "hidden" });
      session = (await api("app", "state")).sessions.find((s) => s.name === accountName);
      assert.equal(session.accountId, account.id);
    } else {
      session = await api("app", "create_session", {
        projectId: p.id, provider, accountId: account.id, name: accountName,
      });
    }
    const run = await api("terminal", "start", { id: session.id });
    pids.push(run.pid);
    await until(async () => {
      const attached = await api("terminal", "attach", { id: session.id });
      return Buffer.from(attached.data, "base64").toString().includes("Account: " + account.id);
    }, provider + " selected account PTY");
    await assert.rejects(api("app", "provider_account_remove", { provider, accountId: account.id }), /çalışan oturumları durdur/);
    await assert.rejects(api("app", "provider_account_remove", { provider, accountId: "default" }), /Varsayılan hesap/);
    await card.getByRole("button", { name: "Hesaplar", exact: true }).click();
    assert(await dialog.locator(`[data-account-id="${account.id}"]`).getByRole("button", { name: "Kaldır", exact: true }).isDisabled());
    assert.equal(await dialog.locator('[data-account-id="default"]').getByRole("button", { name: "Kaldır", exact: true }).count(), 0);
    await dialog.locator("#dialog-footer button").click();
    await api("terminal", "stop", { id: session.id, runId: run.runId });
    await until(async () => !(await api("app", "state")).active.some(a => a.id === session.id), "account session stopped");
    const variable = { codex: "CODEX_HOME", claude: "CLAUDE_CONFIG_DIR", copilot: "COPILOT_HOME" }[provider];
    const accountDirectory = path.join(data, "accounts", variable, account.id);
    const conversationId = require("crypto").randomUUID();
    const logDirectory = path.join(accountDirectory, { codex: "sessions", claude: "projects", copilot: "session-state" }[provider]);
    fs.mkdirSync(logDirectory, { recursive: true });
    const metadata = provider === "codex"
      ? { type: "session_meta", payload: { id: conversationId, cwd: session.directory, timestamp: new Date().toISOString() } }
      : provider === "claude" ? { sessionId: conversationId, cwd: session.directory }
      : { type: "session.start", data: { sessionId: conversationId, cwd: session.directory } };
    const historyMessage = provider === "copilot" ? { type: "user.message", data: { content: "Synthetic preserved history" } } : { role: "user", content: "Synthetic preserved history" };
    fs.writeFileSync(path.join(logDirectory, conversationId + ".jsonl"), [metadata, historyMessage].map(v => JSON.stringify(v)).join("\n") + "\n");
    await api("history", "bind", { id: session.id, conversationId });
    const retainedSession = (await api("app", "state")).sessions.find(s => s.id === session.id);
    const fileHashes = (directory) => Object.fromEntries(fs.readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => {
        const file = path.join(entry.parentPath || entry.path, entry.name);
        return [path.relative(directory, file), createHash("sha256").update(fs.readFileSync(file)).digest("hex")];
      }));
    const preserved = fileHashes(accountDirectory);
    await page.evaluate(() => window.sync());
    await card.getByRole("button", { name: "Hesaplar", exact: true }).click();
    await dialog.locator(`[data-account-id="${account.id}"]`).getByRole("button", { name: "Kaldır", exact: true }).click();
    await dialog.locator(`[data-account-id="${account.id}"]`).waitFor({ state: "hidden" });
    const removedProvider = (await api("app", "providers")).find(p => p.id === provider);
    assert(!removedProvider.accounts.some(a => a.id === account.id));
    assert(removedProvider.removedAccounts.some(a => a.id === account.id));
    assert.deepEqual(fileHashes(accountDirectory), preserved);
    assert.deepEqual((await api("app", "state")).sessions.find(s => s.id === session.id), retainedSession);
    assert((await api("history", "list", { id: session.id })).some(row => row.id === conversationId));
    const retainedHistory = await api("history", "messages", { id: session.id });
    assert.equal(retainedHistory.conversationId, conversationId);
    assert(retainedHistory.messages.some(message => message.text.includes("Synthetic preserved history")));
    for (const [domain, action, args] of [
      ["terminal", "start", { id: session.id }], ["app", "provider_usage", { provider, accountId: account.id }],
      ["provider_login", "start", { provider, accountId: account.id }],
      ["app", "create_session", { projectId: p.id, provider, accountId: account.id }],
    ]) await assert.rejects(api(domain, action, args), /Workflow’dan kaldırılmış/);
    await dialog.locator(".removed-provider-accounts summary").click();
    await dialog.locator(`[data-removed-account-id="${account.id}"]`).getByRole("button", { name: "Geri ekle", exact: true }).click();
    await dialog.locator(`[data-account-id="${account.id}"]`).waitFor();
    await dialog.locator("#dialog-footer button").click();
    assert.equal(await quota(account.id), managedQuota);
    const resumed = await api("terminal", "start", { id: session.id });
    pids.push(resumed.pid);
    assert.equal((await api("app", "state")).sessions.find(s => s.id === session.id).accountId, account.id);
  }
  console.log("PASS three-provider account removal and restore, live/login guards, retained files/history, and no account fallback");
  const changedAuth = path.join(data, "accounts", "COPILOT_HOME", addedAccounts.copilot, "auth-status.json");
  const originalAuth = fs.readFileSync(changedAuth);
  fs.writeFileSync(changedAuth, JSON.stringify({ login: "fixture" }));
  assert.equal((await api("app", "provider_usage", {
    provider: "copilot", accountId: addedAccounts.copilot,
  })).state, "signed-out");
  await assert.rejects(api("app", "provider_account_verify", {
    provider: "copilot", accountId: addedAccounts.copilot,
  }), /varsayılan giriş/);
  fs.writeFileSync(changedAuth, originalAuth);
  console.log("PASS independent provider accounts, logins, quotas and terminals");
  const activeBeforeLanguageChange = (await api("app", "state")).active;
  await changeLanguage("en");
  await page.getByRole("button", { name: "+ New session", exact: true }).click();
  await dialog.getByRole("heading", { name: "New session", exact: true }).waitFor();
  assert.equal(await dialog.getByLabel("Account", { exact: true }).locator("option").first().textContent(), "Default account");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.locator('.provider-card[data-provider="codex"] .usage-window').getByText("Weekly", { exact: true }).first().waitFor();
  await page.reload();
  await page.waitForFunction(() => document.documentElement.lang === "en" && !!window.workflow);
  await settings.click();
  await dialog.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  assert.equal(await language.inputValue(), "en");
  await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
  assert.deepEqual((await api("app", "state")).active, activeBeforeLanguageChange);
  await changeLanguage("tr");
  await page.getByRole("button", { name: "+ Yeni oturum", exact: true }).waitFor();
  console.log("PASS English and Turkish UI, persisted language, quota labels and live terminals");
  const rulesDir = path.join(temporary, "rules-project");
  fs.mkdirSync(rulesDir);
  const manualInstructions = "\ufeffExisting project rules\r\n";
  fs.writeFileSync(path.join(rulesDir, "AGENTS.md"), manualInstructions);
  fs.writeFileSync(path.join(rulesDir, "AGENTS.override.md"), "");
  fs.writeFileSync(path.join(rulesDir, "CLAUDE.md"), "Existing Claude project rules");
  const rulesProject = await api("app", "add_project", { directory: rulesDir });
  const getRules = (projectId) => api("app", "project_instructions_read", { projectId });
  const saveRules = (projectId, text, revision) => api("app", "project_instructions_save", { projectId, text, revision });
  await page.evaluate((id) => window.workflow.selectProject(id), rulesProject.id);
  const sessionHeader = page.locator(".session-list-heading");
  await sessionHeader.getByRole("button", { name: "Proje talimatları" }).click();
  await dialog.getByLabel("Ortak talimatlar").fill("Run the project checks.");
  await dialog.getByRole("button", { name: "Kaydet" }).click();
  await dialog.waitFor({ state: "hidden" });
  const firstRules = await getRules(rulesProject.id);
  assert.equal(firstRules.text, "Run the project checks.");
  const ruleSessions = [];
  const preLaunchMessage = "Workflow shared instructions are present at process startup.";
  const updatedMessage = "Updated Workflow instructions are present at process startup.";
  const terminalText = async (session) => {
    const attached = await api("terminal", "attach", { id: session.id });
    return Buffer.from(attached.data, "base64").toString();
  };
  for (const provider of ["codex", "claude", "copilot"]) {
    const session = await api("app", "create_session", { projectId: rulesProject.id, provider, name: provider + " shared rules", tools: false });
    const run = await api("terminal", "start", { id: session.id });
    pids.push(run.pid);
    await until(async () => (await terminalText(session)).includes(preLaunchMessage), provider + " instructions at process startup");
    if (provider === "codex")
      assert((await terminalText(session)).includes("Codex custom instructions were preserved."));
    assert.equal(fs.readFileSync(path.join(session.directory, "AGENTS.md"), "utf8"), manualInstructions);
    assert(!fs.existsSync(path.join(session.directory, ".claude")));
    assert(!fs.existsSync(path.join(session.directory, ".github")));
    assert.deepEqual(await api("files", "changes", { sessionId: session.id }), []);
    ruleSessions.push({ session, run });
  }
  assert.equal(fs.readFileSync(path.join(rulesDir, "AGENTS.md"), "utf8"), manualInstructions);
  assert.equal(fs.readFileSync(path.join(rulesDir, "CLAUDE.md"), "utf8"), "Existing Claude project rules");
  assert(!fs.existsSync(path.join(rulesDir, ".claude")));
  await saveRules(rulesProject.id, "Run the updated project checks.", firstRules.revision);
  await assert.rejects(saveRules(rulesProject.id, "Outdated editor", firstRules.revision), /Editörü yeniden aç/);
  const currentRules = await getRules(rulesProject.id);
  const [codexRules, claudeRules] = ruleSessions;
  const attachedAgain = await api("terminal", "start", { id: codexRules.session.id });
  assert.equal(attachedAgain.runId, codexRules.run.runId);
  assert(!(await terminalText(codexRules.session)).includes(updatedMessage));
  for (const { session, run } of ruleSessions)
    await api("terminal", "stop", { id: session.id, runId: run.runId });
  await until(async () => !(await api("app", "state")).active.some((run) =>
    ruleSessions.some(({ session }) => run.id === session.id)), "instructions sessions stopped");
  const resumedRules = await api("terminal", "start", { id: codexRules.session.id });
  pids.push(resumedRules.pid);
  assert.notEqual(resumedRules.runId, codexRules.run.runId);
  await until(async () => (await terminalText(codexRules.session)).includes(updatedMessage), "updated instructions at process startup");
  assert.equal(fs.readFileSync(path.join(codexRules.session.directory, "AGENTS.override.md"), "utf8"), "");
  await api("terminal", "stop", { id: codexRules.session.id, runId: resumedRules.runId });
  const resumedClaudeRules = await api("terminal", "start", { id: claudeRules.session.id });
  pids.push(resumedClaudeRules.pid);
  assert.notEqual(resumedClaudeRules.runId, claudeRules.run.runId);
  await until(async () => (await terminalText(claudeRules.session)).includes(updatedMessage), "Claude receives updated instructions");
  await api("terminal", "stop", { id: claudeRules.session.id, runId: resumedClaudeRules.runId });

  const worktreeRules = await api("app", "create_session", { projectId: gp.id, provider: "claude", name: "Rules in worktree", tools: false });
  assert.equal(worktreeRules.workspaceKind, "worktree");
  const gitRules = await getRules(gp.id);
  await saveRules(gp.id, "Verify changes before committing.", gitRules.revision);
  const directGitRules = await api("app", "create_session", { projectId: gp.id, provider: "copilot", workspaceMode: "direct", name: "Rules in Git project", tools: false });
  for (const session of [worktreeRules, directGitRules]) {
    const context = { sessionId: session.id };
    const before = await api("git", "state", context);
    assert(before.available);
    const run = await api("terminal", "start", { id: session.id });
    pids.push(run.pid);
    await until(async () => (await terminalText(session)).includes(preLaunchMessage), "Git workspace receives rules");
    assert.deepEqual((await api("git", "state", context)).files, before.files);
    assert.deepEqual(await api("files", "changes", context), []);
    await api("terminal", "stop", { id: session.id, runId: run.runId });
  }

  const directRules = await api("app", "create_session", { projectId: rulesProject.id, provider: "codex", workspaceMode: "direct", name: "Rules in existing folder", tools: false });
  const overridePath = path.join(rulesDir, "AGENTS.override.md");
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const legacyRules = (prefix) => {
    const body = "A shared instruction from a previous version.\n";
    return `${prefix}<!-- workflow:begin -->\n<!-- workflow:sha256 ${digest(body)} ${digest(prefix)} -->\n${body}<!-- workflow:end -->\n`;
  };
  fs.writeFileSync(overridePath, legacyRules("Handwritten override\n"));
  const oldCopilotRules = path.join(rulesDir, ".github", "copilot-instructions.md");
  fs.mkdirSync(path.dirname(oldCopilotRules));
  fs.writeFileSync(oldCopilotRules, legacyRules(""));
  const directRulesRun = await api("terminal", "start", { id: directRules.id });
  pids.push(directRulesRun.pid);
  await until(async () => (await terminalText(directRules)).includes(updatedMessage), "existing-folder rules at startup");
  assert.equal(fs.readFileSync(overridePath, "utf8"), "Handwritten override");
  assert(!fs.existsSync(oldCopilotRules));
  assert.equal(fs.readFileSync(path.join(rulesDir, "AGENTS.md"), "utf8"), manualInstructions);
  await api("terminal", "stop", { id: directRules.id, runId: directRulesRun.runId });
  await until(async () => !(await api("app", "state")).active.some((run) => run.id === directRules.id), "direct rules session stopped");
  await saveRules(rulesProject.id, "", currentRules.revision);
  const clearedRulesRun = await api("terminal", "start", { id: directRules.id });
  pids.push(clearedRulesRun.pid);
  await until(async () => (await terminalText(directRules)).includes("Ready >"), "session starts with cleared rules");
  assert(!(await terminalText(directRules)).includes(updatedMessage));
  assert.equal(fs.readFileSync(overridePath, "utf8"), "Handwritten override");
  await api("terminal", "stop", { id: directRules.id, runId: clearedRulesRun.runId });
  await until(async () => !(await api("app", "state")).active.some((run) =>
    run.id === claudeRules.session.id), "Claude instructions session stopped");
  const clearedClaudeRules = await api("terminal", "start", { id: claudeRules.session.id });
  pids.push(clearedClaudeRules.pid);
  assert.notEqual(clearedClaudeRules.runId, resumedClaudeRules.runId);
  await until(async () => (await terminalText(claudeRules.session)).includes("Ready >"), "Claude starts after clearing rules");
  const clearedClaudeText = await terminalText(claudeRules.session);
  assert(clearedClaudeText.includes("Claude reloads the current instructions."));
  assert(!clearedClaudeText.includes(updatedMessage));
  await api("terminal", "stop", { id: claudeRules.session.id, runId: clearedClaudeRules.runId });
  await until(async () => !(await api("app", "state")).active.some((run) =>
    [...ruleSessions.map(({ session }) => session.id), worktreeRules.id, directGitRules.id, directRules.id].includes(run.id)), "shared instructions test terminals stopped");
  console.log("PASS project session actions, external instructions for all three providers, unchanged Git state, reattach, and legacy cleanup");
  const securityProjectPath = path.join(temporary, "security-template-project");
  fs.mkdirSync(securityProjectPath);
  const securityProject = await api("app", "add_project", { directory: securityProjectPath });
  await page.evaluate((id) => window.workflow.selectProject(id), securityProject.id);
  await openTemplateMenu();
  await page.locator("#session-template-items").getByRole("button", { name: "Güvenlik Taraması", exact: true }).click();
  assert.equal(await dialog.getByLabel("Şablon", { exact: true }).inputValue(), "builtin:3");
  await dialog.getByRole("button", { name: "Oturumları oluştur" }).click();
  await dialog.waitFor({ state: "hidden" });
  const securityState = await api("app", "state");
  const securitySessions = securityState.sessions.filter((item) => item.projectId === securityProject.id);
  assert.deepEqual(securitySessions.map((item) => item.name),
    ["Code Security Review", "Dependencies & Configuration", "Findings Summary"]);
  assert(securitySessions.every((item) => item.provider === "claude" && item.initialPrompt && item.workspaceKind === "copy"));
  const [codeReview, dependencyReview, findingsSummary] = securitySessions;
  const securityIds = new Set(securitySessions.map((item) => item.id));
  assert(!securityState.active.some((run) => securityIds.has(run.id)));
  const securityLinks = securityState.links.filter((link) => securityIds.has(link.source) || securityIds.has(link.target));
  assert.deepEqual(securityLinks.map(({ source, target, read, files, work }) => ({ source, target, read, files, work })), [
    { source: findingsSummary.id, target: codeReview.id, read: true, files: false, work: false },
    { source: findingsSummary.id, target: dependencyReview.id, read: true, files: false, work: false },
  ]);
  console.log("PASS built-in security template creates three idle workspaces and conversation-only links");
  const templateProjectPath = path.join(temporary, "template-project");
  fs.mkdirSync(templateProjectPath);
  const templateProject = await api("app", "add_project", { directory: templateProjectPath });
  await page.evaluate((id) => window.workflow.selectProject(id), templateProject.id);
  await page.locator("#new-session").click();
  await dialog.getByRole("heading", { name: "Yeni oturum", exact: true }).waitFor();
  assert(!(await page.locator("#session-template-menu").isVisible()));
  await dialog.getByRole("button", { name: "Vazgeç", exact: true }).click();
  await openTemplateMenu();
  await page.locator("#session-template-items [data-template-id='builtin:1']").click();
  await dialog.getByRole("heading", { name: "İş akışı şablonları" }).waitFor();
  assert.equal(await dialog.getByLabel("Şablon", { exact: true }).inputValue(), "builtin:1");
  const implementationProvider = dialog.getByLabel("Implementation · Ayrı klasör", { exact: true });
  const reviewProvider = dialog.getByLabel("API Review · Ayrı klasör", { exact: true });
  const browserProvider = dialog.getByLabel("Browser QA · Ayrı klasör", { exact: true });
  assert.equal(await implementationProvider.inputValue(), "claude");
  assert.equal(await reviewProvider.inputValue(), "claude");
  assert.equal(await browserProvider.inputValue(), "copilot");
  await implementationProvider.selectOption("codex");
  await dialog.getByRole("button", { name: "Oturumları oluştur" }).click();
  await dialog.waitFor({ state: "hidden" });
  const afterTemplate = await api("app", "state");
  const created = afterTemplate.sessions.filter((item) => item.projectId === templateProject.id);
  assert.equal(created.length, 5);
  assert(created.every((item) => item.initialPrompt && item.workspaceKind === "copy"));
  assert.deepEqual(created.map((item) => item.provider), ["claude", "codex", "claude", "copilot", "claude"]);
  const bySession = (runs) => [...runs].sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(bySession(afterTemplate.active), bySession(activeBeforeLanguageChange));
  const ids = new Set(created.map((item) => item.id));
  assert.equal(afterTemplate.links.filter((link) => ids.has(link.source) && ids.has(link.target)).length, 5);
  const capture = await api("templates", "capture", { projectId: templateProject.id, name: "Reusable map" });
  const exportPath = path.join(temporary, "workflow-template.json");
  await api("templates", "export", { id: capture.id, path: exportPath });
  await assert.rejects(api("templates", "export", { id: capture.id, path: exportPath }), /yeni bir dosya adı/);
  const exported = fs.readFileSync(exportPath, "utf8");
  assert(!/accountId|conversationId|directory|projectId|selectedProviders/.test(exported));
  assert(!exported.includes(created[0].id));
  const imported = await api("templates", "import", { path: exportPath });
  assert.deepEqual(imported.template, capture.template);
  await openTemplateManager();
  const templateChoice = dialog.getByLabel("Şablon", { exact: true });
  const editTemplateButton = dialog.getByRole("button", { name: "Şablonu düzenle" });
  const deleteTemplateButton = dialog.getByRole("button", { name: "Şablonu sil" });
  assert.equal(await editTemplateButton.isVisible(), false);
  assert.equal(await deleteTemplateButton.isVisible(), false);
  await templateChoice.selectOption("builtin:0");
  assert.equal(await implementationProvider.inputValue(), "claude");
  assert.equal(await dialog.getByLabel("Review · Ayrı klasör", { exact: true }).inputValue(), "claude");
  await templateChoice.selectOption("builtin:1");
  assert.equal(await implementationProvider.inputValue(), "codex");
  await implementationProvider.selectOption("claude");
  await dialog.getByRole("button", { name: "Vazgeç", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await openTemplateManager();
  await templateChoice.selectOption("builtin:1");
  assert.equal(await implementationProvider.inputValue(), "codex");
  for (const action of ["update", "delete"]) {
    await assert.rejects(api("templates", action, { id: "builtin:1" }), /Hazır şablonlar/);
  }
  await templateChoice.selectOption(imported.id);
  await editTemplateButton.click();
  await dialog.getByLabel("Şablon adı", { exact: true }).fill("Updated map");
  await dialog.getByLabel("Oturum adı", { exact: true }).first().fill("Acceptance");
  await dialog.getByText("Implementation → Requirements", { exact: true }).click();
  await dialog.getByRole("checkbox", { name: "Dosya", exact: true }).check();
  await dialog.getByRole("button", { name: "Kaydet", exact: true }).click();
  await templateChoice.waitFor();
  assert.equal(await templateChoice.inputValue(), imported.id);
  const updated = (await api("templates", "list")).find((entry) => entry.id === imported.id);
  assert.equal(updated.template.name, "Updated map");
  assert.equal(updated.template.sessions[0].name, "Acceptance");
  assert.equal(updated.template.links[0].files, true);
  await assert.rejects(api("templates", "delete", { id: imported.id, revision: imported.revision }), /Şablon değişti/);
  await editTemplateButton.click();
  await dialog.getByRole("checkbox", { name: "Oturumları ve bağlantıları mevcut haritadan al" }).check();
  await dialog.getByRole("button", { name: "Kaydet", exact: true }).click();
  await templateChoice.waitFor();
  const recaptured = (await api("templates", "list")).find((entry) => entry.id === imported.id);
  assert.equal(recaptured.template.name, "Updated map");
  assert.deepEqual(recaptured.template.sessions, capture.template.sessions);
  assert.deepEqual(recaptured.template.links, capture.template.links);
  await deleteTemplateButton.click();
  await dialog.getByRole("button", { name: "Vazgeç", exact: true }).click();
  await templateChoice.waitFor();
  assert.equal(await templateChoice.inputValue(), imported.id);
  await deleteTemplateButton.click();
  await dialog.getByRole("button", { name: "Sil", exact: true }).click();
  await templateChoice.waitFor();
  const templates = await api("templates", "list");
  assert.equal(templates.filter((entry) => entry.id.startsWith("builtin:")).length, 4);
  assert(templates.some((entry) => entry.id === capture.id));
  assert(!templates.some((entry) => entry.id === imported.id));
  const afterDeletion = await api("app", "state");
  assert.deepEqual(afterDeletion.sessions, afterTemplate.sessions);
  assert.deepEqual(afterDeletion.links, afterTemplate.links);
  await dialog.getByRole("button", { name: "Vazgeç", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  console.log("PASS custom template edit, recapture, stale revision, safe deletion and built-in protection");
  console.log("PASS template UI, five-session map, isolated creation and portable import/export");
  const out = path.join(root, "test-results");
  fs.mkdirSync(out, { recursive: true });
  await page.evaluate(() => window.workflow.openPanel("browser"));
  await page.screenshot({ path: path.join(out, "Workflow.png") });
  await api("preview", "start", { sessionId: s.id });
  await until(
    async () => {
      const run = await api("preview", "status", { sessionId: s.id });
      return run.state === "ready" && run.pageId;
    },
    "saved preview command starts again",
    15000,
  );
  await stop();
  await until(async () => {
    try {
      await fetch(previewUrl);
      return false;
    } catch {
      return true;
    }
  }, "application exit stops preview descendants");
  // A PID from an earlier step can have been reused by an unrelated process.
  // Confirm the owned executable and allow bounded native process teardown.
  await until(() => {
    const raw = cp.execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; $owned=@(Get-CimInstance Win32_Process -Filter \"Name='provider-fixture.exe'\" | Where-Object { $_.ExecutablePath -ieq $env:WORKFLOW_ACCEPTANCE_PROVIDER } | ForEach-Object { $_.ProcessId }); ConvertTo-Json -Compress -InputObject $owned"
    ], { windowsHide: true, encoding: "utf8", timeout: 5000,
      env: { ...process.env, WORKFLOW_ACCEPTANCE_PROVIDER: fixtureExe } });
    return JSON.parse(raw).length === 0;
  }, "application exit stops every owned provider fixture, including descendants", 10000);
  await start();
  await page.getByRole("button", { name: "+ Yeni oturum", exact: true }).waitFor();
  assert.equal((await api("app", "state")).active.length, 0);
  await openTemplateManager();
  const restoredTemplateDialog = page.locator("#dialog");
  await restoredTemplateDialog.getByLabel("Şablon", { exact: true }).selectOption("builtin:1");
  assert.equal(await restoredTemplateDialog.getByLabel("Implementation · Ayrı klasör", { exact: true }).inputValue(), "codex");
  assert.equal(await restoredTemplateDialog.getByLabel("Browser QA · Ayrı klasör", { exact: true }).inputValue(), "copilot");
  await restoredTemplateDialog.getByRole("button", { name: "Vazgeç", exact: true }).click();
  console.log("PASS template provider defaults, saved per-role selection, cancellation and restart");
  const reopenedProviders = await api("app", "providers");
  assert.deepEqual(reopenedProviders.map(p => p.id).sort(), ["claude", "codex", "copilot", "gemini"]);
  for (const { id, accounts } of reopenedProviders) {
    assert.equal(accounts[0].id, "default");
    if (id === "gemini") {
      assert.equal(accounts.length, 1, "Gemini manages additional accounts inside the CLI");
    } else {
      assert(accounts.some((a) => a.id === addedAccounts[id] && a.verified));
    }
  }
  assert.deepEqual(await api("browser", "trace_summary", { sessionId: s.id }), {
    steps: steps.map((step) => ({ ...step, hasImage: false })),
    passed: 1,
    failed: 1,
    total: 5,
  });
  await api("browser", "trace_clear", { sessionId: s.id });
  assert.deepEqual(await api("browser", "trace_summary", { sessionId: s.id }), {
    steps: [],
    passed: 0,
    failed: 0,
    total: 0,
  });
  console.log("PASS session summary diff, browser verification and restart persistence");
  assert.equal(await api("preview", "status", { sessionId: s.id }), null);
  assert.equal(
    (await api("app", "state")).sessions.find((item) => item.id === s.id)
      .preview.url,
    previewUrl,
  );
  await stop();
  const setupProfile = path.join(temporary, "clean-setup-profile");
  await start("codex,claude,copilot,gemini", setupProfile);
  const setupDialog = page.locator("#dialog");
  await setupDialog.getByRole("heading", { name: "Provider setup" }).waitFor();
  await setupDialog.getByRole("button", { name: "Skip", exact: true }).click();
  await page.locator("#app-settings").click();
  await setupDialog.getByRole("button", { name: "Provider setup", exact: true }).click();
  await setupDialog.getByText("Detect", { exact: true }).waitFor();
  await setupDialog.getByRole("button", { name: "Next", exact: true }).click();
  await setupDialog.getByText(/Anthropic\.ClaudeCode/).waitFor();
  await assert.rejects(api("app", "provider_install", { provider: "claude", method: "winget" }), /önce onayla/);
  await setupDialog.getByRole("button", { name: "Skip", exact: true }).click();
  await openTemplateManager();
  await setupDialog.getByText("Claude Code is not installed. Choose another provider.").first().waitFor();
  assert.equal(await setupDialog.getByRole("button", { name: "Create sessions" }).isDisabled(), true);
  await stop();
  await start("claude,copilot,gemini", setupProfile);
  const alternateProject = await api("app", "add_project", { directory: templateProjectPath });
  await openTemplateManager();
  const alternateDialog = page.locator("#dialog");
  await alternateDialog.getByLabel("Implementation · Separate folder").selectOption("codex");
  await alternateDialog.getByLabel("Review · Separate folder").selectOption("codex");
  await alternateDialog.getByRole("button", { name: "Create sessions" }).click();
  await alternateDialog.waitFor({ state: "hidden" });
  const alternateSessions = (await api("app", "state")).sessions.filter((item) => item.projectId === alternateProject.id);
  assert.deepEqual(alternateSessions.map((item) => item.provider), ["codex", "codex"]);
  await stop();
  console.log("PASS setup detection, installer confirmation guard and unavailable template providers");
  console.log("PASS application exit closes all providers; reopen starts none");
  fs.writeFileSync(
    path.join(out, "integration.json"),
    JSON.stringify(
      {
        passed: true,
        calls,
        profile: temporary,
        finishedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}
test()
  .catch(async (e) => {
    await page
      ?.screenshot({ path: path.join(root, "test-results/Failure.png") })
      .catch(() => {});
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await stop();
    } catch {
      if (child?.pid)
        cp.spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          windowsHide: true,
        });
    }
    await new Promise((r) => (server ? server.close(r) : r()));
    console.log("Test directory:", temporary);
  });
