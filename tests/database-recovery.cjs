"use strict";
// Synthetic disposable profiles only; no real connection strings or databases.
const fs=require("node:fs"),path=require("node:path"),http=require("node:http"),assert=require("node:assert/strict"),{randomUUID}=require("node:crypto");
const records=require("./profile-records.cjs");
const {isDeepStrictEqual}=require("node:util");
module.exports=async function({start,stop,api,mcp,until,page,temporary,data,project}){
  const marker=randomUUID();let requests=0;
  const server=http.createServer((req,res)=>{let body="";req.on("data",bytes=>body+=bytes);req.on("end",()=>{requests++;JSON.parse(body);assert.ok(req.url==="/"+marker,"request stays on the generated database endpoint");res.setHeader("content-type","application/json");res.end(JSON.stringify({columns:["schema_name","object_name","object_type"],rows:[["dbo","generated_sample","BASE TABLE"]],truncated:false,rowLimit:200}));});});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const dsn="workflow-test-db://127.0.0.1:"+server.address().port+"/"+marker;
  const status=()=>api("database","status"),window=()=>page(),dialog=()=>window().locator("#dialog");
  const form=()=>window().locator('.database-editor [data-kind="database"]');
  const open=selected=>window().evaluate(async selected=>{await window.workflow.refresh();await openDatabaseConnections(null,selected);},selected);
  const byName=(value,name)=>value.items.find(item=>item.name===name);
  const cleanupRows=new Map();
  const remember=()=>{const rows=records.read(data).databaseConnections;if(Array.isArray(rows))for(const row of rows)if(row?.credentialId&&row?.id&&row?.revision&&typeof row.permissions?.schema==="boolean")cleanupRows.set(row.id,row);};
  let healthy,repaired,projectRecord,badRaw,unknown;
  try{
    fs.writeFileSync(path.join(project,"provider-mcp-client-fixture"),path.join(__dirname,"mcp-provider-client.cjs"));
    await start("",data,{WORKFLOW_TEST_MCP_CATALOG_ONLY:"1"});
    projectRecord=await api("app","add_project",{directory:project});
    const save=name=>api("database","save",{name,engine:"sqlserver",connectionString:dsn,permissions:{schema:true,read:true,sql:false},projectIds:[projectRecord.id]});
    healthy=(await save("Generated healthy")).connection;
    const damaged=(await save("Generated repair")).connection;
    await stop();
    remember();
    const stored=records.read(data),rows=stored.databaseConnections;
    badRaw={...rows.find(item=>item.id===damaged.id),permissions:{schema:"legacy",read:true,sql:true}};
    unknown={id:randomUUID(),name:"Server="+marker,engine:"sqlserver",credentialId:randomUUID(),revision:randomUUID(),permissions:{sql:true},projectIds:[projectRecord.id],unknownFormat:marker};
    stored.databaseConnections=[rows.find(item=>item.id===healthy.id),badRaw,null,unknown];records.write(data,stored);
    await start("",data,{WORKFLOW_TEST_MCP_CATALOG_ONLY:"1"});
    let current=await status();assert.equal(current.items.length,1);assert.equal(current.invalidItems.length,3);
    assert(!JSON.stringify(current).includes(marker));assert.equal(current.items[0].id,healthy.id);
    assert.equal((await api("app","state")).databaseConnections,undefined);assert.equal((await api("app","state")).databaseRecoveryHolds,undefined);
    assert.ok(isDeepStrictEqual(records.read(data).databaseConnections.slice(1),[badRaw,null,unknown]),"reading preserves every invalid raw record");
    const oldKey=current.invalidItems.find(item=>item.name==="Generated repair").recoveryKey;
    healthy=(await api("database","save",{...healthy,name:"Generated healthy updated",connectionString:""})).connection;
    remember();
    await assert.rejects(api("database","recover_edit",{recoveryKey:oldKey}));
    assert.ok(isDeepStrictEqual(records.read(data).databaseConnections.filter(item=>item?.id!==healthy.id),[badRaw,null,unknown]),"unrelated save preserves invalid rows");
    const beforeCollision=records.read(data).databaseConnections;
    await assert.rejects(api("database","save",{name:healthy.id,engine:"sqlserver",connectionString:dsn,permissions:{schema:true,read:false,sql:false},projectIds:[projectRecord.id]}));
    assert.ok(isDeepStrictEqual(records.read(data).databaseConnections,beforeCollision),"rejected identity collision leaves every record intact");
    const sessions=[];
    for(const provider of ["codex","claude","copilot"]){
      const session=await api("app","create_session",{projectId:projectRecord.id,provider,workspaceMode:"direct",tools:true});const run=await api("terminal","start",{id:session.id});sessions.push({session,run});
      await until(async()=>(await api("terminal","mcp_status",{id:session.id})).catalogRequested,provider+" database tool discovery");
      const listed=await mcp(session.id,"database_list_connections",{});assert.equal(listed.result.items.length,1);assert.equal(listed.result.items[0].id,healthy.id);assert(!JSON.stringify(listed).includes(marker));
      assert((await mcp(session.id,"database_schema",{connectionId:healthy.id})).result);
      assert((await mcp(session.id,"database_schema",{connectionId:damaged.id})).error);
      const caps=await mcp(session.id,"connection_capabilities",{});assert(caps.result.services.find(item=>item.service==="database").configured);
      assert(!JSON.stringify(caps).includes(marker));
      console.log("PASS "+provider+" valid Database tool access survives mixed invalid records; invalid capability is denied");
    }
    current=await status();let invalid=current.invalidItems.find(item=>item.name==="Generated repair");const before=requests;
    await open(invalid.recoveryKey);
    await until(async()=>await form().getByLabel("Connection string",{exact:true}).inputValue()===dsn,"owned repair string is available in the explicit UI only");
    assert.equal(requests,before,"opening recovery never attempts a database connection");
    for(const permission of ["schema","read","sql"])assert.equal(await form().locator('[data-permission="'+permission+'"]').isChecked(),false);
    assert.equal(await form().locator('[data-project-id="'+projectRecord.id+'"]').isChecked(),false);
    // Delay a genuinely nonempty vault response until the editor is closed.
    await window().evaluate(()=>{window.__dbRecoveryApi=api;window.__dbRecoveryReplies=[];window.api=async(...args)=>{const result=await window.__dbRecoveryApi(...args);if(args[0]==="database"&&args[1]==="recover_edit")await new Promise(resolve=>window.__dbRecoveryReplies.push(resolve));return result;};});
    try{
      await open(invalid.recoveryKey);await until(()=>window().evaluate(()=>window.__dbRecoveryReplies.length===1),"held owned recovery read");
      await window().evaluate(()=>{window.__dbRecoveryField=document.querySelector('.database-connection-string');});await window().locator("#dialog-close").click();
      await window().evaluate(()=>window.__dbRecoveryReplies.shift()());
      await window().evaluate(()=>new Promise(resolve=>setTimeout(resolve,50)));
      assert.ok(await window().evaluate(()=>window.__dbRecoveryField.value===""),"closed editor never receives a delayed secret");assert.equal(await dialog().isVisible(),false);
    }finally{await window().evaluate(()=>{window.api=window.__dbRecoveryApi;for(const reply of window.__dbRecoveryReplies)reply();delete window.__dbRecoveryApi;delete window.__dbRecoveryReplies;delete window.__dbRecoveryField;});}
    await open(invalid.recoveryKey);await until(async()=>await form().getByLabel("Connection string",{exact:true}).inputValue()===dsn,"owned editor reopened");
    await form().getByLabel("Connection name",{exact:true}).fill("Generated repaired");
    await form().locator('[data-permission="schema"]').check();await form().locator('[data-permission="read"]').check();await form().locator('[data-project-id="'+projectRecord.id+'"]').check();
    await form().getByRole("button",{name:"Save",exact:true}).click();
    await until(async()=>!!byName(await status(),"Generated repaired"),"explicit repair saved");
    await until(async()=>await window().locator('.database-entry-invalid').count()===2,"fresh recovery catalog after repair");
    current=await status();repaired=byName(current,"Generated repaired");assert.equal(current.items.length,2);assert.equal(current.invalidItems.length,2);
    remember();
    assert.ok((await api("database","edit",{id:healthy.id,revision:healthy.revision})).connectionString===dsn,"healthy credential is preserved");
    assert.ok(isDeepStrictEqual(records.read(data).databaseConnections.filter(item=>item?.id!==healthy.id&&item?.id!==repaired.id),[null,unknown]),"repair preserves other invalid rows");
    for(const {session,run}of sessions){
      assert.equal((await mcp(session.id,"database_list_connections",{})).result.items.length,2);
      assert((await mcp(session.id,"database_schema",{connectionId:repaired.id})).result);
      assert.equal((await api("terminal","attach",{id:session.id})).runId,run.runId);
    }
    current=await status();await open(current.invalidItems[0].recoveryKey);
    await window().locator('[data-remove-recovery="'+current.invalidItems[0].recoveryKey+'"]').click();await dialog().getByRole("button",{name:"Cancel",exact:true}).click();
    assert.equal((await status()).invalidItems.length,2,"cancel preserves the selected invalid record");
    for(let remaining=2;remaining>0;remaining--){
      current=await status();await open();await window().locator('[data-remove-recovery="'+current.invalidItems[0].recoveryKey+'"]').click();
      await dialog().getByRole("button",{name:"Remove",exact:true}).click();await until(async()=>(await status()).invalidItems.length===remaining-1,"one invalid record removed");
      await until(async()=>await window().locator('.database-entry-invalid').count()===remaining-1,"successive removal refreshes recovery keys");
      assert.equal((await status()).items.length,2);
    }
    await window().locator("#dialog-close").click();
    await stop();await start("",data,{WORKFLOW_TEST_MCP_CATALOG_ONLY:"1"});
    current=await status();assert.equal(current.invalidItems.length,0);assert.equal(current.items.length,2);assert.equal((await api("app","state")).active.length,0);
    for(const connection of current.items)assert.ok((await api("database","edit",{id:connection.id,revision:connection.revision})).connectionString===dsn,"credential persists across restart");
    for(const connection of current.items)await api("database","remove",{id:connection.id,revision:connection.revision});
    cleanupRows.clear();
    // A malformed top-level value is retained until explicitly acted on.
    await stop();const malformed=records.read(data);malformed.databaseConnections={unrecognized:marker};records.write(data,malformed);
    await start("",data,{WORKFLOW_TEST_MCP_CATALOG_ONLY:"1"});current=await status();assert.equal(current.items.length,0);assert.equal(current.invalidItems.length,1);
    assert.ok(isDeepStrictEqual(records.read(data).databaseConnections,{unrecognized:marker}),"malformed root is retained");
    await open();await form().getByLabel("Connection name",{exact:true}).fill("Generated catalog repair");await form().getByLabel("Database type",{exact:true}).selectOption("sqlserver");await form().getByLabel("Connection string",{exact:true}).fill(dsn);
    const add=window().locator('.database-catalog>button');assert.equal(await add.isDisabled(),true);
    await form().getByRole("button",{name:"Test connection",exact:true}).click();await form().getByText("Connection test succeeded.",{exact:true}).waitFor();assert.equal(await add.isDisabled(),true,"test preserves disabled new-row control");
    assert.ok(isDeepStrictEqual(records.read(data).databaseConnections,{unrecognized:marker}),"optional test preserves malformed catalog");
    await form().getByRole("button",{name:"Save",exact:true}).click();await until(async()=>(await status()).items.length===1,"explicit malformed catalog repair");
    remember();
    assert.equal((await status()).invalidItems.length,0);assert.equal(await window().locator('.database-catalog>button').isDisabled(),false);
    const audit=JSON.stringify(records.read(data));assert(!audit.includes(dsn));
    console.log("PASS native Database record repair, offline raw preservation, fresh locators, explicit grants, cancel/remove, late closed editor and restart; malformed catalog needs explicit action");
  }finally{
    try{let current=await status();for(const item of current.items)await api("database","remove",{id:item.id,revision:item.revision});while((current=await status()).invalidItems.length)await api("database","recover_remove",{recoveryKey:current.invalidItems[0].recoveryKey});}catch{}
    await stop();
    // Retry cleanup only for known generated slots after an interrupted test.
    // Do not enumerate or alter unrelated system credentials.
    if(cleanupRows.size){
      const fallback=records.read(data);fallback.databaseConnections=[...cleanupRows.values()];delete fallback.databaseRecoveryHolds;records.write(data,fallback);
      try{await start("",data,{WORKFLOW_TEST_MCP_CATALOG_ONLY:"1"});for(const item of (await status()).items)await api("database","remove",{id:item.id,revision:item.revision});}finally{await stop();}
    }
    await new Promise(resolve=>server.close(resolve));
  }
};
