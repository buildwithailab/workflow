"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// Exercise WebView controls in a disposable profile. Model RPCs and PTYs are fixtures.
module.exports = async function ({ start, stop, api, until, page, temporary }) {
  const profile = path.join(temporary, "session-ux-profile");
  const folder = path.join(temporary, "session-ux-project");
  const other = path.join(temporary, "session-ux-other");
  fs.mkdirSync(folder);
  fs.mkdirSync(other);
  const providers = [
    ["codex", "Codex", "fixture-chat"],
    ["claude", "Claude Code", "fixture-claude"],
    ["copilot", "GitHub Copilot", "fixture-copilot"],
    ["gemini", "Gemini CLI", "flash"],
  ];
  const state = () => api("app", "state");
  await start("", profile);
  try {
    const ui = page();
    const dialog = ui.locator("#dialog");
    const skip = dialog.getByRole("button", { name: "Skip", exact: true });
    if (await skip.isVisible()) await skip.click();
    const project = await api("app", "add_project", { directory: folder });
    const second = await api("app", "add_project", { directory: other });
    await ui.evaluate(async id => {
      await window.workflow.refresh();
      window.workflow.selectProject(id);
    }, project.id);
    const model = dialog.getByLabel("Model", { exact: true });
    const effort = dialog.getByLabel("Reasoning effort", { exact: true });
    const approval = dialog.getByLabel("Approval level", { exact: true });
    const provider = name => dialog.locator(".provider-choices button").filter({ hasText: name }).click();
    const create = dialog.getByRole("button", { name: "Start session", exact: true });
    const waitModels = async () => until(async () => await model.isVisible() && await model.isEnabled(), "model picker ready", 10000);
    const refresh = () => dialog.getByRole("button", { name: "Refresh model list" }).click();
    const slow = path.join(folder, "model-dialog-fixture");
    fs.writeFileSync(slow, "");
    await ui.locator("#new-session").click();
    await until(() => fs.existsSync(path.join(folder, "model-requests-codex.txt")), "initial model RPC", 10000);
    assert(await create.isEnabled());
    await provider("Gemini CLI");
    await waitModels();
    await model.selectOption("flash");
    await api("models", "for_project", { projectId: project.id, provider: "codex" });
    assert.equal(await model.inputValue(), "flash", "late response must not replace the chosen provider");
    fs.unlinkSync(slow);
    const projects = dialog.getByLabel("Project", { exact: true });
    await projects.selectOption(second.id);
    await waitModels();
    assert.equal(await model.inputValue(), "");
    await projects.selectOption(project.id);
    await provider("Claude Code");
    await waitModels();
    await model.selectOption("fixture-claude");
    await effort.selectOption("xhigh");
    await approval.selectOption("edits");
    await provider("Codex");
    assert.equal(await approval.inputValue(), "default");
    assert(await effort.isDisabled());
    await provider("Claude Code");
    await waitModels();
    await model.selectOption("fixture-claude");
    const unavailable = path.join(folder, "model-error-fixture");
    fs.writeFileSync(unavailable, "");
    await refresh();
    await waitModels();
    assert.equal(await model.inputValue(), "fixture-claude");
    await create.click();
    await dialog.locator(".dialog-error").waitFor({ timeout: 4000 });
    assert.equal((await state()).sessions.length, 0);
    await model.selectOption("");
    assert(await create.isEnabled());
    await ui.locator("#dialog-close").click();
    fs.unlinkSync(unavailable);
    const sessions = [];
    for (const [id, name, selected] of providers) {
      const args = { projectId: project.id, provider: id, workspaceMode: "direct" };
      await assert.rejects(api("app", "create_session", { ...args, model: "not-listed" }), /listelenmedi/);
      await assert.rejects(api("app", "create_session", { ...args, model: "invalid model" }), /geçersiz/);
      await assert.rejects(api("app", "create_session", { ...args, effort:"high" }), /Düşünme/);
      await assert.rejects(api("app", "create_session", { ...args, model:selected, effort:"invalid" }), /Düşünme/);
      await assert.rejects(api("app", "create_session", { ...args, approvalMode:"invalid" }), /Onay/);
      await ui.locator("#new-session").click();
      await provider(name);
      await waitModels();
      assert.equal(await model.inputValue(), "");
      assert(await effort.isDisabled());
      assert.equal(await approval.inputValue(), "default");
      await model.selectOption(selected);
      const desired = {codex:"manual",claude:"edits",copilot:"default",gemini:"plan"}[id];
      await approval.selectOption(desired);
      if (id === "gemini") {
        assert(await effort.isDisabled());
        assert.equal(await approval.locator('option[value="auto"]').count(), 0);
      } else {
        await effort.selectOption("high");
        if (id === "copilot") {
          await model.selectOption("fixture-copilot-basic");
          assert(await effort.isDisabled());
          assert.equal(await effort.inputValue(), "");
          await model.selectOption(selected);
          await effort.selectOption("high");
        }
      }
      if (sessions.length % 2 === 0) await dialog.getByLabel("Workspace", { exact: true }).selectOption("direct");
      await refresh();
      await waitModels();
      assert.equal(await model.inputValue(), selected);
      assert.equal(await effort.inputValue(), id==="gemini"?"":"high");
      assert.equal(await approval.inputValue(), desired);
      if (id==="codex" && process.env.WORKFLOW_TEST_SETTINGS_CAPTURE)
        await dialog.screenshot({path:path.join(__dirname,"../target/session-ux-dev/session-form.png")});
      await create.click();
      await dialog.waitFor({ state: "hidden", timeout: 15000 });
      const session = (await state()).sessions.find(s => s.provider === id);
      assert.equal(session.model, selected);
      assert.equal(session.approvalMode || "default", desired);
      assert.equal(session.effort || "", id==="gemini"?"":"high");
      assert.equal(session.workspaceKind === "direct", sessions.length % 2 === 0);
      const runId = await until(async () => {
        const snapshot = await api("terminal", "attach", { id: session.id });
        return Buffer.from(snapshot.data, "base64").toString().includes("Workflow terminal test · " + id) && snapshot.runId;
      }, "generated terminal started " + id, 15000);
      sessions.push({ ...session, runId });
    }
    assert.equal((await state()).sessions.length, 4);
    console.log("PASS scoped new-session picker, late replies, failed refresh, invalid choices and four provider launches");
    await ui.locator("#view-map").click();
    await ui.locator("#fit").click();
    const cards = ui.locator("#cards .session-card");
    const focus = ui.locator("#cards .session-card.focused");
    const zoom = () => ui.locator("#zoom").evaluate(n => parseInt(n.textContent, 10));
    const checkFocus = async card => {
      assert.equal(await focus.count(), 1);
      assert.equal(await focus.getAttribute("data-id"), await card.getAttribute("data-id"));
      assert(await focus.evaluate(node => {
        const style = getComputedStyle(node);
        return style.outlineStyle === "solid" && style.outlineColor === style.borderColor
          && parseFloat(style.outlineWidth) * node.getBoundingClientRect().width / node.offsetWidth >= 1.25;
      }));
    };
    const first = cards.first(), last = cards.last();
    await first.locator(".card-header strong").click();
    await checkFocus(first);
    const ownsFocus = card => card.evaluate(node => node.querySelector(".terminal-host").contains(document.activeElement));
    await first.locator(".terminal-host").click();
    assert(await ownsFocus(first));
    await last.locator(".card-header strong").click();
    await checkFocus(last);
    assert(!await ownsFocus(first), "selecting another card must not leave typing in the previous terminal");
    assert(await ownsFocus(last), "clicking the header focuses the selected terminal");
    const selectedId = await last.getAttribute("data-id");
    const received = async id => Buffer.from((await api("terminal", "attach", { id })).data, "base64")
      .toString().includes("Received: selected card only");
    await ui.keyboard.type("selected card only");
    await ui.keyboard.press("Enter");
    await until(() => received(selectedId), "keyboard input reached selected provider", 6000);
    assert(!await received(await first.getAttribute("data-id")));
    await ui.evaluate(() => window.workflowTheme.setPreference("light"));
    await checkFocus(last);
    await ui.evaluate(() => window.workflowTheme.setPreference("dark"));
    const wheel = async (target, deltaY, direction) => {
      const was = await zoom();
      await target.hover();
      await ui.mouse.wheel(0, deltaY);
      await until(async () => Math.sign(await zoom() - was) === direction, "wheel zoom", 4000);
    };
    const viewport = await ui.locator("#viewport").boundingBox();
    const initialZoom = await zoom();
    await ui.mouse.move(viewport.x + 12, viewport.y + 12);
    await ui.mouse.wheel(0, -100);
    await until(async () => await zoom() > initialZoom, "zoom from empty space", 4000);
    await ui.locator("#fit").click();
    await wheel(last.locator(".card-header strong"), -120, 1);
    await checkFocus(last);
    // A plain wheel must zoom on real xterm content, even on an unselected
    // provider. It must not move focus, open scrollback or reach the PTY.
    await ui.locator("#fit").click();
    for (const card of await cards.all()) {
      const surface = card.locator(".terminal-host .xterm-screen");
      await wheel(surface, -100, 1);
      await wheel(surface, 100, -1);
      await checkFocus(last);
      assert.equal(await card.locator(".terminal-reader").count(), 0);
    }
    const terminal = last.locator(".terminal-host");
    const before = await zoom();
    for (const modifier of [null, "ctrlKey", "metaKey"]) {
      const result = await terminal.evaluate((host, key) => {
        let forwarded = false;
        const listener = () => { forwarded = true; };
        host.addEventListener("wheel", listener);
        const r = host.getBoundingClientRect();
        const e = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -3, deltaMode: 1,
          ctrlKey: key === "ctrlKey", metaKey: key === "metaKey", clientX: r.left + 30, clientY: r.top + 30 });
        host.dispatchEvent(e);
        host.removeEventListener("wheel", listener);
        return [e.defaultPrevented, forwarded];
      }, modifier);
      assert.deepEqual(result, [true, false]);
    }
    assert(await zoom() > before);
    const mapZoom = await zoom();
    await ui.locator("#view-grid").click();
    await first.locator(".card-header strong").click();
    await checkFocus(first);
    const height = await first.evaluate(card => card.getBoundingClientRect().height);
    await wheel(first.locator(".card-header strong"), 120, -1);
    assert((await first.evaluate(card => card.getBoundingClientRect().height)) < height);
    await wheel(first.locator(".terminal-host .xterm-screen"), 100, -1);
    await wheel(first.locator(".terminal-host .xterm-screen"), -100, 1);
    await checkFocus(first);
    await ui.locator("#fit").click();
    assert.equal(await zoom(), 100);
    await ui.locator("#view-map").click();
    assert.equal(await zoom(), mapZoom);
    // Hit the actual zoomed xterm surface and drag handle. The selected
    // session can change on pointerdown, before the double-click fires.
    const focusByDoubleClick = async (target, surface) => {
      const id = await target.getAttribute("data-id");
      await target.locator(surface).dblclick({ timeout:5000 });
      await until(() => ui.locator("body.focus #view-focus.selected").isVisible(), "focus mode from " + surface, 4000);
      assert.equal(await focus.getAttribute("data-id"), id);
      assert.equal(await ui.locator("#cards .session-card:visible").count(), 1);
      await until(() => ownsFocus(target), "keyboard focus follows double-click", 5000);
    };
    await ui.locator("#fit").click();
    const fitted = await zoom();
    for (const card of await cards.all()) {
      await focusByDoubleClick(card, ".terminal-host .xterm-screen");
      await ui.locator("#view-map").click();
      assert.equal(await zoom(), fitted);
    }
    await first.locator(".card-header button").first().dispatchEvent("dblclick",{button:0, detail:2});
    assert(await ui.locator("#view-map.selected").isVisible(), "controls must not focus a card");
    await focusByDoubleClick(first, ".card-header strong");
    await ui.locator("#view-grid").click();
    await last.scrollIntoViewIfNeeded();
    await focusByDoubleClick(last, ".terminal-host .xterm-screen");
    await last.locator(".terminal-host .xterm-screen").dblclick();
    assert(await ui.locator("body.focus #view-focus.selected").isVisible());
    await ui.locator("#view-map").click();
    console.log("PASS map/grid double-click on live terminals and header, controls excluded, zoom restored");
    for (const { id, runId } of sessions) {
      assert.equal((await api("terminal", "attach", { id })).runId, runId);
      await api("terminal", "stop", { id });
    }
    fs.writeFileSync(unavailable, "");
    await ui.locator("#new-session").click();
    await provider("Claude Code");
    await waitModels();
    await refresh();
    await waitModels();
    assert.equal(await model.locator("option").count(), 1);
    await create.click();
    await dialog.waitFor({ state: "hidden", timeout: 15000 });
    const fallback = (await state()).sessions.find(s => !sessions.some(prior => prior.id === s.id));
    assert.equal(fallback.provider, "claude");
    assert.equal(fallback.model, null);
    await api("terminal", "stop", { id: fallback.id });
    fs.unlinkSync(unavailable);
    fs.writeFileSync(path.join(folder, "chat-terminal-fixture"), "");
    await ui.locator("#new-session").click();
    await provider("GitHub Copilot");
    await waitModels();
    await approval.selectOption("auto");
    await dialog.getByLabel("Workspace", { exact:true }).selectOption("direct");
    await create.click();
    await dialog.waitFor({state:"hidden",timeout:15000});
    const copilot = await until(async () => (await state()).sessions.find(s =>
      s.provider==="copilot" && s.approvalMode==="auto"), "first Copilot approval confirmed", 20000);
    const confirmed = await api("chat","interaction",{id:copilot.id});
    assert.equal(confirmed.liveApprovalMode,"auto");
    await ui.evaluate(async id => {
      const actual = api, runId = db.active.find(r => r.id===id).runId;
      try {
        for (const state of [
          {terminalPrompt:{kind:"approval"}}, {ticket:{runId,inputRevision:1}},
          {terminalRunId:"another-run"}, {blocked:"draft"},
        ]) {
          api = async (domain,action) => {
            if (action==="interaction") return {terminalRunId:runId,...state};
            window.unexpectedStartupCommand = true;
          };
          await applyInitialCopilotApproval(id,runId,"manual");
        }
      } finally { api = actual; }
    },copilot.id);
    assert(!await ui.evaluate(()=>window.unexpectedStartupCommand));
    await api("terminal","stop",{id:copilot.id});
    console.log("PASS four launch settings, confirmed Copilot permissions, prompt and input ownership");
    await stop();
    await start("", profile);
    const reopened = await state();
    assert.equal(reopened.active.length, 0);
    for (const { id, model, approvalMode, effort } of [...sessions, copilot]) {
      const saved = reopened.sessions.find(s => s.id===id);
      assert.equal(saved.model, model);
      assert.equal(saved.effort, effort);
      assert.equal(saved.approvalMode, approvalMode);
    }
    console.log("PASS selected card, plain wheel over all four terminals, map/grid zoom, terminal isolation, run continuity and persisted models");
    const reopenedUi = page();
    const [x,y,z,a] = sessions.map(s=>s.id), b=fallback.id;
    const link = (source,target) => api("app","link",{source,target,read:true});
    await link(y,x); await link(y,z); await link(a,b);
    const refreshList = () => reopenedUi.evaluate(async pid=>{
      await window.workflow.refresh();
      window.workflow.selectProject(pid);
      expandedSessionFolders.add(folderLayoutKey(pid,null));
      renderSessionList();
    },project.id);
    await refreshList();
    const sidebar=reopenedUi.locator("#project-sessions");
    const badges=()=>sidebar.locator(".session-link-group").allTextContents();
    assert.deepEqual(await badges(),["A","A","A","B","B"]);
    const groupColors=()=>sidebar.locator(".session-link-group").evaluateAll(nodes=>nodes.map(n=>getComputedStyle(n).color));
    for (const theme of ["light","dark"]) {
      await reopenedUi.evaluate(t=>window.workflowTheme.setPreference(t),theme);
      const colors=await groupColors();
      assert.equal(colors[0],colors[2]);assert.notEqual(colors[0],colors[3]);
      if(process.env.WORKFLOW_TEST_SETTINGS_CAPTURE) await sidebar.screenshot({path:path.join(__dirname,"../target/session-ux-dev/groups-"+theme+".png")});
    }
    await reopenedUi.locator("#session-search").fill("Gemini");
    assert.deepEqual(await badges(),["B"]);
    await reopenedUi.locator("#session-search").fill("");
    const reverse=await api("app","link",{source:z,target:y,files:true,work:true});
    await refreshList();
    const anchor=id=>sidebar.locator('[data-link-session="'+id+'"]');
    const popup=reopenedUi.locator("#session-link-preview");
    const selected=()=>sidebar.locator(".session-entry.active").getAttribute("data-session-id");
    const previous=await selected();
    await anchor(y).hover();
    await popup.waitFor();
    assert.equal(await popup.locator('[data-direction="out"] .link-preview-peer').count(),2);
    assert.equal(await popup.locator('[data-direction="in"] .link-preview-peer').count(),1);
    assert.match(await popup.locator('[data-direction="in"] small').textContent(),/Read files.*Request work/);
    const direction=id=>anchor(id).evaluate(b=>b.parentElement.dataset.linkDirection);
    assert.equal(await direction(x),"→");
    assert.equal(await direction(z),"↔");
    assert.equal(await direction(a),undefined);
    await anchor(y).click();
    await anchor(a).hover();
    await reopenedUi.waitForTimeout(350);
    assert.equal(await anchor(y).getAttribute("aria-pressed"),"true");
    assert.equal(await selected(),previous);
    await api("app","unlink",{id:reverse.id});
    await reopenedUi.evaluate(()=>window.workflow.refresh());
    await until(async()=>await direction(z)==="→","pinned preview follows permission changes");
    await reopenedUi.keyboard.press("Escape");
    await popup.waitFor({state:"hidden"});
    assert.equal(await direction(x),undefined);
    await anchor(x).hover();
    await popup.waitFor();
    assert.equal(await direction(y),"←");
    assert.equal(await direction(z),undefined,"indirect group members have no arrow");
    await reopenedUi.locator("#session-search").hover();
    await popup.waitFor({state:"hidden"});
    await anchor(y).click();
    await anchor(y).click();
    await popup.waitFor({state:"hidden"});
    await anchor(y).click();
    await popup.getByRole("button",{name:"Close"}).click();
    await popup.waitFor({state:"hidden"});
    await anchor(y).click();
    await reopenedUi.locator("#session-search").click();
    await popup.waitFor({state:"hidden"});
    await reopenedUi.evaluate(()=>openAppearance());
    const showLinks=reopenedUi.locator("#show-session-links");
    await showLinks.uncheck();
    assert.deepEqual(await badges(),[]);
    assert.equal(await reopenedUi.evaluate(()=>localStorage.getItem("workflow-show-session-links")),"false");
    await showLinks.check();
    await reopenedUi.locator("#dialog-footer button").click();
    assert.deepEqual(await badges(),["A","A","A","B","B"]);
    assert.equal(await selected(),previous);
    console.log("PASS directed sidebar preview, reciprocal grants, hover, pin, dismiss, permission refresh and visibility");
    const bridge=await link(z,b);
    await refreshList();
    assert.deepEqual(await badges(),["A","A","A","A","A"]);
    await api("app","unlink",{id:bridge.id});
    await refreshList();
    assert.deepEqual(await badges(),["A","A","A","B","B"]);
    assert.equal((await state()).active.length,0);
    console.log("PASS linked groups across providers, search, unlinked session, bridge merge/split and both themes");
    await reopenedUi.locator("#view-map").click();
    await reopenedUi.locator("#fit").click();
    const closedCard=reopenedUi.locator("#cards .session-card").first();
    const closedId=await closedCard.getAttribute("data-id");
    await closedCard.locator(".terminal-host").dblclick({timeout:5000});
    assert.equal(await reopenedUi.locator("body.focus .session-card.focused").getAttribute("data-id",{timeout:4000}),closedId);
    assert.equal((await state()).active.length,0,"focusing a closed terminal must not start it");
    await reopenedUi.locator("#view-map").click();
    for(let i=0;i<5;i++) await api("app","create_session",{projectId:project.id,provider:"codex",workspaceMode:"direct",tools:false});
    await refreshList();
    await reopenedUi.locator("#fit").click();
    await reopenedUi.waitForTimeout(200);
    const preview=reopenedUi.locator("#cards .deferred-terminal").first();
    const previewId=await preview.getAttribute("data-id",{timeout:4000});
    await preview.locator(".deferred-terminal-content").dblclick({position:{x:20,y:20},timeout:5000});
    assert.equal(await reopenedUi.locator("body.focus .session-card.focused").getAttribute("data-id",{timeout:4000}),previewId);
    assert.equal((await state()).active.length,0);
    console.log("PASS closed and deferred session double-click without provider launch");
    await reopenedUi.locator("#view-grid").click();
    const gridScroll=await reopenedUi.evaluate(async()=>{
      const viewport=document.getElementById("viewport");
      const samples=[];
      for(const to of [0,1,0.45,1]) {
        viewport.scrollTop=to*(viewport.scrollHeight-viewport.clientHeight);
        const before=viewport.scrollTop;
        await new Promise(resolve=>setTimeout(resolve,250));
        samples.push([before,viewport.scrollTop]);
      }
      return samples;
    });
    assert(gridScroll[1][0]>100,"grid must have multiple rows");
    for(const [before,after] of gridScroll) assert(Math.abs(before-after)<1,"mounting cards must not move grid: "+before+" to "+after);
    const bottomCard=reopenedUi.locator("#cards .session-card").last();
    const bottomId=await bottomCard.getAttribute("data-id");
    await bottomCard.locator(".card-header strong").dblclick({timeout:5000});
    assert.equal(await reopenedUi.locator("body.focus .session-card.focused").getAttribute("data-id",{timeout:4000}),bottomId);
    assert.equal((await state()).active.length,0);
    console.log("PASS stable grid when scrolling through previews and double-clicking the bottom row");
  } finally {
    await stop();
  }
};
