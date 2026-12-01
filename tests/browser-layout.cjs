"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
module.exports=async function testBrowserLayout({start,stop,api,until,page,pages,temporary,address}){
  await start();
  try{
    const window=page(),skip=window.locator("#dialog").getByRole("button",{name:"Skip",exact:true});if(await skip.isVisible())await skip.click();
    const folder=path.join(temporary,"browser-layout");fs.mkdirSync(folder);const project=await api("app","add_project",{directory:folder});
    for(const provider of ["codex","claude","copilot"]){
      const session=await api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false});
      await window.evaluate(async id=>{await window.workflow.refresh();window.workflow.selectSession(id,true);await window.workflow.openPanel("browser");},session.id);
      const url=address+"/layout-long?provider="+provider;
      const native=await api("browser","open",{sessionId:session.id,url});
      await window.evaluate(async()=>{await loadBrowser();await scheduleViewport();});
      const document=()=>api("browser","read",{sessionId:session.id,pageId:native.id});
      await until(async()=>(await document()).text.includes("Generated scroll document"),provider+" native document loaded");
      await window.evaluate(()=>{document.querySelector('#browser-upper').style.height='680px';localStorage.setItem('agentloom-sections',JSON.stringify({'browser-upper':'680px'}));remember();});
      await window.setViewportSize({width:900,height:620});
      if(provider==="codex"){
        await window.reload();await until(()=>window.evaluate(()=>!!window.workflow),"layout restored after reload");
        await window.evaluate(async()=>{await loadBrowser();await scheduleViewport();});
      }
      const frame=()=>window.evaluate(async id=>{
        const scale=await window.__TAURI__.window.getCurrentWindow().scaleFactor();
        const selected=(await window.__TAURI__.webview.getAllWebviews()).find(view=>view.label==='page-'+id);
        const available=browserViewportBounds();if(!selected)return {available};
        const position=await selected.position(),size=await selected.size(),panel=document.querySelector('#panel-browser');
        return {available,native:{x:position.x/scale,y:position.y/scale,width:size.width/scale,height:size.height/scale},height:innerHeight,lower:document.querySelector('.browser-lower').clientHeight,scroll:panel.scrollHeight-panel.clientHeight};
      },native.id);
      await until(async()=>{const f=await frame();return f.native&&f.available&&['x','y','width','height'].every(key=>Math.abs(f.native[key]-f.available[key])<2);},provider+" native bounds follow the visible layout");
      const f=await frame();assert(f.lower>=79);assert(f.available.y+f.available.height<=f.height+1);assert(f.scroll<=1,"saved large height cannot push the browser panel below the window");
      await api("browser","action",{sessionId:session.id,pageId:native.id,action:"scroll",x:30,y:30,deltaY:600});
      await until(async()=>Number((await document()).text.match(/Generated offset (\d+)/)?.[1])>0,provider+" native wheel scrolls down");
      assert((await document()).text.includes("trusted true"),"the engine receives trusted wheel input");
      await api("browser","action",{sessionId:session.id,pageId:native.id,action:"scroll",x:30,y:30,deltaY:-3000});
      await until(async()=>(await document()).text.includes("Generated offset 0 "),provider+" native wheel scrolls up");
      await window.locator("#app-settings").click();await window.locator("#dialog-close").click();
      await window.evaluate(()=>scheduleViewport());
      await until(async()=>{const f=await frame();return f.native&&f.available&&Math.abs(f.native.y-f.available.y)<2;},"browser returns after the settings dialog closes");
      await api("browser","close",{sessionId:session.id,pageId:native.id});
      console.log("PASS "+provider+" native browser saved-height restore, small layout, real frame bounds, wheel up/down and dialog return");
    }
    assert.deepEqual((await api("app","state")).active,[]);
  }finally{await stop();}
};
