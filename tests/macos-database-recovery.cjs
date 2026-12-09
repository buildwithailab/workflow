"use strict";
// Native WKWebView/PTY/Keychain acceptance on generated profiles only.
// Build workflow with desktop-tests and tests/provider-fixture.rs first.
// Set WORKFLOW_TEST_PGLITE_ROOT to installed PGlite/socket packages for database.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),assert=require("node:assert/strict");
const {Native,until,sleep,page}=require("./macos-chat-permissions.cjs");
const contracts={recovery:"database-recovery.cjs",database:"database-integration.cjs"};
function configureLocator(driver){
const proto=Object.getPrototypeOf(driver);
proto.getByLabel=function(name){return this.find("input,select,textarea,button",`element.getAttribute('aria-label')===${JSON.stringify(name)}||Array.from(element.labels||[]).some(label=>label.textContent.trim()===${JSON.stringify(name)})`,name);};
proto.count=function(){return this.h.eval(`(${this.expression}).length`);};
proto.getAttribute=function(name){return this.h.eval(`(${this.expression})[0]?.getAttribute(${JSON.stringify(name)})??null`);};
proto.textContent=function(){return this.h.eval(`(${this.expression})[0]?.textContent??null`);};
proto.isChecked=async function(){
  await until(()=>this.h.eval(`(${this.expression}).length===1`),"one generated checkbox");
  return this.h.eval(`(()=>{const elements=(${this.expression});if(elements.length!==1||typeof elements[0].checked!=='boolean')throw Error('one checkbox required');return elements[0].checked})()`);
};
proto.isDisabled=async function(){
  await until(()=>this.h.eval(`(${this.expression}).length===1`),"one generated control");
  return this.h.eval(`(()=>{const elements=(${this.expression});if(elements.length!==1||typeof elements[0].disabled!=='boolean')throw Error('one control required');return elements[0].disabled})()`);
};
proto.check=async function(){await this.ready();return this.h.eval(`(()=>{const e=(${this.expression})[0];if(!e.checked)e.click();return e.checked})()`);};
proto.selectOption=async function(value){await this.ready();return this.h.eval(`(()=>{const e=(${this.expression})[0];if(!Array.from(e.options).some(o=>o.value===${JSON.stringify(value)}&&!o.disabled))throw Error('enabled option required');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);};
}

async function run(mode){
  assert.equal(process.platform,"darwin");assert(Object.hasOwn(contracts,mode));
  const h=new Native("Database "+mode),project=path.join(h.directory,"generated-project");
  fs.mkdirSync(project);fs.writeFileSync(path.join(project,"sample.txt"),"Generated Database acceptance\n");
  // Security.framework uses the OS login Keychain. Every account name is scoped
  // by the generated app profile; all provider and GitHub homes remain generated.
  h.env.HOME=os.homedir();h.env.PATH=path.dirname(process.execPath)+path.delimiter+h.env.PATH;
  const driver=page(h),start=async(_unused,profile,extra={})=>{
    assert(!profile||path.resolve(profile)===path.resolve(h.data),"generated profile required");
    Object.assign(h.env,extra);return h.start();
  };
  configureLocator(driver);
  try{
    await require("./"+contracts[mode])({start,stop:()=>h.stop(),api:(...args)=>h.api(...args),
      mcp:(...args)=>h.mcp(...args),until,sleep,page:()=>driver,temporary:h.directory,data:h.data,project});
    console.log("PASS native Mac Database "+mode+" shared contract with all three controlled providers");
  }catch(error){
    const line=/tests\/(database-(?:recovery|integration)\.cjs):(\d+)/.exec(error.stack||"");
    console.error("FAIL native Mac Database "+mode+(line?" "+line[1]+":"+line[2]:"")+" ("+error.name+"); credentials, paths and raw responses omitted");
    throw Error("Native Database "+mode+" acceptance failed");
  }finally{await h.teardown();}
}
module.exports={run};
if(require.main===module)(async()=>{
  const mode=process.argv[2]||"all";assert(mode==="all"||Object.hasOwn(contracts,mode));
  for(const name of mode==="all"?Object.keys(contracts):[mode])await run(name);
})().catch(()=>{process.exitCode=1;});
