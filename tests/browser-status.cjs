const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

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
