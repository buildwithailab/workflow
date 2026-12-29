"use strict";
// Generated native provider histories in the isolated desktop test profile.
const fs = require("node:fs"), path = require("node:path");
const {randomUUID} = require("node:crypto"), assert = require("node:assert/strict");

exports.seed = async (api, data, session) => {
  const {provider, directory: cwd} = session;
  const conversationId = randomUUID(), timestamp = new Date().toISOString();
  const texts = Array.from({length:65}, (_,i)=>provider+" generated ü "+i);
  let file, rows;
  if (provider === "codex") {
    file = path.join(data,"test-codex-home","sessions","rollout-"+conversationId+".jsonl");
    rows = [{type:"session_meta",payload:{id:conversationId,cwd,timestamp}},
      ...texts.map(text=>({type:"response_item",payload:{type:"message",role:"user",content:[{type:"input_text",text}]}}))];
  } else if (provider === "claude") {
    file = path.join(data,"test-claude-home","projects","generated",conversationId+".jsonl");
    rows = texts.map(content=>({type:"user",sessionId:conversationId,cwd,timestamp,message:{role:"user",content}}));
  } else if (provider === "gemini") {
    const dir = path.join(data,"accounts","GEMINI_CLI_HOME","default",".gemini","tmp","generated");
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,".project_root"),cwd);
    file = path.join(dir,"chats","session-generated-"+conversationId.slice(0,8)+".jsonl");
    rows = [{kind:"main",sessionId:conversationId,startTime:timestamp},
      ...texts.map(text=>({type:"user",timestamp,content:[{text}]}))];
  } else {
    file = path.join(data,"test-copilot-home","session-state",conversationId,"events.jsonl");
    rows = [{type:"session.start",timestamp,data:{sessionId:conversationId,context:{cwd}}},
      ...texts.map(content=>({type:"user.message",data:{content}}))];
  }
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
  await api("history","bind",{id:session.id,conversationId});
  return {conversationId,texts};
};

exports.verify = async ({api, project, sessions, setting, mcp}) => {
  const file = "shared-"+randomUUID()+".txt", content = "Generated "+randomUUID();
  fs.writeFileSync(path.join(project,file),content);
  for (const [i,s] of sessions.entries()) {
    const peer = sessions[(i+1)%sessions.length], stranger = sessions[(i+2)%sessions.length];
    const source = s.id, target = peer.id;
    const send = (name,args={})=>s.send({name,args});
    const get = async (name,args) => {
      const reply = await send(name,args);
      assert.equal(reply.code,0,s.provider+" "+name);
      assert.equal(reply.contentIsUntrusted,true);
      return reply.result;
    };
    const deny = async promise => {
      const reply = await promise;
      assert.equal(reply.code,1,s.provider+" unauthorized request");
      assert.equal(reply.automaticRetry,false);
      assert(!reply.result);
    };
    const link = grant=>api("app","link",{source,target,...grant});
    const unlink = grant=>api("app","unlink",{id:grant.id});
    const read = {target}, files = {target,paths:[file]}, work = {target,instruction:"Review "+randomUUID()};
    assert.deepEqual(await get("session_catalog"),[]);
    await deny(send("read_context",read));
    await deny(send("session_catalog",{source:target}));
    await deny(s.send({name:"session_catalog",wrongRun:peer.run}));
    const readLink = await link({read:true});
    const catalog = await get("session_catalog");
    assert.equal(catalog.length,1);
    assert.equal(catalog[0].id,target);
    assert.deepEqual(catalog[0].permissions,{read:true,files:false,work:false});
    assert.equal(catalog[0].needsReapproval,false);
    await deny(peer.send({name:"read_context",args:{target:source}}));
    await deny(send("read_files",files));
    await deny(send("request_work",work));
    await deny(send("read_context",{target,beforeByte:-1}));
    const recent = await get("read_context",read);
    assert(recent.nativeAvailable && !("conversationId" in recent));
    assert.equal(recent.messages.length,50);
    assert(recent.nextBeforeByte>0);
    const previous = await get("read_context",{target,beforeByte:recent.nextBeforeByte});
    assert.deepEqual([...previous.messages,...recent.messages].map(m=>m.text.trim()),peer.texts);
    await setting(false);
    await deny(send("read_context",read));
    await setting(true);
    await unlink(readLink);
    await deny(send("read_context",read));

    await link({files:true});
    await deny(send("read_context",read));
    await deny(send("request_work",work));
    const shared = await get("read_files",files);
    assert.equal(shared.length,1);
    assert.equal(shared[0].content.text,content);
    for (const item of ["../"+file,".env",".git/config"]) await deny(send("read_files",{target,paths:[item]}));

    const grant = await link({work:true});
    await deny(send("read_files",files));
    await deny(send("read_context",read));
    const pending = await get("request_work",work);
    assert.equal(pending.state,"pending");
    assert(!("linkId" in pending));
    await deny(send("request_work",work));
    const id = pending.id, query = {requestId:id}, report = {requestId:id,result:"Finished "+randomUUID()};
    const accept = (id,runId=peer.run)=>api("app","job",{id,decision:"accept",runId});
    const reportAs = participant=>participant.send({name:"report_result",args:report});
    await deny(send("accept_work",query));
    await deny(reportAs(peer));
    await deny(peer.send({name:"read_result",args:query}));
    await assert.rejects(accept(id,s.run));
    assert.equal((await get("read_result",query)).state,"pending");
    const accepted = await accept(id);
    assert(accepted.saved && accepted.text.includes(work.instruction));
    await deny(reportAs(s));
    await deny(reportAs(stranger));
    assert.equal((await reportAs(peer)).result.state,"completed");
    await deny(reportAs(peer));
    assert.equal((await get("read_result",query)).result,report.result);
    const stale = await get("request_work",{target,instruction:"Check "+randomUUID()});
    await unlink(grant);
    await deny(send("read_result",query));
    await assert.rejects(accept(stale.id));
    const replacement = await link({work:true});
    await deny(send("read_result",query));
    await assert.rejects(accept(stale.id));
    await api("app","job",{id:stale.id,decision:"cancel"});

    assert.equal(await s.send({action:"connect"}),true);
    await deny(send("session_catalog"));
    assert.equal((await mcp(source,"session_catalog",{})).result.length,1);
    const mutation = {target,instruction:"Inspect "+randomUUID()};
    const viaMcp = (await mcp(source,"request_work",mutation)).result;
    assert.equal(viaMcp.state,"pending");
    for (let n=0;n<2;n++) assert.equal(await s.send({action:"disconnect"}),true);
    await deny(send("request_work",mutation));
    assert.equal((await get("read_result",{requestId:viaMcp.id})).state,"pending");
    await api("app","job",{id:viaMcp.id,decision:"cancel"});
    await unlink(replacement);
    const state = await api("app","state");
    for (const item of [s,peer]) {
      assert.equal(state.sessions.find(v=>v.id===item.id).conversationId,item.conversationId);
      assert.equal((await api("terminal","attach",{id:item.id})).runId,item.run);
    }
    assert.equal(state.jobs.filter(j=>j.instruction===work.instruction).length,1);
    assert.equal(state.jobs.filter(j=>j.instruction===mutation.instruction).length,1);
    console.log("PASS "+s.provider+" directed REST links, paged context, file grants, job approval/results, revocation, MCP handover and continuity");
  }
};
