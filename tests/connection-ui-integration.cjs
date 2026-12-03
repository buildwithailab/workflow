"use strict";
const assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
module.exports=async function({start,stop,api,page}){
  await start();
  try{
    const p=page(),skip=p.locator('#dialog').getByRole('button',{name:'Skip',exact:true});if(await skip.isVisible())await skip.click();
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
      await assert.rejects(api('database','save',{name:'Generated',engine,connectionString,permissions:{},projectIds:[]}));
    }
    assert.equal((await api('database','status')).items.length,0);
    console.log('PASS normal EXE SonarQube settings and strict HTTPS rejection; no connection saved');
    console.log('PASS normal EXE Database permissions default off; TLS bypass and test transports rejected for both engines');
  }finally{await stop();}
};
