"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process"),{createHash}=require("node:crypto");
module.exports=async function({start,stop,api,until,page,temporary}){
  // A short-looking Unicode profile can take Git for Windows past its 220-byte
  // GIT_DIR limit even though every file fits under the Win32 path limit.
  const base=path.join(temporary,"branch-profile"),folder=path.join(temporary,"branch-source");
  const profile=process.platform==="win32" ? base+"ö".repeat(Math.max(0,Math.ceil((168-Buffer.byteLength(base))/2))) : base;
  fs.mkdirSync(folder);
  const git=(...args)=>cp.execFileSync("git",args,{cwd:folder,encoding:"utf8",windowsHide:true,stdio:["ignore","pipe","pipe"]}).trim();
  git("init","-b","main");git("config","user.name","Workflow Test");git("config","user.email","test@localhost");git("config","commit.gpgsign","false");git("config","core.autocrlf","false");
  const hooks=path.join(temporary,"empty-hooks");fs.mkdirSync(hooks);git("config","core.hooksPath",hooks);
  fs.writeFileSync(path.join(folder,"sample.txt"),"main\n");fs.writeFileSync(path.join(folder,"only-main.txt"),"main-only\n");
  fs.writeFileSync(path.join(folder,"binary.bin"),Buffer.from([0,1,2]));
  git("add",".");git("commit","-m","Generated main baseline");
  const mainHead=git("rev-parse","HEAD"),heads={};
  for(const provider of ["codex","claude","copilot"]){
    git("checkout","-b","topic-"+provider);
    fs.writeFileSync(path.join(folder,"sample.txt"),provider+" branch\n");
    fs.unlinkSync(path.join(folder,"only-main.txt"));
    fs.writeFileSync(path.join(folder,"target-only.txt"),provider+" target\n");
    fs.mkdirSync(path.join(folder,"generated"));fs.writeFileSync(path.join(folder,"generated","excluded.txt"),"generated ignored file\n");
    fs.writeFileSync(path.join(folder,".workflowignore"),"generated/\n");
    git("add",".");git("commit","-m","Generated selected branch");heads[provider]=git("rev-parse","HEAD");git("checkout","main");
    git("branch","failure-"+provider,heads[provider]);
  }
  git("branch","ui-choice",mainHead);git("branch","publish-failure",mainHead);git("branch","stale-choice",mainHead);
  git("remote","add","origin",path.join(temporary,"unused-remote.git"));git("update-ref","refs/remotes/origin/remote-choice",heads.copilot);
  fs.writeFileSync(path.join(folder,"sample.txt"),"uncommitted source\n");fs.writeFileSync(path.join(folder,"local-only.txt"),"source-only untracked\n");
  await start("",profile);
  try{
    await api("app","preferences",{rollbackBackup:true});
    const window=page(),skip=window.locator("#dialog").getByRole("button",{name:"Skip",exact:true});if(await skip.isVisible())await skip.click();
    const project=await api("app","add_project",{directory:folder});
    const create=(provider,reference,head,extra={})=>api("app","create_session",{projectId:project.id,provider,workspaceMode:"isolated",tools:false,workspaceBranch:reference,workspaceBranchHead:head,...extra});
    const catalog=()=>api("git","workspace_branches",{projectId:project.id});
    git("update-ref","refs/remotes/unconfigured/orphan",mainHead);
    let list=await catalog();assert(list.branches.some(row=>row.ref==="refs/heads/ui-choice"));
    assert(!list.branches.some(row=>row.ref==="refs/remotes/unconfigured/orphan"));
    cp.execFileSync("git",["update-ref","--stdin"],{cwd:folder,input:Array.from({length:300},(_,i)=>`update refs/remotes/origin/catalog-${i} ${mainHead}\n`).join(""),windowsHide:true,stdio:["pipe","pipe","pipe"]});
    const begin=performance.now();list=await catalog();console.log(JSON.stringify({branchCatalogMeasurement:{remoteRefs:300,elapsedMs:performance.now()-begin}}));
    assert.equal(list.branches.filter(row=>row.ref.startsWith("refs/remotes/origin/catalog-")).length,300);
    assert.equal(list.available,true);assert(list.branches.find(row=>row.ref==="refs/heads/main").inUse);
    for(const provider of ["codex","claude","copilot"]){
      const reference="refs/heads/topic-"+provider,s=await create(provider,reference,heads[provider]);
      assert.equal(s.branch,"topic-"+provider);assert.equal(s.branchOwned,false);assert.equal(s.baselineRef,reference);
      assert.equal(fs.readFileSync(path.join(s.directory,"sample.txt"),"utf8"),provider+" branch\n");
      assert(!fs.existsSync(path.join(s.directory,"local-only.txt")));assert(!fs.existsSync(path.join(s.directory,"only-main.txt")));
      assert(fs.existsSync(path.join(s.directory,"generated","excluded.txt")),"selected branch tracked files are not removed by snapshot ignore rules");
      const baseline=fs.readFileSync(path.join(profile,"workspaces",s.id,"baseline.json")),records=JSON.parse(baseline);
      assert.equal(records["sample.txt"],createHash("sha256").update(provider+" branch\n").digest("hex"));assert(!records["generated/excluded.txt"]);
      const context={sessionId:s.id,path:"sample.txt"};fs.writeFileSync(path.join(s.directory,"sample.txt"),"changed in chosen branch\n");
      let diff=await api("files","diff",context);const undo=await api("files","restore",{...context,stamp:diff.stamp});
      assert.equal(fs.readFileSync(path.join(s.directory,"sample.txt"),"utf8"),provider+" branch\n");
      await api("files","undo_restore",{sessionId:s.id,token:undo.id});
      assert.equal(fs.readFileSync(path.join(s.directory,"sample.txt"),"utf8"),"changed in chosen branch\n");
      for(let attempt=0;attempt<2;attempt++){
        const run=await api("terminal","start",{id:s.id});
        await until(async()=>Buffer.from((await api("terminal","attach",{id:s.id})).data,"base64").toString().includes(`Workflow terminal test · ${provider}`),provider+" selected branch ready");
        await api("terminal","stop",{id:s.id,runId:run.runId});await until(async()=>!(await api("app","state")).active.some(row=>row.id===s.id),provider+" stopped");
      }
      assert.deepEqual(fs.readFileSync(path.join(profile,"workspaces",s.id,"baseline.json")),baseline);
      await assert.rejects(create(provider,reference,heads[provider]),/başka bir çalışma alanında/);
      assert((await catalog()).branches.find(row=>row.ref===reference).inUse);
      // Changing the checkout outside Workflow cannot restore the old baseline into another branch.
      cp.execFileSync("git",["checkout","--detach","HEAD"],{cwd:s.directory,windowsHide:true,stdio:"pipe"});
      diff=await api("files","diff",context);
      await assert.rejects(api("files","restore",{...context,stamp:diff.stamp}),/oturumun açıldığı Git dalına/);
      assert.equal(fs.readFileSync(path.join(s.directory,"sample.txt"),"utf8"),"changed in chosen branch\n");
      cp.execFileSync("git",["checkout","topic-"+provider],{cwd:s.directory,windowsHide:true,stdio:"pipe"});
      // A real object-store failure after checkout removes the owned worktree, never the selected branch.
      const objects=path.join(profile,"objects"),parked=path.join(profile,"parked-objects");fs.renameSync(objects,parked);fs.writeFileSync(objects,"generated storage failure");
      const count=(await api("app","state")).sessions.length;
      try{await assert.rejects(create(provider,"refs/heads/failure-"+provider,heads[provider]));}
      finally{fs.unlinkSync(objects);fs.renameSync(parked,objects);}
      assert.equal(git("rev-parse","refs/heads/failure-"+provider),heads[provider]);assert.equal((await api("app","state")).sessions.length,count);
      assert(!git("worktree","list","--porcelain").includes("branch refs/heads/failure-"+provider));
    }
    git("update-ref","refs/heads/stale-choice",heads.claude,mainHead);
    await assert.rejects(create("codex","refs/heads/stale-choice",mainHead),/Dal listesi değişti/);
    for(const ref of ["HEAD","main","refs/tags/topic","--force","refs/heads/@{-1}","refs/heads/missing"])
      await assert.rejects(create("codex",ref,mainHead));
    await assert.rejects(create("codex","refs/heads/main",mainHead,{workspaceMode:"direct"}),/ayrı çalışma alanı/);
    const remote=await create("copilot","refs/remotes/origin/remote-choice",heads.copilot);
    assert.equal(remote.branch,"remote-choice");assert.equal(remote.branchOwned,false);
    assert.equal(cp.execFileSync("git",["rev-parse","--abbrev-ref","@{upstream}"],{cwd:remote.directory,encoding:"utf8",windowsHide:true}).trim(),"origin/remote-choice");
    assert.equal(fs.readFileSync(path.join(remote.directory,"sample.txt"),"utf8"),"copilot branch\n");
    await assert.rejects(create("claude","refs/remotes/origin/remote-choice",heads.copilot),/yerel dal zaten var/);
    // Publishing failure must also keep a pre-existing branch, even after its baseline was captured.
    const recordsLock=require("./profile-records.cjs").open(profile);recordsLock.exec("BEGIN IMMEDIATE");
    try{await assert.rejects(create("codex","refs/heads/publish-failure",mainHead));}
    finally{recordsLock.exec("ROLLBACK");recordsLock.close();}
    assert.equal(git("rev-parse","refs/heads/publish-failure"),mainHead);assert(!git("worktree","list","--porcelain").includes("branch refs/heads/publish-failure"));
    const blob=git("rev-parse",mainHead+":sample.txt");
    const tree=cp.execFileSync("git",["mktree"],{cwd:folder,input:`100644 blob ${blob}\tCase.txt\n100644 blob ${blob}\tcase.txt\n`,encoding:"utf8",windowsHide:true}).trim();
    const collision=git("commit-tree",tree,"-p",mainHead,"-m","Generated colliding paths");git("update-ref","refs/heads/case-collision",collision);
    const probe=path.join(temporary,"case-probe");fs.writeFileSync(probe,"generated probe");const insensitive=fs.existsSync(path.join(temporary,"CASE-PROBE"));fs.unlinkSync(probe);
    if(insensitive){
      await assert.rejects(create("codex","refs/heads/case-collision",collision),/çakışan|eksiksiz/);
      assert.equal(git("rev-parse","refs/heads/case-collision"),collision);assert(!git("worktree","list","--porcelain").includes("branch refs/heads/case-collision"));
    }else{
      const distinct=await create("codex","refs/heads/case-collision",collision);assert(fs.existsSync(path.join(distinct.directory,"Case.txt"))&&fs.existsSync(path.join(distinct.directory,"case.txt")));
    }
    for(const provider of ["codex","claude","copilot","gemini"]){
      await api("app","preferences",{rollbackBackup:provider==="claude"});
      const automatic=await create(provider,null,null);
      assert(automatic.branch.startsWith("workflow/session-"));assert.equal(automatic.branchOwned,true);
      const target=path.join(profile,"workspaces",automatic.id,"files");
      if(process.platform==="win32")assert(Buffer.byteLength(path.join(target,".git"))>220);
      assert.equal(fs.realpathSync(automatic.directory),fs.realpathSync(target));
      assert.equal(git("-C",target,"symbolic-ref","--short","HEAD"),automatic.branch);
      assert.equal(fs.readFileSync(path.join(automatic.directory,"sample.txt"),"utf8"),"uncommitted source\n");assert(fs.existsSync(path.join(automatic.directory,"local-only.txt")));
    }
    await api("app","preferences",{rollbackBackup:true});
    assert.equal(git("symbolic-ref","--short","HEAD"),"main");assert.equal(git("rev-parse","HEAD"),mainHead);
    assert.equal(fs.readFileSync(path.join(folder,"sample.txt"),"utf8"),"uncommitted source\n");
    // Native UI selects a free branch, and retains that selection while changing provider.
    await window.evaluate(()=>window.workflow.refresh());await window.evaluate(()=>{void newSession("codex");});
    const picker=window.locator("#workspace-branch");await until(async()=>await picker.isVisible()&&!await picker.isDisabled(),"branch picker ready");
    const search=window.locator("#workspace-branch-search");
    await search.fill("CATALOG-299");
    assert.deepEqual(await picker.evaluate(p=>[...p.options].map(o=>o.value)),["","refs/remotes/origin/catalog-299"]);
    assert.equal(await picker.inputValue(),"");
    await search.fill("main");
    assert(await picker.locator('option[value="refs/heads/main"]').isDisabled());
    await search.fill("UI-CHOICE");
    await picker.selectOption("refs/heads/ui-choice");
    await search.fill("nothing-here");
    assert.equal(await picker.inputValue(),"refs/heads/ui-choice");
    assert.equal(await picker.locator("option").count(),2);
    await search.press("Enter");
    assert(await picker.isVisible());
    await window.locator(".workspace-branch-controls button").click();
    await until(async()=>!await picker.isDisabled(),"filtered refresh retains selected branch");
    assert.equal(await picker.inputValue(),"refs/heads/ui-choice");
    await search.press("Escape");
    assert.equal(await search.inputValue(),"");
    assert((await picker.locator("option").count())>300);
    console.log("PASS local/remote branch filtering, disabled branches, refresh, Enter and Escape retain the explicit choice");
    await window.locator("#dialog .provider-choices button").filter({hasText:"Claude Code"}).click();
    assert.equal(await picker.inputValue(),"refs/heads/ui-choice");
    await window.locator("#dialog").getByRole("button",{name:"Start session",exact:true}).click();
    await until(async()=>{const state=await api("app","state");return state.sessions.some(row=>row.branch==="ui-choice"&&row.provider==="claude");},"UI chosen branch created");
    const uiSession=(await api("app","state")).sessions.find(row=>row.branch==="ui-choice");
    assert.equal(await window.locator("#sharing-remember").count(),0,"chosen worktree launches without a scan confirmation");
    await until(async()=>(await api("app","state")).active.some(row=>row.id===uiSession.id),"UI chosen branch started");
    assert.equal(fs.readFileSync(path.join(uiSession.directory,"sample.txt"),"utf8"),"main\n");
    await api("terminal","stop",{id:uiSession.id});await until(async()=>!(await api("app","state")).active.length,"UI session stopped");
    const plain=path.join(temporary,"branch-no-git");fs.mkdirSync(plain);fs.writeFileSync(path.join(plain,"plain.txt"),"plain\n");
    const noGit=await api("app","add_project",{directory:plain});assert.equal((await api("git","workspace_branches",{projectId:noGit.id})).available,false);
    await assert.rejects(api("app","create_session",{projectId:noGit.id,provider:"codex",workspaceBranch:"refs/heads/main"}));
    assert(!fs.existsSync(path.join(plain,".git")));
    const unborn=path.join(temporary,"branch-unborn");fs.mkdirSync(unborn);fs.writeFileSync(path.join(unborn,"plain.txt"),"unborn source\n");
    cp.execFileSync("git",["init","-b","main"],{cwd:unborn,windowsHide:true,stdio:"pipe"});
    const unbornProject=await api("app","add_project",{directory:unborn});
    assert.equal((await api("git","workspace_branches",{projectId:unbornProject.id})).available,false);
    await assert.rejects(api("app","create_session",{projectId:unbornProject.id,provider:"copilot",workspaceBranch:"refs/heads/main"}));
    assert.equal((await api("app","create_session",{projectId:unbornProject.id,provider:"copilot",tools:false})).workspaceKind,"copy");
    console.log("PASS chosen local/remote branches, three-provider continuity, target baseline/restore/undo and ignores, source preservation, occupied/stale/invalid rejection, failure cleanup without branch deletion, automatic fallback and native picker");
  }finally{await stop();}
};
