"use strict";
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

// Render-only benchmark. Use identity and content checks, not device-dependent timing thresholds.
async function measureNavigation(ui) {
  return ui.evaluate(() => {
    const providers = ["codex","claude","copilot"];
    const projects = Array.from({length:40},(_,i)=>({id:"generated-"+i,name:"Generated "+i,sessionFolders:[]}));
    const sessions = projects.flatMap(p=>Array.from({length:150},(_,i)=>({
      id:p.id+"-"+i,projectId:p.id,name:"Generated session "+i,provider:providers[i%3]
    })));
    const previous = {db,projectId,focusId,folderId,shownChatId};
    const chat = $("#chat-view");
    const hidden = chat.hidden;
    const key = folderLayoutKey(projects.at(-1).id,null);
    const median = run => {
      const samples=[];
      for(let i=0;i<9;i++) {
        const before=performance.now();
        run(i);
        void document.body.offsetHeight;
        samples.push(performance.now()-before);
      }
      return Number(samples.sort((a,b)=>a-b)[4].toFixed(2));
    };
    try {
      db={...db,projects,sessions,active:[]};
      projectId=projects.at(-1).id;
      folderId=null;
      expandedSessionFolders.add(key);
      const sidebarMs=median(i=>{
        focusId=sessions.at(-1-i).id;
        renderProjectRail();
        renderSessionList();
        renderSessionTabs();
      });
      const oldEntry = $("#project-sessions .session-entry");
      const oldTab = $("#session-tabs .session-tab");
      focusId=sessions.at(-1).id;
      renderSessionList();
      renderSessionTabs();
      if (oldEntry !== $("#project-sessions .session-entry") || oldTab !== $("#session-tabs .session-tab"))
        throw Error("Selection rebuilt unchanged sessions");
      const lookupMs=median(()=>{for(const {id} of sessions.slice(-500))if(!session(id))throw Error("Missing session");});
      shownChatId=focusId;
      chat.hidden=false;
      const view={turns:Array.from({length:60},(_,i)=>({
        position:i,prompt:"Generated request "+i,answer:("Generated **answer** for "+i+"\n\n").repeat(20),
        state:"completed",steps:Array.from({length:25},(_,j)=>({kind:"tool",text:"Generated step "+j}))
      }))};
      paintChatTurns(view,true);
      const first=$("#chat-turns").firstElementChild;
      const chatMs=median(i=>{
        view.turns=structuredClone(view.turns);
        view.turns.at(-1).answer+=" "+i;
        paintChatTurns(view);
      });
      if (first!==$("#chat-turns").firstElementChild || $("#chat-turns details:not([open]) li"))
        throw Error("Unchanged history was rebuilt or closed steps were eagerly rendered");
      const details=first.querySelector("details");
      details.open=true;
      details.ontoggle();
      if (details.querySelectorAll("li").length!==25) throw Error("Missing expanded steps");
      view.turns[0].steps[0].text="Updated step";
      paintChatTurns(view);
      if ($("#chat-turns details[open] code")?.textContent!=="Updated step")
        throw Error("Updated step not visible");
      const second=$("#chat-turns").children[1];
      view.turns.shift();
      view.turns.push({position:60,prompt:"Generated request",state:"working"});
      paintChatTurns(view);
      if ($("#chat-turns").firstElementChild!==second || $("#chat-turns").children.length!==60)
        throw Error("Incorrect history window after appending a message");
      return {sidebarMs,lookupMs,chatMs};
    } finally {
      ({db,projectId,focusId,folderId,shownChatId}=previous);
      expandedSessionFolders.delete(key);
      chat.hidden=hidden;
      $("#chat-turns").replaceChildren();
      render();
    }
  });
}

module.exports = async ({start,stop,api,until,page,temporary,data,gitProject,url}) => {
  await start();
  await api("app","preferences",{rollbackBackup:true});
  const ui = page(), errors = [];
  ui.on("pageerror", e => errors.push(e.name));
  ui.on("crash", () => errors.push("crash"));
  try {
    // Use the real app, a temporary profile, generated output and local HTTP only.
    console.log("PASS navigation with 40 generated projects / 6000 sessions and 60 turns / 1500 steps",JSON.stringify(await measureNavigation(ui)));
    const providers = ["codex","claude","copilot"], projects = [], sessions = [];
    const transcripts = path.join(data,"transcripts");
    fs.mkdirSync(transcripts,{recursive:true});
    const history = Buffer.from("First generated line\r\n" +
      ("Generated row " + "x".repeat(80) + "\r\n").repeat(2200) + "Latest generated line\r\n");
    for (let i=0;i<8;i++) {
      const directory = i === 0 ? gitProject : path.join(temporary,"scale-"+i);
      fs.mkdirSync(directory,{recursive:true});
      const p = await api("app","add_project",{directory});
      projects.push(p.id);
      for (let j=0;j<30;j++) {
        const s = await api("app","create_session",{
          projectId:p.id, provider:providers[j%3], workspaceMode:"direct", tools:false
        });
        sessions.push(s.id);
        fs.writeFileSync(path.join(transcripts,s.id+".ansi"),history);
      }
    }
    console.log("SETUP generated sessions",sessions.length);
    await ui.evaluate(async ids => {
      await window.workflow.refresh();
      await openPanel("links");
      // The first card can already be attached before the synthetic log is
      // written. Leave the project first to exercise a real remount.
      setMode("focus");
      selectSession(ids.at(-1));
      selectSession(ids[0]);
      window.scale = { reads:0, concurrent:0, peak:0, displays:0 };
      const base = api;
      api = async (domain,action,args) => {
        if (domain === "terminal" && action === "attach") scale.displays++;
        if (domain !== "git" || action !== "state" || !args?.reviewStats) return base(domain,action,args);
        ++scale.reads;
        scale.peak = Math.max(scale.peak, ++scale.concurrent);
        try { return await base(domain,action,args); } finally { --scale.concurrent; }
      };
    },sessions);
    for (const id of sessions.slice(0,3)) {
      await ui.evaluate(id=>selectSession(id),id);
      await until(()=>ui.evaluate(id=>{
        const v = views.get(id);
        return v?.ready && !v.earlier.hidden;
      },id),"bounded output preview");
      let pages = 0;
      while (await ui.evaluate(id=>!views.get(id).earlier.hidden,id)) {
        assert(++pages < 40, "backward paging makes progress");
        const offset = await ui.evaluate(id=>views.get(id).historyOffset,id);
        await ui.evaluate(id=>views.get(id).earlier.click(),id);
        await until(()=>ui.evaluate(({id,offset})=>{
          const v = views.get(id);
          return v?.ready && !v.recent.hidden && v.historyOffset < offset;
        },{id,offset}),"page backward without launch",12000);
      }
      assert(pages > 0);
      assert(await ui.evaluate(id=>views.get(id).term.buffer.active.getLine(0).translateToString(true).includes("First generated"),id));
      await ui.evaluate(id=>views.get(id).recent.click(),id);
      await until(()=>ui.evaluate(id=>{
        const v = views.get(id);
        return v?.ready && v.recent.hidden && !v.earlier.hidden;
      },id),"return to latest output",12000);
      assert(fs.readFileSync(path.join(transcripts,id+".ansi")).equals(history));
    }
    const metrics = await ui.evaluate(async ({projects,sessions})=>{
      const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
      const settled = async () => {
        const deadline = performance.now()+12000;
        while ([...views.values()].some(v=>!v.ready || v.outputBusy || v.queue.length)) {
          if (performance.now()>deadline) throw Error("terminal display timeout");
          await sleep(10);
        }
      };
      for (const id of sessions.slice(0,3)) chatView(id).open=true;
      selectSession(sessions[0]);
      await sleep(200);
      scale.displays=0;
      for (let i=0;i<12;i++) {
        selectSession(sessions[i%3]);
        await sleep(20);
      }
      await sleep(200);
      const hidden=scale.displays;
      setChatView(false);
      for (const id of sessions.slice(0,3)) chatView(id).open=false;
      await openPanel("links");
      setMode("map");
      let maxViews=0;
      for (let i=0;i<32;i++) {
        selectProject(projects[(i+1)%projects.length]);
        maxViews=Math.max(maxViews,views.size);
        if (i%4===0) await settled();
      }
      await settled();
      await openPanel("changes");
      document.querySelector("#toggle-right").click();
      const before=scale.reads;
      for(let i=0;i<8;i++) selectSession(sessions[12+i]);
      await sleep(320);
      const hiddenReads=scale.reads-before;
      document.querySelector("#toggle-right").click();
      for(let i=0;i<12;i++) {
        selectSession(sessions[12+i]);
        await sleep(40);
      }
      const deadline = performance.now()+15000;
      while (!gitState || changesScope!==sessions[23] || scale.concurrent) {
        if (performance.now()>deadline) throw Error("latest change review timeout");
        await sleep(50);
      }
      return {hidden,maxViews,hiddenReads,reads:scale.reads-before,peak:scale.peak,git:gitState.available};
    },{projects,sessions});
    assert.equal(metrics.hidden,0);
    assert(metrics.maxViews<=8);
    assert.equal(metrics.hiddenReads,0);
    assert.equal(metrics.peak,1);
    assert(metrics.reads>=1 && metrics.reads<=2 && metrics.git);
    const state = await api("app","state");
    assert.equal(state.active.length,0);
    assert.equal(state.sessions.length,240);
    console.log("PASS 240 sessions / 8 projects, preserved history, bounded views, Chat without replay and latest-only Git reads",JSON.stringify(metrics));

    for (const id of sessions.slice(0,3)) {
      await ui.evaluate(async id=>{selectSession(id);await openPanel("browser");},id);
      const tab = await api("browser","open",{sessionId:id,url,mode:"embedded"});
      const target = {sessionId:id,pageId:tab.id};
      await ui.evaluate(async()=>{await loadBrowser();await scheduleViewport();});
      const read = await until(async()=>{
        const page = await api("browser","read",target);
        return page.elements.some(e=>e.text==="Save") && page;
      },"local test page");
      const name = read.elements.find(e=>e.tag==="input" && e.type==="text");
      const save = read.elements.find(e=>e.text==="Save");
      await api("browser","action",{...target,action:"fill",ref:name.ref,documentId:read.documentId,text:"Generated marker"});
      for (const mode of ["chat", "terminal"]) {
        await ui.locator("#session-"+mode+"-view").click();
        assert(await ui.evaluate(pageId=>panel==="browser" && browserPage?.id===pageId
          && !document.body.classList.contains("no-right") && !$("#panel-browser").hidden,tab.id));
      }
      assert.equal(await api("browser","test_idle_tabs",target),false,"visible page stays active");
      await ui.evaluate(async()=>{await openPanel("links");await scheduleViewport();});
      assert.equal(await api("browser","test_idle_tabs",target),true,"native WebView2 reports suspended");
      await api("browser","action",{...target,action:"click",ref:save.ref,documentId:read.documentId});
      assert((await api("browser","read",target)).text.includes("Generated marker"));
      assert.equal(await api("browser","test_idle_tabs",target),true);
      await ui.evaluate(async()=>{await openPanel("browser");await scheduleViewport();});
      assert.equal(await api("browser","test_idle_tabs",target),false);
      assert((await api("browser","read",target)).text.includes("Generated marker"));
      await api("browser","close",target);
    }
    const choices = ["files","links","changes"];
    for (const [index, tab] of choices.entries()) {
      await ui.evaluate(id=>selectSession(id),sessions[index]);
      await ui.locator('#panel-tabs button[data-tab="'+tab+'"]').click();
      if (tab === "changes") await ui.locator("#changes-mode-session").click();
      await ui.locator("#panel-close").click();
      await ui.locator("#session-chat-view").click();
      assert(await ui.evaluate(()=>document.body.classList.contains("no-right")));
      await ui.locator("#toggle-right").click();
      await ui.locator("#session-terminal-view").click();
    }
    for (const [index, tab] of choices.entries()) {
      await ui.evaluate(id=>selectSession(id),sessions[index]);
      await ui.locator("#session-chat-view").click();
      assert.equal(await ui.evaluate(()=>$("#panel-tabs .selected")?.dataset.tab),tab);
      if (tab === "changes") await until(()=>ui.evaluate(()=>changesMode==="session"),"session subview retained");
      await ui.locator("#session-terminal-view").click();
      assert.equal(await ui.evaluate(()=>$("#panel-tabs .selected")?.dataset.tab),tab);
    }
    console.log("PASS Terminal and Chat retain per-session panels, browser, hidden inspector and Changes subview");
    assert.deepEqual(errors,[]);
    assert.equal((await api("app","state")).active.length,0);
    console.log("PASS WebView2 native suspend, foreground and background wake, retained input and document in all three provider sessions");
  } finally { await stop(); }
};
