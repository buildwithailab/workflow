"use strict";
// Shared quota contract in WKWebView. Accounts and network responses are generated.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),http=require("node:http"),crypto=require("node:crypto"),assert=require("node:assert/strict");
const {Native,until,sleep,page}=require("./macos-chat-permissions.cjs");
assert.equal(process.platform,"darwin");
const root=path.resolve(__dirname,".."),h=new Native("connected provider quotas"),window=page(h);
const supplemental=process.env.WORKFLOW_MAC_POINTER_MODE==="dom";
let server,stage="prepare",consoleListener;
const token=crypto.randomBytes(24).toString("hex"),usage=path.join(h.directory,"usage");
fs.writeFileSync(path.join(usage,"auth-status.json"),JSON.stringify({loggedIn:true,authMethod:"claude.ai",email:"generated@localhost",orgId:"generated",configDirectory:usage}),{mode:0o600});
fs.writeFileSync(path.join(usage,".credentials.json"),JSON.stringify({claudeAiOauth:{accessToken:token,expiresAt:Date.now()+86400000}}),{mode:0o600});
// OS HOME is needed by Security.framework; app/provider/credential paths remain generated.
h.env.HOME=os.homedir();
async function key(value){for(const type of ["keyDown","keyUp"])await h.request("input",{method:"Input.dispatchKeyEvent",args:{type,key:value}});}
async function move(x,y){
 if(!supplemental)return h.request("input",{method:"Input.dispatchMouseEvent",args:{type:"mouseMoved",x,y}});
 return h.eval(`(()=>{const hit=document.elementFromPoint(${x},${y}),next=hit?.closest('.toolbar-quota-toggle,#toolbar-quota-popover')||null,old=window.__quotaPointer||null;window.__quotaHit={tag:hit?.tagName,quota:next?.dataset.provider||null};if(old!==next){old?.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'mouse',clientX:${x},clientY:${y}}));next?.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse',clientX:${x},clientY:${y}}));window.__quotaPointer=next;}return true})()`);
}
const proto=Object.getPrototypeOf(h.page());
proto.count=function(){return h.eval(`(${this.expression}).length`);};
proto.getAttribute=function(name){return h.eval(`(${this.expression})[0]?.getAttribute(${JSON.stringify(name)})??null`);};
proto.textContent=function(){return h.eval(`(${this.expression})[0]?.textContent??null`);};
proto.evaluate=async function(fn,arg){await until(()=>h.eval(`(${this.expression}).length===1`),"unique native quota node");return h.eval(`(${fn.toString()})((${this.expression})[0],${JSON.stringify(arg)??"undefined"})`);};
proto.point=function(){return h.eval(`(()=>{const e=(${this.expression})[0],r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);if(hit!==e&&!e.contains(hit))throw Error('quota control must be directly visible without scrolling');return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);};
proto.hover=async function(){await this.ready();const p=await this.point();return move(p.x,p.y);};
proto.press=async function(value){await this.focus();return key(value);};
proto.click=async function(){
 await this.ready();const p=await this.point();
 // Supplementary action tests still use native input for UA popover light-dismiss.
 if(supplemental&&this.label!=="#project-title")return h.eval(`(()=>{const e=(${this.expression})[0];e.focus();e.click();return true})()`);
 await move(p.x,p.y);for(const type of ["mousePressed","mouseReleased"])await h.request("input",{method:"Input.dispatchMouseEvent",args:{type,x:p.x,y:p.y,button:"left",clickCount:1}});
};
window.mouse={move};window.keyboard={press:key};window.waitForTimeout=sleep;
window.reload=async()=>{await h.eval("(()=>{window.__quotaReloadPending=true;setTimeout(()=>location.reload(),10);return true})()");await until(()=>h.eval("!window.__quotaReloadPending&&!!window.workflow&&uiLanguage==='tr'"),"localized native quota page");await h.eval("(()=>{document.querySelector('#dialog-close')?.click();return true})()");await h.request("restore");};
window.on=async(event,listener)=>{
 assert.equal(event,"console");consoleListener=listener;
 await h.eval("(()=>{window.__quotaErrors=0;addEventListener('error',()=>__quotaErrors++);addEventListener('unhandledrejection',()=>__quotaErrors++);const previous=console.error.bind(console);console.error=(...args)=>{__quotaErrors++;previous(...args)};return true})()");
};
window.off=async(event,listener)=>{
 assert.equal(event,"console");assert.equal(listener,consoleListener);const count=await h.eval("window.__quotaErrors");for(let i=0;i<count;i++)listener({type:()=>"error",text:()=>"Generated native renderer error"});
};
async function main(){
 server=http.createServer((request,response)=>{assert.equal(request.headers.authorization,"Bearer "+token);response.setHeader("Content-Type","application/json");response.end(JSON.stringify({five_hour:{utilization:15},seven_day:{utilization:60}}));});
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));h.env.WORKFLOW_TEST_USAGE_URL="http://127.0.0.1:"+server.address().port+"/usage";
 const source=fs.readFileSync(path.join(__dirname,"integration.cjs"),"utf8"),start=source.indexOf("async function testSidebarQuotas() {"),end=source.indexOf("async function testAdditionalProviderChats()",start);
 assert(start>=0&&end>start,"current shared quota contract required");let contract=source.slice(start,end);
 // Playwright console hooks are synchronous; native hooks require awaited installation/readback.
 for(const [from,to]of [["page.on(\"console\",catchQuotaError);","await page.on(\"console\",catchQuotaError);"],["page.off(\"console\",catchQuotaError);","await page.off(\"console\",catchQuotaError);"]]){assert(contract.includes(from));contract=contract.replace(from,to);}
 // macOS mouse activation does not focus buttons. Test keyboard-focus retention with real Enter.
 const refresh='await page.locator("#toolbar-quota-refresh").click();';assert(contract.includes(refresh));contract=contract.replace(refresh,'await page.locator("#toolbar-quota-refresh").focus();await page.keyboard.press("Enter");');
 const capture='await page.screenshot({path:path.join(root,"target/toolbar-quota/Toolbar-"+appearance+".png")});';assert(contract.includes(capture));contract=contract.replace(capture,"// Image export is separate; viewport geometry assertions remain unchanged.");
 console.log(supplemental?"INFO supplementary DOM pointer events; physical pointer behavior is unverified. Keyboard uses native WKWebView events.":"INFO pointer and keyboard use the native WKWebView bridge; physical hardware routing is separate.");
 stage="shared three-provider quota contract";
 const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
 await new AsyncFunction("fs","path","assert","root","temporary","start","stop","api","until","page",contract+"\nawait testSidebarQuotas();")(fs,path,assert,root,h.directory,async()=>{await h.start();await h.request("restore");},()=>h.stop(),(...args)=>h.api(...args),until,window);
 console.log("PASS Mac current three-provider quota contract; image export and physical hardware routing not counted");
}
main().catch(async error=>{console.error("FAIL Mac quota acceptance at "+stage+" ("+error.name+"): "+String(error.message).replace(/\/(?:Users|private|var|tmp)\/\S+/g,"<fixture>").slice(0,200));try{console.error(JSON.stringify(await h.eval("({quotaVisible:!document.querySelector('#toolbar-quota').hidden,open:document.querySelector('#toolbar-quota-popover').matches(':popover-open'),dialog:document.querySelector('#dialog').open,selected:toolbarQuotaSelection()?.provider.id,changing:toolbarQuotaChanging,pointer:window.__quotaHit,errors:window.__quotaErrors,width:innerWidth,height:innerHeight,anchors:[...document.querySelectorAll('.toolbar-quota-toggle')].map(n=>{const r=n.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {provider:n.dataset.provider,x:r.x,y:r.y,width:r.width,height:r.height,hitTag:hit?.tagName,hitClass:hit?.className,targetable:hit===n||n.contains(hit)};})})")));}catch{}process.exitCode=1;}).finally(async()=>{await h.teardown();if(server)await new Promise(resolve=>server.close(resolve));});
