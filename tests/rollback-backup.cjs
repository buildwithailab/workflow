"use strict";
// Only generated files, test CLI processes and a disposable Workflow profile.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const records = require("./profile-records.cjs");

module.exports = async function rollbackBackup({start,stop,api,until,page,temporary}) {
  const profile = path.join(temporary,"rollback-profile");
  const source = path.join(temporary,"rollback-source");
  fs.mkdirSync(source);
  const name = "sample.txt", original = "Generated initial file\n";
  const main = path.join(source,name);
  fs.writeFileSync(main,original);
  const state = () => api("app","state");
  const slot = s => path.join(profile,"workspaces",s.id);
  const create = (p,provider,workspaceMode,extra={}) => api("app","create_session",{
    projectId:p.id,provider,workspaceMode,tools:false,...extra
  });
  const remove = async s => {
    const scope = {scope:"session",projectId:s.projectId,id:s.id};
    const {revision} = await api("record_delete","preview",scope);
    await api("record_delete","delete",{...scope,revision,confirmation:"DELETE"});
    assert(!(await state()).sessions.some(row=>row.id===s.id));
  };
  const open = async () => {
    await start("",profile);
    const skip = page().locator("#dialog").getByRole("button",{name:"Skip",exact:true});
    if(await skip.isVisible()) await skip.click();
  };
  const toggle = () => page().locator("#rollback-backup");
  const changesTab = () => page().locator("#changes-mode-session");
  const settings = async () => {
    await page().locator("#app-settings").click();
    await page().locator("#dialog").getByRole("button",{name:"Data management",exact:true}).click();
    await toggle().waitFor();
  };
  const show = async (s,panel) => page().evaluate(async ({id,panel})=>{
    await window.workflow.refresh();
    window.workflow.selectSession(id,true);
    await window.workflow.openPanel(panel,true,panel==="changes"?"session":undefined);
  },{id:s.id,panel});
  const providers = ["codex","claude","copilot","gemini"];
  const fast = [], protectedSessions = [];
  await open();
  try {
    const project = await api("app","add_project",{directory:source});
    await assert.rejects(api("app","preferences",{rollbackBackup:"true"}));
    await settings();
    assert.equal(await toggle().isChecked(),false);
    await toggle().click();
    const warning = page().locator("#dialog-body");
    assert.match(await warning.textContent(),/slow down.*additional disk space/);
    await page().locator("#dialog-footer button").first().click();
    await toggle().waitFor();
    assert.equal(await toggle().isChecked(),false);
    assert.notEqual((await state()).preferences.rollbackBackup,true);
    await page().locator("#dialog-close").click();
    for(const provider of providers) {
      const direct = await create(project,provider,"direct",{rollbackBackup:true});
      const copy = await create(project,provider,"isolated");
      for(const s of [direct,copy]) {
        assert.equal(s.rollbackBackup,false);
        assert(!fs.existsSync(path.join(slot(s),"baseline.json")));
        const args = {sessionId:s.id,path:name};
        await assert.rejects(api("files","diff",args),/geri alma yedeği/);
        await assert.rejects(api("files","restore",args),/geri alma yedeği/);
      }
      assert(fs.existsSync(path.join(slot(copy),"comparison.json")));
      assert(!fs.existsSync(path.join(slot(direct),"comparison.json")));
      assert.equal(fs.readFileSync(path.join(copy.directory,name),"utf8"),original);
      const run = await api("terminal","start",{id:direct.id});
      const ping = "Generated ping "+provider;
      await api("terminal","write",{id:direct.id,runId:run.runId,data:ping+"\r"});
      await until(async()=>Buffer.from((await api("terminal","attach",{id:direct.id})).data,"base64")
        .toString().includes("Received: "+ping),"live "+provider);
      await api("terminal","stop",{id:direct.id,runId:run.runId});
      await until(async()=>!(await state()).active.some(row=>row.id===direct.id),"stopped");
      const conversation = (await state()).sessions.find(s=>s.id===direct.id).conversationId;
      fast.push({direct,copy,conversation});
    }
    assert(!fs.existsSync(path.join(profile,"objects")) || !fs.readdirSync(path.join(profile,"objects")).length);
    const {direct,copy} = fast[0];
    await show(direct,"changes");
    assert(!await changesTab().isVisible());
    assert.match(await page().locator("#changes-empty").textContent(),/backup was off/);
    await show(direct,"summary");
    assert.match(await page().locator("#summary-file-note").textContent(),/backup was off/);
    fs.writeFileSync(path.join(copy.directory,name),"Generated edit\n");
    await show(copy,"changes");
    assert.equal(await changesTab().textContent(),"Session changes");
    await until(async()=>/Current project/.test(await page().locator("#change-comparison").textContent()),"live comparison label");
    assert(!await page().locator("#restore-file").isVisible());
    assert(await page().locator("#transfer-open").isVisible());
    fs.writeFileSync(main,"Generated parallel edit\n");
    const scope = {sessionId:copy.id};
    const [item] = await api("files","transfer_list",scope);
    assert.equal(item.conflict,true);
    await assert.rejects(api("files","transfer",{...scope,files:[item]}),/çakışma/);
    assert.equal(fs.readFileSync(main,"utf8"),"Generated parallel edit\n");
    fs.writeFileSync(main,original);
    const files = await api("files","transfer_list",scope);
    const transfer = await api("files","transfer",{...scope,files});
    assert.equal(fs.readFileSync(main,"utf8"),"Generated edit\n");
    await api("files","undo_transfer",{...scope,token:transfer.id});
    assert.equal(fs.readFileSync(main,"utf8"),original);
    await api("app","session_patch",{id:copy.id,archived:true});
    assert.equal((await api("files","changes",scope)).length,1);
    await settings();
    await toggle().click();
    await page().locator("#dialog-footer .primary").click();
    await toggle().waitFor();
    assert(await toggle().isChecked());
    await page().locator("#dialog-close").click();
    for(const provider of providers) {
      for(const mode of ["direct","isolated"]) {
        const s = await create(project,provider,mode);
        assert.equal(s.rollbackBackup,true);
        assert(fs.existsSync(path.join(slot(s),"baseline.json")));
        protectedSessions.push(s);
      }
    }
    await stop();
    // Emulate one session saved by a version prior to the preference.
    const db = records.read(profile);
    delete db.sessions.find(s=>s.id===protectedSessions[0].id).rollbackBackup;
    records.write(profile,db);
    await open();
    await settings();
    assert(await toggle().isChecked());
    await toggle().click();
    await until(async()=>(await state()).preferences.rollbackBackup===false,"turn off");
    await page().locator("#dialog-close").click();
    // The label follows each session's backup, even after the default changes.
    await show(protectedSessions[1],"changes");
    assert.equal(await changesTab().textContent(),"Since session start");
    await show(fast[1].copy,"changes");
    assert.equal(await changesTab().textContent(),"Session changes");
    await show(protectedSessions[0],"changes");
    assert.equal(await changesTab().textContent(),"Since session start");
    for(const s of protectedSessions) {
      const file = path.join(s.directory,name), context = {sessionId:s.id,path:name};
      fs.writeFileSync(file,"Generated change\n");
      const {stamp} = await api("files","diff",context);
      await api("files","restore",{...context,stamp});
      assert.equal(fs.readFileSync(file,"utf8"),original);
    }
    for(const {direct,copy,conversation} of fast) {
      assert.equal((await state()).sessions.find(s=>s.id===direct.id).conversationId,conversation);
      await assert.rejects(api("files","restore",{sessionId:copy.id,path:name}),/geri alma yedeği/);
      await remove(copy);
      await remove(direct);
    }
    assert.equal(fs.readFileSync(main,"utf8"),original);
    const folder = path.join(temporary,"rollback-git");
    fs.mkdirSync(folder);
    const git = (...args)=>cp.execFileSync("git",args,{cwd:folder,windowsHide:true,encoding:"utf8",stdio:"pipe"}).trim();
    git("init","-b","main");
    for(const file of ["tracked","unchanged","deleted"]) fs.writeFileSync(path.join(folder,file),original);
    git("add",".");
    git("-c","user.name=Fixture","-c","user.email=fixture@localhost","-c","commit.gpgsign=false","-c","core.hooksPath=","commit","-m","Generated baseline");
    git("branch","topic");
    fs.writeFileSync(path.join(folder,"tracked"),"Generated dirty");
    fs.writeFileSync(path.join(folder,"untracked"),"Generated untracked");
    fs.unlinkSync(path.join(folder,"deleted"));
    const repo = await api("app","add_project",{directory:folder});
    const auto = await create(repo,"copilot","isolated");
    const picked = await create(repo,"claude","isolated",{workspaceBranch:"refs/heads/topic",workspaceBranchHead:git("rev-parse","HEAD")});
    assert.equal(fs.readFileSync(path.join(auto.directory,"tracked"),"utf8"),"Generated dirty");
    assert(fs.existsSync(path.join(auto.directory,"untracked")));
    assert(!fs.existsSync(path.join(auto.directory,"deleted")));
    assert(fs.existsSync(path.join(picked.directory,"deleted")));
    assert(!fs.existsSync(path.join(picked.directory,"untracked")));
    for(const s of [auto,picked]) {
      assert.equal(s.rollbackBackup,false);
      await show(s,"changes");
      assert.equal(await changesTab().textContent(),"Session changes");
      assert.deepEqual(await api("files","changes",{sessionId:s.id}),[]);
      await remove(s);
      assert(git("rev-parse","--verify","refs/heads/"+s.branch));
    }
    assert.equal(fs.readFileSync(path.join(folder,"tracked"),"utf8"),"Generated dirty");
    console.log("PASS rollback setting, four provider runs, legacy restore, copy conflicts, Git branches and deletion");
  } finally { await stop(); }
};
