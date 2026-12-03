'use strict';
// Shared Chat presentation/lifecycle contract on WKWebView and real macOS PTYs.
// Provider processes, histories and projects are generated controlled fixtures.
const assert=require('node:assert/strict');assert.equal(process.platform,'darwin');
const fs=require('node:fs'),path=require('node:path');
const {Native,until,page,bind}=require('./macos-chat-permissions.cjs');
const h=new Native('Chat presentation');
let stage='shared native contract';
const prototype=Object.getPrototypeOf(h.page());
prototype.isEnabled=function(){return this.h.eval(`(()=>{const found=${this.expression};return found.length===1&&!found[0].disabled})()`);};
prototype.textContent=function(){return this.h.eval(`(${this.expression})[0]?.textContent??''`);};
require('./chat-presentation-integration.cjs')({
 start:()=>h.start(),stop:()=>h.stop(),api:(...args)=>h.api(...args),until,
 page:()=>page(h),temporary:h.directory,data:h.data
}).then(async()=>{
 stage='large table fallback';await h.start();
 const table=['| Generated | Value |','| --- | --- |',...Array.from({length:800},(_,i)=>'| Generated '+i+' | '+i+' |')].join('\n');
 const result=await h.eval(`(()=>{const text=${JSON.stringify(table)},node=renderChatText(text);document.body.append(node);const pre=node.querySelector('pre'),result={tables:node.querySelectorAll('table').length,cells:node.querySelectorAll('th,td').length,exact:pre?.textContent===text,lines:pre?.textContent.split(String.fromCharCode(10)).length,whiteSpace:pre?getComputedStyle(pre).whiteSpace:null,overflow:pre?getComputedStyle(pre).overflowX:null};node.remove();return result})()`);
 assert.deepEqual(result,{tables:0,cells:0,exact:true,lines:802,whiteSpace:'pre',overflow:'auto'});
 console.log('PASS Mac 800-row table preserves all 802 source lines with bounded DOM and horizontal scrolling');
 stage='plain aligned columns';
 for(const text of ['Name       Count\nGenerated      2\nSecond        17','Name\tCount\nGenerated\t2\nSecond\t17']){
  const result=await h.eval(`(()=>{const text=${JSON.stringify(text)},node=renderChatText(text);document.body.append(node);const pre=node.querySelector('pre'),result={exact:pre?.textContent===text,whiteSpace:pre?getComputedStyle(pre).whiteSpace:null};node.remove();return result})()`);
  assert.deepEqual(result,{exact:true,whiteSpace:'pre'});
 }
 console.log('PASS native Mac aligned columns preserve spaces, tabs and hard line breaks');
 stage='oversized draft before paste';
 for(const provider of ['codex','claude','copilot']){
  const directory=path.join(h.directory,'oversized-'+provider);fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory,'chat-terminal-fixture'),'');fs.writeFileSync(path.join(directory,'chat-draft-mode.txt'),'normal');
  const project=await h.api('app','add_project',{directory}),session=await h.api('app','create_session',{projectId:project.id,provider,workspaceMode:'direct',tools:false});
  await h.api('history','bind',{id:session.id,conversationId:bind(h,session)});
  const wire=path.join(h.data,'test-input',provider+'-draft-wire.bin');fs.rmSync(wire,{force:true});
  const run=await h.api('terminal','start',{id:session.id}),ticket=await until(async()=>(await h.api('chat','interaction',{id:session.id})).ticket,'oversized generated draft ready');
  await assert.rejects(h.api('chat','send',{id:session.id,...ticket,text:Array.from({length:320},(_,i)=>'Generated row '+i).join('\n')}),/bütünüyle doğrulanamayacak/);
  assert.equal(fs.existsSync(wire),false,'reject oversized drafts before any provider input');
  assert((await h.api('chat','interaction',{id:session.id})).ticket,'a rejected oversized draft must leave the empty provider ready');
  await h.api('terminal','stop',{id:session.id,runId:run.runId});
 }
 console.log('PASS all three native providers reject a 320-line draft before paste and retain readiness');
 stage='switching Chat during stop';
 for(const provider of ['codex','claude','copilot']){
  const directory=path.join(h.directory,'switch-stop-'+provider);fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory,'chat-terminal-fixture'),'');
  const project=await h.api('app','add_project',{directory}),sessions=[];
  for(let i=0;i<2;i++){
   const session=await h.api('app','create_session',{projectId:project.id,provider,workspaceMode:'direct',tools:false});
   await h.api('history','bind',{id:session.id,conversationId:bind(h,session)});
   const run=await h.api('terminal','start',{id:session.id});
   await until(async()=>(await h.api('chat','interaction',{id:session.id})).ticket,'switch-stop generated provider ready');
   sessions.push({session,run});await h.select(session.id);await page(h).locator('#session-chat-view').click();
   await page(h).locator('#chat-input').fill('Generated draft '+i);
  }
  const [first,second]=sessions;await h.select(first.session.id);
  const view=await h.eval(`(async()=>{const pending=stopChatSession();window.workflow.selectSession(${JSON.stringify(second.session.id)},true);await pending;return {focus:focusId,shown:shownChatId,firstDraft:chatView(${JSON.stringify(first.session.id)}).draft,secondDraft:chatView(${JSON.stringify(second.session.id)}).draft}})()`);
  assert.deepEqual(view,{focus:second.session.id,shown:second.session.id,firstDraft:'Generated draft 0',secondDraft:'Generated draft 1'});
  const state=await h.api('app','state');assert(!state.active.some(run=>run.id===first.session.id));
  assert.equal((await h.api('terminal','attach',{id:second.session.id})).runId,second.run.runId);
  await h.api('terminal','stop',{id:second.session.id,runId:second.run.runId});
 }
 assert.deepEqual((await h.api('app','state')).active,[]);await h.stop();
 console.log('PASS all three native Chat stop requests retain the original run while switching sessions, preserving peer runs and both drafts');
}).catch(error=>{
 const line=/tests[\\/]chat-presentation-integration\.cjs:(\d+)/.exec(error.stack||'')?.[1];
 console.error('FAIL Mac Chat presentation at '+stage+' ('+error.name+(line?', contract line '+line:'')+'); generated history and input omitted');process.exitCode=1;
}).finally(()=>h.teardown());
