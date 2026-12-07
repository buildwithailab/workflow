"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm"),{randomUUID}=require("node:crypto");
const source=fs.readFileSync(path.join(__dirname,"../ui/app.js"),"utf8");
function fixture(){
  const requests=[],drawn=[];
  const context=vm.createContext({db:null,render:()=>drawn.push(context.db),api:()=>new Promise(resolve=>requests.push(resolve))});
  vm.runInContext(source.slice(source.indexOf("let workspaceStateRequest ="),source.indexOf("function visibleSessions()")),context);
  return {context,requests,drawn};
}
test("deletion wins over a pending snapshot and late workspace events for all providers",async()=>{
  for(const provider of ["codex","claude","copilot"]){
    const {context:c,requests}=fixture(),project=randomUUID(),id=randomUUID(),peer=randomUUID();
    const old={projects:[{id:project}],sessions:[{id,provider},{id:peer,provider}],active:[{id},{id:peer}]};
    const current={...old,sessions:[old.sessions[1]],active:[{id:peer}]};
    c.applyWorkspaceState(old);const pending=c.sync();
    c.acceptDeletedWorkspace({scope:"session"},{sessions:[{id}]},current);
    requests.shift()(old);await pending;
    assert.equal(c.db.sessions.length,1);assert.equal(c.db.sessions[0].id,peer);
    c.applyWorkspaceState(old);
    assert.equal(c.db.sessions.length,1);assert.equal(c.db.active.length,1);
    assert.equal(old.sessions.length,2,"incoming snapshot was not mutated");
  }
});
test("the newest read wins; confirmed project removal survives later snapshots",async()=>{
  const {context:c,requests}=fixture(),a=randomUUID(),b=randomUUID();
  const old={projects:[{id:a},{id:b}],sessions:[],active:[]},latest={...old,projects:[{id:b}]};
  c.applyWorkspaceState(old);const first=c.sync(),second=c.sync();
  requests[1](latest);await second;requests[0](old);await first;
  assert.equal(c.db.projects.length,1);
  c.acceptDeletedWorkspace({scope:"project",projectId:a},{sessions:[]},latest);
  c.applyWorkspaceState(old);assert.equal(c.db.projects.length,1);assert.equal(c.db.projects[0].id,b);
});

test("older folder events cannot restore deleted named or General folders; newer creation is accepted",()=>{
  for(const general of [false,true]){
    const {context:c}=fixture(),project=randomUUID(),folder=randomUUID(),sid=randomUUID();
    const before={workspaceRevision:3,projects:[{id:project,sessionFolders:[{id:folder}],generalFolderHidden:false}],sessions:[{id:sid,projectId:project}],active:[]};
    const removed={workspaceRevision:4,projects:[{id:project,sessionFolders:general?[{id:folder}]:[],generalFolderHidden:general}],sessions:[],active:[]};
    c.applyWorkspaceState(before);c.acceptDeletedWorkspace({scope:"folder",projectId:project,folderId:general?null:folder},{sessions:[{id:sid}]},removed);
    assert.equal(c.applyWorkspaceState(before),false);
    assert.equal(c.db.projects[0].generalFolderHidden,general);
    assert.equal(c.db.projects[0].sessionFolders.length,general?1:0);
    const recreated={...removed,workspaceRevision:5,projects:[{id:project,sessionFolders:[{id:randomUUID()}],generalFolderHidden:false}],sessions:[{id:randomUUID(),projectId:project}]};
    assert.equal(c.applyWorkspaceState(recreated),true);assert.equal(c.db.sessions.length,1);assert.equal(c.db.projects[0].generalFolderHidden,false);
  }
});
