"use strict";
// Disposable projects/profile only. No startup scanner or approval is involved.
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process"),{randomUUID}=require("node:crypto");
module.exports=async function({start,stop,api,until,page,temporary}){
 const profile=path.join(temporary,"startup-profile");await start("",profile);let window=page();
 await api("app","preferences",{rollbackBackup:true});
 const sessions=[];
 const installScanGuard=()=>window.evaluate(()=>{
  window.__startupScanCalls=[];const original=api;
  window.api=(domain,action,args)=>{
   if(domain==="app"&&action.startsWith("sharing_")){
    window.__startupScanCalls.push(action);
    if(!window.__manualScanAllowed)throw Error("Unexpected automatic sharing scan");
   }
   return original(domain,action,args);
  };return true;
 });
 const stopped=id=>until(async()=>!(await api("app","state")).active.some(row=>row.id===id),"provider stopped");
 try{
  const skip=window.locator("#dialog").getByRole("button",{name:"Skip",exact:true});if(await skip.isVisible())await skip.click();
  await installScanGuard();
  for(const provider of ["codex","claude","copilot"]){
   const folder=path.join(temporary,"startup-"+provider);fs.mkdirSync(folder);
   fs.writeFileSync(path.join(folder,"source.txt"),"Generated baseline\n");
   fs.writeFileSync(path.join(folder,".env"),"generated diagnostic "+randomUUID()+"\n");
   const count=Math.min(1200,Math.max(0,Number(process.env.WORKFLOW_STARTUP_BENCH_FILES)||64));
   for(let i=0;i<count;i++)fs.writeFileSync(path.join(folder,"sample-"+i+".txt"),"Generated source "+i+" "+"x".repeat(1000));
   const project=await api("app","add_project",{directory:folder});await window.evaluate(async id=>{await window.workflow.refresh();window.workflow.selectProject(id);},project.id);
   await window.evaluate(provider=>newSession(provider),provider);
   const dialog=window.locator("#dialog");await dialog.getByLabel("Session name",{exact:true}).fill("Generated startup "+provider);
   await dialog.getByLabel("Workspace",{exact:true}).selectOption(provider==="copilot"?"isolated":"direct");
   await dialog.getByLabel("Session and browser connection tools",{exact:true}).uncheck();
   const begin=performance.now();await dialog.getByRole("button",{name:"Start session",exact:true}).click();
   const session=await until(async()=>(await api("app","state")).sessions.find(row=>row.name==="Generated startup "+provider),"UI creates session");sessions.push(session);
   const run=await until(async()=>(await api("app","state")).active.find(row=>row.id===session.id),"UI starts provider without confirmation");
   assert.equal(await window.evaluate(()=>window.__startupScanCalls.length),0);
   assert.equal(await window.locator("#sharing-remember").count(),0);await until(async()=>!await dialog.isVisible(),"creation dialog closes without another approval");
   const baselinePath=path.join(profile,"workspaces",session.id,"baseline.json"),baseline=fs.readFileSync(baselinePath);
   await api("terminal","write",{id:session.id,runId:run.runId,data:"Generated ping "+provider+"\r"});
   await until(async()=>Buffer.from((await api("terminal","attach",{id:session.id})).data,"base64").toString().includes("Received: Generated ping "+provider),"live provider interaction");
   const firstInteractionMs=performance.now()-begin;
   assert.equal((await api("terminal","attach",{id:session.id})).runId,run.runId);
   await api("terminal","stop",{id:session.id,runId:run.runId});await stopped(session.id);
   const conversation=(await api("app","state")).sessions.find(row=>row.id===session.id).conversationId;
   await window.evaluate(id=>toggleTerminal(id),session.id);
   await until(async()=>(await api("app","state")).active.some(row=>row.id===session.id),"reopen without scan");
   assert.equal((await api("app","state")).sessions.find(row=>row.id===session.id).conversationId,conversation);
   await api("terminal","stop",{id:session.id});await stopped(session.id);
   assert.deepEqual(fs.readFileSync(baselinePath),baseline,"reopening preserves rollback baseline");
   fs.writeFileSync(path.join(session.directory,"source.txt"),"Generated edited\n");
   const context={sessionId:session.id,path:"source.txt"},diff=await api("files","diff",context);
   await assert.rejects(api("files","restore",{...context,stamp:"stale"}));
   assert.equal(fs.readFileSync(path.join(session.directory,"source.txt"),"utf8"),"Generated edited\n");
   const undo=await api("files","restore",{...context,stamp:diff.stamp});assert.equal(fs.readFileSync(path.join(session.directory,"source.txt"),"utf8"),"Generated baseline\n");
   await api("files","undo_restore",{sessionId:session.id,token:undo.id});assert.equal(fs.readFileSync(path.join(session.directory,"source.txt"),"utf8"),"Generated edited\n");
   await api("app","session_patch",{id:session.id,archived:true});
   await assert.rejects(window.evaluate(id=>toggleTerminal(id),session.id));
   assert.equal(await window.evaluate(id=>starting.has(id),session.id),false,"failed launch releases the busy state");
   await api("app","session_patch",{id:session.id,archived:false});
   assert.equal(await window.evaluate(()=>window.__startupScanCalls.length),0);assert(!fs.existsSync(path.join(folder,".git")),"Git is never initialized for a plain project");
   console.log(JSON.stringify({startupMeasurement:{provider,files:count+2,createAndFirstInteractionMs:firstInteractionMs,automaticScans:0}}));
  }
  const gitFolder=path.join(temporary,"changes-default-git");fs.mkdirSync(gitFolder);
  const git=(...args)=>cp.execFileSync("git",args,{cwd:gitFolder,windowsHide:true,stdio:"pipe"});
  git("init","-b","main");git("config","user.name","Workflow Test");git("config","user.email","test@localhost");git("config","commit.gpgsign","false");
  const hooks=path.join(temporary,"empty-hooks");fs.mkdirSync(hooks);git("config","core.hooksPath",hooks);
  fs.writeFileSync(path.join(gitFolder,"source.txt"),"Generated git baseline\n");git("add",".");git("commit","-m","Generated baseline");
  const project=await api("app","add_project",{directory:gitFolder});
  const gitSelected=()=>until(async()=>await window.locator("#changes-mode-git").getAttribute("aria-pressed")==="true","Git is the default changes view");
  for(const provider of ["codex","claude","copilot"]){
   const s=await api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false});
   await window.evaluate(async id=>{await window.workflow.refresh();window.workflow.selectSession(id,true);await window.workflow.openPanel("changes");},s.id);await gitSelected();
   await window.locator("#session-chat-view").click();await gitSelected();
  }
  assert.equal((await api("app","state")).active.length,0,"opening Chat/changes never starts providers");
  await window.locator("#changes-mode-session").click();
  await window.evaluate(()=>window.workflow.openPanel("files"));await window.locator('#panel-tabs button[data-tab="changes"]').click();await gitSelected();
  await window.evaluate(()=>window.workflow.openPanel("changes",true,"session"));assert.equal(await window.locator("#changes-mode-session").getAttribute("aria-pressed"),"true","explicit session diff links remain session diffs");
  await window.evaluate(()=>{const saved=JSON.parse(localStorage.getItem("agentloom-layout"));saved.panel="changes";saved.changesPreference="session";localStorage.setItem("agentloom-layout",JSON.stringify(saved));return true;});
  await stop();await start("",profile);window=page();await gitSelected();assert.equal((await api("app","state")).active.length,0,"reopening the application never starts providers");
  await window.evaluate(async id=>{window.workflow.selectSession(id,true);await window.workflow.openPanel("changes");},sessions[0].id);
  await until(async()=>await window.locator("#changes-mode-session").getAttribute("aria-pressed")==="true","plain project falls back to session changes");assert.equal(await window.locator("#changes-mode-git").isVisible(),false);
  await window.evaluate(()=>{window.__manualScanAllowed=true;return true;});await installScanGuard();
  await window.evaluate(id=>rescanSessionFiles(id),sessions[0].id);
  await window.locator("#dialog").getByText(".env",{exact:true}).waitFor();assert.equal(await window.locator("#sharing-remember").count(),0);
  assert.equal((await api("app","state")).active.length,0,"manual scan is a report, not permission to launch");await window.locator("#dialog-footer button").click();
  console.log("PASS three-provider UI creation/reopen without scans or approval, rollback/undo and failure guards, Git defaults after reopen/legacy layout and plain-folder fallback; manual scan remains explicit");
 }finally{await stop();}
};
