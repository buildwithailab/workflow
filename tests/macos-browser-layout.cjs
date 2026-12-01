'use strict';
// Isolated WKWebView review with generated local pages. No accounts or providers start.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
const {Native,until,sleep,page:nativePage}=require(path.join(root,'tests/macos-chat-permissions.cjs'));
assert.equal(process.platform,'darwin');
const h=new Native('browser layout review');
const providers=['codex','claude','copilot'],servers=[],sessions=[],pages=[];let stage='startup',checks=0;
const localDocument=(kind='tall')=>{
 const nested=kind==='nested'?'<div id="nested" role="button" style="height:140px;overflow:auto;margin:10px;border:1px solid"><div style="height:900px">Generated nested content</div></div>':'';
 const rows=kind==='short'?'':Array.from({length:60},(_,i)=>'<div class="row">Generated row '+i+'</div>').join('');
 return (kind==='quirks'?'':'<!doctype html>')+`<meta charset="utf-8"><title>Generated ${kind}</title><style>body{margin:0}button{display:block;margin:8px}.row{height:80px;border-bottom:1px solid #456;background:#dcebd7}#metrics{position:fixed;top:0;right:0;width:260px;pointer-events:none}</style><body tabindex="-1"><input id="metrics" readonly aria-label="Generated viewport"><button id="top" onclick="clicked=event.isTrusted;document.body.focus();measure()">Generated top</button><a href="/destination">Generated same-tab</a><a href="/destination" target="_blank">Generated new-tab</a>${nested}${rows}<button>Generated bottom</button><script>let clicked=false,trustedKey=false;function measure(){document.querySelector('#metrics').value=JSON.stringify({height:innerHeight,width:innerWidth,scroll:scrollY,full:document.documentElement.scrollHeight,clicked,trustedKey,nested:document.querySelector('#nested')?.scrollTop||0,mode:document.compatMode,root:document.scrollingElement?.tagName||''})}addEventListener('scroll',measure,true);addEventListener('resize',measure);addEventListener('keydown',e=>{trustedKey=e.isTrusted;measure()});measure();</script>`;
};
async function listen(server){servers.push(server);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return server.address().port;}
async function installObserver(){await h.eval(`(()=>{
 const add=window.addEventListener,remove=window.removeEventListener,theme=new Set();window.__layoutTheme=theme;
 window.addEventListener=function(type,fn,...rest){if(type==='workflow-theme-change')theme.add(fn);return add.call(this,type,fn,...rest)};
 window.removeEventListener=function(type,fn,...rest){if(type==='workflow-theme-change')theme.delete(fn);return remove.call(this,type,fn,...rest)};
 return true;
})()`);}
const geometry=()=>h.eval(`(()=>{const rect=selector=>{const e=document.querySelector(selector),r=e.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,client:e.clientHeight,scroll:e.scrollHeight,scrollTop:e.scrollTop}};return {height:innerHeight,width:innerWidth,panel:rect('#panel-browser'),upper:rect('#browser-upper'),lower:rect('.browser-lower'),surface:rect('#browser-surface')}})()`);
const bounds=p=>h.eval(`(async()=>{const page=(await window.__TAURI__.webview.getAllWebviews()).find(view=>view.label==='page-'+${JSON.stringify(p.id)});if(!page)return null;const position=await page.position(),size=await page.size(),scale=await window.__TAURI__.window.getCurrentWindow().scaleFactor();return {x:position.x/scale,y:position.y/scale,width:size.width/scale,height:size.height/scale}})()`);
const same=(a,b)=>a&&b&&['x','y','width','height'].every(k=>Math.abs(a[k]-b[k])<=2);
const outside=g=>g.surface.y<g.panel.y-2||g.surface.bottom>Math.min(g.panel.bottom,g.height)+2;
async function flush(p){await h.eval('(()=>{scheduleViewport();return true})()');return until(async()=>{const g=await geometry(),b=await bounds(p);return same(g.surface,b)&&g;},'native viewport follows the actual surface');}
async function loaded(p){return until(async()=>{const value=await h.api('browser','read',{sessionId:p.sessionId,pageId:p.id});return value.text.includes('Generated top')&&value;},'generated local document');}
async function metrics(p){const value=await h.api('browser','read',{sessionId:p.sessionId,pageId:p.id});const item=value.elements.find(e=>e.type==='text'&&e.text==='Generated viewport');assert(item);return JSON.parse(item.value);}
async function show(session,url){await h.select(session.id);await h.eval("openPanel('browser')");const p=await h.api('browser','open',{sessionId:session.id,url,mode:'embedded',newTab:true});pages.push(p);await h.eval('loadBrowser()');await loaded(p);await flush(p);return p;}
function checked(name,passed){assert.equal(passed,true,name);console.log('PASS '+name);checks++;}
async function hiddenAction(action){
 const p=pages.at(-1);await action();
 // The real backend deliberately uses DOM activation for hidden pages and native
 // input for the visible page. Observe that distinction on our generated button.
 await until(async()=>{const document=await loaded(p),target=document.elements.find(e=>e.text==='Generated top');assert(target);await h.api('browser','action',{sessionId:p.sessionId,pageId:p.id,action:'click',ref:target.ref,documentId:document.documentId});return (await metrics(p)).clicked===false;},'hidden page uses its background activation path');
}
async function settings(p){
 stage='settings navigation';await hiddenAction(()=>h.eval("document.querySelector('#app-settings').click()"));
 assert.equal(await h.eval("!!document.querySelector('#dialog-back')&&!document.querySelector('#dialog-back').hidden"),false,'settings root has no back action');
 await h.eval("Array.from(document.querySelectorAll('#dialog-body button')).find(b=>b.textContent===tr('Görünüm')).click()");
 const missing=await h.eval("!document.querySelector('#dialog-back')||document.querySelector('#dialog-back').hidden");checked('settings appearance has an explicit return action',!missing);
 {
  await h.eval("document.querySelector('#dialog-back').click()");assert.equal(await h.eval("document.querySelector('#dialog-title').textContent===tr('Ayarlar')"),true);
  assert.equal(await h.eval('window.__layoutTheme.size'),0,'leaving the appearance page removes its listener');
  await h.eval("document.querySelector('#dialog-close').click()");
 }
 await flush(p);
 await h.eval("document.querySelector('#app-settings').click()");await h.eval("Array.from(document.querySelectorAll('#dialog-body button')).find(b=>b.textContent===tr('Kota sorgulama')).click()");
 await until(()=>h.eval("!!document.querySelector('#quota-command-codex')"),'quota subpage');
 await h.eval("(()=>{const field=document.querySelector('#quota-command-codex');field.value='/generated-unsaved-command';field.dispatchEvent(new Event('input',{bubbles:true}));return true})()");
 {await h.eval("document.querySelector('#dialog-back').click()");assert.equal(await h.eval("document.querySelector('#dialog-title').textContent===tr('Ayarlar')"),true);await h.eval("document.querySelector('#dialog-close').click()");}
 assert.deepEqual(await h.api('app','usage_commands_read'),{},'back does not save an unsubmitted form');await flush(p);
 await h.eval("(()=>{modal('Generated unrelated dialog',document.createElement('p'));return true})()");assert.equal(await h.eval("!!document.querySelector('#dialog-back')&&!document.querySelector('#dialog-back').hidden"),false,'unrelated dialogs do not inherit settings navigation');await h.eval("document.querySelector('#dialog-close').click()");await flush(p);
 console.log('PASS settings close/reopen, background activation, native bounds restoration and unsaved-form isolation');checks++;
}
async function commonSettings(){
 const settings=new Native('settings navigation');const prototype=Object.getPrototypeOf(settings.page());
 prototype.textContent=function(){return this.h.eval(`(${this.expression})[0]?.textContent??''`)};
 prototype.press=async function(key){assert(['Enter','Escape','Tab'].includes(key));await this.focus();await this.h.request('restore');for(const type of ['keyDown','keyUp'])await this.h.request('input',{method:'Input.dispatchKeyEvent',args:{type,key}})};
 try{await require(path.join(root,'tests/settings-navigation.cjs'))({start:()=>settings.start(),stop:()=>settings.stop(),api:(...args)=>settings.api(...args),until,page:()=>nativePage(settings),temporary:settings.directory});}
 finally{await settings.teardown();}
}
async function main(){
 const port=await listen(http.createServer((request,response)=>{response.setHeader('Content-Type','text/html; charset=utf-8');response.end(request.url==='/empty'?'<!doctype html><title>Generated empty</title><body></body>':localDocument(request.url.slice(1)||'tall'))}));const url='http://127.0.0.1:'+port+'/';
 await h.start();const folder=path.join(h.directory,'project');fs.mkdirSync(folder);const project=await h.api('app','add_project',{directory:folder});
 for(const provider of providers)sessions.push(await h.api('app','create_session',{projectId:project.id,provider,workspaceMode:'direct',tools:false}));
 stage='saved-height restoration';await h.eval("localStorage.setItem('agentloom-sections',JSON.stringify({'browser-upper':'680px'}))");await h.stop();await h.start();await installObserver();
 let p=await show(sessions[0],url);assert((await geometry()).height>800,'start with a genuinely tall native window');assert.equal((await geometry()).upper.height,680,'restore a generated height reachable in a tall window');
 await h.request('prepare_drop');await sleep(150);await flush(p);
 for(let index=0;index<sessions.length;index++){
  const session=sessions[index];stage=session.provider+' layout';if(index)p=await show(session,url);
  await h.eval("(()=>{const panel=document.querySelector('#panel-browser');panel.scrollTop=0;document.querySelector('#browser-upper').style.height='680px';return true})()");await flush(p);
  await sleep(250);const before=await geometry();checked(session.provider+' restored header keeps the page within the window',!outside(before));
  await h.eval("(()=>{const panel=document.querySelector('#panel-browser');panel.scrollTop=panel.scrollHeight;return true})()");await sleep(250);
  const scrolled=await geometry(),nativeAfter=await bounds(p),stale=!same(scrolled.surface,nativeAfter);
  checked(session.provider+' native page follows the host scroll position',!stale);
  await h.eval("(()=>{document.querySelector('#browser-upper').style.height='205px';document.querySelector('#panel-browser').scrollTop=0;return true})()");await flush(p);
  stage=session.provider+' native content input';await h.request('restore');await sleep(150);let doc=await loaded(p),target=doc.elements.find(e=>e.text==='Generated top');assert(target);
  await h.api('browser','action',{sessionId:session.id,pageId:p.id,action:'click',ref:target.ref,documentId:doc.documentId});assert.equal((await metrics(p)).clicked,true,'native WKWebView hit test produces a trusted inner-page click');
  const start=(await metrics(p)).scroll;await h.api('browser','action',{sessionId:session.id,pageId:p.id,action:'key',key:'PageDown'});
  await until(async()=>{const value=await metrics(p);return value.scroll>start&&value.trustedKey;},'native trusted PageDown scroll');
  await h.api('browser','action',{sessionId:session.id,pageId:p.id,action:'key',key:'PageUp'});await until(async()=>(await metrics(p)).scroll===0,'native PageUp returns to top');
  await h.api('browser','action',{sessionId:session.id,pageId:p.id,action:'scroll',x:100,y:100,deltaY:400});await until(async()=>(await metrics(p)).scroll>0,'supplementary DOM-backed scroll');
  console.log('PASS '+session.provider+' visible WKWebView trusted inner click, native PageDown/PageUp and supplementary DOM scroll; physical wheel is unverified');checks++;
  stage=session.provider+' panel transitions';await hiddenAction(()=>h.eval("openPanel('files')"));await h.eval("openPanel('browser')");await flush(p);
  await hiddenAction(()=>h.eval("document.querySelector('#panel-close').click()"));await h.eval("document.querySelector('#toggle-right').click()");await flush(p);
  await h.eval("document.querySelector('#toggle-left').click()");await sleep(100);await flush(p);assert(!outside(await geometry()));await h.eval("document.querySelector('#panel-expand').click()");await flush(p);await h.eval("document.querySelector('#toggle-left').click()");await flush(p);
  assert.equal((await h.api('browser','tabs',{sessionId:session.id})).tabs.length,1,'panel transitions preserve the owned page');
  console.log('PASS '+session.provider+' side-panel hide/show, width change, tab switch and native bounds');checks++;
 }
 stage='viewport coalescing';await h.eval("(()=>{window.__layoutSettled=0;scheduleViewport().then(()=>window.__layoutSettled++);scheduleViewport().then(()=>window.__layoutSettled++);return true})()");await sleep(250);checked('coalesced viewport scheduling settles every caller',await h.eval('window.__layoutSettled')===2);
 await settings(p);
 stage='root and nested action scrolling';
 async function navigate(suffix,kind){await h.api('browser','open',{sessionId:p.sessionId,pageId:p.id,url:url+suffix,mode:'embedded',newTab:false});await until(async()=>(await h.api('browser','read',{sessionId:p.sessionId,pageId:p.id})).title==='Generated '+kind,'generated '+kind+' document');await flush(p);}
 for(const kind of ['tall','quirks']){
  await navigate(kind,kind);const before=await metrics(p);assert.equal(before.mode,kind==='quirks'?'BackCompat':'CSS1Compat');
  await h.api('browser','action',{sessionId:p.sessionId,pageId:p.id,action:'scroll',x:0,y:0,deltaY:400});await until(async()=>(await metrics(p)).scroll>0,kind+' root action scroll');
  await h.api('browser','action',{sessionId:p.sessionId,pageId:p.id,action:'scroll',x:0,y:0,deltaY:-400});await until(async()=>(await metrics(p)).scroll===0,kind+' root action scroll up');
 }
 await navigate('nested','nested');const nestedDocument=await loaded(p),nestedBounds=nestedDocument.elements.find(e=>e.text==='Generated nested content').bounds;const nestedPoint={x:nestedBounds.x+nestedBounds.width/2,y:nestedBounds.y+nestedBounds.height/2};await h.api('browser','action',{sessionId:p.sessionId,pageId:p.id,action:'scroll',...nestedPoint,deltaY:300});await until(async()=>(await metrics(p)).nested>0,'nested action scroll');assert.equal((await metrics(p)).scroll,0,'nested scrolling does not move the root');
 await h.api('browser','action',{sessionId:p.sessionId,pageId:p.id,action:'scroll',...nestedPoint,deltaY:-300});await until(async()=>(await metrics(p)).nested===0,'nested action scroll up');
 await navigate('short','short');for(const point of [[0,0],[-10,-10],[2000,2000]]){await h.api('browser','action',{sessionId:p.sessionId,pageId:p.id,action:'scroll',x:point[0],y:point[1],deltaY:400});assert.equal((await metrics(p)).scroll,0,'non-scrollable documents and out-of-view coordinates remain safe');}
 console.log('PASS Mac action scrolling for standards root, quirks root, nested isolation, short pages and edge coordinates; this path is DOM-backed');checks++;
 stage='clipped surface';await navigate('tall','tall');const normal=await geometry();
 await h.eval("(()=>{document.querySelector('#browser-surface').style.transform='translateY(20px)';scheduleViewport();return true})()");
 await until(async()=>{const native=await bounds(p);return Math.abs(native.y-normal.surface.y-20)<=2&&Math.abs(native.height-(normal.surface.height-20))<=2;},'partial native viewport clipped to visible lower section');
 await hiddenAction(()=>h.eval("(()=>{document.querySelector('#browser-surface').style.transform='translateY(2000px)';scheduleViewport();return true})()"));
 await h.eval("(()=>{document.querySelector('#browser-surface').style.transform='';scheduleViewport();return true})()");await flush(p);console.log('PASS partial clipping and fully hidden surface do not create an offscreen native overlay');checks++;
 stage='same-tab and target-blank navigation';
 for(const session of sessions){
  p=pages.find(page=>page.sessionId===session.id);await h.select(session.id);await h.eval("openPanel('browser')");await h.eval('loadBrowser()');await flush(p);await h.request('restore');
  let document=await loaded(p),link=document.elements.find(e=>e.text==='Generated same-tab');assert(link);
  await h.api('browser','action',{sessionId:session.id,pageId:p.id,action:'click',ref:link.ref,documentId:document.documentId});await until(async()=>(await h.api('browser','read',{sessionId:session.id,pageId:p.id})).title==='Generated destination','native same-tab link');
  assert.equal((await h.api('browser','tabs',{sessionId:session.id})).tabs.length,1);
  document=await loaded(p);link=document.elements.find(e=>e.text==='Generated new-tab');assert(link);
  await h.api('browser','action',{sessionId:session.id,pageId:p.id,action:'click',ref:link.ref,documentId:document.documentId});
  const popup=await until(async()=>{const tabs=await h.api('browser','tabs',{sessionId:session.id});return tabs.tabs.length===2&&tabs.tabs.find(page=>page.id!==p.id);},'owned native target-blank page');
  await until(async()=>(await h.api('browser','read',{sessionId:session.id,pageId:popup.id})).title==='Generated destination','target-blank destination document');
  assert.equal(popup.sessionId,session.id);for(const other of sessions.filter(s=>s.id!==session.id))assert.equal((await h.api('browser','tabs',{sessionId:other.id})).tabs.length,1);
  await h.api('browser','close',{sessionId:session.id,pageId:popup.id});await h.eval('loadBrowser()');await flush(p);
  console.log('PASS '+session.provider+' native same-tab and target-blank links retain session ownership and load nonblank documents');checks++;
 }
 stage='blank and failed navigation';await h.api('browser','open',{sessionId:p.sessionId,pageId:p.id,url:url+'empty',mode:'embedded',newTab:false});
 await until(async()=>{const state=await h.api('browser','read',{sessionId:p.sessionId,pageId:p.id});return state.title==='Generated empty'&&state.text==='';},'legitimate empty document');assert.equal((await h.api('browser','poll',{sessionId:p.sessionId,pageId:p.id})).loadError,null);
 const unused=http.createServer();const deadPort=await listen(unused);await new Promise(resolve=>unused.close(resolve));await h.api('browser','open',{sessionId:p.sessionId,pageId:p.id,url:'http://127.0.0.1:'+deadPort+'/',mode:'embedded',newTab:false});
 const failure=await until(async()=>(await h.api('browser','poll',{sessionId:p.sessionId,pageId:p.id})).loadError,'explicit native navigation failure');assert.equal(failure,'Sayfa yüklenemedi. Ağ bağlantısını ve adresi kontrol et.');await assert.rejects(h.api('browser','read',{sessionId:p.sessionId,pageId:p.id}),e=>e.message===failure);
 await h.api('browser','open',{sessionId:p.sessionId,pageId:p.id,url,mode:'embedded',newTab:false});await loaded(p);assert.equal((await h.api('browser','poll',{sessionId:p.sessionId,pageId:p.id})).loadError,null);
 console.log('PASS valid empty page, explicit local connection error and successful retry are distinguished');checks++;
 if(process.env.WORKFLOW_MAC_BROWSER_PUBLIC_SMOKE==='1'){
  stage='optional clean public HTTPS';let external;
  try{external=await h.api('browser','open',{sessionId:p.sessionId,url:'https://example.com/',mode:'embedded',newTab:true});await until(async()=>(await h.api('browser','read',{sessionId:p.sessionId,pageId:external.id})).text.includes('Example Domain'),'clean public HTTPS document',15000);console.log('PASS optional clean public HTTPS in the isolated browser profile');}
  catch{console.log('UNVERIFIED optional public HTTPS; no page or network payload recorded, no environment/product blame inferred');}
  finally{if(external)await h.api('browser','close',{sessionId:p.sessionId,pageId:external.id});}
 }
 for(const session of sessions)for(const page of (await h.api('browser','tabs',{sessionId:session.id})).tabs)await h.api('browser','close',{sessionId:session.id,pageId:page.id});
 assert.equal((await h.api('browser','test_navigation_observers')).count,0);
 assert.deepEqual((await h.api('app','state')).active,[]);await h.stop();await commonSettings();console.log('ACCEPTANCE PASS '+checks+' checks; generated pages only, physical wheel/global pointer routing unverified');
}
main().catch(error=>{const line=/acceptance\.cjs:(\d+)|macos-browser-layout\.cjs:(\d+)/.exec(error.stack||'');console.error('FAIL Mac browser layout at '+stage+' ('+error.name+', line '+(line?.[1]||line?.[2]||'?')+'); raw page, URL and profile omitted');process.exitCode=1}).finally(async()=>{await h.teardown();for(const server of servers){server.closeAllConnections?.();if(server.listening)await new Promise(resolve=>server.close(resolve))}});
