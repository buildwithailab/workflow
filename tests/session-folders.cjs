"use strict";
// Generated projects/provider processes only; never uses a real account/profile.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
module.exports=async function({start,stop,api,until,page,temporary,project,data}){
  await start("",data);
  try{
    const p=await api("app","add_project",{directory:project});
    const folder=await api("app","folder_create",{projectId:p.id,name:"Generated Test"});
    const sessions=[];
    for(const provider of ["codex","claude","copilot"]){
      const session=await api("app","create_session",{projectId:p.id,provider,name:"İş Akışı "+provider,folderId:provider==="claude"?folder.id:null,workspaceMode:"direct",tools:false});
      const run=await api("terminal","start",{id:session.id});sessions.push({session,run});
    }
    const select=id=>page().evaluate(async id=>{await window.workflow.refresh();window.workflow.selectSession(id);},id);
    const row=id=>page().locator('#project-sessions .session-folder-select[data-folder-id="'+(id||'')+'"]');
    const entries=id=>page().locator('#session-folder-children-'+(id||'')+' .session-entry');
    const count=async()=>{assert.equal(await entries(null).count(),2);assert.equal(await entries(folder.id).count(),1);};
    const unchanged=async()=>{for(const {session,run}of sessions)assert.ok((await api("terminal","attach",{id:session.id})).runId===run.runId,"folder navigation preserves each provider run");};
    const reload=async()=>{await page().reload();await until(()=>page().evaluate(()=>!!window.workflow),"folder page reload");};
    await select(sessions[0].session.id);
    assert.equal(await row(null).getAttribute("aria-expanded"),"true");
    assert.equal(await row(folder.id).getAttribute("aria-expanded"),"false");
    const search=async query=>page().evaluate(value=>{
      const box=document.querySelector("#session-search");
      box.value=value;
      box.dispatchEvent(new Event("input",{bubbles:true}));
      return document.querySelector('#session-tabs [aria-selected="true"]')?.dataset.sessionId;
    },query);
    for(const {session} of sessions){
      assert.equal(await search("IS AKISI "+session.provider.toUpperCase()),sessions[0].session.id);
      assert.equal(await page().locator("#project-sessions .session-entry").count(),1);
      assert.equal(await page().locator("#project-sessions .session-entry").getAttribute("data-session-id"),session.id);
    }
    assert.equal(await search("  TEST "),sessions[0].session.id);
    assert.equal(await entries(folder.id).count(),1);
    assert.equal(await row(null).count(),0);
    await row(folder.id).click();assert.equal(await entries(folder.id).count(),0);
    await search("no-such-folder");
    assert.equal(await page().locator("#project-sessions .session-entry").count(),0);
    await page().evaluate(()=>document.querySelector("#session-search").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true})));
    assert.equal(await row(folder.id).getAttribute("aria-expanded"),"false");
    assert.equal(await entries(null).count(),2);
    await unchanged();
    console.log("PASS Turkish folder and session search, transient expansion, empty results, Escape and provider continuity");
    await row(folder.id).click();await count();
    assert.equal(await row(null).getAttribute("aria-expanded"),"true");
    assert.equal(await page().locator('#session-tabs [role="tab"]').count(),1,"main view remains scoped to its selected folder");
    await page().locator('#project-sessions [data-session-id="'+sessions[0].session.id+'"]').click();await count();
    await row(folder.id).click();assert.equal(await entries(folder.id).count(),0);assert.equal(await entries(null).count(),2);
    await row(folder.id).click();await count();await reload();await count();await unchanged();
    await row(null).click();await reload();
    assert.equal(await row(null).getAttribute("aria-expanded"),"false");assert.equal(await entries(null).count(),0);assert.equal(await entries(folder.id).count(),1);
    await row(null).click();await count();
    const other=path.join(temporary,"generated-second-project");fs.mkdirSync(other);
    const second=await api("app","add_project",{directory:other});
    await search("no-such-folder");
    await page().evaluate(async id=>{await window.workflow.refresh();window.workflow.selectProject(id);},second.id);
    assert.equal(await page().evaluate(()=>document.querySelector("#session-search").value),"");
    assert.equal(await page().locator('#project-sessions .session-entry').count(),0);
    await page().evaluate(id=>window.workflow.selectProject(id),p.id);await count();await unchanged();
    // Older layouts contain only the collapsed list. Keep their selected group
    // open, without eagerly rendering every other folder on first migration.
    await page().evaluate(()=>{const saved=JSON.parse(localStorage.getItem('agentloom-layout'));delete saved.expandedSessionFolders;localStorage.setItem('agentloom-layout',JSON.stringify(saved));window.removeEventListener('beforeunload',remember);});
    await reload();assert.equal(await row(null).getAttribute("aria-expanded"),"true");assert.equal(await row(folder.id).getAttribute("aria-expanded"),"false");
    await row(folder.id).click();await count();await unchanged();
    console.log("PASS independent General/Test expansion, collapse/reload/project persistence, legacy layout migration and unchanged Codex/Claude/Copilot runs");
  }finally{await stop();}
};
