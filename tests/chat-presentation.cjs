"use strict";
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm"),assert=require("node:assert/strict"),{test}=require("node:test"),{randomUUID}=require("node:crypto");
const source=fs.readFileSync(path.join(__dirname,"../ui/chat.js"),"utf8");
function node(tag="div",classes="",text=""){
 const names=new Set(classes.split(" "));
 return {tagName:tag.toUpperCase(),className:classes,children:[],dataset:{},style:{},textContent:text,
  classList:{toggle(name,on){if(on)names.add(name);else names.delete(name);},contains:name=>names.has(name)},
  setAttribute(key,value){this[key]=value;},append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;},
  querySelectorAll(){return [];},hidePopover(){},addEventListener(){}};
}
const descendants=(root,tag)=>[...(root?.tagName===tag?[root]:[]),...(root?.children||[]).filter(x=>typeof x==="object").flatMap(x=>descendants(x,tag))];
const text=root=>typeof root==="string"?root:(root.textContent||"")+(root.children||[]).map(text).join("");
function renderer(){const context=vm.createContext({el:node,tr:t=>t});vm.runInContext(source,context);return context.renderChatText;}
test("tables preserve columns, alignment, inline formatting, escaped and code pipes",()=>{
 const draw=renderer(),output=draw("Generated intro\n\n| Name | Value | Note |\n| :--- | ---: | :---: |\n| **One** | 12 | `a|b` |\n| Two\\|three | 24 | Generated |\n\nGenerated end");
 assert.equal(descendants(output,"TABLE").length,1);assert.equal(descendants(output,"TH").length,3);assert.equal(descendants(output,"TD").length,6);
 assert.equal(text(descendants(output,"TD")[2]),"a|b");assert.equal(text(descendants(output,"TD")[3]),"Two|three");
 assert.equal(descendants(output,"TH")[1].style.textAlign,"right");assert.equal(descendants(output,"TH")[2].style.textAlign,"center");
 assert.equal(descendants(output,"STRONG").length,1);assert(text(output).includes("Generated intro")&&text(output).includes("Generated end"));
});
test("code and framed tables remain literal; untrusted cells never become HTML",()=>{
 const draw=renderer(),boxed="┌─────┬─────┐\n│ One │ Two │\n└─────┴─────┘";
 assert.equal(text(descendants(draw(boxed),"PRE")[0]),boxed);
 const fenced=draw("```text\n| Header | Second |\n| --- | --- |\n```\n\n| Header | Second |\n| --- | --- |\n| <script>generated</script> | &value |");
 assert.equal(descendants(fenced,"TABLE").length,1);assert.equal(descendants(fenced,"SCRIPT").length,0);assert(text(fenced).includes("<script>generated</script>"));
 assert.equal(descendants(draw("ordinary | text\nnot a separator"),"TABLE").length,0);
});
test("large tables preserve all source rows with bounded DOM size",()=>{
 const draw=renderer(),input="| Name | Value |\n| --- | --- |\n"+Array.from({length:800},(_,i)=>"| Generated "+i+" | "+i+" |").join("\n");
 const output=draw(input);assert.equal(descendants(output,"TD").length,0);assert.equal(descendants(output,"PRE").length,1);assert.equal(text(output),input);
});
test("plain aligned columns retain their spaces and hard line breaks",()=>{
 const input="Name       State      Count\nGenerated  Ready      12\nAnother    Pending    24";
 const output=renderer()(input);assert.equal(descendants(output,"PRE").length,1);assert.equal(text(output),input);
});
function lifecycle(provider){
 const selected={id:randomUUID(),provider,workspaceKind:"isolated",conversationId:randomUUID()},runId=randomUUID(),roots=new Map(),requests=[];
 const element=selector=>{if(!roots.has(selector))roots.set(selector,node());return roots.get(selector);};
 const context=vm.createContext({selected,focusId:selected.id,db:{active:[{id:selected.id,runId}]},views:new Map(),starting:new Set(),
  $:element,el:node,tr:t=>t,uiLanguage:"en",session:id=>id===selected.id?selected:null,
  active:id=>context.db.active.some(run=>run.id===id),Date,setTimeout,
  setButtonLoading:()=>{},paintChatModelControls:()=>{},paintChatApproval:()=>{},scheduleChatRead:()=>{},scheduleChatInteraction:()=>{},
  sync:async()=>{},api:(domain,action,args)=>{
   if(domain==="app"&&action==="state")return Promise.resolve(context.db);
   return new Promise((resolve,reject)=>requests.push({domain,action,args,resolve,reject}));
  }});
 vm.runInContext(source,context);context.paintChatModelControls=()=>{};context.paintChatApproval=()=>{};context.scheduleChatRead=()=>{};context.scheduleChatInteraction=()=>{};
 vm.runInContext("shownChatId = selected.id",context);
 const view=context.chatView(selected.id);context.syncChatBinding(selected,view);view.terminalRunId=runId;view.ticket={runId,inputRevision:1};
 return {context,view,selected,runId,element,requests};
}
test("all providers show safe start/stop controls and preserve drafts across stop",async()=>{
 for(const provider of ["codex","claude","copilot"]){
  const f=lifecycle(provider);f.view.draft="Generated unsent text";f.view.images=[{reference:"generated"}];
  f.context.paintChatComposer(f.selected,f.view);assert.equal(f.element("#chat-stop").hidden,false);assert.equal(f.element("#chat-start").hidden,true);
  const pending=f.context.stopChatSession();assert.equal(f.element("#chat-stop").disabled,true);assert.equal(f.requests[0].action,"stop");assert.equal(f.requests[0].args.runId,f.runId);
  f.context.db.active=[];f.requests[0].resolve(true);await pending;
  assert.equal(f.view.draft,"Generated unsent text");assert.equal(f.view.images.length,1);assert.equal(f.view.conversation,f.selected.conversationId);
  assert.equal(f.element("#chat-start").hidden,false);assert.equal(f.element("#chat-stop").hidden,true);assert.equal(f.requests.length,1);
 }
});
test("old stop responses cannot clear a replacement run's question or send ticket",async()=>{
 const f=lifecycle("claude"),pending=f.context.stopChatSession();
 const replacement=randomUUID(),ticket={runId:replacement,inputRevision:9},prompt={kind:"question"};
 f.context.db.active=[{id:f.selected.id,runId:replacement}];f.view.ticket=ticket;f.view.terminalPrompt=prompt;f.view.terminalRunId=replacement;
 f.requests[0].resolve(true);await pending;assert.equal(f.view.ticket,ticket);assert.equal(f.view.terminalPrompt,prompt);
});
test("pending questions and permissions explain why Send is disabled without consuming a draft",()=>{
 for(const provider of ["codex","claude","copilot","gemini"]){
  const f=lifecycle(provider),v=f.view,paint=()=>f.context.paintChatComposer(f.selected,v);
  v.draft="Generated follow-up";
  for(const [kind,reason] of [["approval","izin isteğini"],["question","soruyu"]]){
   v.terminalPrompt={kind,text:"Generated prompt"};paint();
   assert(f.element("#chat-send").disabled);
   assert(f.element("#chat-status").textContent.includes(reason));
  }
  v.terminalPrompt=null;paint();
  assert(!f.element("#chat-send").disabled);
  assert.equal(f.element("#chat-status").textContent,"");
  assert.equal(v.draft,"Generated follow-up");
  assert.equal(f.requests.length,0);
 }
});
test("unverified sends keep the draft and an inline error without retrying",async()=>{
 for(const provider of ["codex","claude","copilot"]){
  const f=lifecycle(provider);f.view.draft="Generated draft";
  const pending=f.context.sendChat(f.selected,f.view,f.view.draft,{draft:f.view.draft,images:[]});
  f.requests[0].reject(Error("Generated draft was not verified"));await assert.rejects(pending,/not verified/);
  assert.equal(f.view.draft,"Generated draft");assert.equal(f.requests.length,1);assert.equal(f.view.sendError,"Generated draft was not verified");assert.equal(f.element("#chat-stop").hidden,false);
 }
});
test("a late draft needs an explicit send, matching text and the original run",async()=>{
 for(const provider of ["codex","claude","copilot"]){
  const f=lifecycle(provider),message="Generated late draft",v=f.view;
  v.draft=message;
  const pending=f.context.sendChat(f.selected,v,message,{draft:message,images:[]});
  f.requests[0].reject(Error("Generated timeout"));await assert.rejects(pending,/timeout/);
  const button=f.element("#chat-send");
  const paint=()=>f.context.paintChatComposer(f.selected,v);
  v.recoveryTicket={runId:randomUUID(),inputRevision:2};paint();assert(button.disabled);
  v.recoveryTicket={runId:f.runId,inputRevision:2};paint();assert(!button.disabled);
  assert.equal(f.requests.length,1);assert.equal(v.ticket,null);
  assert(!f.element("#chat-status").classList.contains("chat-status-error"));
  v.draft+=" edited";paint();assert(button.disabled);
  v.draft=message;v.images=[{reference:"generated"}];paint();assert(button.disabled);
  v.images=[];v.terminalPrompt={kind:"approval",text:"Generated approval"};paint();assert(button.disabled);
  v.terminalPrompt=null;
  const submit=f.context.sendChat(f.selected,v,message,{draft:message,images:[]});
  assert.equal(f.requests[1].action,"submit_draft");assert.equal(f.requests[1].args.inputRevision,2);
  assert(button.disabled);
  f.requests[1].reject(Error("Generated run change"));await assert.rejects(submit,/run change/);
  assert.equal(v.draft,message);assert.equal(v.recoveryTicket,null);assert(button.disabled);
 }
});
