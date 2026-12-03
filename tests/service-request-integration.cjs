// Normal API operations against a disposable in-process service substitute.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const endpoints={jira:'rest/api/2/workflow-fixture',confluence:'rest/api/workflow-fixture',bitbucket:'rest/api/1.0/workflow-fixture',sonarqube:'api/workflow-fixture',fortify:'api/v1/workflow-fixture'};
exports.fixture=async function(req,res,url,token,authorized,state){
  if(!url.pathname.includes('/workflow-fixture'))return false;
  if(!authorized){res.writeHead(401);res.end();return true;}
  const kind=url.pathname.split('/')[1],chunks=[];for await(const b of req)chunks.push(b);const bytes=Buffer.concat(chunks),contentType=req.headers['content-type']||'';
  if(url.pathname.endsWith('/binary')){res.setHeader('Content-Type','application/octet-stream');res.end(Buffer.from([17,23,41,79]));return true;}
  const status=Number(url.searchParams.get('status')||0);res.setHeader('Content-Type','application/json');
  if(status){res.writeHead(status);res.end(JSON.stringify({message:'Generated server decision',nativeTokenEcho:token}));return true;}
  let body=null;if(contentType.includes('application/json')&&bytes.length)body=JSON.parse(bytes);else if(contentType.includes('x-www-form-urlencoded'))body=Object.fromEntries(new URLSearchParams(bytes.toString()));
  if(req.method==='DELETE'){state.delete(kind);res.writeHead(204);res.end();return true;}
  if(['POST','PUT','PATCH'].includes(req.method)){state.set(kind,body);res.statusCode=req.method==='POST'?201:200;}
  res.setHeader('ETag','"generated-version"');res.end(JSON.stringify({method:req.method,item:state.get(kind)||null,query:Object.fromEntries(url.searchParams),form:body,text:contentType.startsWith('text/')?bytes.toString():null,ifMatch:req.headers['if-match']||'',multipart:contentType.startsWith('multipart/form-data'),fileReceived:bytes.includes(Buffer.from('Generated API attachment')),csrf:req.headers['x-atlassian-token']||'',nativeTokenEcho:token,access_token:crypto.randomUUID()}));return true;
};
exports.test=async function({api,mcp,sessions,project,address,scopedSecrets,requests}){
  const requestStart=requests.length;
  const upload=path.join(project,'generated-api-attachment.txt');fs.writeFileSync(upload,'Generated API attachment');
  for(const session of sessions){
    const run=(await api('terminal','attach',{id:session.id})).runId;
    for(const [service,endpoint]of Object.entries(endpoints)){
      const call=async(args)=>{const reply=await mcp(session.id,'connection_request',{service,path:endpoint,...args});assert(!reply.error,'normal authenticated API request must complete');for(const token of scopedSecrets.values())assert(!JSON.stringify(reply).includes(token));return reply.result;};
      const title='Generated '+service+' '+crypto.randomUUID();
      const created=await call({method:'POST',body:{title}});assert.equal(created.status,201);assert.equal(created.success,true);assert.equal(created.data.item.title,title);assert.equal(created.data.access_token,'[redacted]');
      assert.equal((await call({method:'GET',query:{expand:'names',limit:2}})).data.query.limit,'2');
      assert.equal((await call({method:'HEAD'})).success,true);
      assert.equal((await call({method:'PUT',body:{title:'Updated'}})).data.item.title,'Updated');
      assert.equal((await call({method:'PATCH',body:{title:'Patched'}})).data.item.title,'Patched');
      const versioned=await call({method:'PUT',body:{title:'Versioned'},headers:{'If-Match':'"generated-version"'}});assert.equal(versioned.data.ifMatch,'"generated-version"');assert.equal(versioned.responseHeaders.etag,'"generated-version"');
      assert.equal((await call({method:'POST',text:'Generated text body',headers:{'Content-Type':'text/plain'}})).data.text,'Generated text body');
      assert.equal((await call({method:'POST',form:{action:'resolve',issue:'generated'}})).data.form.action,'resolve');
      const file=await call({method:'POST',files:[{field:'file',path:upload}]});assert.equal(file.data.fileReceived,true);assert.equal(file.data.multipart,true);if(['jira','confluence'].includes(service))assert.equal(file.data.csrf,'no-check');
      const downloaded=await call({method:'GET',path:endpoint+'/binary',download:true});assert.equal(downloaded.success,true);assert.deepEqual(fs.readFileSync(downloaded.file),Buffer.from([17,23,41,79]));
      const before=requests.length;const denied=await call({method:'POST',query:{status:403},body:{title:'Not applied'}});assert.equal(denied.success,false);assert.equal(denied.status,403);assert.equal(requests.length,before+1,'server refusal is never automatically retried');
      assert.equal((await call({method:'DELETE'})).status,204);assert.equal((await call({method:'GET'})).data.item,null);
    }
    assert.equal((await api('terminal','attach',{id:session.id})).runId,run,'API writes preserve the selected provider session');
  }
  assert(requests.slice(requestStart).every(r=>r.authorized),'each operation uses its own saved service credential');
  console.log('PASS all three providers and five services: server-authorized create/read/update/delete, JSON/form, file upload/download, token-free results,403 without retry and conversation continuity');
};
