"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const labels = {
  codex: ["Yes, proceed", "Yes, and don't ask again for commands that start with `echo`", "No, and tell Codex what to do differently"],
  claude: ["Yes", "Yes, and don't ask again for: echo", "No"],
  copilot: ["Yes", "Yes, and approve `echo` for this session", "No, and tell Copilot what to do differently (Esc)"],
};

module.exports = async function testChatApprovals({ start, stop, api, until, sleep, page, temporary, data, inlineDiff = false,
  rejectPrompt = (pending, pattern) => assert.rejects(pending, pattern),keyboardFallback=false }) {
  await start();
  try {
    const window = page();
    const skip = window.locator("#dialog").getByRole("button", { name: "Skip", exact: true });
    if (await skip.isVisible()) await skip.click();
    for (const provider of Object.keys(labels)) {
      const folder = path.join(temporary, provider + "-approval-project");
      fs.mkdirSync(folder);
      for (const marker of ["chat-terminal-fixture", "approval-permission-fixture", "approval-activity-redraw-fixture"]) fs.writeFileSync(path.join(folder, marker), "");
      if (provider === "copilot") fs.writeFileSync(path.join(folder, "approval-queue-fixture"), "");
      if(keyboardFallback)fs.writeFileSync(path.join(folder,'approval-keyboard-fixture'),'');
      const project = await api("app", "add_project", { directory: folder });
      const session = await api("app", "create_session", { projectId: project.id, provider, workspaceMode: "isolated", tools: false });
      const { id } = session;
      // Bind an actual generated native-history record so losing a conversation
      // cannot pass a continuity assertion just because both sides are null.
      const conversationId = randomUUID();
      const timestamp = new Date().toISOString();
      const cwd = session.directory;
      const [location, header] = {
        codex: [["test-codex-home", "sessions", "rollout-" + conversationId + ".jsonl"], { type: "session_meta", payload: { id: conversationId, cwd, timestamp } }],
        claude: [["test-claude-home", "projects", "synthetic", conversationId + ".jsonl"], { type: "user", sessionId: conversationId, cwd, timestamp, message: { role: "user", content: "Use the sample." } }],
        copilot: [["test-copilot-home", "session-state", conversationId, "events.jsonl"], { type: "session.start", timestamp, data: { sessionId: conversationId, context: { cwd } } }],
      }[provider];
      const history = path.join(data, ...location);
      fs.mkdirSync(path.dirname(history), { recursive: true });
      fs.writeFileSync(history, JSON.stringify(header) + "\n");
      await api("history", "bind", { id, conversationId });

      await window.evaluate(async id => {
        await window.workflow.refresh();
        window.workflow.selectSession(id, true);
      }, id);
      await window.locator("#session-chat-view").click();
      await window.locator("#chat-start").click();
      await until(async () => (await api("chat", "interaction", { id })).ticket, provider + " ready");
      const { runId, pid } = await api("terminal", "attach", { id });
      const input = window.locator("#chat-input");
      const send = window.locator("#chat-send");
      const card = window.locator("#chat-terminal-prompt");
      await input.fill("Inspect the sample commands.");
      await send.click();
      const artifact = name => path.join(data, "test-input", provider + "-approval-" + name);
      const signal = name => fs.writeFileSync(artifact(name), "");
      const wire = () => fs.readFileSync(artifact("wire.bin"), "latin1");
      const decision = round => fs.readFileSync(artifact("decision-" + round), "utf8");
      const prompt = async () => (await api("chat", "interaction", { id })).terminalPrompt;
      const answer = (menu, choice, extra = {}) => api("chat", "answer_prompt", { id, runId, ...menu, choice, ...extra });
      const scopedButton = choice => card.getByRole("button", { name: choice + " · " + labels[provider][choice - 1], exact: true });
      async function visibleMenu(target) {
        const menu = await until(async () => {
          const current = await prompt();
          return current?.kind === "approval" && current.menu?.question.includes(target) && current.menu;
        }, provider + " actionable approval with full target");
        await card.locator("pre").filter({ hasText: target }).waitFor();
        if (inlineDiff) {
          // Prove that this is the diff fixture, including after isolated copying.
          // A normal command-approval screen must not satisfy the diff scenario.
          for (const text of ["- previous sample", "+ " + target,
            provider === "codex" ? "$ echo fixed-sample" : "sample.rs"]) {
            assert(menu.question.includes(text), "approval identity includes the unchanged target and actual diff");
            await card.locator("pre").filter({ hasText: text }).waitFor();
          }
        }
        await card.getByText("Approval required", { exact: true }).first().waitFor();
        assert(await window.locator("#chat-terminal-output").isHidden(), "decision works with terminal preview collapsed");
        assert.deepEqual(menu.choices, labels[provider], "native decision scopes preserved");
        assert.equal(menu.descriptions[1],"Only this tool and the displayed scope.");
        await card.locator("#chat-approval-description-1").getByText("Only this tool and the displayed scope.",{exact:true}).waitFor();
        for (const choice of [1, 2, 3]) await scopedButton(choice).waitFor();
        return menu;
      }
      const draft = "Keep this follow-up in the composer.";
      for (let round = 1; round <= 4; round++) {
        if (round > 1) signal("open-" + round);
        if(keyboardFallback&&round>=3){
          const live=await until(async()=>{const state=await api('chat','interaction',{id});return state.terminalPrompt?.kind==='approval'&&!state.terminalPrompt.menu&&state.terminalControl&&state;},provider+' unsupported menu remains actionable inside Chat');
          await card.getByRole('button',{name:'Next option',exact:true}).waitFor();
          assert(await card.locator('.chat-permission-screen .xterm').isVisible(),'the actual native colors and selected row are visible');
          const action=(keyPress,extra={})=>api('chat','prompt_key',{id,runId,...live.terminalControl,keyPress,...extra});
          const offset=wire().length;
          await rejectPrompt(action('confirm',{inputRevision:live.terminalControl.inputRevision+1}),/Soru değişti/);
          await rejectPrompt(action('confirm',{runId:randomUUID()}),/Oturum çalıştırması değişti/);
          await rejectPrompt(action('unknown'),/Geçersiz seçim/);
          assert.equal(wire().length,offset,'stale or unsupported actions never write input');
          if(round===3){
            await card.getByRole('button',{name:'Next option',exact:true}).click();
            await until(async()=>((await api('chat','interaction',{id})).terminalControl?.inputRevision||0)>live.terminalControl.inputRevision,'arrow input has a new revision');
            await window.waitForTimeout(350);
            await card.getByRole('button',{name:'Next option',exact:true}).click();
            await window.waitForTimeout(350);
            await card.getByRole('button',{name:'Submit selected option',exact:true}).click();
          }else await card.getByRole('button',{name:'İptal',exact:true}).or(card.getByRole('button',{name:'Cancel',exact:true})).click();
          await until(()=>decision(round)===(round===3?'3':'cancel'),provider+' native keyboard decision');
          await card.waitFor({state:'hidden'});
          assert.equal(wire().slice(offset),round===3?'\x1b[B\x1b[B\r':'\x1b','one deliberate key per user action');
          const retained=await api('terminal','attach',{id});assert.equal(retained.runId,runId);assert.equal(retained.pid,pid);
          continue;
        }
        let menu = await visibleMenu("echo sample-" + round);
        const offset = wire().length;
        const movement = () => wire().slice(offset);
        if (round === 1) {
          await window.locator("#session-terminal-view").click();
          await until(()=>window.evaluate(id=>views.get(id)?.ready && views.get(id)?.nativeActivity?.promptKind==="approval" && activity.get(id)?.key==="permission",id),provider+" current-screen permission badge");
          await window.evaluate(id=>{
            const view=views.get(id), states=[];
            const sample=()=>{const key=view.state.dataset.state;if(states.at(-1)!==key)states.push(key);};
            sample();
            const observer=new MutationObserver(sample);observer.observe(document.body,{subtree:true,childList:true,attributes:true});
            window.activityRedrawTest={view,states,observer,seq:view.seq};
          },id);
          signal("activity-redraw-start");
          await until(()=>fs.existsSync(artifact("activity-redraw-done")),provider+" actual PTY redraw stream");
          await sleep(250);
          const observed=await window.evaluate(()=>{
            const test=window.activityRedrawTest;test.observer.disconnect();delete window.activityRedrawTest;
            return {states:test.states,bytes:test.view.seq-test.seq};
          });
          assert(observed.bytes>10,"actual terminal redraw packets reached the renderer");
          assert.deepEqual(observed.states,["permission"],provider+" permission badge never flickers during cursor redraws");
          assert.equal(movement(),"","observing status writes no terminal input");
          await window.locator("#session-chat-view").click();
          menu=await visibleMenu("echo sample-"+round);
          await input.fill(draft);
          assert(await send.isDisabled());
          await rejectPrompt(answer(menu, 1, { runId: randomUUID() }), /Oturum çalıştırması değişti/);
          await rejectPrompt(answer(menu, 1, { inputRevision: menu.inputRevision + 1 }), /Soru değişti/);
          await rejectPrompt(answer(menu, 1, { key: randomUUID() }), /Soru değişti/);
          await scopedButton(1).focus();
          await scopedButton(1).press("Tab");
          assert.equal(movement(), "", "focus navigation and stale actions write no terminal bytes");
          assert.equal((await prompt()).menu.selected, 2);
        }
        if (round === 4) {
          // Changing only the target during a selection redraw invalidates the
          // original menu even though its provider, labels and ordinal still match.
          await rejectPrompt(answer(menu, 3), /Soru değişti/);
          const updated = await visibleMenu("echo changed-target");
          assert(menu.key !== updated.key, "target is part of approval identity");
          assert.equal(updated.selected, 2);
          await rejectPrompt(answer(updated, 3, { key: menu.key }), /Soru değişti/);
          assert.equal(movement(), "\x1b[B", "changed target receives no Enter");
          await scopedButton(3).click();
        } else if (round === 1) {
          await scopedButton(1).evaluate(button => { button.click(); button.click(); });
        } else {
          await scopedButton(round).click();
        }
        if (round === 3) {
          await until(() => movement().length > 0, "first native arrow reaches fixture");
          await sleep(160);
          assert.equal(movement(), "\x1b[B", "waits for selected row to redraw before another arrow or Enter");
          assert(!fs.existsSync(artifact("decision-3")), "navigation alone is not consent");
          signal("release-redraw");
        }
        await until(() => decision(round) === String(Math.min(round, 3)), provider + " expected native decision");
        await card.waitFor({ state: "hidden" });
        await rejectPrompt(answer(menu, Math.min(round, 3)), /Soru değişti/);
        assert.equal(movement(), ["\x1b[A\r", "\x1b[B\r", "\x1b[B\x1b[B\r", "\x1b[B\x1b[B\r"][round - 1],
          "one row at a time and exactly one Enter, including after duplicate actions");
        const attached = await api("terminal", "attach", { id });
        const live = await api("chat", "interaction", { id });
        assert(attached.pid === pid && attached.runId === runId && live.conversationId === conversationId, "same process and bound conversation");
        assert.equal(await input.inputValue(), draft, "answer preserves the separate composer draft");
      }
      if (provider === "copilot") {
        const offset = wire().length;
        signal("open-queue");
        const first = await until(async () => {
          const current = await prompt();
          return current?.kind === "approval" && current.menu?.question.includes("sample-5") && current.menu;
        }, "complete Copilot command with queue counter");
        await card.getByRole("button", { name: "1 · Yes", exact: true }).click();
        const keyButton = name => card.getByRole("button", { name, exact: true });
        const enter = keyButton("Submit selected option");
        const next = keyButton("Next command page");
        const previous = keyButton("Previous command page");
        for (const round of [6, 7, 8]) {
          const pageText = index => card.locator("pre").filter({hasText: "sample-" + round + "-" + index});
          await pageText(0).waitFor();
          const state = await api("chat", "interaction", {id});
          assert(state.terminalPrompt.command.reviewRequired && state.terminalControl);
          assert(await enter.isDisabled(), "cannot approve an unread command");
          assert(await previous.isDisabled(), "first page cannot navigate backwards");
          if (round === 8) {
            await card.locator(".chat-review-hint").waitFor();
            await card.locator(".chat-command-options").filter({hasText:"❯ 2."}).waitFor();
            assert(await send.isDisabled(), "a follow-up is not consent");
            await window.locator("#chat-status").filter({hasText:"Respond to the permission request first"}).waitFor();
          }
          const key = keyPress => api("chat", "prompt_key", {id,runId,...state.terminalControl,keyPress});
          await rejectPrompt(answer(first, 1), /Soru değişti/);
          await rejectPrompt(key("confirm"), /kalan satırlarını/);
          await next.click();
          await pageText(1).waitFor();
          assert(await next.isDisabled(), "last page cannot navigate forwards");
          await rejectPrompt(key("pageDown"), /Soru değişti/);
          if (round === 6) {
            await previous.click();
            await pageText(0).waitFor();
            await next.click();
            await pageText(1).waitFor();
          } else if (round === 7) {
            await keyButton("Next option").click();
            const pending = await until(async () => {
              const current = (await api("chat", "interaction", {id})).terminalControl;
              return current?.awaitingRedraw && current;
            }, "navigation is awaiting the Copilot redraw");
            await rejectPrompt(api("chat", "prompt_key", {id, runId, ...pending, keyPress:"confirm"}), /Soru değişti/);
            await rejectPrompt(api("chat", "prompt_key", {id, runId, ...pending, keyPress:"down"}), /Soru değişti/);
            await until(() => enter.isDisabled(), "previous selection cannot be confirmed before redraw");
            signal("release-queue-redraw");
            await card.locator(".chat-command-options").filter({hasText:"❯ 2."}).waitFor();
            await keyButton("Next option").click();
            await card.locator(".chat-command-options").filter({hasText:"❯ 3."}).waitFor();
          } else {
            await keyButton("Previous option").click();
            await card.locator(".chat-command-options").filter({hasText:"❯ 1."}).waitFor();
          }
          await enter.click();
        }
        await card.waitFor({state: "hidden"});
        await until(async () => !(await send.isDisabled()), "compact Copilot editor accepts the retained follow-up");
        assert.deepEqual([5, 6, 7, 8].map(decision), ["1","1","3","1"]);
        assert.equal(wire().slice(offset), "\r\x1b[6~\x1b[5~\x1b[6~\r\x1b[6~\x1b[B\x1b[B\r\x1b[6~\x1b[A\r");
        assert.equal((await api("chat", "interaction", {id})).conversationId, conversationId);
        assert.equal(await input.inputValue(), draft);
        const followUp = wire().length;
        await send.click();
        await until(async () => (await input.inputValue()) === "", "follow-up submitted from Chat");
        assert.equal(wire().slice(followUp), "\x1b[200~" + draft + "\x1b[201~\r");
        assert.equal((await api("terminal","attach",{id})).runId,runId);
        console.log("PASS consecutive Copilot commands, review gates, pagination, denial and stale input");
      }
      await api("terminal", "stop", { id, runId });
      console.log("PASS " + provider + " Chat approval for once, scoped consent and denial with exact PTY input and guarded target changes");
    }
  } finally {
    await stop();
  }
};
