const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const assert=require('node:assert/strict'),{test}=require('node:test');
const source=fs.readFileSync(process.env.WORKFLOW_TEST_APP_SOURCE||path.join(__dirname,'../ui/app.js'),'utf8');
const frame=source.includes('async function applyTerminalFrame(')?source.slice(source.indexOf('async function applyTerminalFrame('),source.indexOf('function queueTerminalPacket(')):'';
const fit=source.slice(source.indexOf('function fitOne('),source.indexOf('function fitTerminals('));
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(provider){
  const views=new Map(),calls=[],pending=[],id='layout-'+provider;
  let dimensions={cols:80,rows:24};
  const functions=vm.runInNewContext('const terminalResizeRequests=new Map();'+frame+fit+';({fitOne,applyTerminalFrame:typeof applyTerminalFrame===\"function\"?applyTerminalFrame:null})',{
    views,active:()=>true,tr:text=>text,
    api:(domain,action,args)=>new Promise((resolve,reject)=>{calls.push({domain,action,args});pending.push({resolve,reject});}),
  });
  const make=()=>({card:{dataset:{id},isConnected:true,hidden:false},host:{clientWidth:500,clientHeight:300},
    runId:'layout-run',ready:true,replaying:false,outputBusy:false,
    fit:{proposeDimensions:()=>dimensions,fit(){if(dimensions)this._legacyFitObserved=true;}},term:{cols:120,rows:36,resize(){throw Error('live fit must wait for ordered native geometry');}}});
  const view=make();views.set(id,view);
  return {...functions,view,views,calls,pending,make,id,size:(cols,rows)=>{dimensions={cols,rows};}};
}
test('live fitting uses native bounds and leaves rendering to the ordered stream for all providers',async()=>{
  for(const provider of ['codex','claude','copilot']){
    const f=fixture(provider);f.size(2,1);f.fitOne(f.view);await tick();
    assert.equal(f.calls.length,1);assert.equal(f.calls[0].args.cols,20);assert.equal(f.calls[0].args.rows,5);
    const work=f.view.resizeWork;f.pending.shift().resolve(true);await work;
    f.fitOne(f.view);await tick();assert.equal(f.calls.length,1,'unchanged fitting is deduplicated');
    f.view.host.clientWidth=0;f.size(300,100);f.fitOne(f.view);await tick();assert.equal(f.calls.length,1,'hidden hosts never resize the PTY');
  }
});
test('slow native resizes are serialized and intermediate targets are coalesced for all providers',async()=>{
  for(const provider of ['codex','claude','copilot']){
    const f=fixture(provider);f.fitOne(f.view);await tick();
    f.size(110,30);f.fitOne(f.view);f.size(170,42);f.fitOne(f.view);await tick();
    assert.equal(f.calls.length,1,'only one native resize is in flight');
    const work=f.view.resizeWork;f.pending.shift().resolve(true);await tick();
    assert.equal(f.calls.length,2);assert.equal(f.calls[1].args.cols,170);assert.equal(f.calls[1].args.rows,42);
    f.pending.shift().resolve(true);await work;assert.equal(f.view.resizeApplied.cols,170);
  }
});
test('a replaced view cannot apply a stale size after its replacement',async()=>{
  for(const provider of ['codex','claude','copilot']){
    const f=fixture(provider);f.fitOne(f.view);await tick();const oldWork=f.view.resizeWork;
    const replacement=f.make();f.views.set(f.id,replacement);f.size(160,40);f.fitOne(replacement);await tick();
    assert.equal(f.calls.length,1);const work=replacement.resizeWork;
    f.pending.shift().resolve(true);await tick();assert.equal(f.calls.length,2);
    assert.equal(f.calls[1].args.cols,160);f.pending.shift().resolve(true);await Promise.all([oldWork,work]);
    assert.equal(f.view.resizeApplied,undefined);assert.equal(replacement.resizeApplied.cols,160);
  }
});
test('resize failures release serialization and allow an explicit retry',async()=>{
  const f=fixture('claude');f.fitOne(f.view);await tick();const work=f.view.resizeWork;
  f.pending.shift().reject(Error('generated resize failure'));await assert.rejects(work);assert.equal(f.view.resizeWork,null);
  f.fitOne(f.view);await tick();assert.equal(f.calls.length,2);const retry=f.view.resizeWork;
  f.pending.shift().resolve(true);await retry;
});
test('a late native resize cannot become the applied size of a reattached terminal',async()=>{
  for (const provider of ['codex','claude','copilot']) {
    const f=fixture(provider);
    f.view.attachGeneration=1;
    f.fitOne(f.view);await tick();
    f.view.chatOnly=true;f.view.attachGeneration++;f.view.resizeTarget=null;
    f.pending.shift().resolve();await tick();
    assert.equal(f.view.resizeApplied,undefined);
    f.view.chatOnly=false;f.view.attachGeneration++;
    f.fitOne(f.view);await tick();
    assert.equal(f.calls.length,2);
    f.pending.shift().resolve();await tick();
    assert.equal(f.view.resizeApplied.cols,80);
  }
});
test('byte-boundary geometry preserves long UTF-8 output and waits for each parse',async()=>{
  const f=fixture('codex'),trace=[],parts=[],bytes=Buffer.from('x'.repeat(120)+'ığşİ😀'+'y'.repeat(200));
  const term={cols:80,rows:24,resize(cols,rows){this.cols=cols;this.rows=rows;trace.push(['size',cols,rows]);}};
  let release;
  const packet={cols:120,rows:36,resizes:[{offset:121,cols:32,rows:8},{offset:130,cols:90,rows:20}]};
  const writing=f.applyTerminalFrame(term,packet,bytes,async part=>{parts.push(Buffer.from(part));trace.push(['bytes',part.length]);if(parts.length===1)await new Promise(resolve=>release=resolve);});
  await tick();assert.deepEqual(trace,[['size',120,36],['bytes',121]]);
  release();await writing;assert.deepEqual(Buffer.concat(parts),bytes);
  assert.deepEqual(trace,[['size',120,36],['bytes',121],['size',32,8],['bytes',9],['size',90,20],['bytes',bytes.length-130]]);
});
test('obsolete frames stop at parse boundaries and invalid metadata never mutates a view',async()=>{
  const f=fixture('copilot'),trace=[],term={cols:120,rows:36,resize:(...size)=>trace.push(size)};
  let current=true;
  await f.applyTerminalFrame(term,{cols:120,rows:36,resizes:[{offset:2,cols:40,rows:10}]},Buffer.from('abcd'),async()=>{current=false;},()=>current);
  assert.equal(trace.length,0);
  for(const packet of [{cols:2,rows:1},{cols:120,rows:36,resizes:[{offset:5,cols:40,rows:10}]}])
    await assert.rejects(f.applyTerminalFrame(term,packet,Buffer.from('abcd'),async()=>{throw Error('invalid bytes must not be written');}));
  assert.equal(trace.length,0);
});

test('unmeasurable terminal hosts never send a guessed native resize',async()=>{
  for(const provider of ['codex','claude','copilot']){
    const f=fixture(provider);f.size(NaN,NaN);f.view.fit.proposeDimensions=()=>null;
    f.fitOne(f.view);await tick();assert.equal(f.calls.length,0);
  }
});

test('screen replacements hold synchronized output across delayed writes and release it on failure',async()=>{
  const f=fixture('claude'),term={cols:120,rows:36},writes=[];
  let release;
  const pending=f.applyTerminalFrame(term,{reset:true,cols:120,rows:36},Buffer.from('generated screen'),async bytes=>{
    writes.push(Buffer.from(bytes).toString());
    if(writes.at(-1)==='generated screen')await new Promise(resolve=>release=resolve);
  });
  await tick();assert.deepEqual(writes,['\x1b[?2026h','generated screen']);
  release();await pending;assert.equal(writes.at(-1),'\x1b[?2026l');
  const failed=[];
  await assert.rejects(f.applyTerminalFrame(term,{reset:true},Buffer.from('generated failure'),async bytes=>{
    const value=Buffer.from(bytes).toString();failed.push(value);if(value==='generated failure')throw Error('generated parse failure');
  }),/generated parse failure/);
  assert.equal(failed.at(-1),'\x1b[?2026l','a failed update cannot leave rendering suspended');
});
