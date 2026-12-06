"use strict";
// All input and fixture paths are generated in the test's private temporary profile.
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
module.exports=async function testChatDraftVerification({start,stop,api,until,sleep,page,temporary,data}) {
  await start();
  try {
    const window=page(),inputDirectory=path.join(data,"test-input");fs.mkdirSync(inputDirectory,{recursive:true});
    const skip=window.locator("#dialog").getByRole("button",{name:"Skip",exact:true});if(await skip.isVisible())await skip.click();
    for(const [provider,mode]of [["codex","history"],["claude","history"],["copilot","history"],["codex","history-multiline"],["claude","history-multiline"],["copilot","history-multiline"],["codex","normal"],["claude","expand"],["copilot","normal"],["codex","delayed"],["claude","delayed"],["copilot","delayed"],["claude","no-hint"],["claude","duplicate"],["claude","interrupted"],["codex","no-echo"],["claude","no-echo"],["copilot","no-echo"]]) {
      const folder=path.join(temporary,"draft-"+provider+"-"+mode);fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder,"chat-terminal-fixture"),"");fs.writeFileSync(path.join(folder,"chat-draft-mode.txt"),mode);
      if(mode==="interrupted"||mode==="no-echo")fs.writeFileSync(path.join(folder,"chat-draft-hold-fixture"),"");
      const project=await api("app","add_project",{directory:folder});
      const session=await api("app","create_session",{projectId:project.id,provider,workspaceMode:"isolated",tools:false});
      const held=path.join(session.directory,"chat-draft-hold-fixture"),wirePath=path.join(inputDirectory,provider+"-draft-wire.bin");
      fs.rmSync(wirePath,{force:true});fs.rmSync(path.join(inputDirectory,provider+"-draft-collapsed"),{force:true});fs.rmSync(path.join(inputDirectory,provider+"-chat.bin"),{force:true});
      await window.evaluate(async id=>{await window.workflow.refresh();window.workflow.selectSession(id,true);},session.id);
      await window.locator("#session-chat-view").click();await window.locator("#chat-start").click();
      const ticket=await until(async()=>(await api("chat","interaction",{id:session.id})).ticket,provider+" ready before generated draft");
      const text=Array.from({length:mode==="no-echo"||mode==="history"?1:mode==="history-multiline"?2:5},(_,i)=>(mode==="history"?"1. ":"")+"Generated request line "+i+" with Türkçe and emoji 🌱").join("\n");
      await window.locator("#chat-input").fill(text);
      const send=()=>api("chat","send",{id:session.id,...ticket,text});
      const wire=()=>fs.existsSync(wirePath)?fs.readFileSync(wirePath,"utf8"):"";
      const submissions=()=>Array.from(wire().replace(/\x1b\[200~[\s\S]*?\x1b\[201~/g,"").matchAll(/\r/g)).length;
      const pastes=()=>Array.from(wire().matchAll(/\x1b\[200~/g)).length;
      try {
        if(mode==="no-echo") {
          const pending=send();pending.catch(()=>{});
          await until(()=>fs.existsSync(path.join(inputDirectory,provider+"-draft-held")),provider+" paste received with no echo");
          await assert.rejects(pending,/taslağı doğrulanamadı/);
          assert.equal((await api("chat","interaction",{id:session.id})).ticket,null,"the old empty screen cannot authorize another paste");
          await assert.rejects(api("chat","send",{id:session.id,runId:ticket.runId,inputRevision:ticket.inputRevision+1,text}),/Sağlayıcı hazır değil/);
          assert.equal(pastes(),1);assert.equal(submissions(),0,"no implicit retry or Enter after a silent paste timeout");
          fs.rmSync(held,{force:true});
          await until(async()=>((await api("chat","interaction",{id:session.id,terminalOutput:true})).terminalOutput||"").includes(text),provider+" late draft echo observed");
          assert.equal((await api("chat","interaction",{id:session.id})).ticket,null);
          await api("terminal","write",{id:session.id,runId:ticket.runId,data:"\x15"});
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
          if(mode==="expand")assert(wire().startsWith("\x1b[200~"+text.replaceAll("\n","\r")+"\x1b[201~"));
        }
      } finally {fs.rmSync(held,{force:true});await api("terminal","stop",{id:session.id});}
      console.log("PASS "+provider+" controlled draft "+mode+": exact body guard, bounded expansion, input ownership and no duplicate submission");
    }
  } finally {await stop();}
};
