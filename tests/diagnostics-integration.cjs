"use strict";
// Uses disposable profiles and runtime-generated sentinels only.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),crypto=require("node:crypto");
module.exports=async function({start,stop,api,until,page,project,data}){
  const directory=path.join(data,"diagnostics"),logs=path.join(directory,"logs"),sentinel=crypto.randomUUID();
  const read=()=>fs.existsSync(logs)?fs.readdirSync(logs).filter(n=>n.endsWith(".jsonl")).flatMap(n=>fs.readFileSync(path.join(logs,n),"utf8").trim().split("\n").filter(Boolean).map(l=>JSON.parse(l))):[];
  await start("",data);
  try{
    const status=await until(async()=>{const s=await api("diagnostics","status");return s.ready&&s.available&&s;},"diagnostics ready");
    assert.equal(status.enabled,true);assert.equal(path.normalize(status.directory),path.normalize(logs));assert.equal(status.retentionDays,5);assert.equal(status.maxFileBytes,1048576);assert.equal(status.maxTotalBytes,20971520);
    const p=await api("app","add_project",{directory:project}),sessions=[];
    for(const provider of ["codex","claude","copilot"]){
      const s=await api("app","create_session",{projectId:p.id,provider,workspaceMode:"direct",tools:false});
      const run=await api("terminal","start",{id:s.id});sessions.push({s,run,provider});
      await until(()=>read().some(e=>e.event==="provider_started"&&e.provider===provider),"provider start logged");
    }
    await page().evaluate(()=>openSettings());
    await page().evaluate(()=>[...document.querySelectorAll('#dialog-body button')].find(b=>b.textContent===tr("Hata günlükleri")).click());
    await until(()=>page().evaluate(()=>!!document.querySelector('#diagnostics-enabled')),"diagnostics settings");
    assert.equal(await page().evaluate(()=>document.querySelector('#diagnostics-enabled').checked),true);
    assert.equal(path.normalize(await page().evaluate(()=>document.querySelector('#diagnostics-path').textContent)),path.normalize(logs));
    if(process.env.WORKFLOW_DIAGNOSTICS_SCREENSHOTS==="1"){
      for(const theme of ["dark","light"]){
        await page().evaluate(theme=>window.workflowTheme.setPreference(theme),theme);
        await page().screenshot({path:path.join(data,"generated-diagnostics-"+theme+".png")});
      }
      await page().evaluate(()=>window.workflowTheme.setPreference("dark"));
    }
    await page().evaluate(value=>{
      const error=new TypeError(value);
      window.reportDiagnosticError(error,true,{asset:"https://"+value+".invalid/app.js?secret="+value,line:17,column:9});
      dispatchEvent(new PromiseRejectionEvent("unhandledrejection",{promise:Promise.resolve(),reason:new RangeError(value)}));
    },sentinel);
    await assert.rejects(api("terminal","attach",{id:sentinel}));
    await until(()=>read().some(e=>e.event==="frontend_error"&&e.errorKind==="TypeError"&&e.sourceFile==="app.js"&&e.sourceLine===17),"frontend safe location");
    await until(()=>read().some(e=>e.event==="api_error"&&e.component==="terminal"),"backend error");
    for(const {s,run,provider}of sessions){
      const attached=await api("terminal","attach",{id:s.id});assert.equal(attached.runId,run.runId,"settings/errors preserve live run");
      const snapshot=await api("app","state"),conversation=snapshot.sessions.find(v=>v.id===s.id)?.conversationId;
      await api("terminal","stop",{id:s.id});await until(()=>read().some(e=>e.event==="provider_exited"&&e.provider===provider),"exit logged");
      const after=await api("app","state");assert.equal(after.sessions.find(v=>v.id===s.id)?.conversationId,conversation);
    }
    assert(!JSON.stringify(read()).includes(sentinel));
    for(const {s,run}of sessions){assert(!JSON.stringify(read()).includes(s.id));assert(!JSON.stringify(read()).includes(run.runId));}
    await page().evaluate(()=>document.querySelector('#diagnostics-enabled').click());
    await until(async()=>!(await api("diagnostics","status")).enabled,"disabled acknowledged");
    await until(()=>!fs.existsSync(path.join(directory,"running.json")),"disabled clears marker");
    const before=JSON.stringify(read());await assert.rejects(api("terminal","attach",{id:crypto.randomUUID()}));
    await page().evaluate(()=>window.reportDiagnosticError(new TypeError("generated disabled event"),true));
    await new Promise(r=>setTimeout(r,150));assert.equal(JSON.stringify(read()),before,"off suppresses new logs");
  }finally{await stop();}
  await start("",data);
  try{assert.equal((await api("diagnostics","status")).enabled,false);await api("diagnostics","enabled",{enabled:true});}
  finally{await stop();}
  assert(!fs.existsSync(path.join(directory,"running.json")),"normal shutdown clears marker");
  const old=new Date();old.setUTCDate(old.getUTCDate()-6);
  const oldName="workflow-"+old.toISOString().slice(0,10)+"T00-00-00.000Z-000.jsonl";
  fs.writeFileSync(path.join(logs,oldName),"{}\n");
  fs.writeFileSync(path.join(directory,"running.json"),JSON.stringify({version:1,pid:1,startedAt:Date.now()-1000}));
  await start("",data);
  try{await until(()=>read().some(e=>e.event==="previous_unclean_shutdown"),"unclean previous shutdown");assert(!fs.existsSync(path.join(logs,oldName)));}
  finally{await stop();}
  assert(!JSON.stringify(read()).includes(sentinel));
  for(const name of fs.readdirSync(logs)){assert(fs.statSync(path.join(logs,name)).size<=1048576);}
  console.log("PASS local diagnostics settings, privacy, lifecycle across three controlled providers, retention, disable and restart");
};
