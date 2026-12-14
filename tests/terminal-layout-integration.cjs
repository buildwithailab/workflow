const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
module.exports=async function({start,stop,api,until,page,temporary}){
  const profile=path.join(temporary,'geometry-profile');
  const inputRoot=path.join(temporary,'geometry-inputs');
  await start('',profile,{WORKFLOW_TEST_INPUT_DIR:inputRoot});
  const window=page();
  try{
    const skip=window.locator('#dialog').getByRole('button',{name:'Skip',exact:true});
    if(await skip.isVisible())await skip.click();
    async function matchesNative(id){
      const screen=await api('terminal','attach',{id,screenOnly:true});
      return window.evaluate(async({id,screen})=>{
        const v=window.workflow.views.get(id);
        if(!v?.ready||v.replaying||v.outputBusy||v.queue.length||v.resizeWork||v.hasPendingInput()||v.seq!==screen.seq)return null;
        const holder=document.createElement('div');holder.style.cssText='position:fixed;left:-100000px;width:12000px;height:6000px';document.body.append(holder);
        const ref=createWorkflowTerminal({cols:screen.cols,rows:screen.rows,scrollback:0});ref.open(holder);
        try{
          await new Promise(resolve=>ref.write(Uint8Array.from(atob(screen.data),c=>c.charCodeAt(0)),resolve));
          const inspect=term=>({cols:term.cols,rows:term.rows,x:term.buffer.active.cursorX,y:term.buffer.active.cursorY,
            lines:Array.from({length:term.rows},(_,i)=>term.buffer.active.getLine(term.buffer.active.baseY+i)?.translateToString(true)||'')});
          const actual=inspect(v.term),expected=inspect(ref);
          return {equal:JSON.stringify(actual)===JSON.stringify(expected),actual,expected,runId:v.runId};
        }finally{ref.dispose();holder.remove();}
      },{id,screen});
    }
    async function aligned(id,label){
      let last;
      await until(async()=>{last=await matchesNative(id);return last?.equal;},label);
      assert(last.equal,label);return last;
    }
    // Replay a partial update over a full-width divider. A narrower emoji
    // table leaves cells from the divider and misplaces the next typed key.
    const painted=await window.evaluate(async()=>{
      const term=createWorkflowTerminal({cols:40,rows:6,scrollback:0});
      const host=document.createElement('div');document.body.append(host);term.open(host);
      try{
        const write=bytes=>new Promise(done=>term.write(bytes,done));
        await write('─'.repeat(40)+'\r\n'+'old footer'.repeat(4)+'\x1b[H');
        const draft='🧪🚀✅界ğI\u0307'.repeat(4);
        const data=new TextEncoder().encode(draft);
        for(let i=0;i<data.length;i+=7)await write(data.subarray(i,i+7));
        await write('x\x1b[K');
        const b=term.buffer.active;
        return {top:b.getLine(0).translateToString(true),bottom:b.getLine(1).translateToString(true),
          x:b.cursorX,y:b.cursorY,widths:[0,2,4,6,8,9].map(i=>b.getLine(0).getCell(i).getWidth())};
      }finally{term.dispose();host.remove();}
    });
    assert.deepEqual(painted,{top:'🧪🚀✅界ğI\u0307'.repeat(4),bottom:'x',x:1,y:1,widths:[2,2,2,2,1,1]});
    const expectedLines=new Map();
    for(const pressure of [false,true])for(const provider of ['codex','claude','copilot','gemini']){
      const directory=path.join(temporary,'geometry-'+provider+(pressure?'-pressure':''));fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory,'source.txt'),'Generated terminal geometry project.\n');
      // Raw interactive providers redraw after PTY resize; canonical echo is not a TUI.
      fs.writeFileSync(path.join(directory,'terminal-layout-fixture'),'');
      if(pressure)fs.writeFileSync(path.join(directory,'terminal-memory-fixture'),'');
      const project=await api('app','add_project',{directory});
      const session=await api('app','create_session',{projectId:project.id,provider,workspaceMode:'direct',tools:false});
      await window.evaluate(async({project,id})=>{await window.workflow.refresh();window.workflow.selectProject(project);window.workflow.selectSession(id,true);setMode('map');},{project:project.id,id:session.id});
      const run=await api('terminal','start',{id:session.id});
      await window.evaluate(async id=>{await window.workflow.refresh();await attach(window.workflow.views.get(id),session(id));},session.id);
      await until(async()=>Buffer.from((await api('terminal','attach',{id:session.id,screenOnly:true})).data,'base64').toString().includes('Ready'),provider+' ready');
      await aligned(session.id,provider+' initial geometry');
      const text=('Generated uzun satir ığüşİ '+provider+(pressure?' 🧪🚀✅ ':' ')).repeat(10)+'LAYOUTTAIL';
      const input=window.locator('[data-id="'+session.id+'"] .xterm-helper-textarea');
      await input.focus();await input.pressSequentially('start ');
      await until(()=>window.evaluate(id=>{const v=window.workflow.views.get(id);return v.inputDraft==='start '&&!v.hasPendingInput();},session.id),provider+' keyboard input ordered');
      if(provider==='claude' && process.platform==='win32'){
        const display=async()=>Buffer.from((await api('terminal','attach',{id:session.id,screenOnly:true})).data,'base64').toString();
        await until(async()=>(await display()).includes('Generated split'),'torn composer painted',3000);
        assert.equal((await api('terminal','activity',{id:session.id,runId:run.runId})).ready,false);
        const original=await api('terminal','attach',{id:session.id,screenOnly:true});
        await until(async()=>{
          const repaired=await matchesNative(session.id);
          return repaired?.equal && repaired.actual.cols===original.cols && repaired.actual.rows===original.rows
            && repaired.actual.lines[0].includes('Ready > start') && !repaired.actual.lines.some(l=>l.includes('auto mode on'));
        },'torn composer repaired with original dimensions and intact input',6000);
        console.log('PASS Claude '+(pressure?'duplicate footer':'split border')+' repaired without resubmission or restart');
      }
      await window.evaluate(({id,text})=>window.workflow.views.get(id).term.paste(text),{id:session.id,text});
      await until(async()=>Buffer.from((await api('terminal','attach',{id:session.id,screenOnly:true})).data,'base64').toString().replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/\s/g,'').includes('LAYOUTTAIL'),provider+' long input echoed');
      await aligned(session.id,provider+' long typed and pasted draft');
      await window.evaluate(id=>{disposeTerminalView(id,true);renderCards();},session.id);
      await aligned(session.id,provider+' recreated renderer retains wrapped input');
      for(const [width,height] of [[520,330],[960,550],[410,260]]){
        await api('app','session_patch',{id:session.id,size:{width,height}});
        await window.evaluate(async()=>{await window.workflow.refresh();setMode('map');});
        await aligned(session.id,provider+' resized draft '+width);
      }
      for(const mode of ['focus','focus','map','focus','grid','focus','map']){
        await window.evaluate(mode=>mode==='focus'?focusCard():setMode(mode),mode);
        await aligned(session.id,provider+' direct layout transition '+mode);
        if(mode==='focus')await until(()=>window.evaluate(id=>{const v=window.workflow.views.get(id);return v.host.contains(document.activeElement)&&v.term.buffer.active.viewportY===v.term.buffer.active.baseY;},session.id),provider+' focused current input without Fit All');
      }
      await window.evaluate(id=>window.workflow.views.get(id).term.input('\x7f\x7fXY',true),session.id);
      await until(async()=>Buffer.from((await api('terminal','attach',{id:session.id,screenOnly:true})).data,'base64').toString().replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/\s/g,'').includes('LAYOUTTAXY'),provider+' edited input echoed');
      await aligned(session.id,provider+' editing after wrapping');
      const log=path.join(inputRoot,provider+'.txt'),before=fs.existsSync(log)?fs.readFileSync(log,'utf8'):'';
      assert.equal(before,(expectedLines.get(provider)||[]).join(''),'typing, paste and view changes never submit input');
      await window.evaluate(id=>window.workflow.views.get(id).term.input('\r',true),session.id);
      const line='start '+text.slice(0,-2)+'XY';
      const lines=[...(expectedLines.get(provider)||[]),line+'\n'];expectedLines.set(provider,lines);
      await until(()=>fs.existsSync(log)&&fs.readFileSync(log,'utf8')===lines.join(''),provider+' input submitted once, intact');
      assert.equal((await api('terminal','attach',{id:session.id,screenOnly:true})).runId,run.runId);
      await api('terminal','stop',{id:session.id,runId:run.runId});
      console.log('PASS '+provider+(pressure?' bounded-screen':' raw-stream')+' long typing/paste, wrapped input, renderer recreation, resize, cursor and exact single submission');
    }
    for(const screenOnly of [false,true])for(const provider of ['codex','claude','copilot','gemini']){
      const directory=path.join(temporary,'redraw-'+provider+(screenOnly?'-screen':''));fs.mkdirSync(directory);
      for(const marker of ['chat-terminal-fixture','terminal-redraw-fixture'])fs.writeFileSync(path.join(directory,marker),'');
      const project=await api('app','add_project',{directory});
      const current=await api('app','create_session',{projectId:project.id,provider,workspaceMode:'direct',tools:false});
      await window.evaluate(async({project,id})=>{await window.workflow.refresh();window.workflow.selectProject(project);window.workflow.selectSession(id,true);setMode('map');},{project:project.id,id:current.id});
      const run=await api('terminal','start',{id:current.id});
      await window.evaluate(async({id,screenOnly})=>{await window.workflow.refresh();await attach(window.workflow.views.get(id),session(id),screenOnly);},{id:current.id,screenOnly});
      await until(async()=>Buffer.from((await api('terminal','attach',{id:current.id,screenOnly:true})).data,'base64').toString().includes('FTR '+provider),provider+' redraw started');
      await window.evaluate(async({id,screenOnly})=>{disposeTerminalView(id,true);renderCards();await attach(window.workflow.views.get(id),session(id),screenOnly);},{id:current.id,screenOnly});
      for(const [width,height] of [[520,330],[960,550],[410,260]]){
        await api('app','session_patch',{id:current.id,size:{width,height}});
        await window.evaluate(async()=>{await window.workflow.refresh();setMode('map');});
        await window.waitForTimeout(45);
      }
      if(screenOnly){
        await until(()=>window.evaluate(id=>window.workflow.views.get(id).host.querySelector('.xterm-rows')?.textContent.includes('Generated redraw'),current.id),provider+' painted streaming body');
        await window.evaluate(id=>{
          const v=window.workflow.views.get(id),original=v.term.write.bind(v.term),paint={frames:0,missing:0,running:true,seen:new Set()};
          v.term.write=(bytes,done)=>setTimeout(()=>original(bytes,done),25);
          const sample=()=>{if(!paint.running)return;paint.frames++;const text=v.host.querySelector('.xterm-rows')?.textContent||'';if(!text.includes('Generated redraw'))paint.missing++;const footer=text.match(/FTR [a-z]+ [0-9]+/);if(footer)paint.seen.add(footer[0]);requestAnimationFrame(sample);};
          requestAnimationFrame(sample);v.fixturePaint={paint,original};
        },current.id);
        await window.waitForTimeout(650);
        const paint=await window.evaluate(id=>{const v=window.workflow.views.get(id),p=v.fixturePaint;p.paint.running=false;v.term.write=p.original;delete v.fixturePaint;return {frames:p.paint.frames,missing:p.paint.missing,updates:p.paint.seen.size};},current.id);
        assert(paint.frames>=5,'the real renderer painted enough frames to observe blinking');
        assert.equal(paint.missing,0,provider+' streaming body must remain painted while the next screen is parsed: '+JSON.stringify(paint));
        assert(paint.updates>=2,'rendering continues to show new frames instead of freezing the old screen');
        console.log('PASS '+provider+' slow rendering: '+paint.frames+' observed paints, zero blank frames, '+paint.updates+' visible updates');
      }
      fs.writeFileSync(path.join(directory,'redraw-release'),'');
      // ConPTY can deliver the draft and the final footer in separate reads.
      // Comparing the two parsers before the last row arrives races the fixture.
      await until(async()=>{
        const frame=await api('terminal','attach',{id:current.id,screenOnly:true});
        const text=Buffer.from(frame.data,'base64').toString();
        return text.includes('REDRAW-DONE') && text.includes('FTR '+provider+' DONE');
      },provider+' final draft and footer received');
      const result=await aligned(current.id,provider+' cursor-relative footer redraw');
      await until(()=>window.evaluate(id=>window.workflow.views.get(id).host.querySelector('.xterm-rows')?.textContent.includes('REDRAW-DONE'),current.id),provider+' final redraw is visibly painted');
      assert.equal(result.actual.lines.filter(line=>line.includes('FTR '+provider)).length,1,'old footer is erased instead of accumulating');
      assert.equal(result.actual.lines.filter(line=>line.includes('REDRAW-DONE')).length,1);
      assert.equal(result.runId,run.runId,'redraws do not restart the provider');
      assert.equal(fs.readFileSync(path.join(inputRoot,provider+'.txt'),'utf8'),expectedLines.get(provider).join(''),'redraw and reattachment never submit input');
      await api('terminal','stop',{id:current.id,runId:run.runId});
      console.log('PASS '+provider+(screenOnly?' screen':' raw')+' streaming cursor-relative footer redraw, reattachment and resizing without stale duplicate rows');
    }
  }finally{await stop();}
};
