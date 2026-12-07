"use strict";
// Generated projects and conversations only; never points at a real profile.
const fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process"),assert=require("node:assert/strict"),crypto=require("node:crypto");
module.exports=async function({start,stop,api,until,page,temporary}){
  const profile=path.join(temporary,"record-deletion-profile"),source=path.join(temporary,"record-deletion-source");
  const {shim}=require("./provider-history-delete.cjs").rpcFixture(temporary);
  const gitRoot=path.join(temporary,"record-deletion-repository");
  // Empty CLI homes still reserve conversation IDs when a terminal starts.
  // Their existence must not turn an unpersisted conversation into a delete error.
  for(const provider of ["codex","claude","copilot"])fs.mkdirSync(path.join(profile,"test-"+provider+"-home"),{recursive:true});
  fs.mkdirSync(source);fs.mkdirSync(gitRoot);fs.writeFileSync(path.join(source,"preserved.txt"),"Generated source\n");fs.writeFileSync(path.join(gitRoot,"preserved.txt"),"Generated Git source\n");
  const git=(...args)=>cp.execFileSync("git",args,{cwd:gitRoot,encoding:"utf8",windowsHide:true,env:{...process.env,GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null",GIT_CONFIG_NOSYSTEM:"1"}}).trim();
  git("init");git("add",".");git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","-m","Generated initial state");
  const head=git("rev-parse","HEAD");let survivor,project,other;
  const state=()=>api("app","state"),preview=scope=>api("record_delete","preview",scope);
  const remove=async scope=>{const review=await preview(scope);return api("record_delete","delete",{...scope,revision:review.revision,confirmation:"DELETE"});};
  try{
    await start("",profile);
    await api("app","provider_path",{provider:"copilot",path:shim});
    project=await api("app","add_project",{directory:source});other=await api("app","add_project",{directory:gitRoot});
    survivor=await api("app","create_session",{projectId:project.id,provider:"codex",workspaceMode:"direct",name:"Generated survivor"});
    const survivorRun=await api("terminal","start",{id:survivor.id});
    for(const provider of ["codex","claude","copilot"]){
      const session=await api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",name:"Generated "+provider});
      const scope={scope:"session",projectId:project.id,id:session.id};
      const run=await api("terminal","start",{id:session.id});
      const review=await preview(scope);
      await assert.rejects(api("record_delete","delete",{...scope,revision:review.revision,confirmation:"DELETE"}),/durdur|kapanış/);
      assert((await state()).sessions.some(s=>s.id===session.id));
      fs.mkdirSync(path.join(profile,"attachments",session.id),{recursive:true});fs.writeFileSync(path.join(profile,"attachments",session.id,"generated.txt"),crypto.randomBytes(20));
      const fresh=await preview(scope);
      await assert.rejects(api("record_delete","delete",{...scope,revision:fresh.revision}),/onayı/);
      await page().evaluate(async({id,projectId})=>{await window.workflow.refresh();await deleteRecords({scope:"session",projectId,id},"Generated");},{id:session.id,projectId:project.id});
      const dialog=page().locator("#dialog");
      await dialog.getByRole("button",{name:"Cancel",exact:true}).click();assert((await state()).sessions.some(s=>s.id===session.id));
      await page().evaluate(async({id,projectId})=>deleteRecords({scope:"session",projectId,id},"Generated"),{id:session.id,projectId:project.id});
      if(provider==="codex"&&process.env.WORKFLOW_TEST_RECORD_DELETE_SCREENSHOTS==="1") {
        const folder=path.join(__dirname,"../target/record-delete-review/screenshots");fs.mkdirSync(folder,{recursive:true});
        for(const theme of ["dark","light"]){await page().evaluate(theme=>window.workflowTheme.setPreference(theme),theme);await dialog.screenshot({path:path.join(folder,"delete-"+theme+".png")});}
      }
      // Hold an older app-state response and an unrelated connection probe.
      // Neither may resurrect a durable delete or leave its modal spinning.
      await page().evaluate(()=>{
        const original=api,old=structuredClone(db),sidebar=refreshSidebarTools;
        let held=false,release;
        api=(domain,action,args)=>{
          if(!held && domain==="app" && action==="state") {held=true;return new Promise(resolve=>{release=()=>resolve(old);});}
          return original(domain,action,args);
        };
        const pending=sync();
        refreshSidebarTools=()=>new Promise(()=>{});
        window.finishDeletionRace=async()=>{release();await pending;api=original;refreshSidebarTools=sidebar;applyWorkspaceState(old);};
      });
      await dialog.getByRole("button",{name:"Delete permanently",exact:true}).click();await dialog.waitFor({state:"hidden"});
      await page().evaluate(async()=>{await window.finishDeletionRace();delete window.finishDeletionRace;});
      assert.equal(await page().locator('[data-session-id="'+session.id+'"]').count(),0);
      await page().locator("#archive").click();
      assert.equal(await page().locator('.archive-row[data-session-id="'+session.id+'"]').count(),0);
      await page().locator("#dialog-close").click();
      assert(!(await state()).sessions.some(s=>s.id===session.id));
      assert(!fs.existsSync(path.join(profile,"workspaces",session.id)));assert(!fs.existsSync(path.join(profile,"attachments",session.id)));assert(!fs.existsSync(path.join(profile,"transcripts",session.id+".ansi")));
      await assert.rejects(api("terminal","attach",{id:session.id}),/bulunamadı/);
      assert.equal((await api("terminal","attach",{id:survivor.id})).runId,survivorRun.runId);
      console.log("PASS "+provider+" permanent deletion, live-run refusal, cancel and unaffected neighbouring conversation");
    }
    const folder=await api("app","folder_create",{projectId:other.id,name:"Generated folder"});
    const tree=await api("app","create_session",{projectId:other.id,provider:"claude",folderId:folder.id,name:"Generated tree"});
    const branch=tree.branch;await api("app","session_patch",{id:tree.id,archived:true});
    const folderScope={scope:"folder",projectId:other.id,folderId:folder.id};
    assert.equal((await preview(folderScope)).sessions.length,1);await remove(folderScope);
    assert(!fs.existsSync(path.join(profile,"archive",tree.id)));assert.equal(git("rev-parse","HEAD"),head);assert(git("branch","--list",branch).includes(branch));
    assert(!(await state()).projects.find(p=>p.id===other.id).sessionFolders.some(f=>f.id===folder.id));
    const general=await api("app","create_session",{projectId:other.id,provider:"copilot",workspaceMode:"direct",name:"Generated General"});
    await page().evaluate(async id=>{await window.workflow.refresh();window.workflow.selectProject(id);},other.id);
    const generalMenu=page().locator('[data-folder-menu=""]');await generalMenu.click();
    await page().getByRole("menuitem",{name:"Move folder to archive",exact:true}).click();
    await until(async()=>(await state()).sessions.find(s=>s.id===general.id).archived===true,"General folder archived from menu");
    await page().locator("#archive").click();
    const row=page().locator('.archive-row[data-session-id="'+general.id+'"]');
    await row.getByRole("button",{name:"Delete",exact:true}).click();
    await page().locator("#dialog").getByRole("button",{name:"Delete permanently",exact:true}).click();
    await until(async()=>!(await state()).sessions.some(s=>s.id===general.id),"archived session deleted in UI");
    await until(async()=>await page().locator('.archive-row[data-session-id="'+general.id+'"]').count()===0,"archived row removed from history and archive");
    await page().locator("#dialog-close").click();
    await remove({scope:"folder",projectId:other.id,folderId:null});
    assert.equal((await state()).projects.find(p=>p.id===other.id).generalFolderHidden,true);
    await api("app","create_session",{projectId:other.id,provider:"codex",workspaceMode:"direct"});
    await page().evaluate(()=>window.workflow.refresh());assert(await page().locator('[data-folder-id=""]').isVisible(),"new General session reveals virtual folder");
    const stale=await preview({scope:"project",projectId:other.id});
    await api("app","create_session",{projectId:other.id,provider:"copilot",workspaceMode:"direct"});
    await assert.rejects(api("record_delete","delete",{scope:"project",projectId:other.id,revision:stale.revision,confirmation:"DELETE"}),/değişti/);
    await remove({scope:"project",projectId:other.id});assert(!(await state()).projects.some(p=>p.id===other.id));
    assert.equal(git("rev-parse","HEAD"),head);assert.equal(fs.readFileSync(path.join(gitRoot,"preserved.txt"),"utf8"),"Generated Git source\n");
    console.log("PASS archived worktree and branch preservation; General archive/delete/recreate; stale project scope rejected");
    const copy=await api("app","create_session",{projectId:project.id,provider:"claude",name:"Generated copy"});
    const external=path.join(copy.directory,"external-link");
    fs.symlinkSync(source,external,process.platform==="win32"?"junction":"dir");
    await assert.rejects(remove({scope:"session",projectId:project.id,id:copy.id}),/doğrulanamadı|bağlantı/);
    assert((await state()).sessions.some(s=>s.id===copy.id));assert(fs.existsSync(path.join(source,"preserved.txt")));
    fs.unlinkSync(external);
    await api("app","session_patch",{id:copy.id,archived:true});
    const otherArtifacts=path.join(profile,"attachments",survivor.id);fs.mkdirSync(otherArtifacts,{recursive:true});fs.writeFileSync(path.join(otherArtifacts,"keep.txt"),"Generated survivor attachment");
    await remove({scope:"session",projectId:project.id,id:copy.id});assert(!fs.existsSync(path.join(profile,"archive",copy.id)));assert(fs.existsSync(path.join(otherArtifacts,"keep.txt")));
    const empty=path.join(temporary,"record-deletion-empty");fs.mkdirSync(empty);
    const emptyProject=await api("app","add_project",{directory:empty});
    await page().evaluate(async id=>{await window.workflow.refresh();window.workflow.selectProject(id);},emptyProject.id);
    await page().locator("#remove-project").click();
    await page().getByRole("button",{name:"Delete project and sessions",exact:true}).click();
    await page().getByRole("button",{name:"Delete permanently",exact:true}).click();
    await until(async()=>!(await state()).projects.some(p=>p.id===emptyProject.id),"empty project permanently deleted in UI");assert(fs.existsSync(empty));
    await stop();await start("",profile);
    assert.deepEqual((await state()).sessions.map(s=>s.id),[survivor.id]);assert.equal((await state()).active.length,0);assert(!fs.existsSync(path.join(source,".git")));
    assert.equal(fs.readFileSync(path.join(source,"preserved.txt"),"utf8"),"Generated source\n");
    console.log("PASS isolated copy removal, source/other attachments preserved, no resurrection or provider autostart after reopen");
  }finally{await stop();}
};
