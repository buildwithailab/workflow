"use strict";
// Real WKWebView/PTY contract; profiles, provider state and sentinels are generated.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const {Native,until,page}=require("./macos-chat-permissions.cjs");
async function run(){
  const h=new Native("local diagnostics"),project=path.join(h.directory,"generated-project");
  fs.mkdirSync(project);fs.writeFileSync(path.join(project,"source.txt"),"Generated diagnostics acceptance\n");
  const start=async(_unused,data)=>{assert(!data||data===h.data,"generated profile required");return h.start();};
  try{
    await require("./diagnostics-integration.cjs")({start,stop:()=>h.stop(),api:(...args)=>h.api(...args),until,page:()=>page(h),project,data:h.data});
    console.log("PASS native Mac diagnostics shared contract with all three controlled providers");
  }catch(error){
    const line=/tests\/diagnostics-integration\.cjs:(\d+)/.exec(error.stack||"");
    console.error("FAIL native Mac diagnostics"+(line?" at shared line "+line[1]:"")+" ("+error.name+"); raw state and profile omitted");
    throw Error("Native diagnostics failed");
  }finally{await h.teardown();}
}
module.exports={run};
if(require.main===module)run().catch(()=>{process.exitCode=1;});
