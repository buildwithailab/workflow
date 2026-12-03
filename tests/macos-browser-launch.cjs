'use strict';
// Exercise Workflow's actual Chrome launch, not a browser started by the test.
// Only generated projects/profiles/pages are used; no provider CLI is started.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const {Native,until}=require('./macos-chat-permissions.cjs');
assert.equal(process.platform,'darwin');
const h=new Native('external browser launch');h.env.HOME=os.homedir();
const ports=new Set();let stage='startup',safariLoaded=false;
const server=http.createServer((req,res)=>{
 if(req.url.startsWith('/safari')&&/Safari\//.test(req.headers['user-agent']||'')&&!/Chrome\//.test(req.headers['user-agent']||''))safariLoaded=true;
 res.setHeader('Content-Type','text/html; charset=utf-8');
 res.end('<!doctype html><title>Generated browser launch</title><button id="generated" onclick="this.textContent=event.isTrusted?\'Generated clicked\':\'Untrusted\'">Generated click</button>');
});
async function remote(endpoint,method,params={}){
 return new Promise((resolve,reject)=>{
  const socket=new WebSocket(endpoint),timer=setTimeout(()=>{socket.close();reject(Error('browser reply deadline'));},5000);
  socket.onopen=()=>socket.send(JSON.stringify({id:1,method,params}));
  socket.onmessage=event=>{const reply=JSON.parse(event.data);if(reply.id!==1)return;clearTimeout(timer);socket.close();reply.error?reject(Error('browser operation failed')):resolve(reply.result);};
  socket.onerror=()=>{clearTimeout(timer);reject(Error('browser connection failed'));};
  socket.onclose=()=>{if(method==='Browser.close'){clearTimeout(timer);resolve({});}};
 });
}
async function closeChrome(port){try{const info=await(await fetch('http://127.0.0.1:'+port+'/json/version')).json();await remote(info.webSocketDebuggerUrl,'Browser.close');}catch{}}
async function main(){
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const address='http://127.0.0.1:'+server.address().port;
 await h.start();const directory=path.join(h.directory,'project');fs.mkdirSync(directory);const project=await h.api('app','add_project',{directory});
 let firstSession;
 for(const provider of ['codex','claude','copilot']){
  stage=provider+' production Chrome launch';
  const session=await h.api('app','create_session',{projectId:project.id,provider,workspaceMode:'direct',tools:false});firstSession??=session;
  const active=path.join(h.data,'chrome-profiles',session.id,'DevToolsActivePort');assert(!fs.existsSync(active));
  let first;
  try{first=await h.api('browser','open',{sessionId:session.id,url:address+'/'+provider,mode:'chrome',newTab:true});}
  finally{if(fs.existsSync(active))ports.add(Number(fs.readFileSync(active,'utf8').split('\n')[0]));}
  const port=Number(fs.readFileSync(active,'utf8').split('\n')[0]);
  const read=page=>h.api('browser','read',{sessionId:session.id,pageId:page.id});
  let document=await until(async()=>{const value=await read(first);return value.title==='Generated browser launch'&&value;},'generated Chrome page');
  const marker=path.join(path.dirname(active),'generated-marker');fs.writeFileSync(marker,'Generated profile marker');
  const second=await h.api('browser','open',{sessionId:session.id,url:address+'/'+provider+'/second',mode:'chrome',newTab:true});
  await until(async()=>(await read(second)).title==='Generated browser launch','second Chrome page');
  assert.equal(Number(fs.readFileSync(active,'utf8').split('\n')[0]),port,'reuse the session browser process');
  assert.equal(fs.readFileSync(marker,'utf8'),'Generated profile marker','preserve the existing owned profile');
  const targets=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json(),pages=targets.filter(t=>t.type==='page');
  assert.equal(pages.length,2,'startup must not leave blank or unrelated windows');assert(pages.every(t=>t.url.startsWith(address+'/')));
  const target=pages.find(t=>t.url===address+'/'+provider+'/second');assert(target);
  await until(async()=>{const result=await remote(target.webSocketDebuggerUrl,'Runtime.evaluate',{expression:'document.hasFocus()'});return result.result.value===true;},'requested Chrome tab is active');
  document=await read(second);const button=document.elements.find(e=>e.text==='Generated click');assert(button);
  await h.api('browser','action',{pageId:second.id,action:'click',ref:button.ref,documentId:document.documentId});
  await until(async()=>(await read(second)).text.includes('Generated clicked'),'trusted Chrome input');
  const image=await h.api('browser','screenshot',{pageId:second.id});assert(Buffer.from(image.data.split(',')[1],'base64').subarray(1,4).equals(Buffer.from('PNG')));
  await h.api('browser','close',{pageId:first.id});await h.api('browser','close',{pageId:second.id});await closeChrome(port);ports.delete(port);
  console.log('PASS '+provider+' actual Chrome startup, requested active tab, no blank window, profile/process reuse, trusted input and PNG screenshot');
 }
 stage='external browser contract';
 await assert.rejects(h.api('browser','open',{sessionId:firstSession.id,url:address,mode:'safari'}));
 for(const value of ['file:///generated','chrome-extension://generated/missing.html','javascript:alert(1)'])await assert.rejects(h.api('browser','external',{sessionId:firstSession.id,browser:'safari',url:value}));
 await assert.rejects(h.api('browser','external',{sessionId:firstSession.id,browser:'unknown',url:address}));
 if(process.env.WORKFLOW_MAC_SAFARI==='1'){
  stage='native Safari UI';
  const embedded=await h.api('browser','open',{sessionId:firstSession.id,url:address+'/embedded',mode:'embedded',newTab:true});
  await h.select(firstSession.id);await h.eval("(async()=>{openPanel('browser');await loadBrowser();return true})()");
  const before=await h.api('browser','tabs',{sessionId:firstSession.id});
  assert.equal(await h.eval("document.querySelector('#browser-safari').hidden"),false);
  await h.eval(`(()=>{document.querySelector('#address').value=${JSON.stringify(address+'/safari')};document.querySelector('#browser-safari').click();return true})()`);
  await until(()=>safariLoaded,'Safari loads the generated local page from its real UI button');
  await until(()=>h.eval("document.querySelector('#browser-notice').textContent.includes('Safari')&&!document.querySelector('#browser-safari').disabled"),'external Safari notice');
  assert.deepEqual(await h.api('browser','tabs',{sessionId:firstSession.id}),before);
  assert.equal(await h.eval('browserPage.id'),embedded.id,'Safari must preserve the selected automation page');
  await h.api('browser','close',{pageId:embedded.id});
  console.log('PASS real Mac Safari button loads the generated local page and preserves Workflow tabs and selected automation page');
 }else console.log('UNVERIFIED native Safari opening; set WORKFLOW_MAC_SAFARI=1 for an explicit external browser check');
 assert.deepEqual((await h.api('app','state')).active,[]);await h.stop();console.log('PASS external-browser validation, no provider launch and normal Quit');
}
main().catch(error=>{const line=/macos-browser-launch\.cjs:(\d+)/.exec(error.stack||'')?.[1];console.error('FAIL Mac browser launch at '+stage+' ('+error.name+(line?', line '+line:'')+'); raw URL, page and profile omitted');process.exitCode=1;}).finally(async()=>{
 for(const port of ports)await closeChrome(port);await h.teardown();server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));
});
