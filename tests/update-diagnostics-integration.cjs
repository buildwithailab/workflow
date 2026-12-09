"use strict";
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),net=require('node:net');
module.exports=async function({start,stop,api,page,data}){
  let proxy,connects=0;
  const environment={};
  if(process.platform==='win32'){
    assert(data,'isolated profile required');
    proxy=net.createServer(socket=>{let header='';socket.on('data',bytes=>{header+=bytes;if(header.includes('\r\n\r\n')){assert(header.startsWith('CONNECT github.com:443 '));connects++;socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');}});});
    await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
    fs.mkdirSync(data,{recursive:true});fs.writeFileSync(path.join(data,'network-fixture.json'),JSON.stringify({proxy:'http://127.0.0.1:'+proxy.address().port}));
    for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY']){environment[key]='';environment[key.toLowerCase()]='';}
  }
  try{
    await start('',data,environment);
    const p=page(),skip=p.locator('#dialog').getByRole('button',{name:'Skip',exact:true});if(await skip.isVisible())await skip.click();
    await p.locator('#app-settings').click();await p.getByRole('button',{name:'About and updates',exact:true}).click();
    const state=await api('updates','status'),box=p.locator('#about-updates');
    if(proxy){
      await assert.rejects(api('updates','check'));
      const actual=await api('updates','status');
      assert.equal(connects,1,'updater uses the measured Windows proxy route without retrying');
      assert.equal(actual.stage,'request');assert.equal(actual.host,'github.com');
      assert.equal(actual.error,'Güncelleme sunucusuna bağlanılamadı. İnternet veya proxy ayarlarını kontrol et.');
      console.log('PASS updater uses Windows-discovered proxy before contacting the public feed');
    }
    await p.evaluate(s=>paintUpdate(s),{...state,error:'Sunucuya bağlanılamadı. Ağ veya proxy ayarlarını kontrol et.',errorKind:'network',operation:'download',platform:'windows',arch:'x86_64',stage:'request',host:'release-assets.githubusercontent.com',nativeCode:'0x80092012',httpStatus:407});
    const details=box.locator('.update-error-details');await details.waitFor();
    const report=await details.locator('pre').innerText();assert(report.includes('WF-UPDATE-NETWORK'));assert(report.includes('HTTP: 407'));assert(report.includes('0x80092012'));
    assert(report.includes('Stage: request'));assert(report.includes('Server: release-assets.githubusercontent.com'));
    // Verify the exact copy payload without changing the system clipboard.
    await p.evaluate(()=>{window.__diagnosticOriginalApi=api;api=async(d,a,v)=>{if(d==='clipboard'&&a==='write'){window.__copiedUpdateDiagnostic=v.text;return true;}return window.__diagnosticOriginalApi(d,a,v);};});
    try{await details.getByRole('button',{name:'Copy details',exact:true}).click();assert.equal(await p.evaluate(()=>window.__copiedUpdateDiagnostic),report);}
    finally{await p.evaluate(()=>{api=window.__diagnosticOriginalApi;delete window.__diagnosticOriginalApi;delete window.__copiedUpdateDiagnostic;});}
    await p.evaluate(s=>paintUpdate({...s,error:null}),state);assert.equal(await box.locator('.update-error-details').count(),0);
    console.log('PASS update error code, stage, HTTP/system details and exact safe copy payload in native UI');
  }finally{await stop();if(proxy){fs.rmSync(path.join(data,'network-fixture.json'),{force:true});await new Promise(resolve=>proxy.close(resolve));}}
};
