// Real local Git smart-HTTP pushes; all repositories, tokens and accounts are
// generated in the harness's private temporary directory. No external pushes.
module.exports=async function({start,stop,api,mcp,until,temporary,project,data,exe}){
  const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),http=require('node:http'),assert=require('node:assert/strict'),crypto=require('node:crypto');
  const gitExe=process.env.WORKFLOW_TEST_GIT||'git';
  const env=Object.fromEntries(['PATH','SystemRoot','ComSpec','PATHEXT','TEMP','TMP'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  env.HOME=path.join(temporary,'git-home');fs.mkdirSync(env.HOME);
  env.USERPROFILE=env.HOME;env.GIT_TERMINAL_PROMPT='0';env.GIT_CONFIG_NOSYSTEM='1';env.GIT_CONFIG_GLOBAL=path.join(temporary,'empty-git-config');
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL,'');
  const git=(directory,args)=>cp.execFileSync(gitExe,args,{cwd:directory,env,encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true}).trim();
  const root=path.join(temporary,'git-server'),bare=path.join(root,'scm','DEMO','sample.git');fs.mkdirSync(path.dirname(bare),{recursive:true});
  git(temporary,['init','--bare',bare]);git(bare,['config','http.receivepack','true']);
  git(project,['init','--initial-branch=feature']);git(project,['config','user.name','Generated test author']);git(project,['config','user.email','generated@localhost']);
  const secret=crypto.randomBytes(32).toString('hex'),requests=[],children=new Set(),sessions=[];
  let mode='ok',foreignCalls=0,hold=null;
  const foreign=http.createServer((q,s)=>{foreignCalls++;s.end('Generated unrelated destination');});await new Promise(r=>foreign.listen(0,'127.0.0.1',r));
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    const authorized=req.headers.authorization==='Bearer '+secret;
    requests.push({method:req.method,path:url.pathname,authorized});
    if(!authorized){res.writeHead(401,{'WWW-Authenticate':'Bearer realm="Generated Git fixture"'});res.end();return;}
    if(url.pathname==='/bitbucket/rest/api/1.0/users'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({values:[{displayName:'Generated identity'}],isLastPage:true}));return;}
    if(mode==='401'||mode==='403'){res.writeHead(Number(mode));res.end('Generated refusal');return;}
    if(mode==='redirect'){res.writeHead(302,{Location:'http://127.0.0.1:'+foreign.address().port+'/'});res.end();return;}
    if(mode==='hold'){hold=()=>res.end();return;}
    if(!url.pathname.startsWith('/bitbucket/scm/DEMO/sample.git/')){res.writeHead(404);res.end();return;}
    const chunks=[];let bytes=0;
    for await(const chunk of req){bytes+=chunk.length;if(bytes>8*1024*1024){res.writeHead(413);res.end();return;}chunks.push(chunk);}
    const body=Buffer.concat(chunks);
    const child=cp.spawn(gitExe,['http-backend'],{cwd:root,windowsHide:true,env:{...env,GIT_PROJECT_ROOT:root,GIT_HTTP_EXPORT_ALL:'1',REQUEST_METHOD:req.method,PATH_INFO:url.pathname.slice('/bitbucket'.length),QUERY_STRING:url.search.slice(1),CONTENT_TYPE:req.headers['content-type']||'',CONTENT_LENGTH:String(body.length),REMOTE_USER:'generated',REMOTE_ADDR:'127.0.0.1',HTTP_GIT_PROTOCOL:req.headers['git-protocol']||''},stdio:['pipe','pipe','ignore']});
    children.add(child);child.stdin.on('error',()=>{});child.stdin.end(body);
    const out=[];let length=0;child.stdout.on('data',chunk=>{length+=chunk.length;if(length>8*1024*1024)child.kill();else out.push(chunk);});
    child.on('error',()=>{if(!res.headersSent){res.writeHead(500);res.end();}});
    child.on('close',()=>{children.delete(child);if(res.destroyed)return;const all=Buffer.concat(out);let end=all.indexOf('\r\n\r\n'),skip=4;if(end<0){end=all.indexOf('\n\n');skip=2;}if(end<0){res.writeHead(500);res.end();return;}
      const headers=all.subarray(0,end).toString('utf8').split(/\r?\n/);let status=200;
      for(const line of headers){const at=line.indexOf(':');if(at<0)continue;const name=line.slice(0,at),value=line.slice(at+1).trim();if(name.toLowerCase()==='status')status=Number(value.split(' ')[0]);else res.setHeader(name,value);}
      res.writeHead(status);res.end(all.subarray(end+skip));
    });
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port+'/bitbucket';
  const remote=base+'/scm/DEMO/sample.git';
  git(project,['remote','add','origin',remote]);
  const stale=crypto.randomBytes(24).toString('hex');
  git(project,['config','credential.'+remote+'.helper',"!printf '%s\\n' username=generated password="+stale]);
  git(project,['config','http.'+remote+'.extraHeader','Authorization: Bearer '+stale]);
  git(project,['config','push.followTags','true']);git(project,['config','remote.origin.mirror','true']);
  // The hook itself has no credential. A nested credential-fill must not be
  // able to use the private broker belonging to the real Git HTTP transport.
  const hook=path.join(project,'.git/hooks/pre-push');
  fs.writeFileSync(hook,'#!/bin/sh\nprintf "ran\\n" >> hook-ran\ncase "$GIT_CONFIG_PARAMETERS" in *Bearer*) printf "bad\\n" > hook-env-failed;; esac\nprintf '+"'capability[]=authtype\\nprotocol=http\\nhost=127.0.0.1:"+server.address().port+"\\npath=bitbucket/scm/DEMO/sample.git\\n\\n'"+' | git credential fill > hook-extraction 2>/dev/null || true\n',{mode:0o700});
  const commit=provider=>{fs.writeFileSync(path.join(project,'generated-change.txt'),'Generated '+provider+' '+crypto.randomUUID()+'\n');git(project,['add','generated-change.txt']);git(project,['commit','-m','Generated local authentication test']);return git(project,['rev-parse','HEAD']);};
  const clean=body=>assert(!JSON.stringify(body).includes(secret),'no credential may appear in the model-visible response');
  const call=async(s,args)=>{const result=await mcp(s.id,'bitbucket_git_push',args);clean(result);return result;};
  try{
    await start();await api('atlassian','save',{kind:'bitbucket',baseUrl:base,token:secret});
    const p=await api('app','add_project',{directory:project});
    for(const provider of ['codex','claude','copilot']){
      const session=await api('app','create_session',{projectId:p.id,provider,workspaceMode:'direct',tools:true});sessions.push(session);
      const run=await api('terminal','start',{id:session.id});await until(()=>fs.existsSync(path.join(data,'leases',session.id+'.json')),'native tool lease');
      const capabilities=await mcp(session.id,'connection_capabilities',{});clean(capabilities);assert(!capabilities.error);
      assert.equal(capabilities.result.services.length,6);assert.equal(capabilities.result.credentialsExportSupported,false);
      assert(capabilities.result.services.find(s=>s.service==='bitbucket').tools.includes('bitbucket_git_push'));
      const head=commit(provider),before=requests.length;
      git(project,['tag','-a','generated-'+provider,'-m','Generated tag must stay local']);
      const result=await call(session,{branch:'feature',expectedHead:head});
      if(result.error){const diagnostic=path.join(data,'git-push-diagnostic.json');if(fs.existsSync(diagnostic))console.error('Generated Git diagnostic:',JSON.parse(fs.readFileSync(diagnostic,'utf8')));console.error('Generated HTTP request kinds:',requests.slice(before).map(r=>({method:r.method,authorized:r.authorized,git:r.path.includes('/scm/')})));}
      assert(!result.error,'native authenticated push must succeed: '+String(result.error||''));assert.equal(result.result.pushed,true);
      assert.equal(git(bare,['rev-parse','refs/heads/feature']),head);assert(requests.slice(before).some(r=>r.authorized&&r.method==='POST'));
      assert.equal(requests.slice(before).find(r=>r.path.includes('/scm/')).authorized,true,'the first Git HTTP request authenticates before any pre-push hook');
      assert.equal(git(bare,['tag','--list']),'');assert(fs.existsSync(path.join(project,'hook-ran')));assert(!fs.existsSync(path.join(project,'hook-env-failed')));
      assert(!fs.readFileSync(path.join(project,'hook-extraction'),'utf8').includes(secret));assert.equal(fs.readFileSync(path.join(project,'hook-extraction'),'utf8'),'');
      assert(!fs.readFileSync(path.join(project,'.git/config'),'utf8').includes(secret));
      const attached=await api('terminal','attach',{id:session.id});assert.equal(attached.runId,run.runId);assert(!Buffer.from(attached.data,'base64').toString().includes(secret));
      console.log('PASS '+provider+' actual local Git Bearer push, private native credential channel, hooks preserved, nested credential extraction denied, no token in model output/config/provider terminal and unchanged run');
    }
    const source=sessions[0],head=git(project,['rev-parse','HEAD']),args={branch:'feature',expectedHead:head};
    const beforeInvalid=requests.length;
    for(const bad of [{...args,force:true},{...args,expectedHead:crypto.randomBytes(20).toString('hex')},{...args,branch:'other'},{...args,remote:'--all'}])assert((await call(source,bad)).error);
    assert.equal(requests.length,beforeInvalid,'invalid/stale inputs never reach a server');
    for(const [key,value] of [['http.proxy','http://127.0.0.1:'+foreign.address().port],['remote.origin.proxy','http://127.0.0.1:'+foreign.address().port],['http.sslCAInfo',path.join(temporary,'untrusted-generated-ca')],['http.followRedirects','true']]){
      git(project,['config',key,value]);const before=requests.length;assert((await call(source,args)).error,'repository transport override must fail closed');assert.equal(requests.length,before);git(project,['config','--unset-all',key]);
    }
    assert.equal(foreignCalls,0,'repository proxy/CA/redirect overrides cannot receive credentials');
    git(project,['remote','set-url','--push','origin','http://127.0.0.1:'+foreign.address().port+'/bitbucket/scm/DEMO/sample.git']);assert((await call(source,args)).error);assert.equal(foreignCalls,0);
    git(project,['remote','set-url','--push','origin',remote]);git(project,['remote','set-url','--add','--push','origin',remote]);assert((await call(source,args)).error);git(project,['config','--unset-all','remote.origin.pushurl']);
    for(const failure of ['401','403','redirect']){mode=failure;commit('failure-'+failure);const failed=await call(source,{branch:'feature',expectedHead:git(project,['rev-parse','HEAD'])});assert(failed.error,'refusal must reach model as a safe failure');clean(failed);}
    assert.equal(foreignCalls,0,'redirects never send Git or credentials to another destination');
    mode='ok';await api('atlassian','remove',{kind:'bitbucket'});
    for(const session of sessions)assert((await call(session,{branch:'feature',expectedHead:git(project,['rev-parse','HEAD'])})).error);
    await api('atlassian','save',{kind:'bitbucket',baseUrl:base,token:secret});mode='hold';
    const pending=call(source,{branch:'feature',expectedHead:git(project,['rev-parse','HEAD'])});await until(()=>!!hold,'held authenticated Git request');await api('atlassian','remove',{kind:'bitbucket'});
    const cancelled=await pending;assert(cancelled.error);hold();hold=null;mode='ok';
    for(const session of sessions)await api('terminal','stop',{id:session.id});
    const stopped=await mcp(source.id,'connection_capabilities',{});assert(stopped.error||stopped.closed);
    for(const session of sessions)await api('terminal','start',{id:session.id});
    await api('atlassian','save',{kind:'bitbucket',baseUrl:base,token:secret});
    const beforeQuit=git(bare,['rev-parse','refs/heads/feature']),shutdownHead=commit('application-quit');hold=null;mode='hold';
    const quitting=call(source,{branch:'feature',expectedHead:shutdownHead}).catch(()=>({closed:true}));
    await until(()=>!!hold,'authenticated Git request held during application quit');
    await stop();const quitReply=await quitting;
    if(!quitReply.error&&!quitReply.closed)console.error('Generated quit diagnostic:',{pushed:quitReply.result?.pushed===true,refChanged:git(bare,['rev-parse','refs/heads/feature'])!==beforeQuit,replyKeys:Object.keys(quitReply)});
    assert(quitReply.error||quitReply.closed);
    hold?.();hold=null;mode='ok';assert.equal(git(bare,['rev-parse','refs/heads/feature']),beforeQuit);
    await start();const restored=await api('app','state');assert.deepEqual(restored.active,[],'application restart never starts a provider');
    for(const session of sessions){assert(restored.sessions.some(s=>s.id===session.id));assert.equal((await api('terminal','attach',{id:session.id})).exited,true);}
    console.log('PASS application quit cancels held authenticated Git; remote ref preserved, all three session records/replays survive and providers stay stopped after restart');
    console.log('PASS stale HEAD/branch/force/remote/multiple-URL guards,401/403/redirect failures, no cross-host credentials, all3 revoked access, in-flight cancellation and closed-run rejection');
  }finally{
    mode='ok';hold?.();await api('atlassian','remove',{kind:'bitbucket'}).catch(()=>{});await stop().catch(()=>{});
    for(const child of children)child.kill();server.closeAllConnections?.();foreign.closeAllConnections?.();await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>foreign.close(r))]);
  }
};
