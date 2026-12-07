"use strict";
const fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {Native,until,bind}=require("./macos-chat-permissions.cjs");
assert.equal(process.platform,"darwin");
const output=path.resolve(__dirname,"../target/delete-quit-review/native-quit-report.json");
fs.mkdirSync(path.dirname(output),{recursive:true});
function fixture(){
 const fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process");
 const root=process.cwd(),provider=process.argv.at(-1),ledger=path.join(root,"generated-quit-index.json");
 if(!fs.existsSync(ledger))process.exit(2);
 let buffer=Buffer.alloc(0);
 const identity=pid=>({pid,started:cp.execFileSync("/bin/ps",["-p",String(pid),"-o","lstart="],{encoding:"utf8"}).trim(),pgid:Number(cp.execFileSync("/bin/ps",["-p",String(pid),"-o","pgid="],{encoding:"utf8"}).trim())});
 function emit(id,result){const body=Buffer.from(JSON.stringify({id,result}));process.stdout.write(provider==="copilot"?Buffer.concat([Buffer.from("Content-Length: "+body.length+"\r\n\r\n"),body]):Buffer.concat([body,Buffer.from("\n")]));}
 function receive(v){
  if(v.id==null)return;const rows=JSON.parse(fs.readFileSync(ledger));
  if(["session.delete","thread/delete"].includes(v.method)){
   process.on("SIGTERM",()=>{});
   const child=cp.spawn("/bin/sh",["-c","trap '' TERM; while :; do sleep 1; done"],{stdio:"ignore"});
   const report={helper:identity(process.pid),child:identity(child.pid),cwd:root};
   fs.writeFileSync(path.join(root,"generated-quit-held.json"),JSON.stringify(report));
   setInterval(()=>{},1000);return;
  }
  if(v.method==="thread/list"){const all=v.params.sourceKinds.includes("cli");emit(v.id,{data:v.params.archived?[]:rows.filter(x=>all||x.parentThreadId),nextCursor:null});}
  else if(v.method==="thread/read")emit(v.id,{thread:rows.find(x=>x.id===v.params.threadId)});
  else if(v.method==="session.list")emit(v.id,{sessions:rows.map(x=>({sessionId:x.id}))});
  else emit(v.id,{});
 }
 process.stdin.on("data",b=>{buffer=Buffer.concat([buffer,b]);while(buffer.length){
  let body;if(provider==="copilot"){const at=buffer.indexOf("\r\n\r\n");if(at<0)return;const size=+(/Content-Length: (\d+)/i.exec(buffer.subarray(0,at).toString())[1]);if(buffer.length<at+4+size)return;body=buffer.subarray(at+4,at+4+size);buffer=buffer.subarray(at+4+size);}
  else {const at=buffer.indexOf("\n");if(at<0)return;body=buffer.subarray(0,at);buffer=buffer.subarray(at+1);}
  receive(JSON.parse(body));
 }});
}
const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
function same(p){try{return cp.execFileSync("/bin/ps",["-p",String(p.pid),"-o","lstart="],{encoding:"utf8",stdio:["ignore","pipe","ignore"]}).trim()===p.started;}catch{return false;}}
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
async function run(provider){
 const h=new Native("Quit held "+provider),rpc=path.join(h.directory,"held-rpc.cjs"),shim=path.join(h.directory,"held-rpc"),other=cp.spawn("/bin/sleep",["90"],{stdio:"ignore"});let held;
 fs.writeFileSync(rpc,"("+fixture.toString()+")();\n");fs.writeFileSync(shim,"#!/bin/sh\nexec "+quote(process.execPath)+" "+quote(rpc)+' "$@"\n',{mode:0o700});
 const root=fs.realpathSync(h.homes[provider]),ledger=path.join(root,"generated-quit-index.json"),marker=path.join(root,"generated-quit-held.json");
 const peers=[];
 try{
  await h.start();await h.api("app","provider_path",{provider,path:shim});
  const directory=path.join(h.directory,"project");fs.mkdirSync(directory);fs.writeFileSync(path.join(directory,"source.txt"),"Generated source");
  const project=await h.api("app","add_project",{directory});
  for(const p of ["codex","claude","copilot"]){const s=await h.api("app","create_session",{projectId:project.id,provider:p,workspaceMode:"direct",tools:false});const run=await h.api("terminal","start",{id:s.id});peers.push(run.pid);}
  const session=await h.api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false}),thread=bind(h,session);await h.api("history","bind",{id:session.id,conversationId:thread});
  let file;
  if(provider==="copilot")file=path.join(root,"session-state",thread,"events.jsonl");
  else file=path.join(root,"sessions","rollout-"+thread+".jsonl");
  // bind() uses provider layouts; discover only our generated UUID filename.
  const locate=d=>{for(const entry of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,entry.name);if(entry.isDirectory()){const found=locate(f);if(found)return found;}else if(f.includes(thread)&&entry.name.endsWith(".jsonl"))return f;}};
  file=locate(root);assert(file);
  const before=fs.readFileSync(file);fs.writeFileSync(ledger,JSON.stringify([{id:thread,path:file,cwd:session.directory,ephemeral:false}]));
  const args={scope:"session",projectId:project.id,id:session.id},preview=await h.api("record_delete","preview",args);
  await h.eval("(()=>{window.__heldDelete={pending:true};window.workflow.api('record_delete','delete',"+JSON.stringify({...args,revision:preview.revision,confirmation:"DELETE"})+").then(()=>window.__heldDelete={done:true},()=>window.__heldDelete={rejected:true});return true})()");
  held=await until(()=>fs.existsSync(marker)&&JSON.parse(fs.readFileSync(marker)),"owned held helper and child recorded",12000);
  assert(same(held.helper)&&same(held.child));assert.equal(held.helper.pgid,held.helper.pid);assert.equal(held.child.pgid,held.helper.pgid);
  const current=h.child,start=Date.now();
  // Same application Quit action used by the native UI. The test listener is free before it runs.
  await h.eval("(()=>{setTimeout(()=>{window.workflow.api('app','quit').catch(()=>{});},50);return true})()");
  await until(()=>current.exitCode!==null||current.signalCode!==null,"normal application Quit",10000);h.child=null;
  assert.equal(current.exitCode,0);await new Promise(r=>setTimeout(r,500));
  const result={provider,appQuitMilliseconds:Date.now()-start,appExitCode:current.exitCode,helperAliveAfterQuit:same(held.helper),childAliveAfterQuit:same(held.child),peerProvidersRemaining:peers.filter(alive).length,unrelatedProcessPreserved:alive(other.pid),unacknowledgedHistoryPreserved:fs.readFileSync(file).equals(before),realAccountUsed:false};
  console.log(JSON.stringify(result));return result;
 }finally{
  if(h.child)await h.teardown();
  if(held&&same(held.helper)&&held.helper.pgid===held.helper.pid)try{process.kill(-held.helper.pgid,"SIGKILL");}catch{}
  if(held&&same(held.child))try{process.kill(held.child.pid,"SIGKILL");}catch{}
  if(alive(other.pid))other.kill("SIGTERM");
 }
}
(async()=>{const results=[];for(const p of ["copilot","codex"])results.push(await run(p));fs.writeFileSync(output,JSON.stringify({results},null,2)+"\n");assert(results.every(x=>!x.helperAliveAfterQuit&&!x.childAliveAfterQuit&&x.peerProvidersRemaining===0&&x.unrelatedProcessPreserved&&x.unacknowledgedHistoryPreserved),"Quit must stop every owned held helper and child");console.log("PASS normal Quit cancels held/no-reply deletion helpers and children for both RPC providers; all three PTYs stop");})().catch(e=>{console.error("FAIL held helper Quit ("+e.name+") "+e.message);process.exitCode=1;});
