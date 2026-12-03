// Controlled provider substitute: consume the ACTUAL launch arguments, never a real account.
const assert = require("node:assert/strict"), fs = require("node:fs"), cp = require("node:child_process");
const args=process.argv.slice(2), provider=args[1];
let server;
if (provider === "codex") {
  const value = name => JSON.parse(args.find(a=>a.startsWith("mcp_servers.workflow."+name+"=")).split("=").slice(1).join("="));
  server={command:value("command"),args:value("args")};
} else {
  const flag=provider === "copilot" ? "--additional-mcp-config" : "--mcp-config";
  const file=args[args.indexOf(flag)+1];
  assert(file, "Missing MCP launch flag");
  server=JSON.parse(fs.readFileSync(provider === "copilot" ? file.slice(1):file,"utf8")).mcpServers.workflow;
  assert.equal(server.type,provider === "copilot" ? "local":"stdio");
  if(provider === "copilot") {assert(file.startsWith("@"));assert.deepEqual(server.tools,["*"]);}
}
assert.equal(server.args[0],"mcp");
const child=cp.spawn(server.command,server.args,{stdio:["pipe","pipe","ignore"],windowsHide:true});
let buffer="", sequence=0;const waiting=new Map();
child.stdout.on("data",chunk=>{
  buffer+=chunk;let end;
  while((end=buffer.indexOf("\n"))>=0) {
    const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
    const response=JSON.parse(line), resolve=waiting.get(response.id);
    if(resolve){waiting.delete(response.id);resolve(response);}
  }
});
function request(method,params={}) {
  const id=++sequence;
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{waiting.delete(id);reject(Error("MCP response timed out"));},15000);
    waiting.set(id,response=>{clearTimeout(timer);resolve(response);});
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n");
  });
}
(async()=>{
  const init=await request("initialize",{protocolVersion:"2024-11-05",capabilities:{},clientInfo:{name:"controlled-provider",version:"1"}});
  assert(init.result.capabilities.tools);
  child.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
  const catalog=(await request("tools/list")).result.tools.map(t=>t.name);
  for(const name of ["connection_capabilities","connection_request","bitbucket_git_push","jira_read_issue","jira_search","confluence_read_page","bitbucket_list_repositories","bitbucket_read_pull_request","teams_send_message","sonarqube_list_projects","sonarqube_read_issues","sonarqube_quality_gate","fortify_list_versions","fortify_read_issues","fortify_read_issue","database_list_connections","database_schema","database_read","database_sql"]) assert(catalog.includes(name),"Workflow tool missing from discovery");
  if(process.env.WORKFLOW_TEST_MCP_CATALOG_ONLY==="1")return;
  // Backend registration happens just after spawn. Retry only a read-only probe during startup.
  let result;
  for(let i=0;i<40;i++) {
    result=await request("tools/call",{name:"bitbucket_list_repositories",arguments:{}});
    if(!result.result?.isError) break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert(!result.result.isError,"Discovered connection tool failed");
  const body=JSON.parse(result.result.content[0].text);
  assert.equal(body.source,"bitbucket");assert.equal(body.access,"read-only");
  assert.equal(body.contentIsUntrusted,true);
})().catch(()=>{console.error("Controlled MCP startup acceptance failed");process.exitCode=1;}).finally(()=>{
  child.stdin.end();const timer=setTimeout(()=>child.kill(),2000);child.on("exit",()=>clearTimeout(timer));
});
