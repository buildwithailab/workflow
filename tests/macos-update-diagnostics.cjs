"use strict";
// Shared native diagnostics contract on a generated Mac profile. No clipboard write.
const assert=require("node:assert/strict");
const {Native,until,page}=require("./macos-chat-permissions.cjs");
async function run(){
  const h=new Native("update diagnostics"),driver=page(h),proto=Object.getPrototypeOf(driver);
  proto.count=function(){return this.h.eval(`(${this.expression}).length`);};
  proto.innerText=async function(){
    await until(()=>this.h.eval(`(${this.expression}).length===1`),"one diagnostic text control");
    return this.h.eval(`(()=>{const e=(${this.expression});if(e.length!==1||typeof e[0].innerText!=='string')throw Error('one text control required');return e[0].innerText})()`);
  };
  const start=async(_unused,data,environment={})=>{
    assert(!data||data===h.data,"generated profile required");Object.assign(h.env,environment);return h.start();
  };
  try{
    await require("./update-diagnostics-integration.cjs")({start,stop:()=>h.stop(),api:(...args)=>h.api(...args),page:()=>driver,data:h.data});
    console.log("PASS native Mac shared update diagnostics; system clipboard unchanged");
  }catch(error){
    console.error("FAIL native Mac update diagnostics ("+error.name+"); raw response and profile omitted");
    throw Error("Native update diagnostics failed");
  }finally{await h.teardown();}
}
module.exports={run};
if(require.main===module)run().catch(()=>{process.exitCode=1;});
