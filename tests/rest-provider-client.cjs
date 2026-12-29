"use strict";
// Runs inside the controlled provider's Job / PTY session. All inputs are generated.
const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
const assert = require("node:assert/strict");
const args = process.argv.slice(2), provider = args[1], env = process.env;
const work = path.join(env.WORKFLOW_DATA_DIR, "rest-test", provider);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const command = env.WORKFLOW_CLI;
const location = name => path.join(work, name);
function publish(name, result) {
  fs.writeFileSync(location(name + ".tmp"), JSON.stringify(result));
  fs.renameSync(location(name + ".tmp"), location(name));
}
function config() {
  const arg = flag => args[args.indexOf(flag) + 1];
  if (provider === "codex") {
    const setting = name => JSON.parse(args.find(a => a.startsWith(name + "=")).slice(name.length + 1));
    return { instructions: setting("developer_instructions"), mcp: setting("mcp_servers.workflow.args") };
  }
  if (provider === "gemini") {
    const instructions = fs.readFileSync(path.join(arg("--include-directories"), "GEMINI.md"), "utf8");
    const cfg = JSON.parse(fs.readFileSync(path.join(env.GEMINI_CLI_HOME, ".gemini", "settings.json"), "utf8"));
    assert(env.WORKFLOW_GEMINI_LEASE);
    return { instructions, mcp: cfg.mcpServers.workflow.args.map(a =>
      a === "${WORKFLOW_GEMINI_LEASE}" ? env.WORKFLOW_GEMINI_LEASE : a) };
  }
  const copilot = provider === "copilot";
  const file = copilot ? path.join(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS.split(",").at(-1), "workflow.instructions.md")
    : arg("--append-system-prompt-file");
  const mcp = JSON.parse(fs.readFileSync(copilot ? arg("--additional-mcp-config").slice(1) : arg("--mcp-config"), "utf8"));
  return { instructions: fs.readFileSync(file, "utf8"), mcp: mcp.mcpServers.workflow.args };
}
function invoke(req) {
  let program = command, argv = ["--rest", req.name];
  if (req.shell) {
    const win = process.platform === "win32";
    program = win ? "powershell.exe" : "/bin/sh";
    argv = win ? ["-NoProfile", "-NonInteractive", "-Command",
      "$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); '{}' | & $env:WORKFLOW_CLI --rest connection_capabilities | Out-String; exit $LASTEXITCODE"]
      : ["-c", "printf '%s' '{}' | \"$WORKFLOW_CLI\" --rest connection_capabilities"];
  }
  const options = { env: { ...env }, input: req.shell ? "" : JSON.stringify(req.args || {}), windowsHide: true,
    encoding: "utf8", timeout: 20000, maxBuffer: 2 * 1024 * 1024 };
  if (req.wrongRun) options.env.WORKFLOW_REST_RUN = req.wrongRun;
  const child = cp.spawnSync(program, argv, options);
  assert(!child.error && [0, 1].includes(child.status), "helper launch");
  return { ...JSON.parse(child.stdout.trim()), code: child.status };
}
async function main() {
  const { instructions, mcp } = config();
  assert(instructions.includes("WORKFLOW_CLI") && instructions.includes("--rest connection_capabilities"));
  assert(instructions.includes("without waiting for the user to mention REST"));
  for (const tool of ["browser_open","browser_read","browser_action","browser_assert",
    "session_catalog","read_context","read_files","request_work","read_result","report_result"])
    assert(instructions.includes(tool),"missing fallback instruction");
  assert(command && env.WORKFLOW_REST_RUN && env.WORKFLOW_REST_ENDPOINT);
  publish("ready", true);
  const deadline = Date.now() + 600000;
  const adapters = [];
  async function connect() {
      const adapter = cp.spawn(command, mcp, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      adapter.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list"}) + "\n");
      const line = await new Promise((resolve,reject) => {
        const reader = require("node:readline").createInterface({ input: adapter.stdout });
        reader.once("line", resolve);
        adapter.once("error", reject);
      });
      adapters.push(adapter);
      return JSON.parse(line).result.tools.some(t => t.name === "connection_request");
  }
  for (let index = 1; Date.now() < deadline; index++) {
    const source = location("request" + index);
    while (!fs.existsSync(source) && Date.now() < deadline) await delay(25);
    const req = JSON.parse(fs.readFileSync(source, "utf8"));
    let reply;
    if (req.action === "finish") {
      publish("result" + index, true);
      return;
    } else if (req.action === "connect") {
      reply = (await Promise.all([connect(),connect()])).every(Boolean);
    } else if (req.action === "disconnect") {
      const adapter = adapters.pop();
      const exit = new Promise(resolve => adapter.once("exit", resolve));
      adapter.stdin.end();
      reply = await exit === 0;
    } else {
      reply = invoke(req);
    }
    publish("result" + index, reply);
  }
  throw Error("test deadline");
}
main().catch(() => { publish("failed",true); process.exit(1); });
