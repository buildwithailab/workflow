"use strict";
// Shared sidebar folder contract in WKWebView with generated provider profiles.
const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto"),assert=require("node:assert/strict");
const {Native,until,page}=require("./macos-chat-permissions.cjs");
async function run(){
  const h=new Native("session folders"),driver=page(h),proto=Object.getPrototypeOf(driver);
  const project=path.join(h.directory,"generated-project");fs.mkdirSync(project);fs.writeFileSync(path.join(project,"sample.txt"),"Generated folder acceptance\n");
  proto.count=function(){return this.h.eval(`(${this.expression}).length`);};
  proto.getAttribute=async function(name){
    await until(()=>this.h.eval(`(${this.expression}).length===1`),"one folder control");
    return this.h.eval(`(()=>{const elements=(${this.expression});if(elements.length!==1)throw Error('one control required');return elements[0].getAttribute(${JSON.stringify(name)})})()`);
  };
  driver.reload=async()=>{
    const marker=crypto.randomUUID();
    await h.eval(`(()=>{window.__nativeFolderReload=${JSON.stringify(marker)};setTimeout(()=>location.reload(),0);return true})()`);
    await until(()=>h.eval(`document.readyState==='complete'&&!!window.workflow&&window.__nativeFolderReload!==${JSON.stringify(marker)}`),"new folder renderer after reload");
  };
  const start=async(_unused,data)=>{assert(!data||data===h.data,"generated profile required");return h.start();};
  try{
    await require("./session-folders.cjs")({start,stop:()=>h.stop(),api:(...args)=>h.api(...args),until,page:()=>driver,temporary:h.directory,project,data:h.data});
    console.log("PASS native Mac session folders shared contract with all three controlled providers");
  }catch(error){
    const line=/tests\/session-folders\.cjs:(\d+)/.exec(error.stack||"");
    console.error("FAIL native Mac session folders"+(line?" at shared line "+line[1]:"")+" ("+error.name+"); raw state and profile omitted");
    throw Error("Native session folders failed");
  }finally{await h.teardown();}
}
module.exports={run};
if(require.main===module)run().catch(()=>{process.exitCode=1;});
