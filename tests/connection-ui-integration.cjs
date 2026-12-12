"use strict";
const assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
module.exports=async function({start,stop,api,page}){
  await start();
  try{
    const p=page(),skip=p.locator('#dialog').getByRole('button',{name:'Skip',exact:true});if(await skip.isVisible())await skip.click();
    await p.evaluate(()=>openAtlassianConnections());
    const fallback=p.locator('#rest-fallback');
    await fallback.waitFor();
    await p.waitForFunction(()=>document.querySelector('#rest-fallback')?.disabled===false);
    assert(await fallback.isChecked());
    assert.match(await p.locator('#rest-fallback-help').textContent(),/built-in browser.*agent access/i);
    await p.locator('#dialog-footer button').click();
    console.log('PASS normal EXE fallback enabled by default with browser access guidance');
    const before=(await api('atlassian','status')).sonarqube;assert.equal(before.configured,false);assert(!before.unavailable);
    const shortcut=p.locator('#sidebar-tools [data-service="sonarqube"]');if(await shortcut.isVisible())await shortcut.click();else{await p.locator("#sidebar-tools-more").click();await p.locator('[data-tool-service="sonarqube"]').click();}
    const card=p.locator('.atlassian-connection[data-kind="sonarqube"]');await card.waitFor();assert.equal(await p.locator('.atlassian-connection').count(),1);
    await card.getByLabel('SonarQube Server address').fill('http://127.0.0.1:9');
    await card.getByLabel('SonarQube Personal access token').fill(randomUUID());
    await card.getByRole('button',{name:'Save',exact:true}).click();
    await card.locator('.dialog-error').filter({hasText:'HTTPS'}).waitFor();
    assert.equal(await card.getByLabel('SonarQube Personal access token').inputValue(),'');
    assert.equal((await api('atlassian','status')).sonarqube.configured,false);
    await p.locator('#dialog-footer button').click();
    await p.evaluate(()=>openDatabaseConnections());
    const database=p.locator('.database-editor [data-kind="database"]');await database.waitFor();
    assert.equal(await database.locator('[data-permission="sql"]').isChecked(),false);
    assert.equal(await database.locator('[data-permission="read"]').isChecked(),false);
    assert.equal(await database.locator('[data-permission="schema"]').isChecked(),false);
    const address=new URL('postgresql://127.0.0.1/generated');address.username='generated';Reflect.set(address,'password',randomUUID());address.searchParams.set('sslmode','disable');
    for(const [engine,connectionString] of [['postgresql',address.toString()],['sqlserver','Server=127.0.0.1;TrustServerCertificate=true'],['sqlserver','workflow-test-db://127.0.0.1:9/'+randomUUID()]]) {
      const draft={name:'Generated',engine,connectionString,permissions:{},projectIds:[]};
      await assert.rejects(api('database','test',draft));
      assert.equal((await api('database','status')).items.length,0);
      if(connectionString.startsWith('workflow-test-db:'))continue;
      const {connection}=await api('database','save',draft);
      try{
        assert.equal(connection.engine,engine);
        assert.equal((await api('database','status')).items[0].id,connection.id);
      }finally{
        await api('database','remove',{id:connection.id,revision:connection.revision});
      }
    }
    assert.equal((await api('database','status')).items.length,0);
    console.log('PASS normal EXE SonarQube settings and strict HTTPS rejection; no connection saved');
    console.log('PASS normal EXE Database permissions default off, offline save, TLS and test transport checks on explicit test');
  }finally{await stop();}
};
