const {test}=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const source=fs.readFileSync(path.join(__dirname,"../ui/sidebar-tools.js"),"utf8");
function fixture(extra={}) {
  const context=vm.createContext({uiLanguage:"en",uiLocale:"en-US",usageLabel:value=>value,tr:value=>value,
    defaultAccount:"default",focusId:"selected",session:()=>null,isConnected:a=>a.usage?.connection==="connected",
    $:()=>null,...extra});
  vm.runInContext(source,context);return context;
}

test("compact quotas follow the focused account and never combine different accounts",()=>{
  for(const id of ["codex","claude","copilot"]) {
    const primary={id:"default",usage:{connection:"connected"}},other={id:"other",usage:{connection:"connected"}};
    const provider={id,installed:true,accounts:[primary,other]};
    const context=fixture({provider,session:()=>({provider:id,accountId:"other"})});
    assert.equal(vm.runInContext("sidebarQuotaAccount(provider)",context),other);
    provider.accounts=[primary];
    assert.equal(vm.runInContext("sidebarQuotaAccount(provider)",context),null,"a removed focused account cannot silently fall back to someone else's quota");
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

test("toolbar quota selects only the current session and exact account for all three providers",()=>{
  for(const id of ["codex","claude","copilot"]) {
    const account={id:"managed"},provider={id,installed:true,accounts:[{id:"default"},account]};
    let selected={id:"generated-session",provider:id,accountId:"managed"};
    const context=fixture({providerInfo:value=>value===id?provider:null,session:()=>selected});
    assert.equal(vm.runInContext("toolbarQuotaSelection().account",context),account);
    selected.login=true;assert.equal(vm.runInContext("toolbarQuotaSelection()",context),null);
    selected.login=false;selected.accountId="removed";assert.equal(vm.runInContext("toolbarQuotaSelection()",context),null);
    selected=null;assert.equal(vm.runInContext("toolbarQuotaSelection()",context),null);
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

test("closed provider view refreshes only the selected account, including with the sidebar hidden",async()=>{
  const app=fs.readFileSync(path.join(__dirname,"../ui/app.js"),"utf8");
  const method=app.slice(app.indexOf("async function refreshProviderUsageAll()"),app.indexOf("async function scanProviders()"));
  const providers=["codex","claude","copilot"].map(id=>({id,accounts:[{id:"default"},{id:"managed"}]}));
  for(const provider of providers) {
    const calls=[],selected={provider,account:provider.accounts[1]};let hidden=true;
    const context=vm.createContext({providers,toolbarQuotaSelection:()=>selected,$:()=>({hidden}),refreshProviderUsage:(p,a)=>{calls.push([p,a]);}});
    vm.runInContext(method,context);await vm.runInContext("refreshProviderUsageAll()",context);
    assert.deepEqual(calls,[[provider.id,"managed"]]);
    calls.length=0;hidden=false;await vm.runInContext("refreshProviderUsageAll()",context);assert.equal(calls.length,6);
    calls.length=0;hidden=true;context.toolbarQuotaSelection=()=>null;await vm.runInContext("refreshProviderUsageAll()",context);assert.equal(calls.length,0);
  }
});

test("native popover focus restoration cannot recursively reopen or show the quota",()=>{
  let open=false,shown=0,hidden=0,context;
  const attributes={},anchor={setAttribute:(key,value)=>{attributes[key]=value;},getBoundingClientRect:()=>({right:600,bottom:50})};
  const panel={matches:()=>open,getBoundingClientRect:()=>({width:280,height:220}),style:{},
    showPopover(){shown++;assert.equal(shown,1);vm.runInContext("openToolbarQuota()",context);open=true;},
    hidePopover(){hidden++;vm.runInContext("openToolbarQuota()",context);open=false;}};
  context=fixture({clearTimeout(){},innerWidth:1000,innerHeight:800,
    $:key=>key==="#toolbar-quota"?{hidden:false}:key==="#toolbar-quota-toggle"?anchor:panel});
  vm.runInContext("openToolbarQuota(true)",context);assert.equal(open,true);assert.equal(attributes['aria-expanded'],"true");
  vm.runInContext("closeToolbarQuota()",context);assert.equal(open,false);assert.equal(hidden,1);assert.equal(shown,1);assert.equal(attributes['aria-expanded'],"false");
});

test("a late connection-status read cannot restore the state from before logout",async()=>{
  const pending=[];
  const context=fixture({api:()=>new Promise(resolve=>pending.push(resolve))});
  const older=vm.runInContext("refreshSidebarTools()",context),newer=vm.runInContext("refreshSidebarTools()",context);
  const removed={jira:{configured:false},confluence:{configured:false},bitbucket:{configured:false}};
  pending[1](removed);await newer;
  pending[0]({jira:{configured:true}});await older;
  assert.equal(vm.runInContext("sidebarConnections.jira.configured",context),false);
});

test("a delayed quota from another session cannot overwrite the selected session's quota",async()=>{
  const app=fs.readFileSync(path.join(__dirname,"../ui/app.js"),"utf8");
  const refresh=app.slice(app.indexOf("async function refreshProviderUsage(id"),app.indexOf("async function refreshProviderUsageAll()"));
  for(const id of ["codex","claude","copilot"]) {
    const provider={id,installed:true,executable:"generated"},account={id:"default",usageScope:"first",usage:{state:"ready",windows:[{remainingPercent:10}]}};
    provider.accounts=[account];
    let selected={id:"first",provider:id},calls=[];
    const context=fixture({session:()=>selected,usageConfigurationRevision:0,usageInFlight:new Map(),usageKey:(p,a)=>p+":"+a,
      providerInfo:()=>provider,providerAccount:()=>account,renderProviderCards(){},
      scheduleUsage:fn=>Promise.resolve().then(fn),api:(_channel,_action,args)=>new Promise(resolve=>calls.push({args,resolve})),$:()=>({hidden:true})});
    vm.runInContext(refresh,context);const first=vm.runInContext(`refreshProviderUsage('${id}')`,context);
    await new Promise(resolve=>setImmediate(resolve));assert.equal(calls[0].args.sessionId,"first");
    selected={id:"second",provider:id};assert.equal(vm.runInContext(`providerUsageValue('${id}',providerAccount())`,context),null);
    calls[0].resolve({state:"ready",windows:[{remainingPercent:40}]});await first;
    await new Promise(resolve=>setImmediate(resolve));assert.equal(account.usage.windows[0].remainingPercent,10,"late previous-session result is discarded");
    assert.equal(calls[1].args.sessionId,"second");calls[1].resolve({state:"ready",windows:[{remainingPercent:80}]});
    await new Promise(resolve=>setImmediate(resolve));assert.equal(account.usageScope,"second");assert.equal(account.usage.windows[0].remainingPercent,80);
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
