"use strict";
// All identities, credentials and DB content are generated for this disposable run.
const fs=require("node:fs"),path=require("node:path"),http=require("node:http"),net=require("node:net"),crypto=require("node:crypto"),assert=require("node:assert/strict");
module.exports=async function({start,stop,api,mcp,until,page,temporary,data,project}){
  const modules=process.env.WORKFLOW_TEST_PGLITE_ROOT||path.join(__dirname,"../target/database-tools-review/tools/node_modules");
  const {PGlite}=require(path.join(modules,"@electric-sql/pglite")),{PGLiteSocketServer}=require(path.join(modules,"@electric-sql/pglite-socket"));
  const pg=await PGlite.create();await pg.exec("CREATE TABLE generated_sample(id integer PRIMARY KEY,label text);INSERT INTO generated_sample VALUES(1,'Generated one'),(2,'Generated two');CREATE VIEW generated_view AS SELECT id,label FROM generated_sample;");
  await pg.exec(Array.from({length:205},(_,i)=>"CREATE VIEW generated_page_"+i+" AS SELECT id FROM generated_sample;").join(""));
  const free=net.createServer();await new Promise(r=>free.listen(0,"127.0.0.1",r));const pgPort=free.address().port;await new Promise(r=>free.close(r));
  const pgServer=new PGLiteSocketServer({db:pg,host:"127.0.0.1",port:pgPort,maxConnections:4,idleTimeout:20000});await pgServer.start();
  const opaque=crypto.randomUUID(),pgPassword=crypto.randomUUID();let mode="ok",requests=[],pending=null,sqlWrites=0;
  const server=http.createServer((req,res)=>{
    let body="";req.on("data",chunk=>{body+=chunk;});req.on("end",()=>{
      const args=JSON.parse(body);requests.push(args);assert.equal(req.url,"/"+opaque);
      const send=()=>{
        if(mode==="error"){res.writeHead(503);res.end(opaque);return;}
        let result;
        if(args.sql.includes("INFORMATION_SCHEMA.COLUMNS"))result={columns:["column_name","data_type","nullable"],rows:[["id","int","NO"],["label","nvarchar","YES"]]};
        else if(args.sql.includes("INFORMATION_SCHEMA.TABLES")||(args.sql.includes("FROM sys.objects")&&!args.sql.includes("OBJECT_DEFINITION")))result={columns:["schema_name","object_name","object_type"],rows:[["dbo","generated_sample","BASE TABLE"]]};
        else if(args.sql.includes("OBJECT_DEFINITION"))result={columns:["definition","characters"],rows:[["Generated definition",20]]};
        else if(args.sql.startsWith("UPDATE ")){sqlWrites++;result={columns:[],rows:[],affectedRows:1};}
        else if(args.sql.includes("workflow_connection_test"))result={columns:["workflow_connection_test"],rows:[[1]]};
        else result={columns:["id","label"],rows:[["1",mode==="reflect"?opaque:"Generated one"],["2","Generated two"]]};
        res.setHeader("content-type","application/json");res.end(JSON.stringify({...result,truncated:false,rowLimit:200}));
      };
      if(mode==="hold"&&args.sql.includes(" FROM [dbo].[generated_sample]"))pending=send;else send();
    });
  });await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const sqlDsn="workflow-test-db://127.0.0.1:"+server.address().port+"/"+opaque;
  const pgAddress=new URL("postgresql://127.0.0.1:"+pgPort+"/postgres");pgAddress.username="postgres";Reflect.set(pgAddress,"password",pgPassword);pgAddress.searchParams.set("sslmode","disable");const pgDsn=pgAddress.toString();
  const saved=[];
  const patch=(connection,permissions,projectIds=connection.projectIds)=>api("database","save",{id:connection.id,revision:connection.revision,name:connection.name,engine:connection.engine,permissions,projectIds});
  try{
    await start("",data,{WORKFLOW_TEST_MCP_CATALOG_ONLY:"1"});
    const p=await api("app","add_project",{directory:project});const otherPath=path.join(temporary,"database-other-project");fs.mkdirSync(otherPath);
    const other=await api("app","add_project",{directory:otherPath});
    await page().evaluate(async id=>{await window.workflow.refresh();window.workflow.selectProject(id);await openDatabaseConnections();},p.id);
    let form=page().locator('.database-editor [data-kind="database"]');
    assert.equal(await form.locator('[data-permission="sql"]').isChecked(),false);
    await form.getByLabel("Connection name",{exact:true}).fill("Generated SQL Server");
    await form.getByLabel("Database type",{exact:true}).selectOption("sqlserver");
    await form.getByLabel("Connection string",{exact:true}).fill(sqlDsn);
    await form.getByRole("button",{name:"Test connection",exact:true}).click();
    await form.getByText("Connection test succeeded.",{exact:true}).waitFor();
    assert.equal((await api("database","status")).items.length,0);
    assert.equal(await form.getByLabel("Connection string",{exact:true}).inputValue(),sqlDsn,"successful optional test keeps the draft");
    mode="error";await form.getByRole("button",{name:"Test connection",exact:true}).click();
    await until(()=>form.locator('.dialog-error').textContent().then(text=>text.includes('WF-DB-QUERY')),"failed optional test displayed");
    assert.equal(await form.getByLabel("Connection string",{exact:true}).inputValue(),sqlDsn,"failed optional test keeps the draft saveable");mode="ok";
    await form.locator('[data-permission="schema"]').check();await form.locator('[data-permission="read"]').check();
    await form.getByRole("button",{name:"Save",exact:true}).click();
    await until(async()=>(await api("database","status")).items.length===1,"saved SQL Server capability");
    let sql=(await api("database","status")).items[0];saved.push(sql.id);
    await until(async()=>await form.getByLabel("Connection string",{exact:true}).inputValue()===sqlDsn,"saved connection string can be edited");
    assert.equal(await form.getByLabel("Connection string",{exact:true}).getAttribute("type"),"password");
    await form.getByRole("button",{name:"Show",exact:true}).click();assert.equal(await form.getByLabel("Connection string",{exact:true}).getAttribute("type"),"text");
    await form.getByRole("button",{name:"Hide",exact:true}).click();assert.equal(await form.getByLabel("Connection string",{exact:true}).getAttribute("type"),"password");
    assert(!JSON.stringify(await api("database","status")).includes(sqlDsn));
    if(process.env.WORKFLOW_TEST_DB_SCREENSHOTS==="1"){
      const folder=path.join(__dirname,"../target/database-tools-review/screenshots");fs.mkdirSync(folder,{recursive:true});
      for(const theme of ["dark","light"]){await page().evaluate(theme=>window.workflowTheme.setPreference(theme),theme);await page().locator("#dialog").screenshot({path:path.join(folder,"database-"+theme+".png")});}
    }
    let pgConnection=(await api("database","save",{name:"Generated PostgreSQL",engine:"postgresql",connectionString:pgDsn,permissions:{schema:true,read:true,sql:false},projectIds:[p.id]})).connection;saved.push(pgConnection.id);
    await api("database","test",{id:pgConnection.id,revision:pgConnection.revision,name:pgConnection.name,engine:pgConnection.engine,permissions:pgConnection.permissions,projectIds:pgConnection.projectIds});
    assert.equal((await api("app","state")).databaseConnections,undefined);
    await form.getByRole("button",{name:"Show",exact:true}).click();
    await page().evaluate(()=>{window.__databaseClosedInput=document.querySelector('.database-connection-string');return true;});
    await page().locator("#dialog-footer button").click();
    assert.equal(await page().evaluate(()=>window.__databaseClosedInput.value),"","closing clears the visible string too");
    await page().evaluate(()=>{
      window.__databaseOriginalApi=api;window.__databaseEditReplies=[];
      window.api=async(...args)=>{const result=await window.__databaseOriginalApi(...args);if(args[0]==="database"&&args[1]==="edit")await new Promise(resolve=>window.__databaseEditReplies.push(resolve));return result;};return true;
    });
    try{
      await page().evaluate(id=>openDatabaseConnections(null,id),sql.id);
      await until(()=>page().evaluate(()=>window.__databaseEditReplies.length===1),"held editor response");
      await page().evaluate(()=>{window.__databaseStaleInput=document.querySelector('.database-connection-string');document.querySelector('.database-catalog>button').click();window.__databaseEditReplies.shift()();return true;});
      await until(()=>page().evaluate(()=>!document.querySelector('.database-editor button.primary').disabled),"new editor remains usable after stale response");
      assert.equal(await page().evaluate(()=>window.__databaseStaleInput.value),"");
      assert.equal(await page().locator('.database-connection-string').inputValue(),"","old reveal never fills a new connection");
      await page().evaluate(id=>document.querySelector('[data-id="'+id+'"]').click(),pgConnection.id);
      await until(()=>page().evaluate(()=>window.__databaseEditReplies.length===1),"held response before dialog close");
      await page().evaluate(()=>{window.__databaseStaleInput=document.querySelector('.database-connection-string');return true;});
      await page().locator("#dialog-close").click();
      await page().evaluate(()=>{window.__databaseEditReplies.shift()();return true;});
      assert.equal(await page().evaluate(()=>window.__databaseStaleInput.value),"","late reveal cannot repopulate a closed dialog");
    }finally{await page().evaluate(()=>{window.api=window.__databaseOriginalApi;for(const resolve of window.__databaseEditReplies)resolve();delete window.__databaseOriginalApi;delete window.__databaseEditReplies;delete window.__databaseStaleInput;delete window.__databaseClosedInput;return true;});}
    const offline=[];
    for(const [engine,connectionString]of [["sqlserver","Server=server.example.invalid;Integrated Security=true;TrustServerCertificate=true"],["postgresql","host=server.example.invalid sslmode=disable"]]){
      const args={name:"Generated offline "+engine,engine,connectionString,permissions:{schema:true,read:true,sql:false},projectIds:[p.id]};
      await assert.rejects(api("database","test",args));
      const count=requests.length;const item=(await api("database","save",args)).connection;offline.push(item);saved.push(item.id);
      assert.equal(requests.length,count,"offline save never runs a connectivity test");
      assert.equal((await api("database","edit",{id:item.id,revision:item.revision})).connectionString,connectionString);
      await assert.rejects(api("database","edit",{id:item.id,revision:crypto.randomUUID()}));
    }
    fs.writeFileSync(path.join(project,"provider-mcp-client-fixture"),path.join(__dirname,"mcp-provider-client.cjs"));
    const sessions=[];
    for(const provider of ["codex","claude","copilot"]){
      const session=await api("app","create_session",{projectId:p.id,provider,workspaceMode:"direct",tools:true});sessions.push(session);
      const run=await api("terminal","start",{id:session.id});
      await until(async()=>(await api("terminal","mcp_status",{id:session.id})).catalogRequested,provider+" discovers Database and Fortify tools");
      const catalog=await mcp(session.id,"database_list_connections",{});assert.equal(catalog.result.items.length,4);
      for(const item of offline){
        const failed=await mcp(session.id,"database_schema",{connectionId:item.id});assert(failed.error,"saved untested connection reaches runtime validation");
        assert(!JSON.stringify(failed).includes("server.example.invalid"));
      }
      assert((await mcp(session.id,"database_edit",{id:sql.id,revision:sql.revision})).error,"UI edit access is never an MCP tool");
      const capabilities=await mcp(session.id,"connection_capabilities",{});assert(!capabilities.error);assert.equal(capabilities.result.services.find(s=>s.service==="database").configured,true);assert.equal(capabilities.result.credentialsExportSupported,false);assert(!JSON.stringify(capabilities).includes(opaque)&&!JSON.stringify(capabilities).includes(pgPassword));
      assert(!JSON.stringify(catalog).includes(opaque)&&!JSON.stringify(catalog).includes(pgPassword));
      for(const connection of [sql,pgConnection]){
        const schema=connection.engine==="sqlserver"?"dbo":"public";
        const scope={connectionId:connection.id,schema,object:"generated_sample"};
        const objects=await mcp(session.id,"database_schema",{connectionId:connection.id,schema});assert(objects.result,provider+" object discovery");
        const definition=await mcp(session.id,"database_schema",{connectionId:connection.id,schema,object:"generated_view",definition:true});assert(definition.result&&definition.result.data.rows.length,provider+" view definition");
        if(connection.engine==="postgresql"){assert.equal(objects.result.data.rows.length,200);assert.equal(objects.result.data.nextStart,200);const next=await mcp(session.id,"database_schema",{connectionId:connection.id,schema,start:200});assert(next.result.data.rows.length>0);assert.equal(next.result.data.nextStart,null);}
        const columns=await mcp(session.id,"database_schema",scope);assert(columns.result,provider+" schema");
        const rows=await mcp(session.id,"database_read",{...scope,limit:2});assert(rows.result,provider+" rows");assert.equal(rows.result.data.rows.length,2);
        const before=requests.length;const denied=await mcp(session.id,"database_sql",{connectionId:connection.id,sql:"DELETE FROM generated_sample"});assert(denied.error);
        assert.equal(requests.length,before,"SQL denied before any driver request");
      }
      mode="error";const failed=await mcp(session.id,"database_schema",{connectionId:sql.id,schema:"dbo"});assert(failed.error&&!JSON.stringify(failed).includes(opaque));mode="ok";
      const blocked=await api("app","create_session",{projectId:other.id,provider,workspaceMode:"direct",tools:true});
      await api("terminal","start",{id:blocked.id});await until(()=>fs.existsSync(path.join(data,"leases",blocked.id+".json")),provider+" blocked project lease");
      assert.equal((await mcp(blocked.id,"database_list_connections",{})).result.items.length,0);
      const blockedCapabilities=await mcp(blocked.id,"connection_capabilities",{});assert.equal(blockedCapabilities.result.services.find(s=>s.service==="database").configured,false);
      const count=requests.length;assert((await mcp(blocked.id,"database_read",{connectionId:sql.id,object:"generated_sample"})).error);assert.equal(requests.length,count);
      await api("terminal","stop",{id:blocked.id});
      assert.equal((await api("terminal","attach",{id:session.id})).runId,run.runId,"database calls never replace the provider conversation");
      console.log("PASS "+provider+" discovers tools, reads both engines, rejects SQL/project access, handles driver failure and preserves its run");
    }
    for(const item of offline)await api("database","remove",{id:item.id,revision:item.revision});
    await until(()=>pgServer.getStats().activeConnections===0,"database connections close after each request");
    const owner=sessions[0].id;
    const definitionMarker="Generated definition ".repeat(350);await pg.exec("CREATE FUNCTION generated_definition() RETURNS integer LANGUAGE SQL AS $$ SELECT 1 /* "+definitionMarker+" */ $$;");
    let definitionStart=0,definitionText="",definitionPages=0;
    do{const response=await mcp(owner,"database_schema",{connectionId:pgConnection.id,object:"generated_definition",definition:true,start:definitionStart});assert(response.result);definitionText+=response.result.data.rows[0][0];definitionPages++;definitionStart=response.result.data.nextStart;}while(definitionStart!==null&&definitionPages<10);
    assert(definitionPages>1);assert(definitionText.includes(definitionMarker));
    await pg.exec("CREATE VIEW generated_sensitive AS SELECT "+"'"+pgPassword+"'::text AS label;");
    const masked=await mcp(owner,"database_read",{connectionId:pgConnection.id,object:"generated_sensitive"});assert(masked.result);assert.equal(masked.result.data.rows[0][0],"[redacted]");
    const injection=await mcp(owner,"database_read",{connectionId:pgConnection.id,schema:"public",object:"generated_sample",where:{label:"x'; DROP TABLE generated_sample; --"}});
    assert(injection.result);assert.equal(injection.result.data.rows.length,0);assert.equal((await pg.query("SELECT count(*)::int AS n FROM generated_sample")).rows[0].n,2);
    pgConnection=(await patch(pgConnection,{schema:true,read:true,sql:true})).connection;
    const invalid=await mcp(owner,"database_sql",{connectionId:pgConnection.id,sql:"SELECT FROM"});assert(invalid.error);assert(JSON.stringify(invalid).includes("42601"));assert(!JSON.stringify(invalid).includes(pgPassword));
    const inserted=await mcp(owner,"database_sql",{connectionId:pgConnection.id,sql:"INSERT INTO generated_sample VALUES(3,'Generated three') RETURNING id"});assert(inserted.result);assert.equal((await pg.query("SELECT count(*)::int AS n FROM generated_sample")).rows[0].n,3);
    pgConnection=(await patch(pgConnection,{schema:false,read:true,sql:false})).connection;
    assert((await mcp(owner,"database_schema",{connectionId:pgConnection.id})).error);assert((await mcp(owner,"database_sql",{connectionId:pgConnection.id,sql:"DELETE FROM generated_sample"})).error);
    assert((await mcp(owner,"database_read",{connectionId:pgConnection.id,object:"generated_sample",limit:1})).result);
    sql=(await patch(sql,{schema:true,read:true,sql:true})).connection;
    const beforeWrite=requests.length;assert((await mcp(owner,"database_sql",{connectionId:sql.id,sql:"UPDATE generated_sample SET label='Generated change' WHERE id=1"})).result);assert.equal(sqlWrites,1);assert.equal(requests.length,beforeWrite+1);
    mode="error";const errorCount=requests.length;const uncertain=await mcp(owner,"database_sql",{connectionId:sql.id,sql:"UPDATE generated_sample SET label='Generated failed' WHERE id=1"});assert(uncertain.error);assert(JSON.stringify(uncertain).includes("WF-DB-QUERY"));assert.equal(requests.length,errorCount+1);mode="ok";
    pgConnection=(await patch(pgConnection,{schema:true,read:true,sql:true})).connection;
    for(const [i,session] of sessions.entries()){
      assert((await mcp(session.id,"database_sql",{connectionId:pgConnection.id,sql:"INSERT INTO generated_sample VALUES("+(10+i)+",'Generated provider row') RETURNING id"})).result);
      const count=requests.length;assert((await mcp(session.id,"database_sql",{connectionId:sql.id,sql:"UPDATE generated_sample SET label='Generated provider row' WHERE id=1"})).result);assert.equal(requests.length,count+1);
    }
    pgConnection=(await patch(pgConnection,{schema:true,read:true,sql:false})).connection;
    for(const session of sessions)assert((await mcp(session.id,"database_sql",{connectionId:pgConnection.id,sql:"DELETE FROM generated_sample"})).error);
    mode="reflect";const reflected=await mcp(owner,"database_read",{connectionId:sql.id,object:"generated_sample"});assert(reflected.result&&!JSON.stringify(reflected).includes(opaque));mode="ok";
    const revision=sql.revision;sql=(await patch(sql,{schema:true,read:true,sql:false})).connection;
    await assert.rejects(api("database","remove",{id:sql.id,revision}));
    mode="hold";const held=mcp(owner,"database_read",{connectionId:sql.id,object:"generated_sample"});await until(()=>pending!==null,"held database read");
    await page().evaluate(id=>openDatabaseConnections(null,id),sql.id);
    await page().locator('[data-remove-connection="'+sql.id+'"]').click();
    await page().locator("#dialog").getByRole("button",{name:"Cancel",exact:true}).click();
    assert.equal((await api("database","status")).items.length,2,"cancel leaves both saved connections intact");
    await page().evaluate(()=>openDatabaseConnections());
    await page().locator('[data-remove-connection="'+sql.id+'"]').click();
    await page().locator("#dialog").getByRole("button",{name:"Remove",exact:true}).click();
    await until(async()=>(await api("database","status")).items.length===1,"catalog removal deletes only the selected connection");
    const release=pending;pending=null;mode="ok";release();assert((await held).error,"revocation rejects an in-flight result");
    assert.equal((await api("database","status")).items[0].id,pgConnection.id);
    assert((await mcp(owner,"database_read",{connectionId:sql.id,object:"generated_sample"})).error);
    for(const session of sessions)assert((await mcp(session.id,"database_read",{connectionId:sql.id,object:"generated_sample"})).error);
    await page().locator("#dialog-close").click();
    await stop();await start("",data,{WORKFLOW_TEST_MCP_CATALOG_ONLY:"1"});
    const persisted=(await api("database","status")).items;assert.equal(persisted.length,1);assert.equal(persisted[0].id,pgConnection.id);
    for(const item of persisted)await api("database","remove",{id:item.id,revision:item.revision});
    await stop();
    const prohibited=[opaque,sqlDsn,pgPassword,pgDsn].map(v=>Buffer.from(v));
    function audit(folder){for(const entry of fs.readdirSync(folder,{withFileTypes:true})){const file=path.join(folder,entry.name);if(entry.isDirectory())audit(file);else if(entry.isFile()){let bytes;try{bytes=fs.readFileSync(file);}catch(e){if(e.code==="ENOENT")continue;throw e;}assert(!prohibited.some(secret=>bytes.includes(secret)),"credentials never persist in profile files or transcripts");}}}
    await until(()=>{try{audit(data);return true;}catch(e){if(["EACCES","EBUSY","ENOENT"].includes(e.code))return false;throw e;}},"profile readable for secret audit",15000);
    console.log("PASS PostgreSQL engine query/insert, injection rejection, separate grants, stale revisions, in-flight revocation, vault-only storage, restart and three controlled providers; SQL Server backend fixture is not a real SQL Server engine");
  }finally{
    if(pending){mode="ok";pending();}
    try{for(const item of (await api("database","status")).items||[])await api("database","remove",{id:item.id,revision:item.revision});}catch{}
    await stop();await new Promise(r=>server.close(r));await pgServer.stop();await pg.close();
  }
};
