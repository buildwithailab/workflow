const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("Safari external open is Mac-only and leaves the automated browser unchanged",async()=>{
  const source=fs.readFileSync(path.join(__dirname,"../ui/app.js"),"utf8");
  const handler=source.slice(source.indexOf('$("#browser-safari").hidden'),source.indexOf('$("#browser-session").onchange'));
  for(const platform of ["Win32","MacIntel"]){
    const nodes={"#browser-safari":{},"#address":{value:"https://example.invalid/generated"},"#browser-notice":{}};
    const calls=[];const original={id:require("node:crypto").randomUUID(),mode:"embedded",picking:true,url:"https://example.invalid/old"};
    const context=vm.createContext({navigator:{platform},$:(selector)=>nodes[selector],busy:(_button,fn)=>fn,
      tr:text=>text,toast:()=>{},focusId:require("node:crypto").randomUUID(),browserPage:original,
      api:async(...args)=>{calls.push(args);return {external:true,browser:"safari",automationSupported:false};}});
    vm.runInContext(handler,context);
    assert.equal(nodes["#browser-safari"].hidden,platform==="Win32");
    if(platform==="MacIntel"){
      await nodes["#browser-safari"].onclick();assert.equal(calls[0][1],"external");assert.equal(calls[0][2].browser,"safari");
      assert.equal(context.browserPage,original);assert.equal(original.picking,true);
      context.focusId=null;await assert.rejects(nodes["#browser-safari"].onclick(),/oturum seç/);assert.equal(calls.length,1);
    }
  }
});

test("native navigation errors replace old JSON and recover through a subsequent successful poll", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../ui/app.js"), "utf8");
  const pick = source.slice(source.indexOf("function paintPick()"), source.indexOf('$("#clear-pick").onclick'));
  const poll = source.slice(source.indexOf("async function pollBrowser()"), source.indexOf("function paintJson()"));
  const nodes = new Map();
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, {
      textContent: "", hidden: false, value: "", setAttribute() {}, classList: { toggle() {} },
    });
    return nodes.get(selector);
  };
  const failure = "Sayfa yüklenemedi. Ağ bağlantısını ve adresi kontrol et.";
  const page = { id: "test-page", url: "https://example.invalid/", picking: false, picked: null };
  const calls = [];
  let response = { ...page, loadError: failure };
  const context = vm.createContext({
    $: selector => selector === "dialog[open]" ? null : node(selector), tr: text => text,
    document: { activeElement: null, body: { classList: { contains: () => false } } },
    panel: "browser", focusId: "test-session", browserPage: page, browserTabs: [page],
    browserPollBusy: false, inspectedDocument: page.id + page.url,
    browserJson: { value: { old: true }, raw: "{}" }, jsonVisible: true,
    paintJson() { calls.push("paint"); }, scheduleViewport() {}, paintBrowserTabs() {},
    async api(domain, action) {
      calls.push(action);
      return action === "poll" ? response : { json: null, text: "Ready" };
    },
  });
  vm.runInContext(pick + "\n" + poll, context);
  await vm.runInContext("pollBrowser()", context);
  assert.equal(node("#browser-notice").textContent, failure);
  assert.equal(context.browserJson, null);
  assert.equal(context.jsonVisible, false);
  assert.equal(context.inspectedDocument, null);
  assert.equal(context.browserPollBusy, false);
  assert.deepEqual(calls, ["poll", "paint"], "a failed native page is not read as a successful blank response");

  response = { ...page, loadError: null };
  calls.length = 0;
  await vm.runInContext("pollBrowser()", context);
  assert.equal(node("#browser-notice").textContent, "Önizleme hazır.");
  assert.deepEqual(calls, ["poll", "response"]);
  assert.equal(context.inspectedDocument, page.id + page.url);
  const notice="Yeni sekme açılamadı. Birkaç sekmeyi kapatıp yeniden dene.";
  response={...page,loadError:null,loadNotice:notice};
  context.inspectedDocument=null;
  calls.length=0;
  await vm.runInContext("pollBrowser()",context);
  assert.equal(node("#browser-notice").textContent,notice);
  assert.deepEqual(calls,["poll","response"],"a rejected popup does not block its healthy parent");
});
