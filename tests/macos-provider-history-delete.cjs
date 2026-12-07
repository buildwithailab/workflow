"use strict";
const fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process"),crypto=require("node:crypto"),assert=require("node:assert/strict");
const {Native,until}=require("./macos-chat-permissions.cjs");
assert.equal(process.platform,"darwin");
function fixture(){
 const fs=require("node:fs"),path=require("node:path");
 const provider=process.argv.at(-1),root=process.cwd(),index=path.join(root,"workflow-generated-delete-index.json");
 if(!["codex","copilot"].includes(provider)||!fs.existsSync(index))process.exit(2);
 const load=()=>JSON.parse(fs.readFileSync(index)),save=v=>fs.writeFileSync(index,JSON.stringify(v));
 let buffer=Buffer.alloc(0);
 const emit=v=>{const b=Buffer.from(JSON.stringify(v));process.stdout.write(provider==="copilot"?Buffer.concat([Buffer.from("Content-Length: "+b.length+"\r\n\r\n"),b]):Buffer.concat([b,Buffer.from("\n")]));};
 function receive(v){
  if(!("id"in v))return;
  fs.appendFileSync(path.join(root,"generated-delete-methods.txt"),v.method+"\n");
  const rows=load(),method=v.method,p=v.params||{},error=(message,code=-32000)=>emit({jsonrpc:"2.0",id:v.id,error:{code,message}});
  if(fs.existsSync(path.join(root,"generated-delete-error")))return error(fs.readFileSync(path.join(root,"generated-delete-error"),"utf8"));
  let result={};
  if(method==="thread/list"){
   if(Object.keys(p).some(k=>!["archived","cursor","limit","sourceKinds","modelProviders","ancestorThreadId"].includes(k)))return error("Generated unsupported parameter");const scope=new Set([p.ancestorThreadId]);let previous;do{previous=scope.size;for(const row of rows)if(scope.has(row.parentThreadId))scope.add(row.id);}while(scope.size!==previous);
   result={data:rows.filter(x=>p.sourceKinds.includes("cli")||!!x.parentThreadId).filter(x=>!!x.archived===!!p.archived).filter(x=>!p.ancestorThreadId||x.id!==p.ancestorThreadId&&scope.has(x.id)),nextCursor:null};
  }else if(method==="thread/read"){
   const row=rows.find(x=>x.id===p.threadId);if(!row)return error("thread not loaded: "+p.threadId,-32600);result={thread:row};
  }else if(method==="thread/goal/get"){
   if(!rows.some(x=>x.id===p.threadId))return error("thread not found: "+p.threadId,-32600);result={goal:null};
  }else if(method==="thread/delete"){
   if(fs.existsSync(path.join(root,"generated-delete-hold"))){
    fs.writeFileSync(path.join(root,"generated-delete-entered"),"Generated");const deadline=Date.now()+10000;
    while(fs.existsSync(path.join(root,"generated-delete-hold"))&&Date.now()<deadline)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    if(fs.existsSync(path.join(root,"generated-delete-hold")))return error("Generated fixture deadline");
   }
   const selected=new Set([p.threadId]);let old;
   do{old=selected.size;for(const r of rows)if(selected.has(r.parentThreadId))selected.add(r.id);}while(selected.size!==old);
   for(const r of rows.filter(r=>selected.has(r.id))){assertPath(r.path);fs.rmSync(r.path,{force:true});}
   save(rows.filter(r=>!selected.has(r.id)));
  }else if(method==="session.list"){
   result={sessions:rows.map(r=>({sessionId:r.id,context:{cwd:r.cwd}}))};
  }else if(method==="session.delete"){
   if(!/^[a-f0-9-]{36}$/.test(p.sessionId))return error("Generated invalid id");
   const folder=path.join(root,"session-state",p.sessionId);assertPath(folder);fs.rmSync(folder,{recursive:true,force:true});
   save(rows.filter(r=>r.id!==p.sessionId));result={success:true};
  }else if(!["initialize","connect"].includes(method))return error("Generated unsupported method");
  emit({jsonrpc:"2.0",id:v.id,result});
 }
 function assertPath(p){if(!fs.realpathSync(p).startsWith(fs.realpathSync(root)+path.sep))throw Error("Generated path outside fixture");}
 process.stdin.on("data",bytes=>{
  buffer=Buffer.concat([buffer,bytes]);
  while(buffer.length){
   let body;
   if(provider==="copilot"){
    const at=buffer.indexOf("\r\n\r\n");if(at<0)return;const match=/Content-Length: (\d+)/i.exec(buffer.subarray(0,at).toString());if(!match)throw Error("Generated framing");const n=+match[1];if(buffer.length<at+4+n)return;body=buffer.subarray(at+4,at+4+n);buffer=buffer.subarray(at+4+n);
   }else{const at=buffer.indexOf("\n");if(at<0)return;body=buffer.subarray(0,at);buffer=buffer.subarray(at+1);}
   receive(JSON.parse(body));
  }
 });
}
const h=new Native("provider local history deletion"),fixtureFile=path.join(h.directory,"history-rpc.cjs"),shim=path.join(h.directory,"history-rpc");
fs.writeFileSync(fixtureFile,"("+fixture.toString()+")();\n");
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
fs.writeFileSync(shim,"#!/bin/sh\nexec "+quote(process.execPath)+" "+quote(fixtureFile)+" \"$@\"\n",{mode:0o700});
let stage="setup";
const roots=h.homes,registries={};
for(const provider of ["codex","copilot"]){registries[provider]=path.join(roots[provider],"workflow-generated-delete-index.json");fs.writeFileSync(registries[provider],"[]");}
const hashes=new Map();
for(const provider of ["codex","claude","copilot"]){const file=path.join(roots[provider],"generated-account-marker");fs.writeFileSync(file,crypto.randomBytes(32));hashes.set(file,fs.readFileSync(file));}
function log(s,id=crypto.randomUUID(),parent=null){
 const root=roots[s.provider],file=s.provider==="codex"?path.join(root,"sessions","rollout-generated-"+id+".jsonl"):s.provider==="claude"?path.join(root,"projects","generated",id+".jsonl"):path.join(root,"session-state",id,"events.jsonl");
 fs.mkdirSync(path.dirname(file),{recursive:true});
 const row=s.provider==="codex"?{type:"session_meta",payload:{id,cwd:s.directory,timestamp:new Date().toISOString()}}:s.provider==="claude"?{type:"user",sessionId:id,cwd:s.directory,timestamp:new Date().toISOString()}:{type:"session.start",data:{sessionId:id,context:{cwd:s.directory}}};
 fs.writeFileSync(file,JSON.stringify(row)+"\n");
 if(registries[s.provider]){const records=JSON.parse(fs.readFileSync(registries[s.provider]));records.push({id,path:file,cwd:s.directory,parentThreadId:parent,ephemeral:false,archived:false});fs.writeFileSync(registries[s.provider],JSON.stringify(records));}
 return {id,file};
}
async function remove(s){const args={scope:"session",projectId:s.projectId,id:s.id},preview=await h.api("record_delete","preview",args);return h.api("record_delete","delete",{...args,revision:preview.revision,confirmation:"DELETE"});}
async function main(){
 await h.start();for(const provider of ["codex","copilot"])await h.api("app","provider_path",{provider,path:shim});
 const directory=path.join(h.directory,"project");fs.mkdirSync(directory);fs.writeFileSync(path.join(directory,"source.txt"),"Generated immutable project\n");
 const git=(...args)=>cp.execFileSync("git",args,{cwd:directory,env:{PATH:"/usr/bin:/bin",HOME:h.home,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:path.join(h.directory,"empty-gitconfig")},stdio:"pipe",encoding:"utf8"});
 fs.writeFileSync(path.join(h.directory,"empty-gitconfig"),"");git("init","-b","main");git("config","user.name","Workflow Test");git("config","user.email","test@localhost");git("config","commit.gpgsign","false");fs.mkdirSync(path.join(h.directory,"hooks"));git("config","core.hooksPath",path.join(h.directory,"hooks"));git("add",".");git("commit","-m","Generated baseline");git("branch","generated-preserve");const branches=git("branch","--list"),head=git("rev-parse","HEAD");
 const project=await h.api("app","add_project",{directory}),peers=[];
 for(const provider of ["codex","claude","copilot"]){
  stage=provider+" shared guard";
  const create=()=>h.api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false});
  const peer=await create(),peerLog=log(peer);await h.api("history","bind",{id:peer.id,conversationId:peerLog.id});
  const run=await h.api("terminal","start",{id:peer.id});peers.push({peer,run,log:peerLog});
  const selected=await create(),target=log(selected);await h.api("history","bind",{id:selected.id,conversationId:target.id});
  const shared=await create();await h.api("history","bind",{id:shared.id,conversationId:target.id});
  await assert.rejects(remove(selected),/seçilmeyen/);assert(fs.existsSync(target.file));
  const replacement=log(shared);await h.api("history","bind",{id:shared.id,conversationId:replacement.id});
  if(provider==="codex"){
   const childSession=await create(),child=log(childSession,crypto.randomUUID(),target.id);await h.api("history","bind",{id:childSession.id,conversationId:child.id});
   await assert.rejects(remove(selected),/seçilmeyen/);assert(fs.existsSync(target.file)&&fs.existsSync(child.file));
   const newChild=log(childSession);await h.api("history","bind",{id:childSession.id,conversationId:newChild.id});
   const late=await create(),hold=path.join(roots.codex,"generated-delete-hold"),entered=path.join(roots.codex,"generated-delete-entered");fs.writeFileSync(hold,"Generated");
   stage="codex held delete";
   const scope={scope:"session",projectId:selected.projectId,id:selected.id},review=await h.api("record_delete","preview",scope),args={...scope,revision:review.revision,confirmation:"DELETE"};
   await h.eval("(()=>{window.__generatedDeletion={pending:true};window.workflow.api('record_delete','delete',"+JSON.stringify(args)+").then(result=>window.__generatedDeletion={pending:false,result},error=>window.__generatedDeletion={pending:false,error:String(error.message||error)});return true})()");
   const deletion=async()=>{const result=await until(()=>h.eval("(()=>{const v=window.__generatedDeletion;return v&&!v.pending?v:null})()"),"provider deletion result");if(result.error)throw Error(result.error);return result.result;};
   await until(()=>fs.existsSync(entered),"Codex delete is held after cascade marker publication");
   try{
    const current=(await h.api("app","state")).sessions.find(s=>s.id===selected.id);assert(current.providerHistoryDeleteIds.includes(child.id));
    stage="codex late child bind guard";await assert.rejects(h.api("history","bind",{id:late.id,conversationId:child.id}),/silme|silin/i);
    stage="codex peer write";await h.api("terminal","write",{id:peer.id,runId:run.runId,data:"Generated peer continues\r"});

   }finally{fs.rmSync(hold,{force:true});}
   stage="codex delete completion";await deletion();
    await until(async()=>Buffer.from((await h.api("terminal","attach",{id:peer.id})).data,"base64").toString().includes("Received: Generated peer continues"),"peer input sent during deletion is preserved");
   assert(!fs.existsSync(child.file));assert(fs.existsSync(newChild.file));
  }else{
   if(provider==="copilot"){
    const marker=path.join(roots.copilot,"generated-delete-error"),generatedError="Generated private fixture diagnostic "+crypto.randomUUID();fs.writeFileSync(marker,generatedError);
    try{await remove(selected);assert.fail("generated RPC failure must reject");}catch(error){assert(!error.message.includes(generatedError));assert(fs.existsSync(target.file));}
    fs.unlinkSync(marker);
   }
   await remove(selected);
  }
  assert(!fs.existsSync(target.file));assert(fs.existsSync(peerLog.file)&&fs.existsSync(replacement.file));
  assert(!(await h.api("app","state")).sessions.some(s=>s.id===selected.id));
  const attached=await h.api("terminal","attach",{id:peer.id});assert.equal(attached.runId,run.runId);assert.equal(attached.exited,false);
  assert.equal(git("branch","--list"),branches);assert.equal(git("rev-parse","HEAD"),head);
  console.log("PASS "+provider+" native bound local history deletion, shared-binding refusal, peer run/history preservation and Git branches");
 }
 await h.stop();await h.start();const state=await h.api("app","state");assert.equal(state.active.length,0);
 for(const {peer,log}of peers){assert(state.sessions.some(s=>s.id===peer.id));assert(fs.existsSync(log.file));}
 for(const [file,bytes]of hashes)assert.deepEqual(fs.readFileSync(file),bytes);
 await h.stop();console.log("PASS native restart/no autostart, generated account markers and peer conversations preserved");
}
main().catch(error=>{console.error("FAIL native provider local deletion at "+stage+" ("+error.name+") "+String(error.message).replace(/\b[a-f0-9]{8}-[a-f0-9-]{27,}\b/g,"<id>").slice(0,240));console.error((error.stack||"").split("\n").filter(l=>l.includes("native-provider-history.cjs")).join("\n"));for(const provider of ["codex","copilot"]){const trace=path.join(roots[provider],"generated-delete-methods.txt");if(fs.existsSync(trace))console.error(provider+" methods "+fs.readFileSync(trace,"utf8").trim().split("\n").join(","));}process.exitCode=1;}).finally(()=>h.teardown());
