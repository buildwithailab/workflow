"use strict";
// Private generated CLI homes and strict RPC doubles; never uses signed-in accounts.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),{randomUUID}=require("node:crypto");
function rpcFixture(temporary){
 const rpc=path.join(temporary,"history-delete-rpc.cjs"),shim=path.join(temporary,process.platform==="win32"?"history-delete-rpc.ps1":"history-delete-rpc.sh");
 fs.writeFileSync(rpc,`"use strict";
const fs=require('node:fs'),path=require('node:path');
if(process.argv.includes('--version')){console.log('Generated CLI 1.0');process.exit(0);}
function identity(home){const marker=path.join(home,'generated-alias-identity');return fs.existsSync(marker)?fs.readFileSync(marker,'utf8'):null;}
if(process.argv.includes('--usage-auth-fixture')||process.argv.slice(-2).join(' ')==='auth status'){
 const email=identity(process.env.CLAUDE_CONFIG_DIR);
 console.log(JSON.stringify({loggedIn:!!email,authMethod:'claude.ai',email}));process.exit(0);
}
const provider=process.argv.at(-1),root=process.env[provider==='codex'?'CODEX_HOME':'COPILOT_HOME'];
const ledger=path.join(root,'generated-history-index.json'),log=path.join(root,'generated-rpc-methods.txt');let buffer=Buffer.alloc(0),queue=Promise.resolve();
function rows(){return fs.existsSync(ledger)?JSON.parse(fs.readFileSync(ledger,'utf8')):[];}
function safe(file){const base=fs.realpathSync(root),full=path.resolve(file);if(!full.startsWith(base+path.sep))throw Error('Generated path escaped');return full;}
async function dispatch(v){
 if(v.id==null)return;
 fs.appendFileSync(log,v.method+'\\n');
 let result,error;
 try{
  if(v.method==='initialize'||v.method==='connect')result={};
  else if(v.method==='account/read'){const email=identity(root);result={account:email?{type:'chatgpt',email}:null};}
  else if(v.method==='auth.getStatus'){const login=identity(root);result={isAuthenticated:!!login,login};}
  else if(v.method==='config/read')result={config:{developer_instructions:''}};
  else if(v.method==='thread/list'){
   if(Object.keys(v.params).some(key=>!['archived','limit','sourceKinds','modelProviders','cursor','ancestorThreadId'].includes(key)))throw Error('Unsupported generated thread-list parameter');
   const subagents=v.params.sourceKinds?.length===1&&v.params.sourceKinds[0]==='subAgentThreadSpawn';
   const all=rows(),scope=new Set([v.params.ancestorThreadId]);let previous;
   do{previous=scope.size;for(const t of all)if(scope.has(t.parentThreadId))scope.add(t.id);}while(scope.size!==previous);
   const list=all.filter(t=>(!subagents||t.parentThreadId)&&(!v.params.ancestorThreadId||t.id!==v.params.ancestorThreadId&&scope.has(t.id))),offset=Number(v.params.cursor||0);
   result={data:v.params.archived?[]:list.slice(offset,offset+1),nextCursor:!v.params.archived&&offset+1<list.length?String(offset+1):null};
  }else if(v.method==='thread/read'){
   const item=rows().find(t=>t.id===v.params.threadId);
   if(!item)error={code:-32600,message:'thread not loaded: '+v.params.threadId};else result={thread:item};
  }else if(v.method==='thread/goal/get'){
   if(rows().some(t=>t.id===v.params.threadId))result={goal:null};else error={code:-32600,message:'thread not found: '+v.params.threadId};
  }
  else if(v.method==='session.list')result={sessions:rows().map(t=>({sessionId:t.id}))};
  else if(v.method==='thread/delete'||v.method==='session.delete'){
   if(fs.existsSync(path.join(root,'generated-deny-delete')))throw Error('Generated provider rejection');
   const id=v.params.threadId||v.params.sessionId,list=rows(),selected=list.find(t=>t.id===id);if(!selected)throw Error('Generated missing session');
   const hold=path.join(root,'generated-hold-delete');
   if(fs.existsSync(hold)){
    fs.writeFileSync(path.join(root,'generated-entered-delete'),'Generated');const until=Date.now()+15000;
    while(fs.existsSync(hold)&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,20));
    if(fs.existsSync(hold))throw Error('Generated hold expired');
   }
   const ids=new Set([id]);for(const t of list)if(ids.has(t.parentThreadId))ids.add(t.id);
   for(const t of list.filter(t=>ids.has(t.id))){
    if(provider==='codex')fs.unlinkSync(safe(t.path));
    else fs.rmSync(safe(path.join(root,'session-state',t.id)),{recursive:true});
   }
   fs.writeFileSync(ledger,JSON.stringify(list.filter(t=>!ids.has(t.id))));result=provider==='codex'?{}:{success:true};
  }else throw Error('Unexpected generated RPC method');
 }catch{error={code:-32600,message:'Generated RPC rejected'};}
 const body=JSON.stringify(error?{id:v.id,error}:{id:v.id,result});
 process.stdout.write(provider==='copilot'?'Content-Length: '+Buffer.byteLength(body)+'\\r\\n\\r\\n'+body:body+'\\n');
}
process.stdin.on('data',bytes=>{buffer=Buffer.concat([buffer,bytes]);while(true){let value;
 if(provider==='copilot'){const index=buffer.indexOf('\\r\\n\\r\\n');if(index<0)break;const size=Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0,index).toString())[1]);if(buffer.length<index+4+size)break;value=buffer.subarray(index+4,index+4+size).toString();buffer=buffer.subarray(index+4+size);}
 else {const index=buffer.indexOf('\\n');if(index<0)break;value=buffer.subarray(0,index).toString();buffer=buffer.subarray(index+1);}
 const v=JSON.parse(value);queue=queue.then(()=>dispatch(v));
}});
`);
 if(process.platform==="win32"){
  const quote=s=>"'"+s.replace(/'/g,"''")+"'";
  fs.writeFileSync(shim,"& "+quote(process.execPath)+" "+quote(rpc)+" @args\nexit $LASTEXITCODE\n");
 }else{
  const quote=s=>"'"+s.replace(/'/g,"'\\''")+"'";
  fs.writeFileSync(shim,"#!/bin/sh\nexec "+quote(process.execPath)+" "+quote(rpc)+' "$@"\n',{mode:0o700});
 }
 return {shim,rpc};
}
module.exports=async function({start,stop,api,until,page,temporary,profileOverride}){
 const profile=profileOverride||path.join(temporary,"provider-history-delete-profile"),source=path.join(temporary,"provider-history-delete-source");
 fs.mkdirSync(profile,{recursive:true});fs.mkdirSync(source);fs.writeFileSync(path.join(source,"preserved.txt"),"Generated source");
 const {shim}=rpcFixture(temporary);
 const homes=Object.fromEntries(["codex","claude","copilot"].map(p=>[p,path.join(profile,"test-"+p+"-home")]));
 for(const home of Object.values(homes))fs.mkdirSync(home,{recursive:true});
 const generate=(provider,cwd,id=randomUUID())=>{
  const home=homes[provider],file=provider==="codex"?path.join(home,"sessions","2026","12","07","rollout-generated-"+id+".jsonl"):
   provider==="claude"?path.join(home,"projects","generated-project",id+".jsonl"):path.join(home,"session-state",id,"events.jsonl");
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const row=provider==="codex"?{type:"session_meta",payload:{id,cwd,timestamp:new Date().toISOString()}}:
   provider==="claude"?{type:"user",sessionId:id,cwd,timestamp:new Date().toISOString()}:{type:"session.start",data:{sessionId:id,context:{cwd}},timestamp:new Date().toISOString()};
  fs.writeFileSync(file,JSON.stringify(row)+"\n");
  return {id,path:file,cwd,ephemeral:false};
 };
 const remove=async s=>{const args={scope:"session",projectId:s.projectId,id:s.id};const review=await api("record_delete","preview",args);return api("record_delete","delete",{...args,revision:review.revision,confirmation:"DELETE"});};
 try{
  await start("",profile,{WORKFLOW_TEST_RPC_EXE:shim});const project=await api("app","add_project",{directory:source});
  for(const provider of ["codex","claude","copilot"]){
   await api("app","provider_path",{provider,path:shim});
   const target=await api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",name:"Generated deletion"});
   const peer=await api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",name:"Generated peer"});
   const original=generate(provider,target.directory),survivor=generate(provider,peer.directory),peerBytes=fs.readFileSync(survivor.path);
   fs.writeFileSync(path.join(homes[provider],"generated-account-marker"),"Generated account marker");
   if(provider==="copilot")fs.writeFileSync(path.join(homes[provider],"session-store.db"),"Generated index marker");
   if(provider!=="claude")fs.writeFileSync(path.join(homes[provider],"generated-history-index.json"),JSON.stringify([original,survivor]));
   else {const sub=path.join(path.dirname(original.path),original.id,"subagents");fs.mkdirSync(sub,{recursive:true});fs.writeFileSync(path.join(sub,"agent-generated.jsonl"),"Generated subagent");}
   await api("history","bind",{id:target.id,conversationId:original.id});await api("history","bind",{id:peer.id,conversationId:survivor.id});
   const peerRun=await api("terminal","start",{id:peer.id});
   if(provider==="copilot"){
    const marker=path.join(homes[provider],"generated-deny-delete");fs.writeFileSync(marker,"");
    await assert.rejects(remove(target),/silinemedi/);assert((await api("app","state")).sessions.some(s=>s.id===target.id));assert(fs.existsSync(original.path));fs.unlinkSync(marker);
   }
   await page().evaluate(async s=>{await window.workflow.refresh();await deleteRecords({scope:"session",projectId:s.projectId,id:s.id},"Generated");},target);
   const dialog=page().locator("#dialog");await dialog.getByRole("button",{name:"Delete permanently",exact:true}).click();await dialog.waitFor({state:"hidden"});
   assert(!fs.existsSync(original.path));assert.deepEqual(fs.readFileSync(survivor.path),peerBytes);
   assert.equal(fs.readFileSync(path.join(homes[provider],"generated-account-marker"),"utf8"),"Generated account marker");
   assert(!(await api("app","state")).sessions.some(s=>s.id===target.id));
   assert(!(await api("history","list",{id:peer.id})).some(t=>t.id===original.id));
   assert.equal((await api("terminal","attach",{id:peer.id})).runId,peerRun.runId);
   if(provider!=="claude"){
    const calls=fs.readFileSync(path.join(homes[provider],"generated-rpc-methods.txt"),"utf8").trim().split("\n");
    assert(calls.includes(provider==="codex"?"thread/delete":"session.delete"));
    assert(calls.every(method=>["initialize","connect","config/read","account/read","account/rateLimits/read","auth.getStatus","model/list","models.list","thread/list","thread/read","thread/goal/get","thread/delete","session.list","session.delete"].includes(method)));
    assert(!JSON.parse(fs.readFileSync(path.join(homes[provider],"generated-history-index.json"))).some(t=>t.id===original.id));
   }
   console.log("PASS "+provider+" bound local provider history and index deletion, peer/account/run preserved");
  }
  await stop();await start("",profile,{WORKFLOW_TEST_RPC_EXE:shim});
  assert.equal((await api("app","state")).sessions.length,3);assert.equal((await api("app","state")).active.length,0);
  assert.equal(fs.readFileSync(path.join(source,"preserved.txt"),"utf8"),"Generated source");
  console.log("PASS provider failure retains retryable Workflow record; reopen preserves deletion without provider autostart");
  const env={WORKFLOW_TEST_RPC_EXE:shim},cases=[];
  for(const [provider,variable] of Object.entries({codex:"CODEX_HOME",claude:"CLAUDE_CONFIG_DIR",copilot:"COPILOT_HOME"})){
   const account=await api("app","provider_account_add",{provider,name:"Generated alias"});
   const directory=path.join(profile,"accounts",variable,account.id);fs.mkdirSync(directory,{recursive:true});
   fs.writeFileSync(path.join(directory,"generated-alias-identity"),randomUUID()+"@localhost");
   // Only the fixture CLI verifies this generated identity. Never launch a named-account terminal.
   await api("app","provider_account_verify",{provider,accountId:account.id});
   const create=accountId=>api("app","create_session",{projectId:project.id,provider,accountId,workspaceMode:"direct"});
   const target=await create("default"),alias=await create(account.id);assert.notEqual(target.accountId,alias.accountId);
   env[variable]=homes[provider]=directory;
   const original=generate(provider,target.directory),peer=generate(provider,alias.directory);
   const ledger=path.join(directory,"generated-history-index.json");
   if(provider!=="claude")fs.writeFileSync(ledger,JSON.stringify([original,peer]));
   cases.push({provider,target,alias,original,peer,ledger,peerBytes:fs.readFileSync(peer.path)});
  }
  const reopen=async()=>{await stop();await start("",profile,env);assert.equal((await api("app","state")).active.length,0);};
  const bind=(s,row)=>api("history","bind",{id:s.id,conversationId:row.id});
  const session=async s=>(await api("app","state")).sessions.find(row=>row.id===s.id);
  const unchanged=async(s,row)=>{const value=await session(s);assert.equal(value.conversationId,row.id);
   for(const key of ["workspaceCleanupPending","providerHistoryDeleteIds","providerHistoryDeletePaths"])assert.equal(value[key],undefined);};
  await reopen(); // The default CLI now resolves to the named account's actual directory.
  for(const {target,alias,original} of cases){
   await bind(target,original);await bind(alias,original);const bytes=fs.readFileSync(original.path);
   await assert.rejects(remove(target),/seçilmeyen/);await unchanged(target,original);await unchanged(alias,original);
   assert.deepEqual(fs.readFileSync(original.path),bytes);
  }
  await reopen();
  for(const {target,alias,original,peer} of cases){
   await unchanged(target,original);await unchanged(alias,original);await bind(alias,peer);
   const run=await api("terminal","start",{id:target.id});assert(run.runId);
  }
  await reopen(); // Quit drains all three owned PTYs before the next deletion.
  for(const {provider,target,alias,original,peer,ledger,peerBytes} of cases){
   await unchanged(target,original);await unchanged(alias,peer);
   if(provider==="codex"){
    const child={...generate(provider,target.directory),parentThreadId:original.id};
    fs.writeFileSync(ledger,JSON.stringify([original,peer,child]));await bind(alias,child);
    await assert.rejects(remove(target),/seçilmeyen/);await unchanged(target,original);await unchanged(alias,child);
    await bind(alias,peer);
    const hold=path.join(homes.codex,"generated-hold-delete"),entered=path.join(homes.codex,"generated-entered-delete");
    fs.writeFileSync(hold,"Generated");
    const deletion=remove(target).then(()=>null,error=>error);
    try{
     await until(()=>fs.existsSync(entered),"generated Codex delete entered");
     assert((await session(target)).providerHistoryDeleteIds.includes(child.id));
     await assert.rejects(bind(alias,child),/silme|silin/i);await unchanged(alias,peer);
    }finally{fs.unlinkSync(hold);}
    const error=await deletion;if(error)throw error;assert(!fs.existsSync(child.path));
   }else await remove(target);
   assert(!fs.existsSync(original.path));assert.deepEqual(fs.readFileSync(peer.path),peerBytes);await unchanged(alias,peer);
   console.log("PASS "+provider+" shared physical account refuses deletion without pending state; reopen, rebind and default terminal remain usable");
  }
 }finally{await stop();}
};

module.exports.rpcFixture=rpcFixture;
