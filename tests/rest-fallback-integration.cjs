"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const cp = require("node:child_process"), crypto = require("node:crypto");
const http = require("node:http");

// Generated loopback page. The delayed assertion signals when the webview is
// actually reading the page, so toggling access is not a timing guess.
async function testEmbeddedBrowser({api, sessions, until, setting}) {
  let observed = false, release;
  const server = http.createServer((req, res) => {
    res.setHeader("Cache-Control","no-store");
    if(req.url==="/observed") {
      observed=true;
      release=()=>res.end("complete");
      return;
    }
    res.setHeader("Content-Type","text/html; charset=utf-8");
    res.end('<!doctype html><title>Generated page</title><input type="text"><button>Save</button><p>Ready</p>'+
      '<script>let count=0;document.querySelector("button").onclick=()=>{document.querySelector("p").textContent=document.querySelector("input").value+" "+(++count)};'+
      'if(location.search==="?delay"){let reading=false;Object.defineProperty(document.body,"innerText",{get(){'+
      'const text=new String(document.querySelector("p").textContent);text.includes=needle=>{'+
      'if(needle==="complete"&&!reading){reading=true;fetch("/observed").then(r=>r.text()).then(t=>document.querySelector("p").textContent=t)}'+
      'return String(text).includes(needle)};return text}})}</script>');
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const url="http://127.0.0.1:"+server.address().port+"/";
  try {
    for(const s of sessions) {
      const {send,provider}=s;
      const opened=await send({name:"browser_open",args:{url}});
      assert.equal(opened.code,0,provider+" embedded open");
      assert.equal(opened.result.mode,"embedded");
      s.tab=opened.result.id;assert(s.tab);
    }
    for(const [index,s] of sessions.entries()) {
      const {send,provider,id,tab:pageId}=s, peer=sessions[(index+1)%sessions.length];
      const call=(name,args={})=>send({name,args});
      const permission=browserAccess=>api("app","session_patch",{id,browserAccess});
      const cap=(await call("connection_capabilities")).result;
      assert.equal(cap.browser.enabled,true);
      assert.deepEqual(cap.tools.browser_open.properties.mode.enum,["embedded"]);
      for(const name of ["browser_read","browser_action","browser_assert"])assert(cap.tools[name]);
      const read=await until(async()=>{
        const result=(await call("browser_read")).result;
        return result?.elements?.some(e=>e.text==="Save") && result;
      },provider+" fallback page is readable");
      assert(read.contentIsUntrusted);assert.equal(read.pageId,pageId);
      const background=(await call("browser_read",{pageId,screenshot:true})).result;
      assert(background?.text.includes("Ready") && background.elements.length>=2,provider+" background read preserves content");
      assert(background.screenshot?.startsWith("data:image/png;base64,")||background.screenshotUnavailable===true);
      await api("browser","viewport",{pageId,sessionId:id,x:450,y:130,width:650,height:540,visible:true});
      const snapshot=await until(async()=>{
        const info=(await call("browser_read",{pageId,screenshot:true})).result;
        return info?.screenshot?.startsWith("data:image/png;base64,")&&info;
      },provider+" visible embedded screenshot",15000);
      await api("browser","hide",{sessionId:id});
      const input=snapshot.elements.find(e=>e.tag==="input"),button=snapshot.elements.find(e=>e.text==="Save");
      const body="Generated "+crypto.randomUUID();
      const act={name:"browser_action",args:{pageId,action:"click",documentId:snapshot.documentId,ref:button.ref}};
      const stale=await call("browser_action",{...act.args,documentId:read.documentId});
      assert.equal(stale.code,1);assert.equal(stale.automaticRetry,false);
      assert((await call("browser_action",{pageId,action:"fill",documentId:snapshot.documentId,ref:input.ref,text:body})).result.done);
      assert((await send(act)).result.done);
      const check={pageId,check:"text_contains",expected:body+" 1"};
      assert((await call("browser_assert",check)).result.passed,"click fired exactly once");
      const failed=await call("browser_assert",{...check,expected:body+" 2",timeoutMs:0});
      assert.equal(failed.code,1);assert.equal(failed.result.passed,false);
      const trace=await api("browser","trace",{sessionId:id});
      assert(trace.some(step=>step.kind==="assert"&&step.passed));
      assert(trace.some(step=>step.kind==="assert"&&!step.passed));
      for(const [name,args] of [
        ["browser_open",{url,mode:"chrome"}],["browser_open",{url:"file:///invalid"}],
        ["browser_read",{sessionId:peer.id,pageId:peer.tab}],["browser_read",{pageId:peer.tab}],
        ["browser_open",{url,newTab:false,pageId:peer.tab}],["browser_action",{...act.args,pageId:peer.tab}],
        ["browser_assert",{...check,pageId:peer.tab}],["browser_close",{pageId}]
      ])assert.equal((await call(name,args)).code,1,provider+" disallowed "+name);
      assert.equal((await send({name:"browser_read",args:{pageId:peer.tab},wrongRun:peer.run})).code,1);
      await permission(false);
      assert.equal((await s.state()).browserAccess,false);
      const restricted=(await call("connection_capabilities")).result;
      assert.equal(restricted.browser.enabled,false);assert.equal(Object.keys(restricted.tools).length,23);
      for(const name of ["browser_open","browser_read","browser_action","browser_assert"])
        assert(!restricted.tools[name]);
      assert.equal((await call("bitbucket_list_repositories")).code,0,"browser permission does not affect saved services");
      assert.equal((await call("browser_open",{url})).code,1);
      assert.equal((await call("browser_read",{pageId})).code,1);
      assert.equal((await send(act)).code,1);
      assert.equal((await call("browser_assert",check)).code,1);
      assert.equal((await peer.send({name:"browser_read"})).code,0);
      await permission(true);
      assert.equal((await call("browser_assert",check)).code,0);
      assert.equal((await api("browser","tabs",{sessionId:id})).tabs.length,1);
      assert.equal((await api("terminal","attach",{id})).runId,s.run);
      console.log("PASS "+provider+" fallback embedded open/read/screenshot/fill/click/assert, stale document, tab isolation and permission");
    }
    const {send,id}=sessions[0];
    const delayed=(await send({name:"browser_open",args:{url:url+"?delay"}})).result;
    assert(!observed);
    const pending=send({name:"browser_assert",args:{pageId:delayed.id,check:"text_contains",expected:"complete",timeoutMs:8000}});
    await until(()=>observed,"embedded assertion in flight",6000);
    for(const browserAccess of [false,true]) {
      await api("app","session_patch",{id,browserAccess});
      assert.equal((await sessions[0].state()).browserAccess,browserAccess);
    }
    release();release=null;
    const blocked=await pending;
    assert.equal(blocked.code,1);assert(!blocked.result);assert.equal(blocked.automaticRetry,false);
    await setting(false);
    assert.equal((await send({name:"browser_read"})).code,1);
    await setting(true);
    assert.equal((await send({name:"browser_read"})).code,0);
    console.log("PASS browser revocation drops a pending result across re-enable and honors the global switch");
  } finally {
    release?.();
    server.closeAllConnections?.();server.close();
  }
}

module.exports = async function restFallback({api, page, data, project, projectId, until, requests, key, pageId, secrets, mcp, hold, release}) {
  const setting = enabled => api("atlassian", "rest_fallback", enabled === undefined ? {} : {enabled});
  const toggle = async enabled => {
    await page.evaluate(() => openAtlassianConnections());
    const checkbox = page.locator("#rest-fallback");
    await checkbox.waitFor();
    assert.equal(await checkbox.evaluate(e => e.checked), !enabled);
    await checkbox.click();
    await until(async () => await checkbox.evaluate(e => !e.disabled) && (await setting()).enabled === enabled, "saved live REST setting");
    await page.locator("#dialog-footer button").click();
  };
  assert.equal((await setting()).enabled, true, "REST is enabled without a saved preference");
  await assert.rejects(setting("yes"));
  const marker = path.join(project,"provider-mcp-client-fixture");
  fs.writeFileSync(marker,path.join(__dirname,"rest-provider-client.cjs"));
  const sessions = [];
  try {
    for (const provider of ["codex","claude","copilot","gemini"]) {
      const work = path.join(data,"rest-test",provider);
      fs.mkdirSync(work,{recursive:true});
      const present = name => fs.existsSync(path.join(work,name));
      const session = await api("app","create_session",{projectId,provider,workspaceMode:"direct",tools:true});
      const id = session.id;
      const seeded = await require("./rest-session-links.cjs").seed(api,data,session);
      const start = await api("terminal","start",{id});
      let index = 0;
      const send = async request => {
        const number=++index;
        const input=path.join(work,"request"+number);
        fs.writeFileSync(input+".tmp",JSON.stringify(request));
        fs.renameSync(input+".tmp",input);
        await until(()=>present("result"+number)||present("failed"),provider+" helper "+number,30000);
        assert(!present("failed"),provider+" helper execution "+number);
        const reply=fs.readFileSync(path.join(work,"result"+number),"utf8");
        for (const token of secrets.values()) assert(!reply.includes(token),"saved credentials never reach REST command output");
        return JSON.parse(reply);
      };
      await until(()=>present("ready")||present("failed"),provider+" reads REST instructions");
      assert(!present("failed"),"provider received CLI and connection instructions");
      const state = () => api("terminal","mcp_status",{id});
      assert.equal((await state()).restFallback,"available");
      const first=await send({name:"jira_read_issue",args:{key}});
      assert.equal(first.code,0,provider+" can read Jira before any setting change");
      assert(first.result.contentIsUntrusted);
      sessions.push({id,provider,run:start.runId,send,state,...seeded});
    }
    await toggle(false);
    const beforeDisabled=requests.length;
    for(const {send,state} of sessions) {
      assert.equal((await state()).restFallback,"off");
      assert.equal((await send({name:"jira_read_issue",args:{key}})).code,1);
    }
    assert.equal(requests.length,beforeDisabled,"turning off blocks every provider before HTTP");
    await toggle(true);
    const firstLinkRequest = requests.length;
    await require("./rest-session-links.cjs").verify({api,project,sessions,setting,mcp});
    assert.equal(requests.length,firstLinkRequest,"linked session operations stay local");
    await testEmbeddedBrowser({api,sessions,until,setting});
    for (const [index,s] of sessions.entries()) {
      const {send, state, provider}=s;
      assert.equal((await state()).restFallback,"available");
      const cap=await send({shell:true});
      assert.equal(cap.code,0,provider+" shell capability probe");
      assert.equal(cap.result.transport,"rest");
      assert.equal(cap.result.services.length,5);
      assert(cap.result.services.every(v=>v.configured));
      assert.equal(Object.keys(cap.result.tools).length,27);
      const before=requests.length;
      for (const name of ["database_sql","bitbucket_git_push","teams_send_message","browser_eval"]) {
        assert(!cap.result.tools[name]);
        assert.equal((await send({name})).code,1);
      }
      const jira={name:"jira_read_issue",args:{key}};
      assert.equal((await send({...jira,wrongRun:sessions[(index+1)%sessions.length].run})).code,1);
      assert.equal((await send({name:"connection_request",args:{method:"GET",service:"jira",path:"https://elsewhere.invalid/"}})).code,1);
      assert.equal(requests.length,before,"outside service or wrong live process never reaches the server");
      for(const [name,args] of [["jira_read_issue",{key}],["confluence_read_page",{pageId}],["bitbucket_list_repositories",{}],["sonarqube_read_issues",{project:"generated"}],["fortify_read_issue",{issueId:23}]]) {
        const read=await send({name,args});
        assert.equal(read.code,0,provider+" "+name);
        assert(read.result.contentIsUntrusted);
      }
      for(const service of secrets.keys()){
        const write={name:"connection_request",args:{service,method:"POST",path:"api/workflow-fixture",body:{title:"İçerik "+crypto.randomUUID()}}};
        const created=await send(write);
        assert.equal(created.result?.status,201);
        assert.equal(created.result.data.item.title,write.args.body.title);
        const count=requests.length;
        assert.equal((await send(write)).code,1);
        assert.equal(requests.length,count,"duplicate command write suppressed");
        const denied=await send({name:write.name,args:{...write.args,query:{status:403}}});
        assert.equal(denied.code,1);
        assert.equal(denied.result.status,403);
        assert.equal(requests.length,count+1,"403 produces one server operation");
      }
      assert.equal(await send({action:"connect"}),true);
      await until(async()=>(await state()).restFallback==="standby","MCP owns tool routing");
      assert.equal((await send({name:"browser_read"})).code,1);
      assert((await mcp(s.id,"browser_read",{pageId:s.tab})).result.documentId);
      const count=requests.length;
      assert.equal((await send(jira)).code,1);
      assert.equal(requests.length,count,"active MCP prevents fallback");
      const mutation={method:"POST",service:"jira",path:"api/workflow-fixture",body:{title:crypto.randomUUID()}};
      assert.equal((await mcp(s.id,"connection_request",mutation)).result.status,201);
      assert.equal(await send({action:"disconnect"}),true);
      assert.equal((await state()).restFallback,"standby","second live adapter retains priority");
      assert.equal((await send(jira)).code,1);
      assert.equal(await send({action:"disconnect"}),true);
      await until(async()=>(await state()).restFallback==="available","fallback after adapter exit");
      assert.equal((await send({name:"browser_read",args:{pageId:s.tab}})).code,0);
      assert.equal((await state()).catalogRequested,true,"historic catalog evidence is preserved");
      const equivalent={...mutation,path:"/"+mutation.path,headers:{},query:{},download:true};
      assert.equal((await send({name:"connection_request",args:equivalent})).code,1);
      assert.equal(requests.length,count+1,"MCP write is not replayed after disconnect");
      assert.equal((await send(jira)).code,0);
      assert.equal((await api("terminal","attach",{id:s.id})).runId,s.run);
      console.log("PASS "+provider+" REST shell, five saved services, MCP priority, reconnection, error and write guards");
    }
    if (process.platform==="win32") {
      const host=JSON.parse(fs.readFileSync(path.join(data,"ready.json")));
      const attempts=requests.length;
      const outsider=cp.spawnSync(process.env.WORKFLOW_TEST_EXE||path.resolve(__dirname,"../target/debug/workflow.exe"),["--rest","jira_read_issue"],{
        env:{...process.env,WORKFLOW_REST_ENDPOINT:host.endpoint,WORKFLOW_REST_RUN:sessions[0].run,WORKFLOW_REST_HOST:String(host.pid)},
        input:JSON.stringify({key}),encoding:"utf8",windowsHide:true,timeout:8000
      });
      assert.equal(outsider.status,1);
      assert(JSON.parse(outsider.stdout).error);
      assert.equal(requests.length,attempts,"same binary outside the provider job has no access");
    }
    for (const [index,session] of sessions.entries()) {
      const count=requests.length;
      const held=hold();
      const inFlight=session.send({name:"jira_read_issue",args:{key}});
      await held;
      if (index===sessions.length-1) await api("atlassian","remove",{kind:"jira"});
      else {await toggle(false);await toggle(true);}
      release();
      assert.equal((await inFlight).code,1,"revocation suppresses the in-flight response");
      assert.equal(requests.length,count+1,"no comment or remote-link GET after revocation");
    }
    for(const s of sessions) {
      assert.equal((await s.send({name:"jira_read_issue",args:{key}})).code,1);
      assert.equal((await s.send({name:"bitbucket_list_repositories"})).code,0);
    }
    await toggle(false);
    for(const s of sessions) {
      assert.equal((await s.send({name:"connection_capabilities"})).code,1);
      assert.equal(await s.send({action:"finish"}),true);
    }
    assert(requests.every(r=>r.authorized),"REST only uses its own service token");
    await setting(true);
  } finally {
    fs.unlinkSync(marker);
    for (const {id} of sessions) {
      await api("terminal","stop",{id});
      await until(async()=>!(await api("terminal","mcp_status",{id})).running,"REST test provider stops");
    }
  }
};
