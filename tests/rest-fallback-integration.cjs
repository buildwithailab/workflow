"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const cp = require("node:child_process"), crypto = require("node:crypto");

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
    for (const provider of ["codex","claude","copilot"]) {
      const work = path.join(data,"rest-test",provider);
      fs.mkdirSync(work,{recursive:true});
      const present = name => fs.existsSync(path.join(work,name));
      const session = await api("app","create_session",{projectId,provider,workspaceMode:"direct",tools:true});
      const id = session.id;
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
      sessions.push({id,provider,run:start.runId,send,state});
    }
    await toggle(false);
    const beforeDisabled=requests.length;
    for(const {send,state} of sessions) {
      assert.equal((await state()).restFallback,"off");
      assert.equal((await send({name:"jira_read_issue",args:{key}})).code,1);
    }
    assert.equal(requests.length,beforeDisabled,"turning off blocks every provider before HTTP");
    await toggle(true);
    for (const [index,s] of sessions.entries()) {
      const {send, state, provider}=s;
      assert.equal((await state()).restFallback,"available");
      const cap=await send({shell:true});
      assert.equal(cap.code,0,provider+" shell capability probe");
      assert.equal(cap.result.transport,"rest");
      assert.equal(cap.result.services.length,5);
      assert(cap.result.services.every(v=>v.configured));
      assert.equal(Object.keys(cap.result.tools).length,17);
      const before=requests.length;
      for (const name of ["database_sql","bitbucket_git_push","teams_send_message","browser_open"]) {
        assert(!cap.result.tools[name]);
        assert.equal((await send({name})).code,1);
      }
      const jira={name:"jira_read_issue",args:{key}};
      assert.equal((await send({...jira,wrongRun:sessions[(index+1)%3].run})).code,1);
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
