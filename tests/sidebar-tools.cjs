const {test}=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const source=fs.readFileSync(path.join(__dirname,"../ui/sidebar-tools.js"),"utf8");
function fixture(extra={}) {
  const context=vm.createContext({uiLanguage:"en",uiLocale:"en-US",usageLabel:value=>value,tr:value=>value,
    defaultAccount:"default",focusId:"selected",providers:[],usageKey:(p,a)=>p+":"+a,session:()=>null,isConnected:a=>a.usage?.connection==="connected",
    $:()=>null,...extra});
  vm.runInContext(source,context);return context;
}

test("compact quotas keep a stable connected account across session changes",()=>{
  for(const id of ["codex","claude","copilot"]) {
    const primary={id:"default",usage:{connection:"connected"}},other={id:"other",usage:{connection:"connected"}};
    const provider={id,installed:true,accounts:[primary,other]};
    const context=fixture({provider,session:()=>({provider:id,accountId:"other"})});
    assert.equal(vm.runInContext("sidebarQuotaAccount(provider)",context),primary);
    provider.accounts=[primary];
    assert.equal(vm.runInContext("sidebarQuotaAccount(provider)",context),primary);
    provider.accounts=[primary,other];
    context.session=()=>({provider:"different",accountId:"other"});
    assert.equal(vm.runInContext("sidebarQuotaAccount(provider)",context),primary);
    primary.usage.connection="signed-out";
    assert.equal(vm.runInContext("sidebarQuotaAccount(provider)",context),other);
    provider.installed=false;
    assert.equal(vm.runInContext("sidebarQuotaAccount(provider)",context),null);
  }
});

test("only measured quota percentages become bars; unavailable data remains unknown",()=>{
  const context=fixture();
  for(const value of [undefined,null,"75",NaN,Infinity,-1,101]) {
    context.window={label:"Five hour",remainingPercent:value};
    assert.equal(vm.runInContext("sidebarQuotaWindow(window).left",context),null);
    assert.equal(vm.runInContext("sidebarQuotaWindow(window).text",context),"—");
  }
  for(const value of [0,12.5,100]) {
    context.window={label:"5-hour",remainingPercent:value};
    assert.equal(vm.runInContext("sidebarQuotaWindow(window).left",context),value);
    assert.equal(vm.runInContext("sidebarQuotaWindow(window).short",context),"5h");
  }
  context.window={label:"Premium",unlimited:true};
  assert.equal(vm.runInContext("sidebarQuotaWindow(window).text",context),"∞");
  assert.equal(vm.runInContext("sidebarQuotaWindow(window).left",context),null);
});

test("toolbar exposes connected providers without a session and selects the explicitly opened account",()=>{
  for(const id of ["codex","claude","copilot"]) {
    const account={id:"managed",usage:{connection:"connected"}},provider={id,installed:true,accounts:[{id:"default"},account]};
    let selected={id:"generated-session",provider:id,accountId:"managed"};
    const context=fixture({providers:[provider],session:()=>selected});
    vm.runInContext(`toolbarQuotaKey='${id}:managed'`,context);
    assert.equal(vm.runInContext("toolbarQuotaSelection().account",context),account);
    selected.login=true;assert.equal(vm.runInContext("toolbarQuotaSelection().account",context),account);
    selected=null;assert.equal(vm.runInContext("toolbarQuotaSelection().account",context),account);
    account.usage.connection="signed-out";assert.equal(vm.runInContext("toolbarQuotaSelection()",context),null);
  }
});

test("toolbar summary preserves primary measured window order without averaging or estimating",()=>{
  const context=fixture();
  const summary=data=>{context.data=data;return vm.runInContext("toolbarQuotaSummary(data)",context);};
  assert.equal(summary({state:"ready",windows:[{label:"Primary",remainingPercent:80},{label:"Weekly",remainingPercent:20}]}).left,80);
  assert.equal(summary({state:"ready",windows:[{label:"Unknown"},{label:"Measured",remainingPercent:0}]}).left,0);
  for(const state of ["unavailable","loading"])assert.equal(summary({state,windows:[{remainingPercent:80}]}).text,"—");
  assert.equal(summary({state:"ready",windows:[{remainingPercent:"80"}]}).left,null);
  assert.equal(summary({state:"ready",windows:[{unlimited:true}]}).text,"∞");
  assert.equal(summary({state:"ready",windows:[{unlimited:true},{}]}).text,"—");
});

test("closed provider view refreshes all installed known accounts independently of the selected session",async()=>{
  const app=fs.readFileSync(path.join(__dirname,"../ui/app.js"),"utf8");
  const method=app.slice(app.indexOf("async function refreshProviderUsageAll("),app.indexOf("async function scanProviders()"));
  const providers=["codex","claude","copilot"].map(id=>({id,installed:true,accounts:[{id:"default"},{id:"managed",verified:true}]}));
  for(const provider of providers) {
    const calls=[],selected={provider,account:provider.accounts[1]};let hidden=true;
    const context=vm.createContext({providers,defaultAccount:'default',isConnected:()=>false,$:()=>({hidden}),refreshProviderUsage:(p,a)=>{calls.push([p,a]);}});
    vm.runInContext(method,context);await vm.runInContext("refreshProviderUsageAll()",context);
    assert.equal(calls.length,6);
    calls.length=0;hidden=false;await vm.runInContext("refreshProviderUsageAll()",context);assert.equal(calls.length,6);
    calls.length=0;hidden=true;context.session=()=>null;await vm.runInContext("refreshProviderUsageAll()",context);assert.equal(calls.length,6);
  }
});

test("custom Claude quotas use a separate five-minute timer and preserve on-demand refresh",async()=>{
  const app=fs.readFileSync(path.join(__dirname,"../ui/app.js"),"utf8");
  const methods=app.slice(app.indexOf("async function refreshProviderUsageAll("),app.indexOf("async function scanProviders()"));
  const timers=new Map(), calls=[];
  const commands={codex:{command:"/sample"},claude:{command:"/sample"},copilot:{command:"/sample"}};
  const providers=Object.keys(commands).map(id=>({id,installed:true,accounts:[{id:"default"},{id:"managed",verified:true}]}));
  const document={visibilityState:"visible"};
  const context=vm.createContext({
    providers,document,db:{preferences:{providerUsageCommands:commands}},defaultAccount:"default",
    $:()=>({hidden:true}),refreshProviderUsage:(id,account)=>calls.push(id+"-"+account),
    setInterval(fn,ms){timers.set(fn,ms);return fn;},clearInterval:fn=>timers.delete(fn)
  });
  vm.runInContext(methods,context);
  const restart=()=>vm.runInContext("restartUsagePolling()",context);
  const tick=async minute=>{
    calls.length=0;
    for(const [fn,ms] of timers)if((minute*60000)%ms===0)fn();
    await new Promise(resolve=>setImmediate(resolve));
    return [...calls].sort();
  };
  const all=providers.flatMap(p=>p.accounts.map(a=>p.id+"-"+a.id)).sort();
  const claude=all.filter(k=>k.startsWith("claude-")),others=all.filter(k=>!k.startsWith("claude-"));
  restart();restart();
  assert.deepEqual([...timers.values()].sort(),[120000,300000]);
  for(let minute=1;minute<=10;minute++)
    assert.deepEqual(await tick(minute),minute===10?all:minute===5?claude:minute%2===0?others:[]);
  document.visibilityState="hidden";
  assert.deepEqual(await tick(20),[]);
  await vm.runInContext("refreshProviderUsageAll()",context);
  assert.deepEqual(calls.sort(),all);
  document.visibilityState="visible";
  // A settings save can precede the next workspace snapshot.
  vm.runInContext('restartUsagePolling({claude:{command:"  "}})',context);
  assert.deepEqual([...timers.values()],[120000]);
  assert.deepEqual(await tick(2),all);
  assert.deepEqual(await tick(5),[]);
});

test("native popover focus restoration cannot recursively reopen or show the quota",()=>{
  let open=false,shown=0,hidden=0,context;
  const attributes={},anchor={setAttribute:(key,value)=>{attributes[key]=value;},getBoundingClientRect:()=>({right:600,bottom:50})};
  const panel={matches:()=>open,getBoundingClientRect:()=>({width:280,height:220}),style:{},
    showPopover(){shown++;assert.equal(shown,1);vm.runInContext("openToolbarQuota()",context);open=true;},
    hidePopover(){hidden++;vm.runInContext("openToolbarQuota()",context);open=false;}};
  context=fixture({clearTimeout(){},innerWidth:1000,innerHeight:800,
    $:key=>key==="#toolbar-quota"?{hidden:false}:key==="#toolbar-quota-toggle"?anchor:panel});
  context.anchor=anchor;vm.runInContext("toolbarQuotaKey='sample';toolbarQuotaButtons.set('sample',anchor)",context);
  vm.runInContext("openToolbarQuota(true)",context);assert.equal(open,true);assert.equal(attributes['aria-expanded'],"true");
  vm.runInContext("closeToolbarQuota()",context);assert.equal(open,false);assert.equal(hidden,1);assert.equal(shown,1);assert.equal(attributes['aria-expanded'],"false");
});

test("a late connection-status read cannot restore the state from before logout",async()=>{
  const pending=[];
  const context=fixture({api:domain=>domain==="database"?Promise.resolve({configured:false,items:[]}):new Promise(resolve=>pending.push(resolve))});
  const older=vm.runInContext("refreshSidebarTools()",context),newer=vm.runInContext("refreshSidebarTools()",context);
  const removed={jira:{configured:false},confluence:{configured:false},bitbucket:{configured:false}};
  pending[1](removed);await newer;
  pending[0]({jira:{configured:true}});await older;
  assert.equal(vm.runInContext("sidebarConnections.jira.configured",context),false);
});

test("account quota requests survive session switches and do not refetch or discard measured results",async()=>{
  const app=fs.readFileSync(path.join(__dirname,"../ui/app.js"),"utf8");
  const refresh=app.slice(app.indexOf("async function refreshProviderUsage(id"),app.indexOf("async function refreshProviderUsageAll("));
  for(const id of ["codex","claude","copilot"]) {
    const provider={id,installed:true,executable:"generated"},account={id:"default",usageScope:"first",usage:{state:"ready",windows:[{remainingPercent:10}]}};
    provider.accounts=[account];
    let selected={id:"first",provider:id},calls=[];
    const context=fixture({session:()=>selected,usageConfigurationRevision:0,usageInFlight:new Map(),usageKey:(p,a)=>p+":"+a,
      providerInfo:()=>provider,providerAccount:()=>account,renderProviderCards(){},
      scheduleUsage:fn=>Promise.resolve().then(fn),api:(_channel,_action,args)=>new Promise(resolve=>calls.push({args,resolve})),$:()=>({hidden:true})});
    vm.runInContext(refresh,context);const first=vm.runInContext(`refreshProviderUsage('${id}')`,context);
    await new Promise(resolve=>setImmediate(resolve));assert.equal(calls[0].args.sessionId,undefined);
    selected={id:"second",provider:id};assert.equal(vm.runInContext(`providerUsageValue('${id}',providerAccount()).windows[0].remainingPercent`,context),10);
    calls[0].resolve({state:"ready",windows:[{remainingPercent:40}]});await first;
    await new Promise(resolve=>setImmediate(resolve));assert.equal(account.usage.windows[0].remainingPercent,40);
    assert.equal(calls.length,1,'a session switch never starts a replacement quota request');
  }
});

test("a failed status request shows unknown connection state without claiming logout",async()=>{
  const context=fixture({api:async()=>{throw Error("synthetic unavailable transport");}});
  await assert.rejects(vm.runInContext("refreshSidebarTools()",context));
  for(const kind of ["jira","confluence","bitbucket"]) {
    context.kind=kind;
    assert.equal(vm.runInContext("sidebarConnections[kind].unavailable",context),true);
    assert.equal(vm.runInContext("sidebarConnections[kind].configured",context),undefined);
  }
});
test("Database status failure does not erase working service connections",async()=>{
  const context=fixture({api:async domain=>{if(domain==="database")throw Error("generated failure");return {jira:{configured:true}};}});
  await vm.runInContext("refreshSidebarTools()",context);
  assert.equal(vm.runInContext("sidebarConnections.jira.configured",context),true);
  assert.equal(vm.runInContext("sidebarConnections.database.unavailable",context),true);
});

test("collapsed quota requests do not block provider scanning or application initialization",async()=>{
  const app=fs.readFileSync(path.join(__dirname,"../ui/app.js"),"utf8");
  const scan=app.slice(app.indexOf("async function scanProviders()"),app.indexOf("const terminalLocations ="));
  for(const hidden of [true,false]) {
    let release;const quota=new Promise(resolve=>{release=resolve;});
    const context=vm.createContext({providers:[],api:async()=>[{id:"codex",executable:"synthetic",accounts:[{id:"default"}]}],
      providerInfo:()=>null,providerAccount:()=>null,renderProviderCards(){},renderCards(){},
      refreshProviderUsageAll:()=>quota,$:()=>({hidden})});
    vm.runInContext(scan,context);
    let completed=false;const pending=vm.runInContext("scanProviders()",context).then(()=>{completed=true;});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(completed,hidden,"only the expanded provider view waits for the requested quota data");
    release();await pending;
  }
});
