const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const assert=require('node:assert/strict'),{test}=require('node:test');
const source=fs.readFileSync(path.join(__dirname,'../ui/app.js'),'utf8');
const code=source.slice(source.indexOf('function bindTerminalActivity('),source.indexOf('function observeTerminal('));
const frameCode=source.slice(source.indexOf('async function applyTerminalFrame('),source.indexOf('function queueTerminalPacket('));
function fixture(){
 const activity=new Map(),views=new Map(),timers=new Map();let running=true,calls=0,nextTimer=0,read=async()=>({runId:'one',promptKind:null,ready:true});
 const badge=()=>({replaceWith(){}});
 const view={activityText:'',nativeActivity:null,runId:'one',seq:1,state:badge(),activityTimer:null,ready:true,outputBusy:false,frame:1,subscription:'stream',overlay:{hidden:false},attachGeneration:1};views.set('session',view);
 const exports=vm.runInNewContext(frameCode+code+';({bindTerminalActivity,terminalPacket,detectActivity,readTerminalActivity:typeof readTerminalActivity === "function" ? readTerminalActivity:null,scheduleTerminalActivity:typeof scheduleTerminalActivity === "function" ? scheduleTerminalActivity:null})',{
  activity,views,active:()=>running,session:()=>({projectId:'project'}),projectId:'project',tr:x=>x,
  renderSessionList(){},renderSessionTabs(){},stateBadge:badge,
  decode:bytes=>Buffer.from(bytes,'base64'),TextDecoder,
  writeTerminalBytes:async()=>{},terminalViewCurrent:v=>views.get('session')===v,
  acknowledgeTerminalOutput(){},drainTerminalPackets(){},queueTerminalPacket(){},error:err=>{throw err;},
  setTimeout(fn){timers.set(++nextTimer,fn);return nextTimer;},clearTimeout(id){timers.delete(id);},
  api:async(...args)=>{calls++;return read(...args);},
 });
 return {...exports,view,activity,views,timers,setRead:fn=>{read=fn;},calls:()=>calls,stop:()=>{running=false;}};
}
test('public CLI help and a completed reply do not imply an approval request',()=>{
 const f=fixture();f.view.activityText='/permissions - choose permissions\nA harmless reply about permissions.\nWorked for 1s\nAsk Codex to do anything';
 f.view.nativeActivity={runId:'one',promptKind:null,ready:true};f.detectActivity('session',f.view);
 assert.equal(f.activity.get('session').key,'completed');
});

test('permission and question badges survive output redraws for every provider until a current screen changes',async()=>{
 for(const provider of ['codex','claude','copilot']) for(const kind of ['approval','question']){
  const f=fixture();f.view.nativeActivity={runId:'one',promptKind:kind,ready:false};f.detectActivity('session',f.view);
  for(let seq=2;seq<8;seq++){
   f.terminalPacket({id:'session',runId:'one',subscription:'stream',frame:seq,seq,data:Buffer.from(provider+' Working (1s)\x1b[?25h').toString('base64')});
   assert.equal(f.view.seq,seq,'each redraw reaches the real packet handler');
   assert.equal(f.activity.get('session').key,'permission','redraw cannot clear the unanswered prompt');
   assert.equal(f.activity.get('session').label,kind==='approval'?'İzin bekliyor':'Yanıt bekliyor');
   await new Promise(resolve=>setImmediate(resolve));
   assert.equal(f.view.outputBusy,false,'the asynchronous frame has finished parsing');
  }
  f.setRead(async()=>({runId:'one',promptKind:null,ready:false}));
  await f.readTerminalActivity('session',f.view);
  assert.equal(f.activity.get('session').key,'working','current screen clears a resolved prompt immediately');
 }
});

test('only the current command can request a page review in the terminal footer',()=>{
 const f=fixture();
 f.view.reviewHint={hidden:true};
 f.view.nativeActivity={runId:'one',promptKind:'approval',reviewRequired:true};
 f.detectActivity('session',f.view);
 assert.equal(f.view.reviewHint.hidden,false);
 f.view.nativeActivity.reviewRequired=false;
 f.detectActivity('session',f.view);
 assert.equal(f.view.reviewHint.hidden,true);
 f.view.nativeActivity.reviewRequired=true;
 f.detectActivity('session',f.view);
 f.bindTerminalActivity('session',f.view,'two');
 assert.equal(f.view.reviewHint.hidden,true);
 assert.equal(f.calls(),0);
});

test('pending approval remains stable while a screen read is invalidated by a new redraw',async()=>{
 const f=fixture();f.view.nativeActivity={runId:'one',promptKind:'approval',ready:false};f.detectActivity('session',f.view);
 let resolve;f.setRead(()=>new Promise(r=>{resolve=r;}));const pending=f.readTerminalActivity('session',f.view);
 f.terminalPacket({id:'session',runId:'one',subscription:'stream',frame:2,seq:2,data:Buffer.from('Thinking\x1b[?25h').toString('base64')});
 resolve({runId:'one',promptKind:null,ready:false});await pending;
 assert.equal(f.activity.get('session').key,'permission');assert.equal(f.timers.size,1,'requests a newer screen instead of guessing');
 f.setRead(async()=>({runId:'one',promptKind:null,ready:true}));await f.readTerminalActivity('session',f.view);
 assert.equal(f.activity.get('session').key,'completed');
});

test('reattaching the same run keeps its verified status; a new run discards old status and text',()=>{
 const f=fixture();f.view.nativeActivity={runId:'one',promptKind:'approval',ready:false};f.view.activityText='Thinking';f.detectActivity('session',f.view);
 f.bindTerminalActivity('session',f.view,'one');assert.equal(f.activity.get('session').key,'permission');
 f.bindTerminalActivity('session',f.view,'two');f.view.runId='two';
 assert.equal(f.view.nativeActivity,null);assert.equal(f.view.activityText,'');assert.equal(f.activity.has('session'),false);
 f.detectActivity('session',f.view);assert.equal(f.activity.get('session').key,'running');
});
test('all providers ignore permission words when no live prompt exists',()=>{
 for(const provider of ['codex','claude','copilot']){
  const f=fixture();f.view.activityText=provider+' permissions approve izin';f.view.nativeActivity={runId:'one',promptKind:null,ready:false};
  f.detectActivity('session',f.view);assert.notEqual(f.activity.get('session').key,'permission');
 }
});
test('old completion text cannot override an unavailable or not-ready current screen',()=>{
 for(const current of [null,{runId:'one',promptKind:null,ready:false}]){
  const f=fixture();f.view.activityText='Worked for 1s\nAsk Codex to do anything';f.view.nativeActivity=current;
  f.detectActivity('session',f.view);assert.equal(f.activity.get('session').key,'running');
 }
});
test('real approval and question states remain distinguishable and clear at readiness',()=>{
 const f=fixture();
 for(const kind of ['approval','question']){
  f.view.nativeActivity={runId:'one',promptKind:kind,ready:false};f.detectActivity('session',f.view);
  assert.equal(f.activity.get('session').key,'permission');assert.equal(f.activity.get('session').label,kind==='approval'?'İzin bekliyor':'Yanıt bekliyor');
 }
 f.view.nativeActivity={runId:'one',promptKind:null,ready:true};f.detectActivity('session',f.view);assert.equal(f.activity.get('session').key,'completed');
});
test('activity reads carry the current run and never send terminal input',async()=>{
 const f=fixture();f.setRead(async(domain,action,args)=>{assert.equal(domain,'terminal');assert.equal(action,'activity');assert.equal(args.runId,'one');return {runId:'one',promptKind:'approval',ready:false};});
 await f.readTerminalActivity('session',f.view);assert.equal(f.activity.get('session').key,'permission');assert.equal(f.calls(),1);
});
test('a reply for a replaced run cannot overwrite its new status',async()=>{
 const f=fixture();let resolve;f.setRead(()=>new Promise(r=>{resolve=r;}));const pending=f.readTerminalActivity('session',f.view);
 f.view.runId='two';resolve({runId:'one',promptKind:'approval',ready:false});await pending;assert.equal(f.activity.size,0);
});
test('output that arrived during a read prevents an older screen from winning',async()=>{
 const f=fixture();let resolve;f.setRead(()=>new Promise(r=>{resolve=r;}));const pending=f.readTerminalActivity('session',f.view);
 f.view.seq++;resolve({runId:'one',promptKind:'approval',ready:false});await pending;assert.equal(f.activity.size,0);
});
test('stopped and detached views ignore in-flight results',async()=>{
 for(const detach of [false,true]){
  const f=fixture();let resolve;f.setRead(()=>new Promise(r=>{resolve=r;}));const pending=f.readTerminalActivity('session',f.view);
  if(detach)f.views.delete('session');else f.stop();resolve({runId:'one',promptKind:'approval',ready:false});await pending;assert.equal(f.activity.size,0);
 }
});
test('burst reads are coalesced and schedule a later current-screen sample',async()=>{
 const f=fixture();let resolve;f.setRead(()=>new Promise(r=>{resolve=r;}));
 const first=f.readTerminalActivity('session',f.view);await f.readTerminalActivity('session',f.view);assert.equal(f.calls(),1);
 resolve({runId:'one',promptKind:null,ready:true});await first;assert.equal(f.timers.size,1);
});
