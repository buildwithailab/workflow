"use strict";
const assert=require('node:assert/strict');
module.exports=async function({start,stop,api,page}){
  await start();
  try{
    const p=page(),skip=p.locator('#dialog').getByRole('button',{name:'Skip',exact:true});if(await skip.isVisible())await skip.click();
    await p.locator('#app-settings').click();await p.getByRole('button',{name:'About and updates',exact:true}).click();
    const state=await api('updates','status'),box=p.locator('#about-updates');
    await p.evaluate(s=>paintUpdate(s),{...state,error:'Sunucuya bağlanılamadı. Ağ veya proxy ayarlarını kontrol et.',errorKind:'network',operation:'download',platform:'windows',arch:'x86_64',nativeCode:'0x80092012',httpStatus:407});
    const details=box.locator('.update-error-details');await details.waitFor();
    const report=await details.locator('pre').innerText();assert(report.includes('WF-UPDATE-NETWORK'));assert(report.includes('HTTP: 407'));assert(report.includes('0x80092012'));
    // Verify the exact copy payload without changing the system clipboard.
    await p.evaluate(()=>{window.__diagnosticOriginalApi=api;api=async(d,a,v)=>{if(d==='clipboard'&&a==='write'){window.__copiedUpdateDiagnostic=v.text;return true;}return window.__diagnosticOriginalApi(d,a,v);};});
    try{await details.getByRole('button',{name:'Copy details',exact:true}).click();assert.equal(await p.evaluate(()=>window.__copiedUpdateDiagnostic),report);}
    finally{await p.evaluate(()=>{api=window.__diagnosticOriginalApi;delete window.__diagnosticOriginalApi;delete window.__copiedUpdateDiagnostic;});}
    await p.evaluate(s=>paintUpdate({...s,error:null}),state);assert.equal(await box.locator('.update-error-details').count(),0);
    console.log('PASS update error code, stage, HTTP/system details and exact safe copy payload in native UI');
  }finally{await stop();}
};
