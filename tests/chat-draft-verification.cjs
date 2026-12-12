"use strict";
// All input and fixture paths are generated in the test's private temporary profile.
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
module.exports=async function testChatDraftVerification({start,stop,api,until,sleep,page,temporary,data}) {
  await start();
  try {
    const window=page(),inputDirectory=path.join(data,"test-input");fs.mkdirSync(inputDirectory,{recursive:true});
    const skip=window.locator("#dialog").getByRole("button",{name:"Skip",exact:true});if(await skip.isVisible())await skip.click();
    for(const [provider,mode]of [
      ["claude","misplaced"],["claude","misplaced-stuck"],
      ["codex","late"],["claude","late"],["copilot","late"],
      ["codex","history"],["claude","history"],["copilot","history"],
      ["codex","history-multiline"],["claude","history-multiline"],["copilot","history-multiline"],
      ["codex","normal"],["claude","expand"],["copilot","normal"],
      ["codex","delayed"],["claude","delayed"],["copilot","delayed"],
      ["claude","no-hint"],["claude","duplicate"],["claude","interrupted"],
      ["codex","no-echo"],["claude","no-echo"],["copilot","no-echo"]
    ]) {
      const folder=path.join(temporary,"draft-"+provider+"-"+mode);fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder,"chat-terminal-fixture"),"");fs.writeFileSync(path.join(folder,"chat-draft-mode.txt"),mode==="late"?"no-echo":mode);
      if(["interrupted","no-echo","late"].includes(mode))fs.writeFileSync(path.join(folder,"chat-draft-hold-fixture"),"");
      const project=await api("app","add_project",{directory:folder});
      const session=await api("app","create_session",{projectId:project.id,provider,workspaceMode:"isolated",tools:false});
      const held=path.join(session.directory,"chat-draft-hold-fixture"),wirePath=path.join(inputDirectory,provider+"-draft-wire.bin");
      fs.rmSync(wirePath,{force:true});fs.rmSync(path.join(inputDirectory,provider+"-draft-collapsed"),{force:true});fs.rmSync(path.join(inputDirectory,provider+"-chat.bin"),{force:true});
      await window.evaluate(async id=>{await window.workflow.refresh();window.workflow.selectSession(id,true);},session.id);
      await window.locator("#session-chat-view").click();await window.locator("#chat-start").click();
      const ticket=await until(async()=>(await api("chat","interaction",{id:session.id})).ticket,provider+" ready before generated draft");
      const single=mode.startsWith("misplaced")||["late","no-echo","history"].includes(mode);
      const text=Array.from({length:single?1:mode==="history-multiline"?2:5},(_,i)=>(mode==="history"?"1. ":"")+"Generated request line "+i+" with Türkçe and emoji 🌱").join("\n");
      const geometry=async()=>{const {rows,cols,runId}=await api("terminal","attach",{id:session.id,screenOnly:true});return {rows,cols,runId};};
      if(mode.startsWith("misplaced"))await api("terminal","resize",{id:session.id,runId:ticket.runId,cols:56,rows:18});
      const original=await geometry();
      await window.locator("#chat-input").fill(text);
      const send=()=>api("chat","send",{id:session.id,...ticket,text});
      const wire=()=>fs.existsSync(wirePath)?fs.readFileSync(wirePath,"utf8"):"";
      const submissions=()=>Array.from(wire().replace(/\x1b\[200~[\s\S]*?\x1b\[201~/g,"").matchAll(/\r/g)).length;
      const pastes=()=>Array.from(wire().matchAll(/\x1b\[200~/g)).length;
      try {
        if(mode==="misplaced-stuck") {
          await assert.rejects(send(),/taslağı doğrulanamadı/);
          const state=await api("chat","interaction",{id:session.id,terminalOutput:true});
          assert(state.terminalOutput.includes(text));assert.equal(state.recoveryTicket,null);
          assert.equal(pastes(),1);assert.equal(submissions(),0,"matching history alone cannot authorize Enter");
          assert.deepEqual(await geometry(),original);
        } else if(mode==="late") {
          const button=window.locator("#chat-send");
          await button.click();
          await until(()=>window.evaluate(()=>document.querySelector("#chat-status").classList.contains("chat-status-error")),provider+" timeout shown",25000);
          assert.equal(pastes(),1);assert.equal(submissions(),0);
          fs.rmSync(held);
          const late=await until(async()=>(await api("chat","interaction",{id:session.id})).recoveryTicket,provider+" verified late editor");
          const recover=(changes={})=>api("chat","submit_draft",{id:session.id,...late,text,...changes});
          await assert.rejects(recover({text:text+" changed"}));
          await assert.rejects(recover({inputRevision:late.inputRevision-1}));
          await assert.rejects(recover({runId:late.runId+"-stale"}));
          await until(()=>window.evaluate(()=>!document.querySelector("#chat-send").disabled),provider+" explicit send enabled after late echo");
          await window.locator("#chat-input").fill(text+" edited");
          assert(await window.evaluate(()=>document.querySelector("#chat-send").disabled));
          await window.locator("#chat-input").fill(text);
          assert.equal(submissions(),0,"late echo never submits automatically");
          await button.click();
          await until(async()=>submissions()===1&&await window.locator("#chat-input").inputValue()==="",provider+" late draft sent explicitly");
          await assert.rejects(recover());
          assert.equal(pastes(),1);assert.equal(submissions(),1);assert.deepEqual(await geometry(),original);
        } else if(mode==="no-echo") {
          const pending=send();pending.catch(()=>{});
          await until(()=>fs.existsSync(path.join(inputDirectory,provider+"-draft-held")),provider+" paste received with no echo");
          await assert.rejects(pending,/taslağı doğrulanamadı/);
          assert.equal((await api("chat","interaction",{id:session.id})).ticket,null,"the old empty screen cannot authorize another paste");
          await assert.rejects(api("chat","send",{id:session.id,runId:ticket.runId,inputRevision:ticket.inputRevision+1,text}),/Sağlayıcı hazır değil/);
          assert.equal(pastes(),1);assert.equal(submissions(),0,"no implicit retry or Enter after a silent paste timeout");
          fs.rmSync(held,{force:true});
          await until(async()=>((await api("chat","interaction",{id:session.id,terminalOutput:true})).terminalOutput||"").includes(text),provider+" late draft echo observed");
          const late=await api("chat","interaction",{id:session.id});
          assert.equal(late.ticket,null);assert(late.recoveryTicket);
          await api("terminal","write",{id:session.id,runId:ticket.runId,data:"\x15"});
          await assert.rejects(api("chat","submit_draft",{id:session.id,...late.recoveryTicket,text}));
          await until(async()=>(await api("chat","interaction",{id:session.id})).ticket,provider+" explicit observed clearing restores readiness");
          assert.equal(pastes(),1);assert.equal(submissions(),0);
        } else if(mode==="no-hint"||mode==="duplicate") {
          await assert.rejects(send(),/taslağı doğrulanamadı/);
          assert.equal(submissions(),0,"unverified opaque or duplicate drafts never receive Enter");
          assert.equal(pastes(),mode==="duplicate"?2:1,"expansion is attempted at most once and only with the native affordance");
          assert.equal(await window.locator("#chat-input").inputValue(),text);
        } else if(mode==="interrupted") {
          const pending=send();pending.catch(()=>{});
          await until(()=>fs.existsSync(path.join(inputDirectory,provider+"-draft-collapsed")),"owned paste collapsed before manual input");
          await api("terminal","write",{id:session.id,runId:ticket.runId,data:"x"});
          await assert.rejects(pending,/Terminal değişti/);fs.rmSync(held,{force:true});
          await sleep(150);assert.equal(pastes(),1);assert.equal(submissions(),0,"manual input invalidates expansion and submission");
        } else {
          await window.locator("#chat-send").click();
          // ConPTY emits CR for Codex Shift+Enter records; POSIX keeps the
          // multiline body inside one bracketed paste. Both submit only once.
          const windowsCodex=provider==="codex"&&process.platform==="win32";
          const packets=windowsCodex?text.split("\n").length:1;
          await until(()=>submissions()===packets&&fs.existsSync(path.join(inputDirectory,provider+"-chat.bin")),provider+" exact verified draft was submitted once");
          assert.equal(pastes(),mode==="expand"?2:packets);
          const live=await api("terminal","attach",{id:session.id});assert.equal(live.runId,ticket.runId);
          if(mode==="misplaced")assert.deepEqual(await geometry(),original);
          if(mode==="expand")assert(wire().startsWith("\x1b[200~"+text.replaceAll("\n","\r")+"\x1b[201~"));
        }
      } finally {fs.rmSync(held,{force:true});await api("terminal","stop",{id:session.id});}
      console.log("PASS "+provider+" controlled draft "+mode+": exact body guard, bounded expansion, input ownership and no duplicate submission");
    }
  } finally {await stop();}
};
