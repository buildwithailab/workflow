'use strict';
// Run the shared deletion contract through the real Mac application. Every
// record, project, Git repository and account marker belongs to this fixture.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {Native,until,page}=require('./macos-chat-permissions.cjs');
assert.equal(process.platform,'darwin');
const mode=process.argv[2]||'records';assert(['records','provider'].includes(mode));
const h=new Native('record deletion');h.env.PATH=path.dirname(process.execPath)+path.delimiter+h.env.PATH;
for(const [provider,key]of [['codex','CODEX_HOME'],['claude','CLAUDE_CONFIG_DIR'],['copilot','COPILOT_HOME']])h.env[key]=fs.realpathSync(h.homes[provider]);
if(mode==='records')fs.symlinkSync(h.data,path.join(h.directory,'record-deletion-profile'));
const accountMarkers=Object.values(h.homes).map(directory=>path.join(directory,'generated-account-marker'));
for(const file of accountMarkers)fs.writeFileSync(file,'Generated account marker');
const prototype=Object.getPrototypeOf(h.page()),originalRole=prototype.getByRole;
prototype.count=async function(){return this.h.eval(`(${this.expression}).length`);};
prototype.getByRole=function(role,options){
 if(role==='menuitem')return this.find('[role="menuitem"]',`(element.getAttribute('aria-label')||element.textContent).replace(/\\s+/g,' ').trim()===${JSON.stringify(options.name)}`,options.name);
 return originalRole.call(this,role,options);
};
for(const name of Object.keys(process.env))delete process.env[name];Object.assign(process.env,h.env);
async function main(){
 await require(mode==='provider'?'./provider-history-delete.cjs':'./record-delete.cjs')({
  start:async(_unused,profile,environment={})=>{
   Object.assign(h.env,environment);
   // The shared contract writes artifacts through this private alias. The app
   // retains the original real profile directory required by the test bridge.
   if(!fs.existsSync(profile))fs.symlinkSync(h.data,profile);
   await h.start();
   await h.eval("(()=>{localStorage.setItem('workflow-language','en');document.querySelector('#dialog-close')?.click();return true})()");
  },stop:()=>h.stop(),api:(...args)=>h.api(...args),until,page:()=>page(h),temporary:h.directory,profileOverride:fs.realpathSync(h.data)
 });
 for(const file of accountMarkers)assert.equal(fs.readFileSync(file,'utf8'),'Generated account marker');
 console.log('PASS native Mac shared '+mode+' deletion with all three controlled providers; generated account profiles preserved');
}
main().catch(error=>{const line=/tests[\\/]record-delete\.cjs:(\d+)/.exec(error.stack||'')?.[1];console.error('FAIL Mac record deletion ('+error.name+(line?', contract line '+line:'')+'); raw record and profile omitted');process.exitCode=1;}).finally(()=>h.teardown());
