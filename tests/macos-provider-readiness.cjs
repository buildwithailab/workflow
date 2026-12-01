"use strict";
// Real WKWebView/PTY, generated histories and controlled provider substitutes.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const {Native,until,sleep,page,bind}=require("./macos-chat-permissions.cjs");
assert.equal(process.platform,"darwin");
const h=new Native("provider readiness");let stage="prepare";
async function main(){
 if(process.env.WORKFLOW_MAC_DRAFT_ONLY==="1"){
  await require("./chat-draft-verification.cjs")({start:()=>h.start(),stop:()=>h.stop(),api:(...args)=>h.api(...args),until,sleep,page:()=>page(h),temporary:h.directory,data:h.data});
  return;
 }
 await h.start();fs.mkdirSync(path.join(h.data,"test-input"),{recursive:true});
 for(const provider of ["codex","claude","copilot"]){
  stage=provider+" initial composer";
  const folder=path.join(h.directory,provider+"-project");fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder,"chat-terminal-fixture"),"");
  if(provider==="claude")fs.writeFileSync(path.join(folder,"chat-hint-fixture"),"");
  const project=await h.api("app","add_project",{directory:folder});
  const session=await h.api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false});
  const conversationId=bind(h,session);await h.api("history","bind",{id:session.id,conversationId});
  const run=await h.api("terminal","start",{id:session.id});await h.select(session.id);
  const window=page(h);await window.locator("#session-chat-view").click();
  const ticket=await until(async()=>(await h.api("chat","read",{id:session.id})).ticket,"idle provider composer");
  const draft="Inspect the generated sample.";await window.locator("#chat-input").fill(draft);
  await h.eval("readChatInteraction()");assert.equal(await h.eval("document.querySelector('#chat-send').disabled"),false);
  stage=provider+" unreflected Terminal draft";
  const hold=path.join(folder,"chat-delay-echo-fixture"),capture=path.join(h.data,"test-input",provider+"-delayed-echo.bin");fs.writeFileSync(hold,"");
  try{
   await h.api("terminal","write",{id:session.id,runId:run.runId,data:"x"});await until(()=>fs.existsSync(capture),"held input before echo");
   assert.equal((await h.api("chat","read",{id:session.id})).ticket,null);
   await h.eval("readChatInteraction()");assert.equal(await h.eval("document.querySelector('#chat-send').disabled"),true);
   await assert.rejects(h.api("chat","send",{id:session.id,runId:run.runId,inputRevision:ticket.inputRevision+1,text:"Do not submit this generated request."}),/Sağlayıcı hazır değil/);
   assert.equal(fs.readFileSync(capture,"utf8"),"x");assert.equal(await window.locator("#chat-input").inputValue(),draft);
  }finally{fs.rmSync(hold,{force:true});}
  stage=provider+" observed and explicitly cleared draft";
  await until(async()=>Buffer.from((await h.api("terminal","attach",{id:session.id})).data,"base64").toString().includes(provider==="codex"?"› x":"❯ x"),"actual draft echo");
  await h.api("terminal","write",{id:session.id,runId:run.runId,data:"\x17"});
  await until(()=>fs.existsSync(path.join(h.data,"test-input",provider+"-delayed-echo-cleared")),"explicit Ctrl-W observed");
  await until(async()=>!!(await h.api("chat","read",{id:session.id})).ticket,"empty composer ready again");
  await h.eval("readChatInteraction()");assert.equal(await h.eval("document.querySelector('#chat-send').disabled"),false);
  assert.equal(await window.locator("#chat-input").inputValue(),draft);
  await window.locator("#session-terminal-view").click();await window.locator("#session-chat-view").click();
  assert.equal(await window.locator("#chat-input").inputValue(),draft);
  stage=provider+" exact single Chat delivery";
  await window.locator("#chat-send").click();const output=path.join(h.data,"test-input",provider+"-chat.bin");
  await until(()=>fs.existsSync(output),"controlled provider received Chat request");
  assert.equal(fs.readFileSync(output,"utf8"),"\x1b[200~"+draft+"\x1b[201~\r");
  const attached=await h.api("terminal","attach",{id:session.id});assert.equal(attached.runId,run.runId);assert.equal(attached.pid,run.pid);
  assert.equal((await h.api("chat","read",{id:session.id})).conversationId,conversationId);
  await h.api("terminal","stop",{id:session.id,runId:run.runId});
  console.log("PASS "+provider+" native Chat readiness, delayed-key guard, explicit clear, exact one submission and draft/run/conversation continuity");
 }
 await h.stop();console.log("PASS native Mac provider readiness with all three controlled CLIs and normal Quit");
}
main().catch(error=>{console.error("FAIL Mac provider readiness at "+stage+" ("+error.name+"); raw input and profile omitted");process.exitCode=1;}).finally(()=>h.teardown());
