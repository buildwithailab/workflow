"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),vm=require("node:vm"),fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
test("frontend reporter omits messages and rejection values, bounds floods and absorbs reporter failures",async()=>{
  const calls=[],listeners={},value=crypto.randomUUID();
  const context={Date,Error,TypeError,Promise,DOMException,window:{__TAURI__:{core:{invoke:(_command,args)=>{calls.push(args);return Promise.reject(new Error("reporter unavailable"));}}},addEventListener:(name,fn)=>listeners[name]=fn}};
  vm.createContext(context);vm.runInContext(fs.readFileSync(path.join(__dirname,"../ui/diagnostics.js"),"utf8"),context);
  listeners.error({error:new TypeError(value),filename:"app.js",lineno:5,colno:8,message:value});
  listeners.unhandledrejection({reason:value});
  for(let n=0;n<100;n++)context.window.reportDiagnosticError(new Error(value));
  await new Promise(r=>setImmediate(r));assert.equal(calls.length,20);assert(!JSON.stringify(calls).includes(value));assert.equal(calls[0].args.line,5);
});
test("settings polls a started preference change and renders its authoritative result",async()=>{
  const timers=[],changes=[],nodes=new Map();let leave,statusCalls=0;
  class Element {
    constructor(){this.isConnected=true;this.children=[];}
    set id(id){nodes.set(id,this);}
    append(...items){this.children.push(...items);}
    replaceChildren(...items){this.children=items;}
    querySelector(selector){return nodes.get(selector.slice(1));}
  }
  const state={enabled:true,ready:true,available:true,configuring:false,files:0,bytes:0,directory:"generated"};
  const context={
    window:{addEventListener(){}},el:()=>new Element(),button:()=>new Element(),field:()=>new Element(),
    document:{createElement:()=>new Element(),createTextNode:()=>new Element()},
    tr:s=>s,modal(){},$:()=>new Element(),onDialogLeave(fn){leave=fn;},busy:(_,fn)=>fn,formatStorageSize:()=>"",
    setTimeout:fn=>timers.push(fn),uiError:()=>"generated error",
    api:async(_domain,action,args)=>{
      if(action==="enabled"){changes.push(args.enabled);return {...state,configuring:true};}
      assert.equal(action,"status");statusCalls++;return {...state};
    },
  };
  vm.createContext(context);vm.runInContext(fs.readFileSync(path.join(__dirname,"../ui/diagnostics.js"),"utf8"),context);
  await context.openDiagnosticsSettings();
  const first=nodes.get("diagnostics-enabled");first.checked=false;await first.onchange();
  assert.equal(nodes.get("diagnostics-enabled").disabled,true);assert.deepEqual(changes,[false]);assert.equal(timers.length,1);
  assert.equal(nodes.get("diagnostics-warning").textContent,"İşlem sürüyor…");
  state.enabled=false;await timers.shift()();
  assert.equal(nodes.get("diagnostics-enabled").checked,false);assert.equal(nodes.get("diagnostics-enabled").disabled,false);
  assert.equal(statusCalls,2);assert.equal(timers.length,0);
  const last=nodes.get("diagnostics-enabled");last.checked=true;await last.onchange();
  leave();await timers.shift()();assert.equal(statusCalls,2,"closed modal does not keep polling");
});
