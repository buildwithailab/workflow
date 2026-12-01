"use strict";
// Native WKWebView inputs, generated accounts and local measured quota responses.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),http=require("node:http");
const crypto=require("node:crypto"),assert=require("node:assert/strict");
const {Native,until,sleep,page}=require("./macos-chat-permissions.cjs");
assert.equal(process.platform,"darwin");
const h=new Native("toolbar quota"),providers=["codex","claude","copilot"];
// Explicit supplementary mode when the native test bridge cannot deliver pointer input.
// This does not validate physical OS pointer input or change OS permissions.
const supplementalPointer=process.env.WORKFLOW_MAC_POINTER_MODE==="dom";
const names={codex:"Codex",claude:"Claude Code",copilot:"GitHub Copilot"};
const ui={root:"#toolbar-quota",anchor:"#toolbar-quota-toggle",panel:"#toolbar-quota-popover",refresh:"#toolbar-quota-refresh"};
const primaryToken=crypto.randomBytes(24).toString("hex"),managedToken=crypto.randomBytes(24).toString("hex");
const held=[],sessions=new Map();let stage="prepare",waitLabel=null,failedQuota=false,holdQuota=false,server,quotaCalls=0;
const field=p=>p==="codex"?"CODEX_HOME":p==="claude"?"CLAUDE_CONFIG_DIR":"COPILOT_HOME";
function credentials(directory,login,token){
 fs.mkdirSync(directory,{recursive:true,mode:0o700});
 fs.writeFileSync(path.join(directory,"auth-status.json"),JSON.stringify({login,email:login+"@localhost",loggedIn:true,authMethod:"claude.ai",orgId:login}),{mode:0o600});
 if(token)fs.writeFileSync(path.join(directory,".credentials.json"),JSON.stringify({claudeAiOauth:{accessToken:token,expiresAt:Date.now()+86400000}}),{mode:0o600});
}
async function monitor(){
 await h.run(`if(!window.__toolbarMonitored){window.__toolbarMonitored=true;window.__toolbarErrors=0;window.addEventListener('error',()=>window.__toolbarErrors++);window.addEventListener('unhandledrejection',()=>window.__toolbarErrors++);const original=console.error.bind(console);console.error=(...args)=>{window.__toolbarErrors++;original(...args)}}`);
}
const noErrors=async()=>assert.equal(await h.eval("window.__toolbarErrors"),0,"native toolbar has no console, page or unhandled promise errors");
const isOpen=()=>h.eval("document.querySelector('#toolbar-quota-popover').matches(':popover-open')");
async function openState(expected,label){waitLabel=label;await until(async()=>await isOpen()===expected,label,8000);waitLabel=null;}
async function key(value){for(const type of ["keyDown","keyUp"])await h.request("input",{method:"Input.dispatchKeyEvent",args:{type,key:value}});}
async function move(x,y){
 if(!supplementalPointer)return h.request("input",{method:"Input.dispatchMouseEvent",args:{type:"mouseMoved",x,y}});
 return h.run(`const next=document.elementFromPoint(${JSON.stringify(x)},${JSON.stringify(y)})?.closest('#toolbar-quota-toggle,#toolbar-quota-popover')||null;const previous=window.__toolbarPointerElement||null;if(previous!==next){previous?.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'mouse',clientX:${JSON.stringify(x)},clientY:${JSON.stringify(y)}}));next?.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse',clientX:${JSON.stringify(x)},clientY:${JSON.stringify(y)}}));window.__toolbarPointerElement=next}`);
}
async function point(selector){return h.eval(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);}
async function hover(selector){const p=await point(selector);await move(p.x,p.y);}
async function click(selector){
 await h.request("restore");const p=await point(selector);await move(p.x,p.y);
 if(supplementalPointer)return h.run(`const target=document.querySelector(${JSON.stringify(selector)});target.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerType:'mouse',clientX:${JSON.stringify(p.x)},clientY:${JSON.stringify(p.y)}}));target.focus?.();target.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerType:'mouse',clientX:${JSON.stringify(p.x)},clientY:${JSON.stringify(p.y)}}));target.click()`);
 for(const type of ["mousePressed","mouseReleased"])await h.request("input",{method:"Input.dispatchMouseEvent",args:{type,x:p.x,y:p.y,button:"left",clickCount:1}});
}
async function pinned(){
 await key("Escape");await move(10,10);await click(ui.anchor);await openState(true,(supplementalPointer?"supplementary DOM":"native WK")+" click opens quota");
 await move(10,10);await sleep(250);assert(await isOpen(),"first click pins quota after pointer leaves");
}
async function ready(provider,account="default",remaining){
 const measured=remaining===undefined?"":`&&panel.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')===${JSON.stringify(String(remaining))}`;
 await until(()=>h.eval(`(()=>{const root=document.querySelector('#toolbar-quota'),panel=document.querySelector('#toolbar-quota-popover');return !root.hidden&&!!root.getClientRects().length&&panel.dataset.usageProvider===${JSON.stringify(provider)}&&panel.dataset.accountId===${JSON.stringify(account)}&&panel.getAttribute('aria-busy')==='false'${measured}})()`),provider+" exact toolbar account and measured quota");
 if(remaining!==undefined)await summary(remaining);
}
async function summary(expected,windowLabel=null,windowCount=null){
 const state=await h.eval("(()=>{const meter=document.querySelector('#toolbar-quota-meter'),fill=meter.firstElementChild,anchor=document.querySelector('#toolbar-quota-toggle'),panel=document.querySelector('#toolbar-quota-popover');return {text:document.querySelector('#toolbar-quota-summary').textContent,hidden:meter.hidden,width:meter.getBoundingClientRect().width,height:meter.getBoundingClientRect().height,fill:fill.getBoundingClientRect().width,inlineWidth:fill.style.width,label:anchor.getAttribute('aria-label'),title:anchor.title,account:document.querySelector('#toolbar-quota-account').textContent,provider:panel.dataset.usageProvider,windows:panel.querySelectorAll('.toolbar-quota-window').length,firstWindow:panel.querySelector('.toolbar-quota-window > span')?.textContent,locale:uiLocale,visibleText:anchor.textContent.trim()}})()");
 const text=typeof expected==="number"?new Intl.NumberFormat(state.locale,{style:"percent",maximumFractionDigits:1}).format(expected/100):expected;
 assert.equal(state.text,text);assert(!/Kotalar|Quotas/i.test(state.visibleText));
 if(typeof expected==="number"){
  assert.equal(state.hidden,false);assert(state.width>0&&state.height>0&&state.height<=4);assert.equal(state.inlineWidth,expected+"%");assert(Math.abs(state.fill/state.width*100-expected)<2);
  assert(state.label.includes(windowLabel||state.firstWindow));
 }else assert(state.hidden&&state.width===0,"unknown or unlimited usage has no visible progress bar");
 assert(state.label.includes(names[state.provider])&&state.label.includes(state.account)&&state.label.includes(text));assert.equal(state.title,state.label);
 if(windowCount!==null)assert.equal(state.windows,windowCount,"other quota windows remain available in the popup");
}
async function hidden(label){
 await until(()=>h.eval("document.querySelector('#toolbar-quota').hidden&&!document.querySelector('#toolbar-quota-popover').matches(':popover-open')"),label);
}
async function language(value){
 await noErrors();await h.run(`localStorage.setItem('workflow-language',${JSON.stringify(value)});setTimeout(()=>location.reload(),30)`);
 await until(()=>h.eval(`!!window.workflow&&uiLanguage===${JSON.stringify(value)}`),"native toolbar language");
 await h.run("document.querySelector('#dialog-close')?.click()");await monitor();
}
async function main(){
 // Security.framework receives OS HOME; all app, CLI and account paths are private fixtures.
 h.env.HOME=os.homedir();credentials(path.join(h.directory,"usage"),crypto.randomUUID(),primaryToken);
 server=http.createServer((request,response)=>{
  quotaCalls++;if(failedQuota){response.writeHead(503);response.end();return;}
  const token=request.headers.authorization;assert(token==="Bearer "+primaryToken||token==="Bearer "+managedToken);
  const managed=token==="Bearer "+managedToken;
  const finish=()=>{response.setHeader("Content-Type","application/json");response.end(JSON.stringify({five_hour:{utilization:managed?30:15},seven_day:{utilization:60}}));};
  if(holdQuota)held.push(finish);else finish();
 });
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));h.env.WORKFLOW_TEST_USAGE_URL="http://127.0.0.1:"+server.address().port+"/usage";
 await h.start();await monitor();const window=page(h);
 console.log(supplementalPointer?"INFO DOM pointer/click events are supplementary; physical hover/click acceptance is unverified. Keyboard events use the native WKWebView bridge.":"INFO pointer input uses the native WKWebView test bridge; trusted event delivery is required.");
 stage="initial icon placement";await hidden("no selected session has no quota icon");
 assert(await h.eval("document.querySelector('#sidebar-quotas')===null"));
 assert(await h.eval("!!document.querySelector('.main-header #toolbar-quota-toggle svg')&&!!document.querySelector('#toolbar-quota-summary')&&!/Kotalar|Quotas/i.test(document.querySelector('#toolbar-quota-toggle').textContent)"));
 const directory=path.join(h.directory,"project");fs.mkdirSync(directory);const project=await h.api("app","add_project",{directory});
 for(const provider of providers)sessions.set(provider,await h.api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false}));
 for(const [provider,left]of [["codex",75],["claude",85],["copilot",40]]){
  stage=provider+" pointer interactions and native keyboard";await h.select(sessions.get(provider).id);await ready(provider,"default",left);await h.request("restore");await move(10,10);
  await h.run("window.__toolbarHoverTrusted=null;document.querySelector('#toolbar-quota-toggle').addEventListener('pointerenter',event=>window.__toolbarHoverTrusted=event.isTrusted,{once:true})");
  await hover(ui.anchor);await openState(true,"pointer hover opens quota");assert.equal(await h.eval("window.__toolbarHoverTrusted"),!supplementalPointer);
  assert.equal(await h.eval("document.querySelector('#toolbar-quota-provider').textContent"),names[provider]);
  if(provider==="copilot")assert(await h.eval("document.querySelector('#toolbar-quota-windows').textContent.includes(tr('Sınırsız'))"));
  await move(10,10);await openState(false,"leaving hover closes quota");
  await window.locator("#show-providers").focus();await window.locator(ui.anchor).focus();await openState(true,"keyboard focus opens quota");
  await key("Enter");await move(10,10);await sleep(250);assert(await isOpen());
  await key("Enter");await openState(false,"second native Enter closes pinned quota");
  await pinned();await click(ui.anchor);await openState(false,(supplementalPointer?"second supplementary DOM":"second native WK")+" click closes quota");
  await pinned();await click("#project-title");
  if(supplementalPointer){await sleep(250);if(await isOpen()){console.log("SKIP "+provider+" physical outside-click dismissal is unverified; DOM click did not light-dismiss the native popover");await key("Escape");}await openState(false,"outside-click supplementary path or native Escape reset");}
  else await openState(false,"native outside click dismisses quota");
  await pinned();await key("Escape");await openState(false,"native Escape closes quota");
  await pinned();await window.locator("#show-providers").click();await hidden("full provider panel hides trigger and popup");
  await window.locator("#show-providers").click();await ready(provider,"default",left);assert.equal(await isOpen(),false);
  await until(()=>h.eval("usageInFlight.size===0"),"full panel refresh settles");
  stage=provider+" native refresh focus";const pause=path.join(h.data,"quota-auth-pause-fixture"),before=quotaCalls;
  if(provider==="claude")holdQuota=true;else fs.writeFileSync(pause,"");
  try{
   await pinned();await window.locator(ui.refresh).focus();await key("Enter");
   await until(()=>h.eval("document.querySelector('#toolbar-quota-popover').getAttribute('aria-busy')==='true'"),"toolbar quota pending");
   await key("Enter");await key("Enter");await sleep(80);
   assert(await h.eval(`document.activeElement===document.querySelector('#toolbar-quota-refresh')&&document.activeElement.getAttribute('aria-disabled')==='true'&&usageInFlight.has(usageKey(${JSON.stringify(provider)},'default'))`));
   if(provider==="claude"){await until(()=>held.length===1,"one held quota response");assert.equal(quotaCalls,before+1);}
  }finally{fs.rmSync(pause,{force:true});holdQuota=false;while(held.length)held.shift()();}
  await ready(provider,"default",left);assert.equal(await h.eval("document.activeElement?.id"),"toolbar-quota-refresh");
  await key("Escape");await openState(false,"Escape after refresh focus remains closed");await noErrors();
 }
 console.log("PASS Mac selected-provider toolbar: all three measured sources, "+(supplementalPointer?"supplementary DOM pointer/click":"trusted WK pointer")+", native keyboard/focus/Enter/Escape, panel hiding, refresh focus and pending coalescing; physical outside-click acceptance reported separately");
 stage="unavailable and stale responses";await h.select(sessions.get("claude").id);await ready("claude","default",85);await pinned();
 failedQuota=true;await click(ui.refresh);await until(()=>h.eval("providerAccount('claude').usage.state==='unavailable'&&!usageInFlight.has(usageKey('claude','default'))"),"native HTTP failure displayed");
 assert(await h.eval("document.querySelector('#toolbar-quota-popover [role=progressbar]')===null&&document.querySelector('.toolbar-quota-missing').textContent==='—'"));
 await summary("—");
 failedQuota=false;await click(ui.refresh);await ready("claude","default",85);
 for(const provider of providers){
  await h.select(sessions.get(provider).id);await ready(provider);const saved=await h.eval(`providerAccount(${JSON.stringify(provider)}).usage`);
  for(const state of ["unavailable","signed-out"]){
   // Render-only transport/auth states are separate from the real local HTTP failure above.
   await h.run(`providerAccount(${JSON.stringify(provider)}).usage={state:${JSON.stringify(state)},windows:[]};renderProviderCards()`);
   await ready(provider);await pinned();assert(await h.eval("document.querySelector('#toolbar-quota-popover [role=progressbar]')===null&&document.querySelector('.toolbar-quota-missing').textContent==='—'"));await summary("—");
  }
  await h.run(`providerAccount(${JSON.stringify(provider)}).usage=${JSON.stringify(saved)};renderProviderCards()`);
 }
 await h.select(sessions.get("claude").id);await ready("claude","default",85);await pinned();holdQuota=true;
 try{
  await click(ui.refresh);await until(()=>held.length===1,"old selected provider request held");
  await h.select(sessions.get("codex").id);await ready("codex","default",75);assert.equal(await isOpen(),false);await pinned();
 }finally{holdQuota=false;while(held.length)held.shift()();}
 await until(()=>h.eval("!usageInFlight.has(usageKey('claude','default'))"),"old provider response settles");await ready("codex","default",75);assert(await isOpen());
 await key("Escape");await noErrors();
 console.log("PASS native local HTTP failure/recovery, all-provider render-only unknown/signed-out dash and delayed previous-provider response isolation");
 stage="exact managed account";
 for(const [provider,left]of [["codex",60],["claude",70],["copilot",70]]){
  const account=await h.api("app","provider_account_add",{provider,name:"Generated "+provider});
  credentials(path.join(h.data,"accounts",field(provider),account.id),account.id,provider==="claude"?managedToken:null);
  assert.equal(await h.api("app","provider_account_verify",{provider,accountId:account.id}),true);
  const managed=await h.api("app","create_session",{projectId:project.id,provider,accountId:account.id,workspaceMode:"direct",tools:false});
  await h.eval("scanProviders()");await h.select(managed.id);await ready(provider,account.id,left);await pinned();
  await h.select(sessions.get(provider).id);await ready(provider,"default",provider==="codex"?75:provider==="claude"?85:40);assert.equal(await isOpen(),false);
  await h.select(managed.id);await ready(provider,account.id,left);
  await h.run(`session(${JSON.stringify(managed.id)}).login=true;renderToolbarQuota()`);await hidden("a login terminal session has no quota icon");
  await h.run(`delete session(${JSON.stringify(managed.id)}).login;renderToolbarQuota()`);await ready(provider,account.id,left);
  await h.api("app","provider_account_remove",{provider,accountId:account.id});await h.eval("scanProviders()");await hidden("removed focused account cannot fall back to another account");
  assert.equal((await h.api("app","state")).sessions.find(s=>s.id===managed.id).accountId,account.id);
  await h.api("app","provider_account_restore",{provider,accountId:account.id});await h.eval("scanProviders()");await ready(provider,account.id,left);
  await h.select(sessions.get(provider).id);await ready(provider,"default",provider==="codex"?75:provider==="claude"?85:40);
 }
 stage="primary percentage summary";
 for(const provider of providers){
  await h.select(sessions.get(provider).id);await ready(provider);const saved=await h.eval(`providerAccount(${JSON.stringify(provider)}).usage`);
  const cases=[
   [{state:"ready",windows:[{label:"Generated primary",remainingPercent:80},{label:"Generated secondary",remainingPercent:10}]},80,"Generated primary"],
   [{state:"ready",windows:[{label:"Generated unknown"},{label:"Generated measured",remainingPercent:65},{label:"Generated later",remainingPercent:90}]},65,"Generated measured"],
   [{state:"ready",windows:[{label:"Generated unlimited",unlimited:true},{label:"Generated finite",remainingPercent:25}]},25,"Generated finite"],
   [{state:"ready",windows:[{label:"Generated zero",remainingPercent:0}]},0,"Generated zero"],
   [{state:"ready",windows:[{label:"Generated full",remainingPercent:100}]},100,"Generated full"],
   [{state:"ready",windows:[{label:"Generated unlimited one",unlimited:true},{label:"Generated unlimited two",unlimited:true}]},"∞",null],
   [{state:"unavailable",windows:[]},"—",null],
  ];
  for(const [value,expected,label]of cases){await h.run(`providerAccount(${JSON.stringify(provider)}).usage=${JSON.stringify(value)};renderProviderCards()`);await summary(expected,label,value.windows.length);}
  await h.run(`providerAccount(${JSON.stringify(provider)}).usage=${JSON.stringify(saved)};renderProviderCards()`);
 }
 console.log("PASS Mac toolbar percentage/bar for three measured sources; render-only primary order, later finite, zero/full, unknown/unlimited, all popup windows and account/window accessibility labels");
 const emptyDirectory=path.join(h.directory,"empty-project");fs.mkdirSync(emptyDirectory);const empty=await h.api("app","add_project",{directory:emptyDirectory});
 await h.eval(`(async()=>{await window.workflow.refresh();window.workflow.selectProject(${JSON.stringify(empty.id)});return true})()`);await hidden("empty project clears focused quota target");
 assert.deepEqual((await h.api("app","state")).active,[]);
 console.log("PASS native exact account/session switch, login-terminal hiding, removed-account refusal/restore, no-selection hiding and no development-session starts");
 stage="localized toolbar appearance";
 for(const lang of ["tr","en"]){
  await language(lang);
  for(const appearance of ["light","dark"]){
   await h.run(`window.workflowTheme.setPreference(${JSON.stringify(appearance)})`);assert.equal(await h.eval("document.documentElement.dataset.theme"),appearance);
   for(const provider of providers){
    stage=lang+" "+appearance+" "+provider+" toolbar";await h.select(sessions.get(provider).id);await ready(provider,"default",provider==="codex"?75:provider==="claude"?85:40);await hover(ui.anchor);await openState(true,"localized toolbar hover");
    const geometry=await h.eval("(()=>{const a=document.querySelector('#toolbar-quota-toggle').getBoundingClientRect(),h=document.querySelector('.main-header').getBoundingClientRect(),p=document.querySelector('#toolbar-quota-popover').getBoundingClientRect();return {insideHeader:a.left>=h.left&&a.right<=h.right&&a.top>=h.top&&a.bottom<=h.bottom,insideViewport:p.left>=0&&p.top>=0&&p.right<=innerWidth+.5&&p.bottom<=innerHeight+.5,icons:Array.from(document.querySelectorAll('#toolbar-quota svg')).map(n=>{const s=getComputedStyle(n);return {width:s.width,height:s.height,fill:s.fill,stroke:s.stroke,strokeWidth:s.strokeWidth}})}})()");
    assert(geometry.insideHeader&&geometry.insideViewport);assert.equal(geometry.icons.length,2);
    for(const icon of geometry.icons){assert.equal(icon.width,"18px");assert.equal(icon.height,"18px");assert.equal(icon.fill,"none");assert.notEqual(icon.stroke,"none");assert.equal(icon.strokeWidth,"1.6px");}
    await move(10,10);await openState(false,"localized hover closes");await noErrors();
   }
  }
  const statuses=await h.api("atlassian","status");assert(["jira","confluence","bitbucket"].every(kind=>statuses[kind].configured===false&&!statuses[kind].unavailable));await h.eval("refreshSidebarTools()");
  for(const kind of ["jira","confluence","bitbucket"]){
   const selector=`#sidebar-tools [data-service="${kind}"]`;
   assert(await h.eval(`(()=>{const n=document.querySelector(${JSON.stringify(selector)}),image=n?.querySelector('img');return n?.dataset.state==='disconnected'&&image?.complete&&image.naturalWidth===48&&image.src.startsWith('data:image/svg+xml,')})()`));
   await window.locator(selector).click();await until(()=>h.eval(`document.querySelectorAll('.atlassian-connection').length===1&&!!document.querySelector('.atlassian-connection[data-kind="${kind}"]')`),"localized single-service settings");
   assert.equal(await h.eval("document.querySelector('.atlassian-connection input[type=password]').value"),"");await window.locator("#dialog-footer button").click();
  }
 }
 await noErrors();assert.deepEqual((await h.api("app","state")).active,[]);
 const inputs=path.join(h.data,"test-input");assert(!fs.existsSync(inputs)||fs.readdirSync(inputs).length===0);
 await h.stop();console.log("PASS native Turkish/English, light/dark SVG outline and popup geometry, unchanged service shortcuts, zero UI errors and normal Quit; controlled accounts only");
}
main().catch(async error=>{
 const line=/macos-sidebar\.cjs:(\d+)/.exec(error.stack||"")?.[1];console.error("FAIL native Mac toolbar at "+stage+(waitLabel?" / "+waitLabel:"")+(line?" line "+line:"")+" ("+error.name+"); raw account, credential, path and runtime output omitted");
 try{console.error(JSON.stringify(await h.eval("({language:typeof uiLanguage==='string'?uiLanguage:null,panelExpanded:!document.querySelector('#providers-section').hidden,visible:!document.querySelector('#toolbar-quota').hidden,open:document.querySelector('#toolbar-quota-popover').matches(':popover-open'),provider:document.querySelector('#toolbar-quota-popover').dataset.usageProvider,primary:document.querySelector('#toolbar-quota-popover').dataset.accountId==='default',errors:window.__toolbarErrors,hoverTrusted:window.__toolbarHoverTrusted,hover:document.querySelector('#toolbar-quota-toggle').matches(':hover'),pinned:toolbarQuotaPinned,active:document.activeElement?.id})")));}catch{}process.exitCode=1;
}).finally(async()=>{holdQuota=false;while(held.length)held.shift()();await h.teardown();if(server){server.closeAllConnections?.();if(server.listening)await new Promise(resolve=>server.close(resolve));}});
