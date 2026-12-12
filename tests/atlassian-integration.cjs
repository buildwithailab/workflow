// All credentials, API content and identifiers are generated locally for this run.
module.exports = async function testAtlassian({start, stop, api, mcp, until, getPage, temporary, data, project}) {
  const assert = require("assert/strict"), http = require("http"), fs = require("fs"), path = require("path"), {randomBytes} = require("crypto");
  const credential = () => randomBytes(24).toString("hex");
  let secret = credential(), previous = secret, mode = "ok", requests = [], pending;
  const scopedSecrets=new Map();
  const key = "SAMPLE-" + (1 + require("crypto").randomInt(100000)), pageId = String(1 + require("crypto").randomInt(100000));
  let foreignCalls = 0;
  const foreign = http.createServer((req,res) => {foreignCalls++; res.end("{}");});
  await new Promise(resolve => foreign.listen(0,"127.0.0.1",resolve));
  const serviceState=new Map();
  const server = http.createServer(async(req,res) => {
    const url = new URL(req.url,"http://127.0.0.1");
    const selectedSecret=scopedSecrets.get(url.pathname.split('/')[1])||secret;
    requests.push({method:req.method,path:url.pathname,query:url.searchParams,authorized:req.headers.authorization === (url.pathname.startsWith("/fortify/")?"FortifyToken ":"Bearer ") + selectedSecret});
    if(await require('./service-request-integration.cjs').fixture(req,res,url,selectedSecret,requests[requests.length-1].authorized,serviceState))return;
    if (mode === "hold" && url.pathname.endsWith("/search")) { pending = () => {res.setHeader("Content-Type","application/json");res.end(JSON.stringify({issues:[],total:0}));};return; }
    if (mode === "redirect") {res.writeHead(302,{Location:"http://127.0.0.1:"+foreign.address().port});res.end();return;}
    if (mode === "html") {res.end("<html>Sign in</html>");return;}
    if (mode === "oversize") {res.end(" ".repeat(1024*1024+2));return;}
    if (/^\d+$/.test(mode)) {res.writeHead(Number(mode));res.end(secret);return;}
    res.setHeader("Content-Type","application/json");
    const issue = {key,fields:{summary:"Generated issue",description:"Generated description",status:{name:"Open"},issuetype:{name:"Task"},reporter:{displayName:"Test author",emailAddress:"not-returned@localhost"}}};
    if (mode === "hold" && url.pathname === "/jira/rest/api/2/issue/"+key) {
      pending=()=>res.end(JSON.stringify(issue));return;
    }
    let value;
    if (url.pathname.endsWith("/myself") || url.pathname.endsWith("/user/current")) value={displayName:"Generated identity"};
    else if (url.pathname.endsWith("/remotelink")) value=[{object:{title:"Generated page",url:"https://reference.example.invalid/"}}];
    else if (url.pathname.endsWith("/comment")) {
      if (mode === "partial") {res.writeHead(403);res.end();return;}
      value={comments:[{author:{displayName:"Test author"},body:"Generated comment",created:""}],total:1};
    }
    else if (url.pathname === "/fortify/api/v1/projectVersions") value={data:[{id:17,name:"Generated version",project:{id:8,name:"Generated application"}}],count:1};
    else if (url.pathname === "/fortify/api/v1/projectVersions/17/issues") value={data:[{id:23,issueName:"Generated issue",fullFileName:"source.rs",severity:3}],count:1};
    else if (url.pathname === "/fortify/api/v1/issueDetails/23") value={data:{id:23,issueName:"Generated issue",detail:mode==="reflect"?secret:"Generated description",tips:"Generated recommendation"}};
    else if (url.pathname === "/sonarqube/api/authentication/validate") value={valid:true};
    else if (url.pathname === "/sonarqube/api/components/search") value={components:[{key:"generated",name:"Generated project"}],paging:{total:1}};
    else if (url.pathname === "/sonarqube/api/issues/search") value={issues:[{key:"generated-issue",message:mode==="reflect"?secret:"Generated issue",severity:"MAJOR",status:"OPEN",component:"generated:source.rs",line:3}],paging:{total:1}};
    else if (url.pathname === "/sonarqube/api/qualitygates/project_status") value={projectStatus:{status:"OK",conditions:[{status:"OK",metricKey:"generated",actualValue:"0",errorThreshold:"1",comparator:"GT"}]}};
    else if (url.pathname === "/jira/rest/api/2/issue/"+key) value=issue;
    else if (url.pathname === "/jira/rest/api/2/search") value={issues:[issue],total:1};
    else if (url.pathname === "/confluence/rest/api/content/search") value={results:[{id:pageId,title:"Generated page"}]};
    else if (url.pathname === "/confluence/rest/api/content/"+pageId) value={id:pageId,title:"Generated page",body:{view:{value:"<p>Generated content</p><script>untrusted()</script>"}},version:{number:1},space:{key:"SAMPLE"}};
    else if(url.pathname === "/bitbucket/rest/api/1.0/users") value={values:[{displayName:"Generated identity"}],isLastPage:true};
    else if(url.pathname === "/bitbucket/rest/api/1.0/repos") value={values:[{slug:"sample",name:"Generated repository",project:{key:"SAMPLE"}}],isLastPage:false,nextPageStart:71};
    else if(url.pathname === "/bitbucket/rest/api/1.0/projects/SAMPLE/repos/sample/pull-requests") value={values:[{id:1,title:"Generated review",state:"OPEN"}],isLastPage:true};
    else if(url.pathname.endsWith("/pull-requests/1/changes")) value={values:[{path:{toString:"src/sample.rs"},type:"MODIFY"}],isLastPage:true};
    else if(url.pathname.endsWith("/pull-requests/1/diff/src/sample.rs")) value={diffs:[{source:{toString:"src/sample.rs"},destination:{toString:"src/sample.rs"},hunks:[{segments:[{type:"ADDED",lines:[{line:mode==="sensitive-diff"?"password = "+JSON.stringify(secret):"Generated review line",destination:1}]}]}]}]};
    else if(url.pathname.endsWith("/pull-requests/1")) value={id:1,version:2,title:"Generated review",description:"Generated description",fromRef:{displayId:"feature",repository:{slug:"sample",project:{key:"SAMPLE"}}},toRef:{displayId:"main",repository:{slug:"sample",project:{key:"SAMPLE"}}},author:{user:{displayName:"Generated author",emailAddress:"not-returned@localhost"}}};
    else {res.writeHead(404);res.end();return;}
    if (mode === "reflect" && value.fields) value.fields.description = secret;
    res.end(mode==='scope-reflect'?JSON.stringify(value).replaceAll('Generated',selectedSecret):JSON.stringify(value));
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  const address = kind => "http://127.0.0.1:"+server.address().port+"/"+kind;
  const save = kind => api("atlassian","save",{kind,baseUrl:address(kind),token:secret});
  const cleanVault = async () => {for (const kind of ["jira","confluence","bitbucket","sonarqube","fortify"]) await api("atlassian","remove",{kind});};
  try {
    await start(); await cleanVault();
    assert.equal((await api("atlassian","status")).jira.configured,false);
    const page = getPage();
    await page.locator("#app-settings").click();
    await page.getByRole("button",{name:"Connections",exact:true}).click();
    const jira = page.locator('.atlassian-connection[data-kind="jira"]');
    await jira.getByLabel("Jira Server address").fill(address("jira"));
    await jira.getByLabel("Jira Personal access token").fill(secret);
    await jira.getByRole("button",{name:"Test connection",exact:true}).click();
    await jira.getByText("Connection test succeeded.",{exact:true}).waitFor();
    assert.equal((await api("atlassian","status")).jira.configured,false,"testing does not save");
    await jira.getByRole("button",{name:"Save",exact:true}).click();
    await jira.getByText("Connection saved.",{exact:true}).waitFor();
    assert.equal(await jira.getByLabel("Jira Personal access token").inputValue(),"");
    await page.locator("#dialog-footer button").click();
    await save("confluence");await save("sonarqube");await save("fortify");
    // Exercise the Bitbucket settings card as well as backend persistence.
    await page.evaluate(()=>openAtlassianConnections());
    const bitbucket=page.locator('.atlassian-connection[data-kind="bitbucket"]');
    await bitbucket.getByLabel("Bitbucket Server address").fill(address("bitbucket"));
    await bitbucket.getByLabel("Bitbucket Personal access token").fill(secret);
    await bitbucket.getByRole("button",{name:"Save",exact:true}).click();
    await bitbucket.getByText("Connection saved.",{exact:true}).waitFor();
    assert.equal(await bitbucket.getByLabel("Bitbucket Personal access token").inputValue(),"");
    await page.locator("#dialog-footer button").click();
    const status=await api("atlassian","status");
    assert(status.jira.configured && status.confluence.configured && status.bitbucket.configured && status.sonarqube.configured && status.fortify.configured);
    const connectionLayout=await page.evaluate(()=>{
      const style=document.documentElement.style,previous=style.getPropertyValue('--sidebar');
      const layoutStyle=document.querySelector('#layout').style,previousMinimum=layoutStyle.getPropertyValue('--sidebar-min');
      layoutStyle.setProperty('--sidebar-min','132px');
      const teams=document.querySelector('.teams-control');
      const state=teams.dataset.state,results=[];
      try {
        for(const width of [132,180,250,280,320])for(const connected of [false,true]) {
          style.setProperty('--sidebar',width+'px');teams.dataset.state=connected?'connected':'disconnected';layoutSidebarTools();
          const group=document.querySelector('.sidebar-connections'),box=group.getBoundingClientRect();
          const controls=[document.querySelector('#teams'),...document.querySelectorAll('#sidebar-tools button')].filter(n=>n.getClientRects().length>0);
          const rectangles=controls.map(n=>n.getBoundingClientRect());
          results.push({sidebarWidth:document.querySelector('.sidebar').getBoundingClientRect().width,requestedWidth:width,rectangles:rectangles.map(r=>({left:r.left,right:r.right,width:r.width})),visibleTools:document.querySelectorAll('.sidebar-tool:not([hidden])').length,height:box.height,overflow:group.scrollWidth>group.clientWidth,
            inline:rectangles.every(r=>Math.abs((r.top+r.bottom)/2-(box.top+box.bottom)/2)<2),
            separate:rectangles.every((r,i)=>i===0||r.left>=rectangles[i-1].right-1),
            targetable:controls.every((n,i)=>{const r=rectangles[i],hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return hit===n||n.contains(hit);})});
        }
      } finally {if(previous)style.setProperty('--sidebar',previous);else style.removeProperty('--sidebar');if(previousMinimum)layoutStyle.setProperty('--sidebar-min',previousMinimum);else layoutStyle.removeProperty('--sidebar-min');teams.dataset.state=state;layoutSidebarTools();}
      return {results,labelRemoved:document.querySelector('.sidebar-tools-label')===null,toolsInline:!!document.querySelector('.sidebar-connections #sidebar-tools'),noPencil:!document.querySelector('#teams-edit')};
    });
    assert(connectionLayout.labelRemoved&&connectionLayout.toolsInline&&connectionLayout.noPencil);
    for(const layout of connectionLayout.results.filter(layout=>layout.requestedWidth>=250))assert.equal(layout.visibleTools,6,"all six tools are directly available at standard sidebar widths");
    for(const layout of connectionLayout.results)assert(Math.abs(layout.sidebarWidth-layout.requestedWidth)<1&&layout.height<=48&&!layout.overflow&&layout.inline&&layout.separate&&layout.targetable,"Teams and saved service actions share one compact, non-overlapping row at every sidebar width: "+JSON.stringify(layout));
    for(const [kind,name] of [["jira","Jira"],["confluence","Confluence"],["bitbucket","Bitbucket"],["sonarqube","SonarQube"],["fortify","Fortify SSC"]]) {
      const shortcut=page.locator(`#sidebar-tools [data-service="${kind}"]`);
      await until(async()=>await shortcut.getAttribute("data-state")==="connected","saved connection appears in sidebar");
      assert.equal(await shortcut.locator("img").evaluate(image=>image.complete&&image.naturalWidth>0),true);
      if(await shortcut.isVisible())await shortcut.click();else{await page.locator("#sidebar-tools-more").click();await page.locator(`#sidebar-tools-overflow [data-tool-service="${kind}"]`).click();}
      await until(async()=>await page.locator(".atlassian-connection").count()===1,"selected connection form finished loading");
      assert.equal(await page.locator(".atlassian-connection").count(),1,"shortcut opens only its own connection");
      const card=page.locator(`.atlassian-connection[data-kind="${kind}"]`);
      assert.equal(await card.getByLabel(name+" Personal access token").inputValue(),"");
      await card.getByRole("button",{name:"Remove connection",exact:true}).click();
      await until(async()=>await shortcut.getAttribute("data-state")==="disconnected","logout updates the sidebar badge");
      await card.getByLabel(name+" Server address").fill(address(kind));
      await card.getByLabel(name+" Personal access token").fill(secret);
      await card.getByRole("button",{name:"Save",exact:true}).click();
      await card.getByText("Connection saved.",{exact:true}).waitFor();
      assert.equal(await card.getByLabel(name+" Personal access token").inputValue(),"");
      await until(async()=>await shortcut.getAttribute("data-state")==="connected","reconnect updates the sidebar badge");
      await page.locator("#dialog-footer button").click();
    }
    assert(!JSON.stringify(status).includes(secret));
    if(process.env.WORKFLOW_SIDEBAR_SCREENSHOTS==="1") {
      const captures=path.join(__dirname,"../target/sidebar-tools-quota");fs.mkdirSync(captures,{recursive:true});
      for(const appearance of ["dark","light"]) {
        await page.evaluate(value=>window.workflowTheme.setPreference(value),appearance);
        await page.locator(".sidebar").screenshot({path:path.join(captures,"Sidebar-connected-"+appearance+".png")});
      }
    }
    await assert.rejects(api("atlassian","test",{kind:"jira",baseUrl:address("elsewhere"),token:""}),/Yeni adres|new address/);
    assert.equal((await api("atlassian","test",{kind:"jira",baseUrl:address("jira"),token:""})).connected,true);
    const p=await api("app","add_project",{directory:project});
    const sessions=[];
    fs.writeFileSync(path.join(project,"provider-mcp-client-fixture"),path.join(__dirname,"mcp-provider-client.cjs"));
    for (const provider of ["codex","claude","copilot"]) {
      const session=await api("app","create_session",{projectId:p.id,provider,workspaceMode:"direct",tools:true});sessions.push(session);
      assert.deepEqual(await api("terminal","mcp_status",{id:session.id}),{enabled:true,running:false,catalogRequested:false},"view-only diagnostics do not start a terminal");
      const started=await api("terminal","start",{id:session.id});
      await until(()=>fs.existsSync(path.join(data,"leases",session.id+".json")),"integration lease");
      await until(async()=> Buffer.from((await api("terminal","attach",{id:session.id})).data,"base64").toString().includes("Workflow MCP discovery and saved connections verified."),"provider loads MCP at startup");
      assert.equal((await api("terminal","mcp_status",{id:session.id})).catalogRequested,true);
      assert(Buffer.from((await api("terminal","attach",{id:session.id})).data,"base64").toString().includes("Workflow MCP usage instructions are available."));
      for (const [method,args] of [["jira_read_issue",{key}],["jira_search",{jql:'text ~ "generated"'}],["confluence_search",{query:'generated "quote"'}],["confluence_read_page",{pageId}],["bitbucket_list_repositories",{}],["bitbucket_list_pull_requests",{project:"SAMPLE",repository:"sample"}],["bitbucket_read_pull_request",{project:"SAMPLE",repository:"sample",pullRequestId:1}],["bitbucket_pull_request_changes",{project:"SAMPLE",repository:"sample",pullRequestId:1}],["bitbucket_read_pull_request_diff",{project:"SAMPLE",repository:"sample",pullRequestId:1,path:"src/sample.rs"}],["sonarqube_list_projects",{}],["sonarqube_read_issues",{project:"generated"}],["sonarqube_quality_gate",{project:"generated"}],["fortify_list_versions",{}],["fortify_read_issues",{versionId:17}],["fortify_read_issue",{issueId:23}]]) {
        const response=await mcp(session.id,method,args);
        assert(!response.error,"read-only integration failed");
        assert.equal(response.result.access,"read-only");assert.equal(response.result.contentIsUntrusted,true);
        assert(!JSON.stringify(response).includes(secret));
        assert(!JSON.stringify(response).includes("emailAddress"));
        if (method === "bitbucket_list_repositories") assert.equal(response.result.data.nextStart,71,"uses server cursor, never start + count");
        if (method === "confluence_read_page") {assert.match(response.result.data.body,/Generated content/);assert(!response.result.data.body.includes("untrusted()"));}
      }
      assert.equal((await api("terminal","attach",{id:session.id})).runId,started.runId,"tools preserve the provider conversation/process");
    }
    for(const provider of ["codex","claude","copilot"]) {
      const disabled=await api("app","create_session",{projectId:p.id,provider,workspaceMode:"direct",tools:false});
      assert.deepEqual(await api("terminal","mcp_status",{id:disabled.id}),{enabled:false,running:false,catalogRequested:false});
    }
    if(process.platform === "win32") {
      const settings=path.join(data,"test-copilot-home","settings.json"),prior=fs.existsSync(settings)?fs.readFileSync(settings):null;
      fs.mkdirSync(path.dirname(settings),{recursive:true});
      try {
        fs.writeFileSync(settings,JSON.stringify({disabledMcpServers:["workflow"]}));
        const inactive=await api("app","create_session",{projectId:p.id,provider:"copilot",workspaceMode:"direct",tools:true});
        assert.equal((await api("terminal","mcp_status",{id:inactive.id})).copilotSavedDisabled,true);
        await page.evaluate(id=>showWorkflowTools({id}),inactive.id);
        await page.getByText("The workflow MCP server is saved as disabled in Copilot settings. Check the server in Terminal using /mcp and enable it if you choose.",{exact:true}).waitFor();
        await page.locator("#dialog-footer button").click();
        assert.deepEqual(JSON.parse(fs.readFileSync(settings)),{disabledMcpServers:["workflow"]},"diagnosis does not enable a disabled server");
      } finally {if(prior)fs.writeFileSync(settings,prior);else fs.unlinkSync(settings);}
    }
    await page.evaluate(id=>showWorkflowTools(window.workflow.session?.(id) || {id}),sessions[0].id);
    await page.getByText("The provider requested the Workflow tool catalog. Tool use also depends on provider permissions.",{exact:true}).waitFor();
    await page.locator("#dialog-footer button").click();
    assert(requests.every(r=>r.method==="GET" && r.authorized));
    assert(requests.some(r=>r.path.startsWith("/jira/rest/")) && requests.some(r=>r.path.startsWith("/confluence/rest/")));
    const cql=requests.find(r=>r.path.endsWith("/content/search")).query.get("cql");
    assert(cql.includes('\\"quote\\"'),"CQL user text is escaped rather than executable query syntax");
    for (const failure of ["401","403","429","redirect","html","oversize"]) {
      mode=failure;
      await assert.rejects(api("atlassian","test",{kind:"jira",baseUrl:address("jira"),token:""}),e=>!String(e).includes(secret));
      assert.equal((await api("atlassian","status")).jira.configured,true,"failed verification preserves the saved connection");
    }
    assert.equal(foreignCalls,0,"redirects never forward credentials");
    for (const failure of ["401","403","429","redirect","html","oversize"]) {
      mode=failure;
      await assert.rejects(api("atlassian","test",{kind:"bitbucket",baseUrl:address("bitbucket"),token:""}));
      assert.equal((await api("atlassian","status")).bitbucket.configured,true);
    }
    mode="sensitive-diff";
    assert((await mcp(sessions[0].id,"bitbucket_read_pull_request_diff",{project:"SAMPLE",repository:"sample",pullRequestId:1,path:"src/sample.rs"})).error);
    mode="ok";
    const before=requests.length;
    for(const args of [{project:"../escape",repository:"sample",pullRequestId:1,path:"src/sample.rs"},{project:"SAMPLE",repository:"sample",pullRequestId:1,path:".env"}]) assert((await mcp(sessions[0].id,"bitbucket_read_pull_request_diff",args)).error);
    assert.equal(requests.length,before,"invalid destinations and sensitive file names never reach HTTP");
    mode="partial";assert.equal((await mcp(sessions[0].id,"jira_read_issue",{key})).result.data.comments.unavailable,true);
    mode="reflect";assert(!JSON.stringify(await mcp(sessions[0].id,"jira_read_issue",{key})).includes(secret));assert(!JSON.stringify(await mcp(sessions[0].id,"sonarqube_read_issues",{project:"generated"})).includes(secret));
    mode="hold";
    const inflight=mcp(sessions[0].id,"jira_search",{jql:"text ~ generated"});
    await until(()=>!!pending,"held request");await api("atlassian","remove",{kind:"jira"});pending();pending=null;
    assert((await inflight).error,"revoking a connection rejects an in-flight result");
    mode="ok";
    for (const session of sessions) assert((await mcp(session.id,"jira_search",{jql:"text ~ generated"})).error,"all providers lose revoked access");
    previous=secret;secret=credential();await save("jira");await save("confluence");await save("sonarqube");await save("fortify");await save("bitbucket");
    const scopedCalls=[['jira','jira_read_issue',{key}],['confluence','confluence_read_page',{pageId}],['bitbucket','bitbucket_list_repositories',{}],['sonarqube','sonarqube_read_issues',{project:'generated'}],['fortify','fortify_read_issue',{issueId:23}]];
    for(const [kind] of scopedCalls){const token=credential();scopedSecrets.set(kind,token);await api('atlassian','save',{kind,baseUrl:address(kind),token});}
    mode='scope-reflect';const scopedStart=requests.length;
    for(const session of sessions){
      const capabilities=await mcp(session.id,'connection_capabilities',{});assert(!capabilities.error);
      assert.equal(capabilities.result.services.length,6);assert.equal(capabilities.result.credentialsExportSupported,false);
      for(const [kind,method,args] of scopedCalls){const response=await mcp(session.id,method,args);assert(!response.error,'saved service routing must work for every provider');for(const token of scopedSecrets.values())assert(!JSON.stringify(response).includes(token),'no saved token may appear in model-visible service content');assert(capabilities.result.services.find(s=>s.service===kind).configured);}
    }
    assert(requests.slice(scopedStart).every(r=>r.authorized),'each service must use its own saved token, never another connection credential');
    mode='ok';
    for(const [kind,method,args] of scopedCalls){
      await api('atlassian','remove',{kind});
      for(const session of sessions){assert((await mcp(session.id,method,args)).error,'all three providers must lose removed service access');const capabilities=await mcp(session.id,'connection_capabilities',{});assert.equal(capabilities.result.services.find(s=>s.service===kind).configured,false);for(const [other] of scopedCalls.filter(([k])=>k!==kind))assert.equal(capabilities.result.services.find(s=>s.service===other).configured,true);}
      await api('atlassian','save',{kind,baseUrl:address(kind),token:scopedSecrets.get(kind)});
    }
    console.log('PASS all three providers: five distinct saved service tokens, shared capability discovery, reflected credential redaction and per-service removal without cross-service credential fallback');
    await require('./service-request-integration.cjs').test({api,mcp,sessions,project,address,scopedSecrets,requests});
    fs.unlinkSync(path.join(project,"provider-mcp-client-fixture"));
    for (const session of sessions) {
      assert((await mcp(session.id,"jira_search",{jql:"text ~ generated"})).result);
      await api("terminal","stop",{id:session.id});
      await until(async()=>!(await api("terminal","mcp_status",{id:session.id})).running,"provider stops");
      assert.equal((await api("terminal","mcp_status",{id:session.id})).catalogRequested,false,"stopped runs do not remain connected");
      const stopped=await mcp(session.id,"jira_search",{jql:"text ~ generated"}).catch(()=>({closed:true}));assert(stopped.error||stopped.closed,"closed run cannot use connections");
      await api("terminal","start",{id:session.id});
      assert.equal((await api("terminal","mcp_status",{id:session.id})).catalogRequested,false,"new run never inherits old catalog evidence");
      await api("terminal","stop",{id:session.id});
      await until(async()=>!(await api("terminal","mcp_status",{id:session.id})).running,"resumed provider stops");
    }
    await require("./rest-fallback-integration.cjs")({
      api,page,data,project,projectId:p.id,until,requests,key,pageId,secrets:scopedSecrets,mcp,
      hold:()=>{mode="hold";return until(()=>!!pending,"in-flight REST call");},
      release:()=>{mode="ok";pending();pending=null;}
    });
    await api("atlassian","save",{kind:"jira",baseUrl:address("jira"),token:scopedSecrets.get("jira")});
    await stop();await start();
    assert.equal((await api("atlassian","rest_fallback")).enabled,true,"REST preference survives restart");
    await api("atlassian","rest_fallback",{enabled:false});
    await stop();await start();
    assert.equal((await api("atlassian","rest_fallback")).enabled,false,"explicit opt-out survives restart");
    assert.equal((await api("atlassian","status")).jira.configured,true,"native vault survives application restart");
    function audit(folder) {
      // WebView removes transient lock files asynchronously after normal Quit.
      // Inspect every remaining file; inaccessible files still fail the audit.
      let entries;
      try {entries=fs.readdirSync(folder,{withFileTypes:true});} catch(e) {if(e.code==="ENOENT")return;throw e;}
      for(const entry of entries) {
        const file=path.join(folder,entry.name);
        if(entry.isDirectory()) audit(file);
        else if(entry.isFile()) {
          let bytes;try {bytes=fs.readFileSync(file);} catch(e) {if(e.code==="ENOENT")continue;throw e;}
          assert([secret,previous,...scopedSecrets.values()].every(token=>!bytes.includes(Buffer.from(token))),"integration credentials must not be saved in profile files");
        }
      }
    }
    await cleanVault();
    assert.equal((await api("atlassian","status")).confluence.configured,false);
    await stop();
    await until(() => {
      try {audit(data);return true;}
      catch(e) {if(e.code==="EBUSY"||e.code==="EACCES")return false;throw e;}
    },"closed WebView profile becomes readable for credential audit",15000);
    console.log("PASS Jira/Confluence/Bitbucket/SonarQube/Fortify SSC: native vault, settings, fifteen read-only tools and actual startup MCP discovery with all three controlled provider CLIs, context paths, paging, redaction, revocation, error and restart paths");
  } finally {
    if (pending) pending();
    try {await cleanVault();} catch {}
    await stop();await Promise.all([new Promise(resolve=>server.close(resolve)),new Promise(resolve=>foreign.close(resolve))]);
  }
};
