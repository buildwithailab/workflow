"use strict";
// Opt-in timings. All projects, Git data and application storage are temporary.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const {execFileSync} = require("node:child_process");
module.exports = async function({start, stop, page, api, temporary}) {
  const profile = path.join(temporary, "timing-profile");
  const gitRoot = path.join(temporary, "generated-git"), plain = path.join(temporary, "generated-plain");
  const git = (...args) => execFileSync("git", args, {cwd:gitRoot, windowsHide:true, encoding:"utf8", stdio:"pipe",
    env:{...process.env, GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null", GIT_CONFIG_NOSYSTEM:"1"}}).trim();
  for (const folder of [gitRoot, plain]) {
    for (let dir = 0; dir < 40; dir++) {
      const d = path.join(folder, "src", "module-"+dir, "views", "detail");
      fs.mkdirSync(d, {recursive:true});
      for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(d,i+".txt"), ("generated "+dir+" "+i+"\n").repeat(75));
    }
    fs.writeFileSync(path.join(folder,"sample.txt"),"branch\n");
    fs.writeFileSync(path.join(folder,"removed.txt"),"remove\n");
  }
  git("init","-b","main");git("config","core.autocrlf","false");git("add",".");
  git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","-m","Generated baseline");
  const head = git("rev-parse","HEAD");
  git("branch","chosen",head);
  for(const folder of [gitRoot,plain]){
    fs.writeFileSync(path.join(folder,"sample.txt"),"local\n");
    fs.writeFileSync(path.join(folder,"extra.txt"),"untracked\n");
    fs.unlinkSync(path.join(folder,"removed.txt"));
  }
  const status = git("status","--porcelain");
  await start("",profile);
  try {
    await api("app","preferences",{rollbackBackup:false});
    await page().evaluate(async () => {
      window.deleteStages=[];
      await listen("record-delete",()=>window.deleteStages.push(Date.now()));
    });
    const project = await api("app","add_project",{directory:gitRoot});
    const copy = await api("app","add_project",{directory:plain});
    for(const [kind,provider] of [["auto","codex"],["branch","claude"],["copy","copilot"],["auto","gemini"]]){
      const chosen = kind==="branch", projectId = kind==="copy"?copy.id:project.id;
      const t0 = Date.now();
      const s = await api("app","create_session",{projectId,provider,workspaceMode:"isolated",tools:false,
        ...(chosen?{workspaceBranch:"refs/heads/chosen",workspaceBranchHead:head}:{})});
      const created = Date.now()-t0;
      assert.equal(s.workspaceKind,kind==="copy"?"copy":"worktree");
      assert.equal(fs.readFileSync(path.join(s.directory,"sample.txt"),"utf8"),chosen?"branch\n":"local\n");
      assert.equal(fs.existsSync(path.join(s.directory,"extra.txt")),!chosen);
      assert.equal(fs.existsSync(path.join(s.directory,"removed.txt")),chosen);
      fs.writeFileSync(path.join(s.directory,"sample.txt"),"changed only here\n");
      const scope = {scope:"session",id:s.id,projectId};
      const t1 = Date.now();
      const {revision} = await api("record_delete","preview",scope);
      const t2 = Date.now();
      await api("record_delete","delete",{...scope,revision,confirmation:"DELETE"});
      const t3 = Date.now();
      const stages = await page().evaluate(()=>window.deleteStages.splice(0));
      console.log(JSON.stringify({kind,provider,created,preview:t2-t1,deleted:t3-t2,stageMs:stages.map((v,i)=>(stages[i+1]??t3)-v)}));
      assert(!fs.existsSync(s.directory));
      assert.equal(git("status","--porcelain"),status);
      assert.equal(git("rev-parse","HEAD"),head);
      if (s.branch) assert.equal(git("rev-parse","refs/heads/"+s.branch),head);
      for(const folder of [gitRoot,plain]) assert.equal(fs.readFileSync(path.join(folder,"sample.txt"),"utf8"),"local\n");
    }
  } finally { await stop(); }
};
