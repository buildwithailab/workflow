"use strict";
// Real WKWebView, PTY, MCP and Keychain; only generated profiles and CLI fixtures.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const cp=require("node:child_process"),net=require("node:net"),assert=require("node:assert/strict");
assert.equal(process.platform,"darwin");
const root=path.resolve(__dirname,".."),temporary=fs.mkdtempSync(path.join(os.tmpdir(),"workflow-mac-atlassian-"));
fs.chmodSync(temporary,0o700);
const data=path.join(temporary,"data"),project=path.join(temporary,"project");
const exe=path.resolve(process.env.WORKFLOW_MAC_TEST_EXE||path.join(root,"target/debug/workflow"));
const fixture=path.join(root,"target/test-tools/provider-fixture"),providers=["codex","claude","copilot"];
for(const folder of [data,project,...["tmp","github","usage",...providers].map(n=>path.join(temporary,n))])fs.mkdirSync(folder,{mode:0o700});
fs.mkdirSync(path.join(data,"updates"));fs.writeFileSync(path.join(data,"updates/state.json"),JSON.stringify({automatic:false}));
fs.writeFileSync(path.join(project,"sample.txt"),"Generated project\n");
const environment={PATH:"/usr/bin:/bin:/usr/sbin:/sbin",SHELL:"/bin/sh",LANG:"en_US.UTF-8",LC_ALL:"en_US.UTF-8",
  // Security.framework needs the real macOS HOME to resolve the default vault.
  // Every provider configuration, usage source and app data path stays isolated.
  HOME:os.homedir(),TMPDIR:path.join(temporary,"tmp")+path.sep,GH_CONFIG_DIR:path.join(temporary,"github"),
  CODEX_HOME:path.join(temporary,"codex"),CLAUDE_CONFIG_DIR:path.join(temporary,"claude"),COPILOT_HOME:path.join(temporary,"copilot"),
  WORKFLOW_DATA_DIR:data,WORKFLOW_TEST_MODE:"1",WORKFLOW_TEST_PROVIDER:fixture,WORKFLOW_TEST_RPC_EXE:exe,
  WORKFLOW_TEST_USAGE_DIR:path.join(temporary,"usage"),WORKFLOW_TEST_INPUT_DIR:path.join(data,"test-input")};
let child,control,stage="prepare",timeoutStage="",cleanupVerified=false;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(read,label,timeout=30000){const end=Date.now()+timeout;while(Date.now()<end){try{const value=await read();if(value)return value;}catch{}await sleep(80);}timeoutStage=label;throw Error(label);}
function wire(endpoint,payload){return new Promise((resolve,reject)=>{
  const socket=net.connect(Number(endpoint.split(":").pop()),"127.0.0.1",()=>socket.write(JSON.stringify(payload)+"\n"));
  let text="";socket.setTimeout(45000,()=>socket.destroy(Error("native request deadline")));socket.on("error",reject);
  socket.on("data",bytes=>{text+=bytes;if(Buffer.byteLength(text)>2*1024*1024){socket.destroy(Error("bounded native response"));return;}
    if(text.includes("\n")){socket.end();try{resolve(JSON.parse(text.trim()));}catch{reject(Error("native response rejected"));}}});
  socket.on("end",()=>{if(!text.includes("\n"))reject(Error("native connection closed"));});
});}
async function request(action,args={}){const response=await wire(control.endpoint,{token:control.token,action,...args});if(response.error)throw Error(response.error);return response.result;}
const evaluate=script=>request("evaluate",{script});
async function api(domain,action,args={}){
  stage=domain+"."+action;
  // WKWebView collapses rejected promises into a generic JavaScript error.
  // Preserve the application's own rejection for the shared negative tests.
  const result=await evaluate(`window.workflow.api(${JSON.stringify(domain)},${JSON.stringify(action)},${JSON.stringify(args)}).then(value=>({accepted:true,value}),error=>({accepted:false,message:String(error?.message??error)}))`);
  if(!result.accepted)throw Error(result.message);return result.value;
}
async function start(){
  stage="native startup";assert(!child||child.exitCode!==null||child.signalCode!==null);
  fs.rmSync(path.join(data,"test-control.json"),{force:true});
  child=cp.spawn(exe,[],{env:environment,stdio:"ignore"});
  control=await until(()=>fs.existsSync(path.join(data,"test-control.json"))&&JSON.parse(fs.readFileSync(path.join(data,"test-control.json"))),"native startup");
  await until(()=>evaluate("!!window.workflow"),"native renderer");
  await evaluate("(()=>{localStorage.setItem('workflow-language','en');document.querySelector('#dialog-close')?.click();return true})()");
}
async function stop(){
  if(!child)return;
  const current=child;assert.equal(current.exitCode,null,"application must be alive before Quit");assert.equal(current.signalCode,null);
  assert(Array.isArray((await api("app","state")).sessions));assert.equal(await request("quit"),true);
  await until(()=>current.exitCode!==null||current.signalCode!==null,"native quit");
  assert.equal(current.exitCode,0);assert.equal(current.signalCode,null);child=null;
}
const checkedRuns=new Set();
async function mcp(id,method,params={}){
  const leaseFile=path.join(data,"leases",id+".json"),lease=JSON.parse(fs.readFileSync(leaseFile,"utf8"));
  if(!checkedRuns.has(lease.runId)){
    stage="native stdio MCP discovery";
    const requests=[{jsonrpc:"2.0",id:1,method:"initialize",params:{}},{jsonrpc:"2.0",id:2,method:"tools/list",params:{}}];
    const process=cp.spawnSync(exe,["mcp",leaseFile],{env:environment,input:requests.map(r=>JSON.stringify(r)).join("\n")+"\n",encoding:"utf8",timeout:15000,stdio:["pipe","pipe","ignore"]});
    assert.equal(process.status,0);
    const responses=process.stdout.trim().split("\n").map(line=>JSON.parse(line));
    const catalog=responses.find(r=>r.id===2)?.result?.tools;assert(Array.isArray(catalog));
    for(const name of ["jira_read_issue","jira_search","confluence_read_page","confluence_search","bitbucket_list_repositories","bitbucket_list_pull_requests","bitbucket_read_pull_request","bitbucket_pull_request_changes","bitbucket_read_pull_request_diff"]){
      const tool=catalog.find(t=>t.name===name);assert(tool);assert.equal(tool.annotations.readOnlyHint,true);
    }
    const denied=await wire(lease.endpoint,{...lease,token:require("node:crypto").randomUUID(),method,params}).catch(()=>({closed:true}));
    assert(denied.error||denied.closed,"forged native MCP capability must fail");checkedRuns.add(lease.runId);
  }
  return wire(lease.endpoint,{...lease,method,params});
}
// Minimal locator interface runs selectors and real handlers inside WKWebView.
// It does not replace the application DOM, API, network, MCP or native vault.
class Locator {
  constructor(expression="[document]",label="document"){this.expression=expression;this.label=label;}
  find(selector,condition="true",label=selector){return new Locator(`(${this.expression}).flatMap(root=>Array.from(root.querySelectorAll(${JSON.stringify(selector)}))).filter(element=>${condition})`,label);}
  locator(selector){return this.find(selector);}
  getByRole(role,{name,exact}={}){assert.equal(role,"button");assert.equal(exact,true);return this.find("button",`element.textContent.trim()===${JSON.stringify(name)}`,name);}
  getByLabel(name){return this.find("input",`element.getAttribute('aria-label')===${JSON.stringify(name)}`,name);}
  getByText(text,{exact}={}){assert.equal(exact,true);return this.find("*",`element.textContent.trim()===${JSON.stringify(text)}`,text);}
  async ready(){await until(()=>evaluate(`(()=>{const matches=${this.expression};return matches.length===1&&!!matches[0].getClientRects().length&&!matches[0].disabled})()`),"native locator "+this.label);}
  async click(){
    stage="native button";await this.ready();
    const service=await evaluate(`(()=>{const element=(${this.expression})[0];element.click();return element.dataset.service||null})()`);
    if(service)await until(()=>evaluate(`document.querySelectorAll('.atlassian-connection').length===1&&!!document.querySelector('.atlassian-connection[data-kind="'+${JSON.stringify(service)}+'"]')`),"single-service native settings form");
    return true;
  }
  async fill(value){stage="native input";await this.ready();return evaluate(`(()=>{const element=(${this.expression})[0];element.focus();element.value=${JSON.stringify(value)};element.dispatchEvent(new Event('input',{bubbles:true}));element.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);}
  async inputValue(){await this.ready();return evaluate(`(${this.expression})[0].value`);}
  async waitFor(){return this.ready();}
  count(){return evaluate(`(${this.expression}).length`);}
  getAttribute(name){return evaluate(`(${this.expression})[0]?.getAttribute(${JSON.stringify(name)})??null`);}
  async evaluate(fn,arg){return this.expression==="[document]"?evaluate(`(${fn.toString()})(${JSON.stringify(arg)??"undefined"})`):evaluate(`(${fn.toString()})((${this.expression})[0],${JSON.stringify(arg)??"undefined"})`);}

}
async function main(){
  assert(fs.existsSync(fixture));assert(fs.existsSync(exe));
  await require("./atlassian-integration.cjs")({start,stop,api,mcp,until,getPage:()=>new Locator(),temporary,data,project});
  await connectionsKeyboard();
  await copilotPreferenceDiagnostic();
}
async function connectionsKeyboard(){
  await start();stage="inline connections native keyboard";
  const enter=async()=>{for(const type of ["keyDown","keyUp"])await request("input",{method:"Input.dispatchKeyEvent",args:{type,key:"Enter"}});};
  await evaluate(`(()=>{const main=document.querySelector('#teams');window.__rowKeyboard={original:main.onclick,width:document.documentElement.style.getPropertyValue('--sidebar'),minimum:document.querySelector('#layout').style.getPropertyValue('--sidebar-min'),calls:0,trusted:null};document.querySelector('#layout').style.setProperty('--sidebar-min','132px');main.onclick=event=>{window.__rowKeyboard.calls++;window.__rowKeyboard.trusted=event.isTrusted};return true})()`);
  try{
    for(const width of [132,180,250,320]){
      stage="inline connections keyboard at "+width;
      await evaluate(`(()=>{document.documentElement.style.setProperty('--sidebar','${width}px');return true})()`);
      const labels=await evaluate("Array.from(document.querySelectorAll('#teams,#sidebar-tools button')).map(n=>({label:n.getAttribute('aria-label'),visible:!!n.getClientRects().length}))");
      assert.equal(labels.length,4);assert(labels.every(item=>item.visible&&item.label));
      await request("restore");
      const before=await evaluate("window.__rowKeyboard.calls");
      await evaluate("(()=>{document.querySelector('#teams').focus();return true})()");assert.equal(await evaluate("document.activeElement.id"),"teams");
      await enter();assert.equal(await evaluate("window.__rowKeyboard.calls"),before+1);assert.equal(await evaluate("window.__rowKeyboard.trusted"),true);
      for(const kind of ["jira","confluence","bitbucket"]){
        const selector=`#sidebar-tools [data-service="${kind}"]`;
        assert.equal(await evaluate(`document.querySelector(${JSON.stringify(selector)}).closest('.teams-control')===null`),true);
        await evaluate(`(()=>{document.querySelector(${JSON.stringify(selector)}).focus();return true})()`);
        assert.equal(await evaluate(`document.activeElement===document.querySelector(${JSON.stringify(selector)})`),true);
        await enter();await until(()=>evaluate(`document.querySelectorAll('.atlassian-connection').length===1&&!!document.querySelector('.atlassian-connection[data-kind="${kind}"]')`),"native Enter opens the exact inline service form");
        assert.equal(await evaluate("window.__rowKeyboard.calls"),before+1,"service activation never invokes the separate Teams action");
        await new Locator().locator("#dialog-footer button").click();
      }
    }
    assert.deepEqual((await api("app","state")).active,[]);
    console.log("PASS Mac inline Teams and three service keyboard controls at 132/180/250/320: accessible focus, trusted native Enter, exact forms and no bubbling; Teams action is a local callback fixture, no real sign-in");
  }finally{
    await evaluate("(()=>{const state=window.__rowKeyboard;if(state){document.querySelector('#teams').onclick=state.original;if(state.width)document.documentElement.style.setProperty('--sidebar',state.width);else document.documentElement.style.removeProperty('--sidebar');if(state.minimum)document.querySelector('#layout').style.setProperty('--sidebar-min',state.minimum);else document.querySelector('#layout').style.removeProperty('--sidebar-min');delete window.__rowKeyboard}return true})()").catch(()=>{});
    await stop();
  }
}
async function copilotPreferenceDiagnostic(){
  const settings=path.join(environment.COPILOT_HOME,"settings.json"),link=path.join(temporary,"synthetic-preference.json");
  const prior=fs.existsSync(settings)?fs.readFileSync(settings):null;
  fs.mkdirSync(path.dirname(settings),{recursive:true});
  try {
    await start();
    const p=await api("app","add_project",{directory:project});
    const session=await api("app","create_session",{projectId:p.id,provider:"copilot",workspaceMode:"direct",tools:true});
    const check=async expected=>{
      const status=await api("terminal","mcp_status",{id:session.id});
      assert.equal(status.copilotSavedDisabled,expected);
      assert.equal(status.running,false,"preference diagnostics never launch a provider");
      assert.equal(status.catalogRequested,false,"a saved preference is not connection evidence");
      assert(!fs.existsSync(path.join(data,"leases",session.id+".json")));
    };
    fs.rmSync(settings,{force:true});await check(undefined);
    for(const [value,expected]of [[{disabledMcpServers:["workflow"]},true],[{disabledMcpServers:["other"]},false],[{disabledMcpServers:["workflow",1]},undefined],[{},undefined]]){
      const bytes=Buffer.from(JSON.stringify(value));fs.writeFileSync(settings,bytes);await check(expected);
      assert.deepEqual(fs.readFileSync(settings),bytes,"diagnosis never edits saved preferences");
      if(expected===true){
        const page=new Locator();await page.evaluate(id=>showWorkflowTools({id}),session.id);
        await page.getByText("The workflow MCP server is saved as disabled in Copilot settings. Check the server in Terminal using /mcp and enable it if you choose.",{exact:true}).waitFor();
        await page.locator("#dialog-footer button").click();
      }
    }
    for(const bytes of [Buffer.from("{"),Buffer.from(JSON.stringify({disabledMcpServers:["workflow"],padding:"x".repeat(256*1024)}))]){
      fs.writeFileSync(settings,bytes);await check(undefined);assert.deepEqual(fs.readFileSync(settings),bytes);
    }
    fs.unlinkSync(settings);fs.writeFileSync(link,JSON.stringify({disabledMcpServers:["workflow"]}));
    fs.symlinkSync(link,settings);await check(undefined);fs.unlinkSync(settings);
    fs.mkdirSync(settings);await check(undefined);fs.rmdirSync(settings);
    console.log("PASS native Copilot saved-preference diagnostic: true/false/unknown, bounded regular files, symlink refusal, UI and no launch or preference writes");
  } finally {
    fs.rmSync(settings,{force:true});if(prior)fs.writeFileSync(settings,prior);
    fs.rmSync(link,{force:true});await stop();
  }
}
main().catch(error=>{const line=/atlassian-integration\.cjs:(\d+)/.exec(error.stack||"")?.[1];console.error("FAIL macOS Atlassian acceptance at "+(timeoutStage||stage)+(line?" common line "+line:"")+" ("+error.name+"); raw payload omitted");process.exitCode=1;}).finally(async()=>{
  try {
    if(!child||child.exitCode!==null||child.signalCode!==null){child=null;await start();}
    for(const kind of ["jira","confluence","bitbucket"])await api("atlassian","remove",{kind});
    const statuses=await api("atlassian","status");
    assert(providers.length===3&&["jira","confluence","bitbucket"].every(kind=>statuses[kind].configured===false&&!statuses[kind].unavailable));
    cleanupVerified=true;await stop();
  } catch {console.error("FAIL synthetic native vault cleanup or normal Quit verification");process.exitCode=1;}
  if(child&&child.exitCode===null&&child.signalCode===null)child.kill("SIGTERM");
  if(cleanupVerified)console.log("PASS all three synthetic native vault records are absent after cleanup");
  if(!process.exitCode)console.log("PASS macOS Atlassian native acceptance with Codex, Claude Code and Copilot controlled CLIs");
});
