"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const source=fs.readFileSync(path.join(__dirname,"../src/platform/macos/webview.rs"),"utf8");
const script=/const SCOPED_OPENER_SCRIPT: &str = r#"([\s\S]*?)"#;/.exec(source)?.[1];assert(script);
function fixture(label){
 const handlers=[],calls=[];
 const runtime={metadata:{currentWebview:{label}},invoke:(...args)=>{calls.push(args);return Promise.resolve();}};
 vm.runInNewContext(script,{window:{__TAURI_INTERNALS__:runtime,addEventListener:(name,fn)=>{assert.equal(name,"click");handlers.push(fn);}},URL});
 function click(href,overrides={}){
  let prevented=false;const anchor={nodeType:1,tagName:"A",target:"_blank",href};
  const event={button:0,defaultPrevented:false,metaKey:false,altKey:false,ctrlKey:false,shiftKey:false,composedPath:()=>[anchor],preventDefault(){prevented=true;},...overrides};
  for(const fn of handlers)fn(event);return prevented;
 }
 return {handlers,calls,click,runtime};
}
test("Mac app and Teams windows preserve explicit opener link behavior",()=>{
 for(const label of ["main","teams-generated","notification-generated"]){
  const f=fixture(label);assert.equal(f.handlers.length,1);
  for(const address of ["https://example.invalid/","http://localhost/","mailto:generated@localhost","tel:+10000000000"]){
   assert.equal(f.click(address),true);assert.equal(f.calls.at(-1)[0],"plugin:opener|open_url");assert.equal(f.calls.at(-1)[1].url,address);
  }
 }
});
test("Mac external browser pages never install the app opener interceptor",()=>{
 for(const label of ["page-generated","page-another",undefined]){
  const f=fixture(label);assert.equal(f.handlers.length,0);assert.equal(f.click("https://example.invalid/"),false);assert.equal(f.calls.length,0);
  f.runtime.metadata.currentWebview.label="main";assert.equal(f.click("https://example.invalid/"),false,"later page changes cannot enable the skipped hook");
 }
});
test("Mac scoped opener preserves cancellation, modifiers and scheme guards",()=>{
 for(const overrides of [{defaultPrevented:true},{button:1},{metaKey:true},{altKey:true}]){
  const f=fixture("main");assert.equal(f.click("https://example.invalid/",overrides),false);assert.equal(f.calls.length,0);
 }
 for(const address of ["javascript:void(0)","data:text/plain,generated","file:///generated-not-opened","not an address"]){
  const f=fixture("main");assert.equal(f.click(address),false);assert.equal(f.calls.length,0);
 }
});
