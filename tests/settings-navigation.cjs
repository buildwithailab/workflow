"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),{randomUUID}=require("node:crypto");
module.exports=async function testSettingsNavigation({start,stop,api,until,page,temporary}){
  await start();
  try{
    const window=page(),skip=window.locator("#dialog").getByRole("button",{name:"Skip",exact:true});if(await skip.isVisible())await skip.click();
    const folder=path.join(temporary,"settings-project");fs.mkdirSync(folder);
    const project=await api("app","add_project",{directory:folder});
    for(const provider of ["codex","claude","copilot"])await api("app","create_session",{projectId:project.id,provider,workspaceMode:"direct",tools:false});
    await window.evaluate(()=>window.workflow.refresh());const before=await api("app","state"),commands=await api("app","usage_commands_read");
    const dialog=window.locator("#dialog"),back=window.locator("#dialog-back");
    for(const label of ["Appearance","Session usage","Quota queries","Connections","Data management","Provider setup","About and updates"]){
      await window.locator("#app-settings").click();assert.equal(await back.isVisible(),false);
      await dialog.getByRole("button",{name:label,exact:true}).click();await back.waitFor();
      if(label==="Quota queries"){
        await window.locator("#quota-command-claude").fill("/generated-"+randomUUID()+":spend");
      }
      if(label==="Connections"){
        const field=dialog.locator('input[type="password"]').first();await field.waitFor();
        await field.fill("generated-"+randomUUID());await field.evaluate(node=>{window.testDepartedPassword=node;});
      }
      await back.focus();await back.press("Enter");
      await until(async()=>await window.locator("#dialog-title").textContent()==="Settings","back returns to Settings");
      assert.equal(await back.isVisible(),false);assert.equal(await dialog.getByRole("button",{name:label,exact:true}).evaluate(node=>node===document.activeElement),true);
      if(label==="Connections")assert.equal(await window.evaluate(()=>{const value=window.testDepartedPassword.value;delete window.testDepartedPassword;return value;}),"");
      await window.locator("#dialog-close").click();
    }
    await window.locator("#app-settings").click();await dialog.getByRole("button",{name:"Data management",exact:true}).click();
    await window.locator("#data-reset-layout").click();await back.click();await window.locator("#data-management").waitFor();
    await window.locator("#data-reset-records").click();await back.click();await window.locator("#data-management").waitFor();
    await back.click();await window.locator("#dialog-close").click();
    await window.evaluate(()=>modal("Generated unrelated dialog",document.createElement("p")));
    assert.equal(await back.isVisible(),false);await dialog.press("Escape");await dialog.waitFor({state:"hidden"});
    const after=await api("app","state");
    assert.deepEqual(after.sessions,before.sessions,"navigation preserves all three provider session records");
    assert.deepEqual(after.preferences,before.preferences,"Back never applies unsaved settings or resets");
    assert.deepEqual(after.active,[]);assert.deepEqual(await api("app","usage_commands_read"),commands,"Back discards unsaved quota edits");
    console.log("PASS Settings header Back, keyboard focus, nested reset cancellation, credential-field cleanup and no session/provider mutation");
  }finally{await stop();}
};
