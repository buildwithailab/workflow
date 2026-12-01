"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
module.exports=async function({start,stop,api,until,page,temporary}){
  await start("",path.join(temporary,"button-loading-profile"));
  try{
    const window=page(),skip=window.locator("#dialog").getByRole("button",{name:"Skip",exact:true});if(await skip.isVisible())await skip.click();
    const folders=[];
    for(let i=0;i<2;i++){
      const folder=path.join(temporary,"button-project-"+i);fs.mkdirSync(folder);fs.writeFileSync(path.join(folder,"sample.txt"),"generated button test\n");
      folders.push(await api("app","add_project",{directory:folder}));
    }
    await window.evaluate(()=>{
      window.buttonTest={original:api,gates:[],counter:0};
      api=function(domain,action,args={}){
        const gate=window.buttonTest.gates.find(g=>!g.used&&g.domain===domain&&g.action===action);
        if(!gate)return window.buttonTest.original(domain,action,args);
        gate.used=true;gate.calls++;return gate.promise.then(()=>{
          if(gate.fail)throw Error("Generated button action failure");
          return window.buttonTest.original(domain,action,args);
        });
      };
      window.holdButtonAction=(domain,action,fail=false)=>{
        let release;const promise=new Promise(resolve=>{release=resolve;});const id=++window.buttonTest.counter;
        window.buttonTest.gates.push({id,domain,action,fail,calls:0,used:false,promise,release});return id;
      };
    });
    const hold=(domain,action,fail=false)=>window.evaluate(({domain,action,fail})=>holdButtonAction(domain,action,fail),{domain,action,fail});
    const release=id=>window.evaluate(id=>buttonTest.gates.find(g=>g.id===id).release(),id);
    const used=id=>until(()=>window.evaluate(id=>buttonTest.gates.find(g=>g.id===id).calls===1,id),"delayed action entered");
    const state=selector=>window.locator(selector).evaluate(b=>({busy:b.getAttribute("aria-busy"),disabled:b.disabled,loading:b.classList.contains("button-loading"),text:b.textContent,spinner:getComputedStyle(b,"::after").animationName}));
    await window.evaluate(()=>window.workflow.refresh());
    if(await window.locator("#providers-section").evaluate(node=>node.hidden))await window.locator("#show-providers").click();
    const refresh=window.locator("#refresh");
    await window.evaluate(()=>{
      const original=scanProviders;window.buttonTest.scanOriginal=original;
      let release;const promise=new Promise(resolve=>{release=resolve;});
      window.buttonTest.refresh={release,calls:0,fail:false};
      scanProviders=async function(...args){buttonTest.refresh.calls++;await promise;if(buttonTest.refresh.fail)throw Error("Generated refresh failure");return original(...args);};
      return true;
    });
    const caption=await refresh.textContent();await refresh.click();
    await until(async()=>(await state("#refresh")).busy==="true","refresh loading appears");
    assert.equal((await state("#refresh")).disabled,true);assert.equal((await state("#refresh")).spinner,await window.evaluate(()=>matchMedia("(prefers-reduced-motion: reduce)").matches?"none":"button-spin"));
    if(typeof window.screenshot==="function"){
      for(const theme of ["dark","light"]){
        await window.evaluate(theme=>workflowTheme.setPreference(theme),theme);
        await window.screenshot({path:path.join(temporary,`button-loading-${theme}.png`)});
      }
    }
    await window.evaluate(()=>{const b=document.querySelector("#refresh");b.disabled=false;b.dispatchEvent(new MouseEvent("click",{bubbles:true}));});
    assert.equal(await window.evaluate(()=>buttonTest.refresh.calls),1,"in-flight ownership prevents a repeated action even after a repaint enables the button");
    await window.evaluate(()=>buttonTest.refresh.release());
    await until(async()=>(await state("#refresh")).busy==="false","refresh completes");assert.equal(await refresh.textContent(),caption);
    await window.evaluate(()=>{
      scanProviders=async()=>{throw Error("Generated refresh failure");};
    });
    await refresh.click();await until(async()=>!(await state("#refresh")).disabled,"failed refresh becomes usable");assert.equal((await state("#refresh")).loading,false);
    await window.evaluate(()=>{scanProviders=buttonTest.scanOriginal;});
    // Repeated busy use must retain the actual icon nodes and their listeners.
    await window.evaluate(()=>{
      buttonTest.panelOriginal=refreshPanel;buttonTest.panelSvg=document.querySelector("#panel-refresh svg");
      let release;const promise=new Promise(resolve=>{release=resolve;});buttonTest.panelRelease=release;
      refreshPanel=async()=>{await promise;};
    });
    await window.locator("#panel-refresh").click();assert.equal((await state("#panel-refresh")).busy,"true");
    await window.evaluate(()=>buttonTest.panelRelease());await until(async()=>(await state("#panel-refresh")).busy==="false","icon refresh completes");
    assert(await window.evaluate(()=>buttonTest.panelSvg===document.querySelector("#panel-refresh svg")),"spinner completion preserves SVG identity");
    await window.evaluate(()=>{refreshPanel=buttonTest.panelOriginal;});
    const sessions=[];
    for(const provider of ["codex","claude","copilot"]){
      const branch=await hold("git","workspace_branches");await window.evaluate(provider=>{void newSession(provider);},provider);
      await used(branch);
      assert.equal((await state(".workspace-branch-controls button")).busy,"true");
      await release(branch);await until(async()=>(await state(".workspace-branch-controls button")).busy==="false","branch list loading cleared");
      await window.evaluate(()=>document.querySelectorAll('#dialog input[type="checkbox"]').forEach(input=>{input.checked=false;}));
      const create=await hold("app","create_session"),launch=await hold("terminal","start");
      const submit=window.locator("#dialog-footer button.primary");await submit.click();await used(create);
      assert.equal((await state("#dialog-footer button.primary")).busy,"true");assert.equal((await state("#dialog-footer button.primary")).disabled,true);
      await window.evaluate(()=>dialogSubmit());assert.equal(await window.evaluate(id=>buttonTest.gates.find(g=>g.id===id).calls,create),1);
      await release(create);await used(launch);
      const s=(await api("app","state")).sessions.filter(s=>s.provider===provider).at(-1);sessions.push(s);
      assert.equal((await state(`.session-card[data-id="${s.id}"] .card-header button[aria-busy="true"]`)).loading,true);
      await release(launch);await until(async()=>!await window.locator("#dialog").evaluate(node=>node.open),"new session modal completes");
      await api("terminal","stop",{id:s.id});await until(async()=>!(await api("app","state")).active.some(row=>row.id===s.id),provider+" stopped");
      await window.evaluate(id=>{selectSession(id);setChatView(true);},s.id);
      const restart=await hold("terminal","start");await window.locator("#chat-start").click();await used(restart);
      assert.equal((await state("#chat-start")).busy,"true");assert.equal((await state("#chat-start")).disabled,true);
      if(sessions.length>1){
        const other=sessions[0];await window.evaluate(id=>selectSession(id),other.id);
        assert.equal((await state("#chat-start")).busy,"false","another stopped session does not inherit the pending session's spinner");
        assert.equal((await state("#chat-start")).disabled,false);
        await window.evaluate(id=>selectSession(id),s.id);assert.equal((await state("#chat-start")).busy,"true");
      }
      await release(restart);await until(async()=>(await api("app","state")).active.some(row=>row.id===s.id),provider+" chat start completed");
      await until(async()=>!(await state("#chat-start")).loading,"chat start clears spinner");
      await api("terminal","stop",{id:s.id});await until(async()=>!(await api("app","state")).active.length,provider+" chat stopped");
    }
    const failed=await hold("terminal","start",true),selected=sessions.at(-1);
    await window.evaluate(id=>selectSession(id),selected.id);await window.locator("#chat-start").click();await used(failed);await release(failed);
    await until(async()=>!(await state("#chat-start")).loading&&! (await state("#chat-start")).disabled,"failed start clears loading and reenables retry");
    assert.equal((await api("app","state")).active.length,0);
    await window.evaluate(()=>{api=buttonTest.original;delete window.holdButtonAction;delete window.buttonTest;});
    console.log("PASS refresh/creation/branch/card/chat loading, repeat-click guard, error cleanup, intact SVG, independent session selection and real starts for three controlled providers");
  }finally{await stop();}
};
