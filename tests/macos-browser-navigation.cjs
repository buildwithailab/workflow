"use strict";
// Real WKWebView and local servers; every profile, page and TLS key is generated.
const fs=require("node:fs"),path=require("node:path"),http=require("node:http"),https=require("node:https");
const cp=require("node:child_process"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const {Native,until,sleep}=require("./macos-chat-permissions.cjs");
assert.equal(process.platform,"darwin");
const h=new Native("browser navigation"),servers=[],sessions=[],openers=[];
let stage="prepare",tlsKey,tlsCertificate,currentPage;
const failures=new Set([
 "Sayfa yüklenemedi. Ağ bağlantısını ve adresi kontrol et.",
 "Sayfa yüklenemedi. Bağlantı zaman aşımına uğradı.",
 "Sayfanın sertifikası doğrulanamadı. Güvenli bağlantıyı kontrol et.",
 "Bu sayfanın yüklenmesi macOS ağ güvenliği tarafından engellendi.",
 "Tarayıcı sayfası kapandı. Sayfayı yeniden yükle.",
 "Yeni sekme açılamadı. Birkaç sekmeyi kapatıp yeniden dene.",
]);
async function listen(server){servers.push(server);await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));return server.address().port;}
const tabs=id=>h.api("browser","tabs",{sessionId:id});
const read=p=>h.api("browser","read",{sessionId:p.sessionId,pageId:p.id});
const navigate=(p,url)=>h.api("browser","open",{sessionId:p.sessionId,pageId:p.id,url,mode:"embedded",newTab:false});
async function loaded(p,text){return until(async()=>{const v=await read(p);return v.text.includes(text)&&v;},"native document "+text);}
async function main(){
 await h.start();
 assert.equal((await h.api("browser","test_navigation_observers")).count,0);
 const folder=path.join(h.directory,"project");fs.mkdirSync(folder);
 const project=await h.api("app","add_project",{directory:folder});
 for(const provider of ["codex","claude"])sessions.push(await h.api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false}));
 await h.select(sessions[0].id);
 await h.eval("document.querySelector('#panel-tabs [data-tab=browser]').click()");
 let held,authenticatedRequests=0;
 const server=http.createServer((request,response)=>{
  if(request.headers.authorization)authenticatedRequests++;
  if(request.url==="/slow"){held=response;return;}
  if(request.url==="/redirect"){response.writeHead(302,{Location:"/final"});response.end();return;}
  response.setHeader("Content-Type","text/html; charset=utf-8");
  if(request.url==="/empty"){response.end("<!doctype html><title></title><body></body>");return;}
  if(request.url==="/missing")response.statusCode=404;
  response.end(`<!doctype html><meta charset="utf-8"><title>Generated browser</title><style>a,button,input{display:block;margin:6px 0}h1{font-size:20px}</style><h1>Generated ${request.url==="/final"?"final":"start"}</h1><a href="/final">Same window</a><a href="/final" target="_blank" onclick="document.querySelector('#gesture').textContent='gesture:'+event.isTrusted+':'+(navigator.userActivation?.isActive??false)">New tab</a><button onclick="window.open('/final','_blank')">Script popup</button><button onclick="for(let i=0;i<80;i++)window.open('/final','_blank')">Popup burst</button><a href="http://${crypto.randomBytes(8).toString("hex")}@127.0.0.1:${server.address().port}/final" target="_blank">Blocked credentials</a><a href="tel:443" target="_blank">Blocked telephone</a><a href="mailto:generated@example.invalid" target="_blank">Blocked mail</a><a href="data:text/plain,Generated" target="_blank">Blocked data</a><button onclick="document.querySelector('#count').textContent='1 '+event.isTrusted">Increment</button><input aria-label="Generated field"><span id="count">0</span><span id="gesture"></span>`);
 });
 const address="http://127.0.0.1:"+await listen(server);
 const open=url=>h.api("browser","open",{sessionId:sessions[0].id,url,mode:"embedded",newTab:true});
 let p=await open(address+"/");currentPage=p;await h.api("browser","viewport",{pageId:p.id,x:400,y:150,width:700,height:500,visible:true});
 await loaded(p,"Generated start");
 async function click(label){
  await h.api("browser","activate",{sessionId:sessions[0].id,pageId:p.id});
  await h.eval("loadBrowser()");await h.eval("scheduleViewport()");
  await h.request("restore");await sleep(150);
  const state=await loaded(p,"Generated start"),element=state.elements.find(e=>e.text===label);assert(element);
  await h.api("browser","action",{pageId:p.id,action:"click",ref:element.ref,documentId:state.documentId});
 }
 stage="forwarded navigation and trusted input";
 await click("Same window");await loaded(p,"Generated final");
 await h.api("browser","back",{pageId:p.id});await loaded(p,"Generated start");
 await h.api("browser","forward",{pageId:p.id});await loaded(p,"Generated final");
 await h.api("browser","reload",{pageId:p.id});await loaded(p,"Generated final");
 await navigate(p,address+"/redirect");await loaded(p,"Generated final");
 await navigate(p,address+"/slow");await until(()=>held,"held provisional navigation");
 await navigate(p,address+"/final");held.end("Generated cancelled navigation");held=null;await loaded(p,"Generated final");
 assert.equal((await h.api("browser","poll",{pageId:p.id})).loadError,null,"cancelled navigation cannot overwrite a newer successful document");
 console.log("PASS Mac native navigation delegate forwarding, redirect, reload, history and cancelled-navigation isolation");
 for(const label of ["New tab","Script popup"]){
  stage=label;await navigate(p,address+"/");await loaded(p,"Generated start");const before=(await tabs(sessions[0].id)).tabs.length;
  await click(label);
  stage=label+" tab registration";
  const next=await until(async()=>{const v=await tabs(sessions[0].id);return v.tabs.length===before+1&&v.tabs.find(t=>t.id===v.active);},"same-session popup tab");
  assert.equal(next.sessionId,sessions[0].id);assert.equal((await tabs(sessions[1].id)).tabs.length,0);stage=label+" document";await loaded(next,"Generated final");openers.push(next);
  await h.api("browser","viewport",{pageId:p.id,x:400,y:150,width:700,height:500,visible:true});
 }
 stage="popup destination guard";
 await navigate(p,address+"/");await loaded(p,"Generated start");const before=(await tabs(sessions[0].id)).tabs.length;
 await click("Blocked credentials");await sleep(300);assert.equal((await tabs(sessions[0].id)).tabs.length,before);assert.equal(authenticatedRequests,0);
 for(const label of ["Blocked telephone","Blocked mail","Blocked data"]){await click(label);await sleep(100);}
 for(const url of ["tel:443","mailto:generated@example.invalid","data:text/plain,Generated","javascript:void(0)",address.replace("//","//generated@")])
  await assert.rejects(h.api("browser","test_popup",{pageId:p.id,url}));
 assert.equal((await tabs(sessions[0].id)).tabs.length,before,"opaque schemes are never normalized into HTTP popup targets");
 stage="native popup burst dispatch";await click("Popup burst");stage="native popup burst capacity";await sleep(1200);assert((await tabs(sessions[0].id)).tabs.length<=16,"automatic requests remain bounded");
 assert.equal((await tabs(sessions[1].id)).tabs.length,0);
 console.log("PASS Mac native target-blank/script links open owned tabs with destination, burst and session guards");
 stage="cross-opener admission race";
 const keep=new Set([p.id,...openers.map(p=>p.id)]);
 for(const tab of (await tabs(sessions[0].id)).tabs)if(!keep.has(tab.id))await h.api("browser","close",{pageId:tab.id});
 while((await tabs(sessions[0].id)).tabs.length<15){const tab=await open(address+"/final");await loaded(tab,"Generated final");}
 const hold=path.join(h.data,"popup-admission-test-hold");fs.writeFileSync(hold,"");
 const rejectedParent=openers[0],notice="Yeni sekme açılamadı. Birkaç sekmeyi kapatıp yeniden dene.";
 try{
  await h.api("browser","test_popup",{pageId:p.id,url:address+"/final"});
  await until(async()=>(await h.api("browser","test_navigation_observers")).popupOpening===1,"first popup reservation");
  await h.api("browser","test_popup",{pageId:rejectedParent.id,url:address+"/final"});
  await until(async()=>{const v=await h.api("browser","poll",{pageId:rejectedParent.id});return v.loadNotice===notice;},"second opener nonfatal rejection");
  assert.equal((await h.api("browser","test_navigation_observers")).popupOpening,1,"all openers share the session reservation limit");
  assert.equal((await tabs(sessions[0].id)).tabs.length,15);
 }finally{fs.rmSync(hold,{force:true});}
 await until(async()=>(await tabs(sessions[0].id)).tabs.length===16&&!(await h.api("browser","test_navigation_observers")).popupOpening,"one admitted final tab");
 assert.equal((await h.api("browser","poll",{pageId:rejectedParent.id})).loadError,null);
 assert((await read(rejectedParent)).text.includes("Generated final"));
 assert((await h.api("browser","response",{pageId:rejectedParent.id})).text.includes("Generated final"));
 stage="rejected popup leaves parent usable";
 await h.api("browser","activate",{sessionId:sessions[0].id,pageId:rejectedParent.id});await h.eval("loadBrowser()");await h.eval("scheduleViewport()");await h.request("restore");
 await until(()=>h.eval("document.querySelector('#browser-notice').textContent===tr(browserPage?.loadNotice)&&!!browserPage?.loadNotice"),"nonfatal notice in real UI");
 let state=await read(rejectedParent),button=state.elements.find(e=>e.text==="Increment");assert(button);
 await h.api("browser","action",{pageId:rejectedParent.id,action:"click",ref:button.ref,documentId:state.documentId});
 await until(async()=>/1\s*true/.test((await read(rejectedParent)).text),"healthy parent trusted action after denial");
 state=await read(rejectedParent);const field=state.elements.find(e=>e.tag==="input");assert(field);
 await h.api("browser","action",{pageId:rejectedParent.id,action:"fill",ref:field.ref,documentId:state.documentId,text:"Generated field value"});
 assert((await read(rejectedParent)).elements.some(e=>e.value==="Generated field value"));
 const screenshot=await h.api("browser","screenshot",{pageId:rejectedParent.id});assert.equal(Buffer.from(screenshot.data.split(",")[1],"base64").subarray(1,4).toString(),"PNG");
 await h.api("browser","pick",{pageId:rejectedParent.id});
 state=await read(rejectedParent);const target=state.elements.find(e=>e.tag==="input").bounds;
 await h.api("browser","action",{pageId:rejectedParent.id,action:"click",x:target.x+target.width/2,y:target.y+target.height/2});
 const picked=await until(async()=>(await h.api("browser","poll",{pageId:rejectedParent.id})).picked,"real element picker after popup rejection");assert(picked.selector&&picked.screenshot);
 await navigate(rejectedParent,address+"/");await loaded(rejectedParent,"Generated start");
 assert.equal((await h.api("browser","poll",{pageId:rejectedParent.id})).loadNotice,null,"a fresh main navigation clears the nonfatal notice");
 assert.equal((await tabs(sessions[0].id)).tabs.length,16);
 console.log("PASS Mac concurrent popup admission is bounded; rejected parent keeps UI notice, read, response, trusted action, fill, screenshot and element selection");
 stage="real connection failure";
 const unused=http.createServer();const port=await listen(unused);await new Promise(resolve=>unused.close(resolve));
 const failed=await open("http://127.0.0.1:"+port+"/");
 const failure=await until(async()=>{const v=await h.api("browser","poll",{pageId:failed.id});return v.loadError&&v;},"native failed navigation event");
 assert(failures.has(failure.loadError));assert(!failure.loadError.includes(String(port))&&!failure.loadError.includes("127.0.0.1"));
 await assert.rejects(read(failed),e=>e.message===failure.loadError);
 await assert.rejects(h.api("browser","response",{pageId:failed.id}),e=>e.message===failure.loadError);
 await navigate(failed,address+"/final");await loaded(failed,"Generated final");assert.equal((await h.api("browser","poll",{pageId:failed.id})).loadError,null);
 for(const suffix of ["/empty","/missing"]){
  await navigate(failed,address+suffix);await until(async()=>{const v=await read(failed);return suffix==="/empty"?v.url.endsWith(suffix):v.text.includes("Generated start");},"legitimate empty/error response");
  assert.equal((await h.api("browser","poll",{pageId:failed.id})).loadError,null,"a blank body or HTTP error status is not a native navigation failure");
 }
 console.log("PASS Mac real navigation failures expose only fixed messages; retry clears errors, empty/404 documents remain valid");
 stage="TLS trust remains unchanged";
 tlsKey=path.join(h.directory,"generated-tls-key.pem");tlsCertificate=path.join(h.directory,"generated-tls-certificate.pem");
 cp.execFileSync("/usr/bin/openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",tlsKey,"-out",tlsCertificate,"-days","1","-subj","/CN=localhost"],{stdio:"ignore",timeout:15000,env:{PATH:"/usr/bin:/bin",HOME:h.home,TMPDIR:h.directory}});
 fs.chmodSync(tlsKey,0o600);
 const secure=https.createServer({key:fs.readFileSync(tlsKey),cert:fs.readFileSync(tlsCertificate)},(_,response)=>response.end("Generated untrusted TLS body"));
 const securePort=await listen(secure),untrusted=await open("https://127.0.0.1:"+securePort+"/");
 const rejected=await until(async()=>{const v=await h.api("browser","poll",{pageId:untrusted.id});return v.loadError&&v;},"untrusted native certificate rejected");
 assert.equal(rejected.loadError,"Sayfanın sertifikası doğrulanamadı. Güvenli bağlantıyı kontrol et.");await assert.rejects(read(untrusted));
 console.log("PASS Mac self-signed TLS is rejected without trust-store changes or authentication-policy bypass");
 stage="observer teardown";
 for(const s of sessions)for(const tab of (await tabs(s.id)).tabs)await h.api("browser","close",{pageId:tab.id});
 await until(async()=>(await h.api("browser","test_navigation_observers")).count===0,"native observer objects released");
 await h.stop();console.log("PASS Mac native observer lifetime and normal Quit; no provider process or user profile used");
}
main().catch(async error=>{
 console.error("FAIL Mac browser navigation at "+stage+" ("+error.name+"); raw page, URL and native error omitted");
 const line=/macos-browser-navigation\.cjs:(\d+)/.exec(error.stack||"");console.error(JSON.stringify({line:line?.[1]||null,apiDeadline:/^native API [\w.]+$/.test(error.message)?error.message:null}));
 try{const listed=await tabs(sessions[0].id),count=await h.api("browser","test_navigation_observers");const p=listed.tabs.find(p=>p.id===currentPage?.id);console.error(JSON.stringify({tabCount:listed.tabs.length,observerCount:count.count,popupRequests:count.popupRequests,loadError:p?.loadError&&failures.has(p.loadError)?p.loadError:null,api:error.nativeAction||null}));}catch{}
 try{const value=await read(currentPage),match=/gesture:(true|false):(true|false)/.exec(value.text);console.error(JSON.stringify({trusted:match?.[1]||null,activated:match?.[2]||null,ui:await h.eval(`({panel,owned:browserPage?.id===${JSON.stringify(currentPage.id)},noRight:document.body.classList.contains('no-right'),dialogs:!!document.querySelector('dialog[open]'),surfaceWidth:document.querySelector('#browser-surface').getBoundingClientRect().width})`)}));}catch{}
 process.exitCode=1;
}).finally(async()=>{
 await h.teardown();for(const server of servers){server.closeAllConnections?.();if(server.listening)await new Promise(resolve=>server.close(resolve));}
 for(const file of [tlsKey,tlsCertificate])if(file)fs.rmSync(file,{force:true});
});
