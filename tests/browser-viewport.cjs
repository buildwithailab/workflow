const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const source=fs.readFileSync(path.join(__dirname,"../ui/app.js"),"utf8");
const viewport=source.slice(source.indexOf("function browserViewportBounds()"),source.indexOf("async function initialize()"));
const rect=(left,top,right,bottom)=>({left,top,right,bottom});
function fixture(api){
  const calls=[],frames={surface:rect(900,300,1500,900),panel:rect(900,100,1500,900),lower:rect(900,300,1500,900)};
  const context=vm.createContext({innerWidth:1500,innerHeight:900,viewportTimer:undefined,setTimeout,clearTimeout,
    focusId:"first",panel:"browser",browserPage:{id:"page",mode:"embedded"},jsonVisible:false,
    document:{body:{classList:{contains:()=>false}}},paintJson(){},hideBrowser:async()=>{calls.push({action:"hide"});},
    api:async(_domain,action,args)=>{calls.push({action,args});if(api)await api(args);},
    $:selector=>selector==="dialog[open]"?context.modalOpen:({getBoundingClientRect:()=>frames[selector==="#browser-surface"?"surface":selector==="#panel-browser"?"panel":"lower"]})});
  vm.runInContext(viewport,context);return {context,frames,calls};
}
test("native browser bounds stay inside the surface, panel, lower section and window",()=>{
  const {context,frames}=fixture();context.innerHeight=700;
  assert.equal(JSON.stringify(vm.runInContext("browserViewportBounds()",context)),JSON.stringify({x:900,y:300,width:600,height:400}));
  frames.lower=rect(930,320,1480,650);
  assert.equal(JSON.stringify(vm.runInContext("browserViewportBounds()",context)),JSON.stringify({x:930,y:320,width:550,height:330}));
  frames.surface=rect(900,800,1500,900);assert.equal(vm.runInContext("browserViewportBounds()",context),null);
});
test("coalesced resize requests settle every caller and hide an entirely clipped browser",async()=>{
  const {context,calls,frames}=fixture();
  const first=vm.runInContext("scheduleViewport()",context),second=vm.runInContext("scheduleViewport()",context);
  assert.equal(first,second);await Promise.all([first,second]);assert.equal(calls.length,1);assert.equal(calls[0].action,"viewport");
  frames.surface=rect(900,1000,1500,1100);await vm.runInContext("scheduleViewport()",context);
  assert.equal(calls.length,2);assert.equal(calls[1].action,"hide");
});
test("a new geometry batch is independent of an in-flight native update",async()=>{
  const pending=[],{context,calls}=fixture(()=>new Promise(resolve=>pending.push(resolve)));
  const first=vm.runInContext("scheduleViewport()",context);await new Promise(resolve=>setTimeout(resolve,70));
  context.focusId="second";context.browserPage={id:"next",mode:"embedded"};
  const next=vm.runInContext("scheduleViewport()",context);assert.notEqual(first,next);await new Promise(resolve=>setTimeout(resolve,70));
  assert.equal(calls.length,2);assert.equal(calls[1].args.sessionId,"second");assert.equal(calls[1].args.pageId,"next");
  pending[1]();await next;pending[0]();await first;
});
test("opening a dialog during a queued resize hides the child and settles callers",async()=>{
  const {context,calls}=fixture();const first=vm.runInContext("scheduleViewport()",context);context.modalOpen={};
  const second=vm.runInContext("scheduleViewport()",context);await Promise.all([first,second]);assert.deepEqual(calls,[{action:"hide"}]);
  context.modalOpen=null;await vm.runInContext("scheduleViewport()",context);assert.equal(calls[1].action,"viewport");
});
