"use strict";
// Windows-only renderer crash acceptance in a disposable profile, no providers.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),net=require("node:net"),cp=require("node:child_process"),assert=require("node:assert/strict");
const playwright=require(process.env.WORKFLOW_PLAYWRIGHT||"playwright-core");
const root=path.resolve(__dirname,".."),exe=process.env.WORKFLOW_TEST_EXE||path.join(root,"target/debug/workflow.exe");
async function until(fn,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){try{if(await fn())return;}catch{}await new Promise(r=>setTimeout(r,100));}throw Error("Generated renderer diagnostics did not complete");}
async function run(){
  assert.equal(process.platform,"win32");
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),"workflow-renderer-diagnostics-"));let child,browser,page;
  const logs=path.join(profile,"diagnostics","logs");
  const records=()=>fs.existsSync(logs)?fs.readdirSync(logs).filter(n=>n.endsWith(".jsonl")).flatMap(n=>fs.readFileSync(path.join(logs,n),"utf8").trim().split("\n").filter(Boolean).map(JSON.parse)):[];
  let port;
  const connect=async()=>{
    await until(async()=>{browser=await playwright.chromium.connectOverCDP("http://127.0.0.1:"+port);return true;});
    await until(async()=>{for(const p of browser.contexts().flatMap(c=>c.pages()))if(await p.evaluate(()=>!!window.workflow && !window.preCrashMarker).catch(()=>false)){page=p;return true;}});
  };
  const start=async()=>{
    port=await new Promise(resolve=>{const server=net.createServer();server.listen(0,"127.0.0.1",()=>{const p=server.address().port;server.close(()=>resolve(p));});});
    fs.rmSync(path.join(profile,"ready.json"),{force:true});
    child=cp.spawn(exe,[],{cwd:root,windowsHide:true,stdio:"ignore",env:{...process.env,WORKFLOW_DATA_DIR:profile,CODEX_HOME:path.join(profile,"generated-codex"),CLAUDE_CONFIG_DIR:path.join(profile,"generated-claude"),COPILOT_HOME:path.join(profile,"generated-copilot"),WORKFLOW_TEST_MODE:"1",WORKFLOW_TEST_MISSING_PROVIDERS:"codex,claude,copilot",WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-port="+port}});
    await until(()=>fs.existsSync(path.join(profile,"ready.json")));
    await connect();
  };
  const stop=async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null){child.kill();await until(()=>child.exitCode!==null||child.signalCode!==null);}
    await browser?.close().catch(()=>{});browser=null;page=null;
  };
  try{
    await start();await until(()=>records().some(e=>e.event==="startup_ready"));
    const originalPid=child.pid;
    for(const wait of [1800,61000]){
      const cdp=await page.context().newCDPSession(page);
      await page.evaluate(()=>{window.preCrashMarker=true;});
      let crashed=false;
      page.once("crash",()=>{crashed=true;});
      cdp.send("Page.crash").catch(()=>{});
      await until(()=>crashed);
      await until(()=>records().some(e=>e.event==="renderer_terminated"));
      // Reconnect after the immediate recovery, then the rate-limited one.
      await new Promise(r=>setTimeout(r,wait));
      const prior=browser;
      await connect();
      await prior.close().catch(()=>{});
      assert.equal(child.pid,originalPid);
      assert.equal(child.exitCode,null);
      assert.deepEqual(await page.evaluate(async()=>(await window.workflow.api("app","state")).active),[]);
    }
    console.log("PASS two renderer failures restored the UI in the original process without starting providers");
    const failure=records().find(e=>e.event==="renderer_terminated");assert(Number.isInteger(failure.rendererKind));
    await stop();await start();await until(()=>records().some(e=>e.event==="previous_unclean_shutdown"));
    await page.evaluate(()=>window.workflow.api("app","quit"));await until(()=>child.exitCode!==null||child.signalCode!==null);
    assert(!fs.existsSync(path.join(profile,"diagnostics","running.json")));
    console.log("PASS real Windows WebView2 renderer failure, unconfirmed shutdown detection and normal recovery");
  }finally{await stop();}
}
run().catch(()=>{console.error("FAIL isolated Windows renderer diagnostics; raw profile omitted");process.exitCode=1;});
