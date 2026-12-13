"use strict";
// Native application, PTY and history parsing; generated profiles/content only.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),{randomUUID}=require("node:crypto");
module.exports=async function({start,stop,api,until,page,temporary,data,historyOnly=false}){
 await start();const window=page();
 try{
  const skip=window.locator("#dialog").getByRole("button",{name:"Skip",exact:true});if(await skip.isVisible())await skip.click();
  const table="Generated results\n\n| Name | Value | Note |\n| :--- | ---: | :---: |\n| **One** | 12 | `a|b` |\n| Two\\|three | 24 | Generated |\n\n┌──────┬──────┐\n│ One  │ Two  │\n└──────┴──────┘";
  for(const provider of ["codex","claude","copilot","gemini"]){
   const directory=path.join(temporary,"presentation-"+provider);fs.mkdirSync(directory);fs.writeFileSync(path.join(directory,"chat-terminal-fixture"),"");fs.writeFileSync(path.join(directory,"chat-draft-mode.txt"),"normal");
   const project=await api("app","add_project",{directory});
   const s=await api("app","create_session",{projectId:project.id,provider,workspaceMode:"isolated",tools:false});
   const conversationId=randomUUID(),cwd=s.directory,timestamp=new Date().toISOString(),prompt="Compare generated records";
   let location,rows;
   if(provider==="codex"){
    location=["test-codex-home","sessions","rollout-"+conversationId+".jsonl"];
    rows=[{type:"session_meta",payload:{id:conversationId,cwd,timestamp}},
     {type:"event_msg",payload:{type:"user_message",message:prompt}},
     {type:"event_msg",payload:{type:"task_complete",last_agent_message:table}}];
   }else if(provider==="claude"){
    location=["test-claude-home","projects","generated",conversationId+".jsonl"];
    rows=[{type:"user",sessionId:conversationId,cwd,timestamp,message:{role:"user",content:prompt}},
     {type:"assistant",sessionId:conversationId,cwd,timestamp,message:{role:"assistant",content:[{type:"text",text:table}],stop_reason:"end_turn"}}];
    }else if(provider==="gemini"){
    const dir=path.join(data,"accounts","GEMINI_CLI_HOME","default",".gemini","tmp","generated");
    fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,".project_root"),cwd);
    location=["accounts","GEMINI_CLI_HOME","default",".gemini","tmp","generated","chats","session-generated-"+conversationId.slice(0,8)+".jsonl"];
    rows=[{kind:"main",sessionId:conversationId,startTime:timestamp},
      {type:"user",timestamp,content:[{text:"<session_context>Generated instructions</session_context>"}]},
      {type:"user",timestamp,content:[{text:prompt}]},
      {type:"gemini",timestamp,content:[{text:"Internal",thought:true},{text:table}],tokens:{input:120,total:150}}];
   }else{
    location=["test-copilot-home","session-state",conversationId,"events.jsonl"];
    rows=[{type:"session.start",timestamp,data:{sessionId:conversationId,context:{cwd}}},
     {type:"user.message",data:{content:prompt}},{type:"assistant.message",data:{content:table}},{type:"assistant.turn_end"}];
   }
   const generatedTurn = n => {
    const prompt="Generated question "+n, answer="Generated answer "+n;
    if(provider==="codex")return [
      {type:"event_msg",payload:{type:"task_started",turn_id:String(n)}},
      {type:"event_msg",payload:{type:"user_message",message:prompt}},
      {type:"event_msg",payload:{type:"task_complete",last_agent_message:answer}}];
    if(provider==="gemini")return [{type:"user",timestamp,content:[{text:prompt}]},{type:"gemini",timestamp,content:answer}];
    if(provider==="claude")return [
      {type:"user",sessionId:conversationId,cwd,timestamp,message:{role:"user",content:prompt}},
      {type:"assistant",sessionId:conversationId,cwd,timestamp,message:{role:"assistant",content:answer,stop_reason:"end_turn"}}];
    return [{type:"user.message",data:{content:prompt}},{type:"assistant.message",data:{content:answer}},{type:"assistant.turn_end"}];
   };
   if(historyOnly) rows.splice(provider==="claude"?0:1,0,...Array.from({length:244},(_,i)=>generatedTurn(i)).flat());
   const history=path.join(data,...location);fs.mkdirSync(path.dirname(history),{recursive:true});fs.writeFileSync(history,rows.map(r=>JSON.stringify(r)).join("\n")+"\n");
   await api("history","bind",{id:s.id,conversationId});
   if(provider==="gemini"){
    assert.equal((await api("app","provider_usage",{provider})).windows.length,0);
    await api("models","list",{id:s.id});
    await api("models","apply",{id:s.id,model:"flash"});
    await api("chat","approval",{id:s.id,mode:"plan"});
    await assert.rejects(api("chat","approval",{id:s.id,mode:"auto"}));
   }
   await window.evaluate(async id=>{await window.workflow.refresh();window.workflow.selectSession(id,true);},s.id);
   await window.locator("#session-chat-view").click();
   await window.locator(".chat-table-scroll table").waitFor();
   const turns=(await api("chat","read",{id:s.id})).turns;
   assert.equal(turns.at(-1).answer,table);
   if(provider==="gemini"){
    assert.equal(turns.at(-1).prompt,prompt);
    if(!historyOnly)assert.equal(turns.length,1);
    const usage=await api("session_usage","read",{id:s.id});
    assert.equal(usage.context.usedTokens,120);
    assert.equal(usage.context.usedPercent,null);
    assert.equal(usage.tokens.totalTokens,null);
   }
   const rendered=await window.evaluate(()=>({headers:[...document.querySelectorAll('.chat-table-scroll th')].map(n=>n.textContent),
    values:[...document.querySelectorAll('.chat-table-scroll td')].map(n=>n.textContent),boxed:document.querySelector('.chat-table-source').textContent,
    overflow:document.querySelector('#chat-scroll').scrollWidth-document.querySelector('#chat-scroll').clientWidth}));
   assert.deepEqual(rendered.headers,["Name","Value","Note"]);assert.equal(rendered.values[2],"a|b");assert.equal(rendered.values[3],"Two|three");assert(rendered.boxed.includes("\n│ One"));assert(rendered.overflow<=1);
   if(provider==="codex"&&process.env.WORKFLOW_TEST_CHAT_CAPTURE==="1"){
    const folder=path.join(__dirname,"../target/chat-presentation-review/screenshots");fs.mkdirSync(folder,{recursive:true});
    for(const theme of ["dark","light"]){await window.evaluate(theme=>window.workflowTheme.setPreference(theme),theme);await window.locator("#chat-view").screenshot({path:path.join(folder,"table-"+theme+".png")});}
   }
   assert(await window.locator("#chat-start").isVisible());
   await window.locator("#chat-start").click();
   await until(async()=>(await api("chat","interaction",{id:s.id})).ticket,provider+" ready");
   const run=await api("terminal","attach",{id:s.id});
   if(historyOnly){
    const id=s.id;
    const first=await api("chat","read",{id});
    assert.equal(first.turns.length,60);
    assert(first.before>0);
    for(const bad of [{conversationId:randomUUID(),before:first.before},{conversationId,before:0},{conversationId,before:fs.statSync(history).size+8}])
      await assert.rejects(()=>api("chat","older",{id,...bad}));
    const draft="Unsent draft "+provider;
    await window.locator("#chat-input").fill(draft);
    const topText=()=>window.evaluate(()=>document.querySelector('#chat-history .chat-prompt')?.textContent);
    for(const index of [125,65,5,0]){
      const anchor=await window.evaluate(()=>{
        const sc=document.querySelector("#chat-scroll");sc.scrollTop=82;
        const n=sc.querySelector(".chat-prompt");
        return {value:n.textContent,y:n.getBoundingClientRect().top};
      });
      await until(async()=>await topText()==="Generated question "+index,provider+' prepend '+index);
      const delta=await window.evaluate(({value,y})=>[...document.querySelectorAll(".chat-prompt")].find(n=>n.textContent===value)?.getBoundingClientRect().top-y,anchor);
      assert(Math.abs(delta)<2,provider+" scroll anchor "+delta);
    }
    await window.evaluate(()=>document.querySelector('#chat-scroll').scrollTop=0);
    await until(()=>window.evaluate(()=>!!document.querySelector(".chat-history-page:empty")),"old DOM released");
    fs.appendFileSync(history,generatedTurn(245).map(row=>JSON.stringify(row)+"\n").join(""));
    await until(()=>window.evaluate(()=>document.querySelector("#chat-turns .chat-turn:last-child .chat-prompt")?.textContent==="Generated question 245"),"appended response");
    assert.equal(await topText(),"Generated question 0");
    assert(await window.evaluate(()=>document.querySelector("#chat-scroll").scrollTop<2));
    await window.evaluate(()=>document.querySelectorAll(".chat-history-page")[2].scrollIntoView({block:"start"}));
    await until(()=>window.evaluate(()=>document.querySelectorAll(".chat-history-page")[2].querySelector(".chat-prompt")?.textContent==="Generated question 65"),"rehydrated old messages");
    await window.locator("#chat-latest").click();
    assert(await window.evaluate(()=>!document.querySelector("#chat-history").children.length));
    assert.equal(await window.locator("#chat-input").inputValue(),draft);
    assert.equal((await api("terminal","attach",{id})).runId,run.runId);
    assert.equal((await api("chat","interaction",{id})).ticket.inputRevision,0);
    await api("terminal","stop",{id,runId:run.runId});
    console.log("PASS "+provider+" 245 turns, four prepends, anchor, append, page eviction and restoration, jump, draft and run");
    continue;
   }
   const peer=await api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false});
   const peerRun=await api("terminal","start",{id:peer.id});
   await window.evaluate(()=>window.workflow.refresh());
   await window.locator("#chat-input").fill("Generated unsent draft");
   await window.locator("#chat-stop").click();
   await until(async()=>!(await api("app","state")).active.some(r=>r.id===s.id),"selected process stopped in Chat");
   await until(()=>window.locator("#chat-start").isEnabled(),"restart available");
   assert.equal(await window.locator("#chat-input").inputValue(),"Generated unsent draft");
   assert.equal((await api("terminal","attach",{id:peer.id})).runId,peerRun.runId);
   await window.locator("#session-terminal-view").click();await window.locator("#session-chat-view").click();
   assert(!(await api("app","state")).active.some(r=>r.id===s.id),"view switching cannot start a process");
   await window.locator("#chat-start").click();
   await until(async()=>(await api("chat","interaction",{id:s.id})).ticket,"same conversation resumed");
   const restarted=await api("terminal","attach",{id:s.id});assert.notEqual(restarted.runId,run.runId);
   assert.equal((await api("app","state")).sessions.find(x=>x.id===s.id).conversationId,conversationId);
   await api("terminal","resize",{id:s.id,runId:restarted.runId,cols:40,rows:16});
   const long=Array.from({length:27},(_,i)=>"Generated row "+i+" | value | result").join("\n");
   await window.locator("#chat-input").fill(long);await until(()=>window.locator("#chat-send").isEnabled(),"long draft ready");
   const received=path.join(data,"test-input",provider+"-chat.bin");fs.rmSync(received,{force:true});
   await window.locator("#chat-send").click();await until(()=>fs.existsSync(received),"long draft verified and submitted");
   await until(async()=>await window.locator("#chat-input").inputValue()==="","delivered Chat draft cleared");
   const after=await api("terminal","attach",{id:s.id,screenOnly:true});assert.equal(after.rows,16);assert.equal(after.cols,40);assert.equal(after.runId,restarted.runId);
   assert.equal((await api("terminal","attach",{id:peer.id})).runId,peerRun.runId);
   await window.locator("#chat-stop").click();await until(()=>window.locator("#chat-start").isEnabled(),"stop after send");
   fs.writeFileSync(path.join(s.directory,"chat-draft-mode.txt"),"no-echo");fs.writeFileSync(path.join(s.directory,"chat-draft-hold-fixture"),"");
   await window.locator("#chat-start").click();await until(async()=>(await api("chat","interaction",{id:s.id})).ticket,"timeout fixture ready");
   const draft="Generated unconfirmed draft";await window.locator("#chat-input").fill(draft);await until(()=>window.locator("#chat-send").isEnabled(),"send enabled before no-echo");await window.locator("#chat-send").click();
   await until(async()=>await window.locator("#chat-status").textContent().then(t=>/taslağı doğrulanamadı|Could not verify the provider draft/.test(t)),"inline draft failure",25000);
   assert.equal(await window.locator("#chat-input").inputValue(),draft);assert(await window.locator("#chat-stop").isEnabled());
   await window.locator("#chat-stop").click();await until(()=>window.locator("#chat-start").isEnabled(),"Chat recovers without Terminal");
   fs.rmSync(path.join(s.directory,"chat-draft-hold-fixture"),{force:true});
   assert.equal(await window.locator("#chat-input").inputValue(),draft);
   await api("terminal","stop",{id:peer.id,runId:peerRun.runId});
   console.log("PASS "+provider+" native transcript tables, Chat stop/restart, conversation/draft/peer preservation, long draft with geometry restore and safe timeout recovery");
  }
 }finally{await stop();}
};
