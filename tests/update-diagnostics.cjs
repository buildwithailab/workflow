const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const source=fs.readFileSync(path.join(__dirname,'../ui/app.js'),'utf8');
const code=source.slice(source.indexOf('function updateDiagnostic('),source.indexOf('function renderAbout('));
const {updateDiagnostic}=vm.runInNewContext(code+';({updateDiagnostic})');
test('update reports expose only bounded diagnostic fields, never raw transport data',()=>{
  const generated=crypto.randomUUID();
  const report=updateDiagnostic({version:'1.2.3',errorKind:'network',operation:'download',platform:'windows',arch:'x86_64',stage:'proxy',host:'github.com',httpStatus:407,nativeCode:'0x80092012',retryAt:1800000000,error:generated,url:generated,account:generated});
  assert.match(report,/WF-UPDATE-NETWORK/);assert.match(report,/Operation: download/);assert.match(report,/HTTP: 407/);assert.match(report,/System code: 0x80092012/);assert(!report.includes(generated));
  assert.match(report,/Stage: proxy/);assert.match(report,/Server: github.com/);
  for(const field of ['version','errorKind','operation','platform','arch','nativeCode','stage','host'])assert(!updateDiagnostic({[field]:generated}).includes(generated));
  assert(!updateDiagnostic({nativeCode:'123\ninjected',httpStatus:999,retryAt:Infinity}).includes('injected'));
});
