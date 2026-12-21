"use strict";

const chatViews = new Map();
let shownChatId = null;
let chatPollTimer;
let chatInteractionTimer;
let chatPromptPreview = null;

function scheduleChatInteraction(delay = 0) {
  if (chatInteractionTimer !== undefined || !shownChatId) return;
  chatInteractionTimer = setTimeout(() => {
    chatInteractionTimer = undefined;
    readChatInteraction().catch(error);
  }, delay);
}

async function readChatInteraction() {
  const id = shownChatId;
  if (!id) return;
  const view = chatView(id);
  if (view.readingInteraction) return;
  const bindingRevision = view.bindingRevision;
  const readRevision = view.readRevision || 0;
  const promptRevision = view.promptRevision || 0;
  view.readingInteraction = true;
  try {
    // Native questions must never wait for transcript discovery or filesystem IO.
    const update = await api("chat", "interaction", { id, terminalOutput: view.terminalPreviewOpen === true });
    if (!session(id) || shownChatId !== id || (view.readRevision || 0) !== readRevision
      || view.bindingRevision !== bindingRevision || (view.promptRevision || 0) !== promptRevision
      || view.conversation !== update.conversationId
      || (session(id).conversationId || null) !== update.conversationId) return;
    view.mismatch = update.mismatch;
    view.blocked = update.blocked;
    view.ticket = update.ticket;
    view.recoveryTicket = update.recoveryTicket;
    if (view.failedDraft && (view.ticket || view.failedDraft.runId !== update.terminalRunId)) {
      view.failedDraft = null;
      view.sendError = null;
    }
    view.liveApproval = update.liveApprovalMode;
    if (!view.answeringPrompt) {view.terminalPrompt = update.terminalPrompt;view.terminalControl=update.terminalControl;}
    view.terminalOutput = update.terminalOutput;
    view.terminalRunId = update.terminalRunId;
    const terminal = views.get(id);
    if (terminal?.chatOnly && terminal.runId) scheduleTerminalActivity(id, terminal);
  } catch {
    if (shownChatId === id && (view.readRevision || 0) === readRevision
      && view.bindingRevision === bindingRevision && (view.promptRevision || 0) === promptRevision) {
      view.ticket = null;
      view.blocked = null;
      view.recoveryTicket = null;
      view.terminalPrompt = null;
      view.terminalControl = null;
      view.terminalOutput = null;
      view.terminalRunId = null;
      view.liveApproval = null;
    }
  } finally {
    view.readingInteraction = false;
    if (shownChatId === id) {
      paintChatComposer(session(id), view);
      scheduleChatInteraction(active(id) ? 300 : 850);
    } else if (shownChatId) scheduleChatInteraction();
  }
}

function selectedChatSession() {
  const selected = session(focusId);
  return selected && ["codex", "claude", "copilot", "gemini"].includes(selected.provider) && !selected.login && !selected.archived ? selected : null;
}

function chatView(id) {
  if (!chatViews.has(id))
    chatViews.set(id, { draft: "", images: [], open: false, turns: [], ticket: null, revision: null, bindingRevision: 0, terminalPreviewOpen: false });
  return chatViews.get(id);
}

function setChatView(open) {
  const selected = selectedChatSession();
  if (!selected) return;
  chatView(selected.id).open = open;
  renderChatView();
  // Restore the selected view before keyboard focus can return to xterm.
  renderCards();
  if (!open) requestAnimationFrame(fitTerminals);
}

function scheduleChatRead(delay = 0) {
  if (chatPollTimer !== undefined || !shownChatId) return;
  chatPollTimer = setTimeout(() => {
    chatPollTimer = undefined;
    readChat().catch(error);
  }, delay);
}

function renderChatView() {
  const selected = selectedChatSession();
  const next = selected && chatViews.get(selected.id)?.open ? selected.id : null;
  const switched = shownChatId !== next;
  const area = $("#chat-view");
  const world = $("#world");
  if (switched) $("#chat-model-menu").hidePopover();
  $("#session-view-switch").hidden = !selected;
  $("#session-terminal-view").setAttribute("aria-pressed", String(!next));
  $("#session-chat-view").setAttribute("aria-pressed", String(!!next));
  area.hidden = !next;
  world.inert = !!next;
  $("#viewport").classList.toggle("show-chat", !!next);
  if (next) $("#empty").hidden = true;
  shownChatId = next;
  renderVerificationView();
  if(typeof scheduleSessionUsage==="function") scheduleSessionUsage();
  scheduleNotificationContext();
  if (switched) {
    disposeChatPromptPreview();
    $("#chat-history").replaceChildren();
    $("#chat-history-status").hidden = $("#chat-latest").hidden = true;
    if (!next) $("#chat-turns").replaceChildren();
    clearTimeout(chatPollTimer);
    chatPollTimer = undefined;
    clearTimeout(chatInteractionTimer);
    chatInteractionTimer = undefined;
  }
  for (const [id, view] of chatViews) {
    const owner = session(id);
    if (!owner || owner.archived) chatViews.delete(id);
    else if (id !== next) {
      syncChatBinding(owner, view);
      view.readRevision = (view.readRevision || 0) + 1;
      resetChatHistory(view);
      // Preserve drafts, attachments and answers; release inactive transcripts.
      if (view.turns.length || view.revision || view.terminalOutput) {
        view.turns = [];
        view.revision = null;
        view.terminalOutput = null;
      }
    }
  }
  if (!next) return;
  const view = chatView(next);
  const conversationChanged = syncChatBinding(selected, view);
  if (switched || conversationChanged) {
    $("#chat-input").value = view.draft;
    paintChatImages(view);
    paintChatTurns(view, true);
    scheduleChatRead();
  }
  if (active(next)) scheduleChatRead();
  scheduleChatInteraction();
  paintChatComposer(selected, view);
}

function syncChatBinding(selected, view) {
  const conversation = selected.conversationId || null;
  if (view.conversation === conversation) return false;
  view.bindingRevision++;
  if (view.conversation) {
    const images = view.images;
    view.draft = "";
    view.images = [];
    view.pending = null;
    if (!view.sending) Promise.all(images.map(image => discardScreenshot(selected.id, image))).catch(error);
  }
  view.conversation = conversation;
  view.blocked = null;
  resetChatHistory(view);
  view.revision = null;
  view.turns = [];
  view.ticket = null;
  view.recoveryTicket = null;
  view.failedDraft = null;
  view.liveApproval = null;
  view.terminalPrompt = null;
  view.terminalControl = null;
  view.terminalOutput = null;
  view.terminalRunId = null;
  view.terminalPreviewOpen = false;
  view.promptRevision = (view.promptRevision || 0) + 1;
  view.questionReply = null;
  view.answeredQuestionKey = null;
  view.sendError = null;
  return true;
}

async function readChat() {
  const id = shownChatId;
  if (!id) return;
  const view = chatView(id);
  if (view.reading) return;
  const bindingRevision = view.bindingRevision;
  const readRevision = view.readRevision || 0;
  view.reading = true;
  try {
    const update = await api("chat", "read", { id, revision: view.revision, terminalOutput: !!view.terminalPreviewOpen });
    if (!session(id) || shownChatId !== id || (view.readRevision || 0) !== readRevision
      || view.bindingRevision !== bindingRevision || view.conversation !== update.conversationId
      || (session(id).conversationId || null) !== update.conversationId) return;
    const last = view.turns.at(-1);
    const wasWorking = last?.state === "working" || !!view.pending;
    view.found = update.found;
    view.loadError = !!update.logError;
    if (Array.isArray(update.turns)) {
      const next = update.turns.at(-1);
      const changed = view.revision !== update.revision || view.turns.length !== update.turns.length;
      updateChatTail(view, update);
      view.revision = update.revision;
      const acknowledged = reconcileChatPrompt(view);
      if (shownChatId === id && (changed || acknowledged)) {
        paintChatTurns(view);
        if (wasWorking && next?.state === "completed" && panel === "changes" && changesPreference === "session")
          refreshPanel().catch(error);
      }
    }
    if (view.pending && !active(id)) {
      view.pending = null;
      if (shownChatId === id) paintChatTurns(view);
    }
  } catch {
    if (shownChatId === id && (view.readRevision || 0) === readRevision && view.bindingRevision === bindingRevision) view.loadError = true;
  } finally {
    view.reading = false;
    if (shownChatId === id) {
      paintChatEmpty(view);
      paintChatComposer(session(id), view);
      if (active(id) || view.loadError) scheduleChatRead(850);
    } else if (shownChatId) scheduleChatRead();
  }
}

function paintChatEmpty(view) {
  const empty = $("#chat-empty");
  empty.hidden = view.turns.length > 0 || !!view.pending || !!view.before || !!$("#chat-history").firstChild;
  if (!empty.hidden) {
    empty.textContent = tr(view.mismatch
      ? "Bu konuşmayı Terminal görünümünde bağlayıp yeniden başlat."
      : view.loadError
        ? "Sohbet kaydı yüklenemedi."
        : "Mesajlar konuşma kaydına yazıldığında burada görünür.");
  }
}

function recoverableChatDraft(chat) {
  const ticket = chat.recoveryTicket;
  return ticket && ticket.runId === chat.terminalRunId && chat.failedDraft?.runId === ticket.runId
    && !chat.images.length && chat.draft.trim() === chat.failedDraft.text ? ticket : null;
}

function paintChatComposer(selected, chat) {
  if (!selected) return;
  const id = selected.id;
  const terminal = views.get(id);
  const running = active(id);
  const runId = db.active.find(item => item.id === id)?.runId;
  const currentRun = running && runId && chat.terminalRunId === runId;
  const stopping = !!chat.stopping;
  const prompt = currentRun ? chat.terminalPrompt : null;
  const recovery = currentRun && !stopping && !prompt && recoverableChatDraft(chat);
  const ready = currentRun && !stopping && !prompt && (chat.ticket?.runId === runId || !!recovery);
  const terminalInputPending = terminal?.hasPendingInput();
  const needsLink = selected.workspaceKind === "direct" && !chat.conversation;
  $("#chat-bind").hidden = running || !needsLink;
  $("#chat-start").hidden = running;
  $("#chat-start").disabled = stopping || starting.has(id) || chat.sending || chat.applyingModel || chat.applyingApproval;
  setButtonLoading($("#chat-start"), starting.has(id));
  $("#chat-stop").hidden = !running && !stopping;
  $("#chat-stop").disabled = stopping || !runId;
  setButtonLoading($("#chat-stop"), stopping);
  setButtonLoading($("#chat-send"), !!chat.sending);
  $("#chat-send").disabled = !ready || terminalInputPending || !!chat.attaching || chat.sending || chat.applyingModel || chat.applyingApproval || (!chat.draft.trim() && !chat.images.length);
  const message = tr(stopping ? "Oturum durduruluyor…"
    : recovery && !chat.sending ? "Taslak doğrulandı. Gönder’e basarsan metin tekrar yapıştırılmadan gönderilir."
    : chat.sendError || (chat.applyingModel ? "Model ayarı uygulanıyor…"
    : chat.sending ? "Gönderiliyor…"
    : chat.attaching ? "Dosya ekleniyor…"
    : prompt ? (!chat.draft.trim() && !chat.images.length ? ""
      : prompt.kind === "approval" ? "Önce izin isteğini yanıtla. Mesajın taslakta kalacak."
      : "Önce yukarıdaki soruyu yanıtla. Mesajın taslakta kalacak.")
    : chat.mismatch || needsLink ? "Bu konuşmayı Terminal görünümünde bağlayıp yeniden başlat."
    : !running ? "Mesaj göndermek için terminali başlat."
    : terminalInputPending ? "Terminal girdisi işleniyor…"
    : !ready && currentRun && chat.blocked === "command" ? "Terminalde komut açık. İptal etmek için Terminal’de Esc tuşuna bas."
    : !ready && currentRun && chat.blocked === "draft" ? "Terminalde bir taslak var. Devam etmek için taslağı tamamla veya temizle."
    : !ready && currentRun && chat.blocked === "composer" ? "Giriş satırı henüz tanınmadı. Canlı terminal çıktısını kontrol edebilirsin."
    : !ready ? "Sağlayıcı henüz yeni mesaj almaya hazır değil."
    : ""));
  const status = $("#chat-status");
  status.classList.toggle("chat-status-error", !!chat.sendError && !stopping && !recovery);
  if (status.textContent !== message) status.textContent = message;
  const title = $("#chat-terminal-prompt-title");
  const promptText = $("#chat-terminal-prompt-text");
  $("#chat-terminal-prompt").hidden = !prompt;
  const heading = prompt ? tr(prompt.kind === "approval" ? "Onayın bekleniyor" : "Yanıtın bekleniyor") : "";
  if (title.textContent !== heading) title.textContent = heading;
  const command = prompt?.command;
  const promptBody = command?.body ?? (prompt?.kind === "approval" && prompt.menu ? prompt.menu.question || prompt.text : prompt?.text || "");
  if (promptText.textContent !== promptBody) promptText.textContent = promptBody;
  const choiceArea = $("#chat-terminal-choices");
  const menu = prompt?.menu;
  const control=prompt&&!menu?chat.terminalControl:null;
  const choiceKey = menu ? `${id}:${runId}:${menu.key}` : control?`${id}:${runId}:${control.key}`:"";
  const questionCard = prompt?.kind === "question" && menu;
  choiceArea.classList.toggle("chat-choices", !questionCard);
  const renderKey = `${choiceKey}:${uiLanguage}`;
  if (choiceArea.dataset.key !== renderKey) {
    choiceArea.dataset.key = renderKey;
    choiceArea.replaceChildren();
    if (command) promptText.scrollTop = 0;
    if (menu && questionCard) {
      choiceArea.append(createChatQuestion(chat, choiceKey, menu.question,
        menu.choices.map((label, index) => ({ number: index + 1, label, description: menu.descriptions?.[index] || "" }))
          .filter(choice => choice.number !== menu.customChoice),
        response => answerTerminalChoice(id, choiceKey, response), !!menu.customChoice));
    } else if (control) {
      const keys = [];
      if (command) choiceArea.append(el("div", "chat-command-options", command.options));
      if (command?.pageable) {
        keys.push(["pageUp", "PgUp", "Komutun önceki sayfası"], ["pageDown", "PgDn", "Komutun sonraki sayfası"]);
      }
      keys.push(["up", "↑", "Önceki seçenek"], ["down", "↓", "Sonraki seçenek"],
        ["confirm", "Enter", "Seçili seçeneği gönder"], ["cancel", "Esc", "İptal"]);
      for (const [key, label, title] of keys) {
        const button = el("button", "chat-prompt-key", label);
        button.type = "button";
        button.title = tr(title);
        button.setAttribute("aria-label", tr(title));
        if (command && key !== "cancel") button.dataset.commandKey = key;
        button.onclick = event => {
          if (event.detail > 1) return;
          sendChatPromptKey(id, choiceKey, key).catch(error);
        };
        choiceArea.append(button);
      }
      choiceArea.append(command?.reviewRequired
        ? el("span", "chat-review-hint", tr("Onay için önce PgDn ile komutun kalan satırlarını görüntüle."))
        : el("span", "help", tr("Seçimi oklarla değiştirip Enter ile gönder.")));
    } else if (menu) {
      for (const [index, label] of menu.choices.entries()) {
        const button = el("button", "", `${index + 1} · ${label}`);
        button.type = "button";
        button.setAttribute("aria-label", String(index + 1) + " · " + label);
        if (menu.descriptions?.[index]) {
          button.title = menu.descriptions[index];
          const description = el("span", "chat-choice-description", menu.descriptions[index]);
          description.id = "chat-approval-description-" + index;
          button.setAttribute("aria-describedby", description.id);
          button.append(description);
        }
        button.onclick = () => answerTerminalChoice(id, choiceKey, { choice: index + 1 }).catch(error);
        choiceArea.append(button);
      }
    }
  }
  $("#chat-terminal-prompt").classList.toggle("question-card", !!questionCard);
  promptText.hidden = !!questionCard || (!!control && !command);
  paintChatPromptPreview(id, command ? null : control);
  choiceArea.hidden = !menu&&!control;
  for (const button of choiceArea.querySelectorAll("[data-command-key]")) {
    button.dataset.reviewRequired = String(!!control?.awaitingRedraw || !!command?.disabledKeys.includes(button.dataset.commandKey));
  }
  updateQuestionControls(choiceArea, stopping || !!chat.answeringPrompt || !!terminalInputPending);
  for (const card of $("#chat-turns").querySelectorAll(".chat-question-card")) {
    updateQuestionControls(card, !ready || terminalInputPending || chat.sending || !!chat.pending || !!chat.loadError
      || !!chat.applyingModel || !!chat.applyingApproval || !!chat.attaching);
  }
  const peek = running && !ready && !prompt && !chat.mismatch;
  const expanded = peek && chat.terminalPreviewOpen === true;
  $("#chat-terminal-peek").hidden = !expanded;
  const toggle = $("#chat-show-terminal-output");
  toggle.hidden = !peek;
  toggle.setAttribute("aria-expanded", String(expanded));
  const outputLabel = tr(expanded ? "Canlı Terminal çıktısını gizle" : "Canlı Terminal çıktısını göster");
  toggle.title = outputLabel;
  toggle.setAttribute("aria-label", outputLabel);
  const output = $("#chat-terminal-output");
  output.hidden = !expanded;
  const liveText = expanded && currentRun ? chat.terminalOutput || "" : "";
  if (output.textContent !== liveText) output.textContent = liveText;
  paintChatModelControls(selected, chat);
  paintChatApproval(selected, chat);
}

function disposeChatPromptPreview(){
  if(!chatPromptPreview)return;
  const preview=chatPromptPreview;chatPromptPreview=null;
  preview.releaseTheme();preview.term.dispose();preview.host.remove();
}
function paintChatPromptPreview(id,control){
  if(!control?.screen){disposeChatPromptPreview();return;}
  if(chatPromptPreview?.id!==id){
    disposeChatPromptPreview();
    const host=el('div','chat-permission-screen'),content=el('div','chat-permission-screen-content');host.append(content);
    host.setAttribute('aria-label',tr('Canlı izin ekranı'));
    $('#chat-terminal-prompt-text').after(host);
    const screen=control.screen;
    const term=createWorkflowTerminal({cols:screen.cols,rows:screen.rows,fontSize:12,lineHeight:1.25,fontFamily:'Consolas, Menlo, monospace',scrollback:0,disableStdin:true,cursorBlink:false,theme:workflowTheme.terminalTheme()});
    term.open(content);
    chatPromptPreview={id,host,content,term,releaseTheme:workflowTheme.bindTerminal(term),latest:null,drawing:false,data:null};
  }
  const preview=chatPromptPreview,screen=control.screen;
  const signature=screen.rows+':'+screen.cols+':'+screen.data;
  if(preview.data===signature)return;
  preview.data=signature;preview.latest=screen;
  if(preview.drawing)return;
  preview.drawing=true;
  (async()=>{
    const current=()=>chatPromptPreview===preview&&shownChatId===id;
    while(preview.latest&&current()){
      const packet=preview.latest;preview.latest=null;
      preview.content.style.width=`calc(${packet.cols}ch + 12px)`;preview.content.style.height=(packet.rows*16+10)+'px';
      await applyTerminalFrame(preview.term,packet,decode(packet.data),async bytes=>{
        for(let offset=0;offset<bytes.length&&current();offset+=16*1024)
          await new Promise(resolve=>preview.term.write(bytes.subarray(offset,offset+16*1024),resolve));
      },current);
      if(current()&&!preview.initialPaint){preview.host.scrollTop=preview.host.scrollHeight;preview.initialPaint=true;}
    }
  })().catch(error).finally(()=>{preview.drawing=false;});
}
async function sendChatPromptKey(id,key,keyPress){
  const chat=chatView(id),control=chat.terminalControl,runId=db.active.find(item=>item.id===id)?.runId;
  if(shownChatId!==id||!runId||chat.answeringPrompt||!control||chat.terminalRunId!==runId
    ||views.get(id)?.hasPendingInput()||key!==`${id}:${runId}:${control.key}`)return false;
  chat.answeringPrompt=true;chat.promptRevision=(chat.promptRevision||0)+1;paintChatComposer(session(id),chat);
  try{return await api('chat','prompt_key',{id,runId,key:control.key,inputRevision:control.inputRevision,keyPress});}
  finally{
    chat.answeringPrompt=false;chat.promptRevision=(chat.promptRevision||0)+1;
    if(shownChatId===id){paintChatComposer(session(id),chat);readChatInteraction().catch(error);}
  }
}

async function answerTerminalChoice(id, key, response) {
  const chat = chatView(id);
  const bindingRevision = chat.bindingRevision;
  const terminal = views.get(id);
  const runId = db.active.find(item => item.id === id)?.runId;
  const menu = chat.terminalPrompt?.menu;
  if (shownChatId !== id || !runId || chat.answeringPrompt || !menu
    || terminal?.hasPendingInput() || chat.terminalRunId !== runId
    || key !== `${id}:${runId}:${menu.key}`) return false;
  chat.answeringPrompt = true;
  chat.promptRevision = (chat.promptRevision || 0) + 1;
  paintChatComposer(session(id), chat);
  try {
    await api("chat", "answer_prompt", {
      id, runId, key: menu.key, inputRevision: menu.inputRevision,
      selected: menu.selected, ...response,
    });
    if (chat.bindingRevision !== bindingRevision || chatViews.get(id) !== chat
      || db.active.find(item => item.id === id)?.runId !== runId) return false;
    if (chat.terminalPrompt?.menu?.key === menu.key) chat.terminalPrompt = null;
    return true;
  } finally {
    chat.promptRevision = (chat.promptRevision || 0) + 1;
    chat.answeringPrompt = false;
    if (shownChatId === id) {
      paintChatComposer(session(id), chat);
      readChat().catch(error);
      readChatInteraction().catch(error);
    }
  }
}

function questionOption(label, description = "") {
  const bold = label.match(/^\*\*(.+?)\*\*\s*[—–:.\-]?\s*(.*)$/);
  if (bold) return { label: bold[1], description: [bold[2], description].filter(Boolean).join(" ") };
  const parts = label.match(/^(.*?)\s+[—–]\s+([\s\S]*)$/);
  return { label: parts ? parts[1] : label, description: [parts?.[2], description].filter(Boolean).join(" ") };
}

function updateQuestionControls(card, disabled) {
  card.dataset.disabled = String(!!disabled);
  for (const nested of card.querySelectorAll(".chat-question-card")) nested.dataset.disabled = String(!!disabled);
  for (const control of card.querySelectorAll("input, button")) {
    control.disabled = !!disabled || control.dataset.reviewRequired === "true" || (control.classList.contains("chat-custom-send")
      && !card.querySelector(".chat-custom-input")?.value.trim()) || (control.classList.contains("chat-choice-send")
      && !card.querySelector('input[type="radio"]:checked'));
  }
}

function createChatQuestion(view, key, question, choices, respond, custom = true) {
  const card = el("section", "chat-question-card");
  card.dataset.questionKey = key;
  const heading = el("div", "chat-question-heading");
  const mark = el("span", "chat-question-mark", "?");
  mark.setAttribute("aria-hidden", "true");
  heading.append(mark, el("strong", "", tr("Soru · Birini seç")));
  card.append(heading, el("p", "chat-question-title", question));
  const group = el("div", "chat-question-options");
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", question);
  const submit = async response => {
    if (card.dataset.disabled === "true" || !card.isConnected) return;
    updateQuestionControls(card, true);
    try {
      if (await respond(response) !== true) return;
      if (view.questionReply?.key === key) view.questionReply = null;
      if (card.classList.contains("chat-reply-question")) view.answeredQuestionKey = key;
      card.remove();
      if (shownChatId && chatViews.get(shownChatId) === view) paintChatTurns(view);
    } catch (err) {
      error(err);
    } finally {
      if (shownChatId) paintChatComposer(session(shownChatId), chatView(shownChatId));
    }
  };
  for (const [index, choice] of choices.entries()) {
    const number = choice.number || index + 1;
    const option = questionOption(choice.label, choice.description);
    const row = el("label", "chat-question-option");
    const radio = el("input");
    radio.type = "radio";
    radio.name = "question-" + key;
    radio.value = String(number);
    radio.checked = view.questionReply?.key === key && view.questionReply.choice === number;
    radio.onchange = () => {
      view.questionReply = { key, text: card.querySelector(".chat-custom-input")?.value || "", choice: number };
      choiceSend.hidden = false;
      updateQuestionControls(card, card.dataset.disabled === "true");
    };
    const content = el("span", "chat-choice-content");
    content.append(el("span", "chat-choice-title", option.label));
    if (option.description) content.append(el("span", "chat-choice-description", option.description));
    row.append(radio, content);
    group.append(row);
  }
  card.append(group);
  const choiceSend = el("button", "chat-choice-send primary", tr("Seçimi gönder"));
  choiceSend.type = "button";
  choiceSend.hidden = !group.querySelector('input:checked');
  choiceSend.onclick = () => {
    const choice = Number(group.querySelector('input:checked')?.value);
    if (choice) submit({ choice });
  };
  card.append(choiceSend);
  if (custom) {
    const entry = el("div", "chat-custom-answer");
    const input = el("input", "chat-custom-input");
    input.type = "text";
    input.maxLength = 4000;
    input.placeholder = tr("Kendi yanıtını yaz…");
    input.setAttribute("aria-label", tr("Kendi yanıtın"));
    input.value = view.questionReply?.key === key ? view.questionReply.text : "";
    const button = el("button", "chat-custom-send", "↑");
    button.type = "button";
    button.setAttribute("aria-label", tr("Yanıtı gönder"));
    button.title = tr("Yanıtı gönder");
    input.oninput = () => {
      view.questionReply = { key, text: input.value };
      for (const radio of group.querySelectorAll("input")) radio.checked = false;
      choiceSend.hidden = true;
      button.disabled = card.dataset.disabled === "true" || !input.value.trim();
    };
    button.onclick = () => { if (input.value.trim()) submit({ text: input.value.trim() }); };
    input.onkeydown = event => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        if (!button.disabled) button.click();
      }
    };
    entry.append(input, button);
    card.append(entry);
  }
  updateQuestionControls(card, true);
  return card;
}

const approvalLabels = {
  default: "Sağlayıcı varsayılanı", manual: "Onay iste", auto: "Benim için onayla",
  edits: "Düzenlemeleri onayla", plan: "Plan modu",
};

function approvalModes(provider) {
  if (provider === "gemini") return ["default", "manual", "edits", "plan"];
  return provider === "claude" ? ["default", "manual", "auto", "edits", "plan"]
    : ["default", "manual", "auto"];
}

function approvalOptions(provider) {
  return approvalModes(provider).map(mode => {
    const option = new Option(tr(approvalLabels[mode]), mode);
    option.disabled = provider === "copilot" && mode === "default";
    return option;
  });
}

function paintChatApproval(selected, chat) {
  const control = $("#chat-approval");
  if (control.dataset.provider !== selected.provider || control.dataset.language !== uiLanguage) {
    control.dataset.provider = selected.provider;
    control.dataset.language = uiLanguage;
    control.replaceChildren(...approvalOptions(selected.provider));
  }
  control.value = selected.provider === "copilot" && active(selected.id)
    ? chat.liveApproval || "default"
    : selected.approvalMode || "default";
  control.disabled = !!chat.stopping || !!chat.applyingApproval || !!chat.sending || !!chat.applyingModel
    || (selected.provider === "copilot" && (!active(selected.id) || !chat.ticket));
  control.title = tr(selected.provider === "copilot" ? "Copilot girişe döndüğünde onay seviyesi değiştirilebilir."
    : "Onay seviyesi terminalin bir sonraki başlangıcında uygulanır.");
}

async function selectChatApproval(mode) {
  const selected = selectedChatSession();
  if (!selected || selected.id !== shownChatId) return;
  const chat = chatView(selected.id);
  const ticket = chat.ticket;
  chat.applyingApproval = true;
  paintChatComposer(selected, chat);
  try {
    const applied = await api("chat", "approval", { id: selected.id, mode, ...ticket });
    const current = session(selected.id);
    if (current) current.approvalMode = applied.approvalMode;
    if (selected.provider === "copilot") chat.liveApproval = applied.approvalMode;
    if (active(selected.id) && selected.provider !== "copilot")
      toast(tr("Onay seviyesi terminalin bir sonraki başlangıcında uygulanır."));
    await sync();
  } finally {
    chat.applyingApproval = false;
    if (selected.provider === "copilot") chat.ticket = null;
    if (shownChatId === selected.id) {
      paintChatComposer(session(selected.id), chat);
      scheduleChatRead();
      scheduleChatInteraction();
    }
  }
}

async function chooseSessionImages(id) {
  const picked = await window.__TAURI__.core.invoke("plugin:dialog|open", {
    options: { multiple: true },
  });
  const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
  return attachmentReferences(id, paths);
}

function imagePrompt(images, provider) {
  const references = images.map(image => image.reference).join(" ");
  return !references ? "" : provider === "copilot" ? references : tr(
    images.every(attachment => attachment.kind === "image") ? "Görsel dosyaları {files}" : "Ekli dosyalar {files}",
    { files: references },
  );
}

function attachmentReferences(id, paths) {
  return Promise.all(paths.map(path => api("chat", "file_reference", { id, path })));
}

function discardScreenshot(id, attachment) {
  if (attachment?.attachments) return Promise.all(attachment.attachments.map(item => discardScreenshot(id, item)));
  if (attachment?.attachmentId) return api("chat", "discard_screenshot", { id, attachmentId: attachment.attachmentId });
}

async function collectChatAttachments(id, read) {
  const view = chatViews.get(id);
  if (!view) return;
  const bound = session(id)?.conversationId;
  const bindingRevision = view.bindingRevision;
  const stillBound = () => chatViews.get(id) === view && !!session(id)
    && view.bindingRevision === bindingRevision
    && (!bound || session(id).conversationId === bound);
  view.attaching = (view.attaching || 0) + 1;
  if (shownChatId === id) paintChatComposer(session(id), view);
  try {
    const attachments = (await read(stillBound)).flatMap(item => item?.attachments || [item]);
    if (!stillBound()) {
      await Promise.all(attachments.map(attachment => discardScreenshot(id, attachment)));
      return;
    }
    view.images = [...new Map([...view.images, ...attachments].map(attachment => [attachment.reference, attachment])).values()];
    if (shownChatId === id) paintChatImages(view);
  } finally {
    view.attaching--;
    if (shownChatId === id) paintChatComposer(session(id), chatViews.get(id) || view);
  }
}

async function saveClipboardImage(id, file) {
  if (file?.type !== "image/png") return api("clipboard", "read_attachment", { id });
  if (file.size > 40 * 1024 * 1024) throw Error(tr("Ekran görüntüsü çok büyük."));
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  return api("chat", "paste_screenshot", { id, png: data });
}

function paintChatImages(view) {
  const list = $("#chat-images");
  list.hidden = !view.images.length;
  list.replaceChildren(...view.images.map(image => button(`${image.attachmentId ? tr("Ekran görüntüsü") : image.name} ×`, async () => {
    const id = shownChatId;
    view.images = view.images.filter(item => item !== image);
    paintChatImages(view);
    paintChatComposer(session(id), view);
    // An in-flight send may already refer to this file.
    if (!view.sending) await discardScreenshot(id, image);
  }, "chat-image-chip", tr("Eki kaldır"))));
}

function initAttachmentDrop() {
  let highlighted;
  const destination = (position) => {
    if (!position) return null;
    const node = document.elementFromPoint(position.x / devicePixelRatio, position.y / devicePixelRatio);
    const chat = node?.closest("#chat-view");
    if (chat && shownChatId) return { element: chat, id: shownChatId };
    const terminal = node?.closest(".session-card .terminal-host");
    const id = terminal?.closest(".session-card")?.dataset.id;
    const view = id && views.get(id);
    if (!view?.ready || view.replaying || !active(id) || session(id)?.login) return null;
    return { element: terminal, id, terminal: view };
  };
  const mark = (next) => {
    if (highlighted === next) return;
    highlighted?.classList.remove("file-drop-ready");
    highlighted = next;
    highlighted?.classList.add("file-drop-ready");
  };
  const hover = ({ payload }) => mark(destination(payload?.position)?.element);
  listen("tauri://drag-enter", hover).catch(error);
  listen("tauri://drag-over", hover).catch(error);
  listen("tauri://drag-leave", () => mark(null)).catch(error);
  listen("tauri://drag-drop", ({ payload }) => {
    const target = destination(payload.position);
    mark(null);
    if (!target || !payload.paths?.length) return;
    if (target.terminal) target.terminal.attachFiles(payload.paths);
    else collectChatAttachments(target.id, () => attachmentReferences(target.id, payload.paths)).catch(error);
  }).catch(error);
}

const reasoningLabels = {
  none: "Düşünme kapalı", minimal: "En düşük", low: "Düşük", medium: "Orta",
  high: "Yüksek", xhigh: "Çok yüksek", max: "Maksimum", ultra: "Ultra",
};

function chatModelSettings(selected, chat) {
  const terminal = active(selected.id) ? views.get(selected.id) : null;
  const find = (name) => name && chat.models?.find(model =>
    [model.id, model.name].some(value => value?.toLowerCase() === name.toLowerCase()));
  const saved = find(selected.model);
  const observed = find(terminal?.observedModel);
  const defaultModel = !selected.model && !terminal?.observedModel && chat.models?.find(model => model.default);
  return {
    model: observed || saved || defaultModel,
    modelLabel: observed?.name || terminal?.observedModel || saved?.name || selected.model || defaultModel?.name,
    effort: terminal?.observedEffort || selected.effort,
  };
}

function paintChatModelControls(selected, chat) {
  const { modelLabel, effort } = chatModelSettings(selected, chat);
  for (const [selector, label, value] of [
    ["#chat-model", "Model seç", modelLabel],
    ["#chat-effort", "Düşünme seviyesi", effort && tr(reasoningLabels[effort] || effort)],
  ]) {
    const control = $(selector);
    control.hidden = selector === "#chat-effort" && !["codex", "claude", "copilot"].includes(selected.provider);
    const text = value || tr(label);
    if (control.firstElementChild.textContent !== text) control.firstElementChild.textContent = text;
    const accessible = value ? `${tr(label)} · ${value}` : tr(label);
    control.setAttribute("aria-label", accessible);
    control.title = accessible;
    control.disabled = !!chat.stopping || !!chat.applyingModel || !!chat.applyingApproval || !!chat.sending || starting.has(selected.id);
  }
  const menu = $("#chat-model-menu");
  const notice = menu.querySelector(".chat-model-blocked");
  if (notice && menu.matches(":popover-open")) {
    const blocked = chatModelBlocked(selected.id, chat);
    if (notice.textContent !== blocked) notice.textContent = blocked;
    notice.hidden = !blocked;
    for (const option of menu.querySelectorAll("button")) option.disabled = !!blocked;
  }
}

function chatModelBlocked(id, chat) {
  if (chat.stopping) return tr("Oturum durduruluyor…");
  if (!active(id)) return "";
  const terminal = views.get(id);
  if (terminal?.hasPendingInput()) return tr("Terminal girdisi işleniyor…");
  if (!terminal?.ready || terminal.replaying || !chat.ticket || chat.ticket.runId !== terminal.runId)
    return tr("Model ayarı için Codex’in girişe dönmesini bekle.");
  return "";
}

async function applyChatModel(id, model, effort) {
  const selected = session(id);
  if (!selected || shownChatId !== id) return;
  const chat = chatView(id);
  const blocked = chatModelBlocked(id, chat);
  if (blocked || chat.sending || chat.applyingModel || starting.has(id)) {
    if (blocked) error(blocked);
    return;
  }
  $("#chat-model-menu").hidePopover();
  chat.applyingModel = true;
  paintChatComposer(selected, chat);
  try {
    const ticket = active(id) ? chat.ticket : null;
    const updated = await api("models", "apply", { id, surface: "chat", model: model.id, effort, ...ticket });
    Object.assign(session(id) || selected, { model: updated.model, effort: updated.effort });
    const terminal = views.get(id);
    if (ticket && terminal?.runId === ticket.runId) {
      terminal.observedModel = model.name || model.id;
      terminal.observedEffort = effort;
    }
    await sync();
  } catch (err) {
    error(err);
  } finally {
    chat.applyingModel = false;
    chat.ticket = null;
    if (shownChatId === id) {
      paintChatComposer(session(id), chat);
      scheduleChatRead();
    }
  }
}

let chatModelRequest;

async function openChatModelMenu(anchor, effortPicker) {
  const selected = session(shownChatId);
  if (!selected) return;
  if (selected.provider !== "codex") return openModels(selected.id);
  const menu = $("#chat-model-menu");
  if (menu.matches(":popover-open") && chatModelRequest?.anchor === anchor) {
    menu.hidePopover();
    return;
  }
  menu.hidePopover();
  const request = { anchor, id: selected.id };
  chatModelRequest = request;
  const chat = chatView(selected.id);
  menu.setAttribute("aria-label", anchor.title);
  menu.replaceChildren(el("p", "", tr("Yükleniyor…")));
  const rect = anchor.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - 262))}px`;
  menu.style.bottom = `${innerHeight - rect.top + 6}px`;
  menu.style.maxHeight = `${Math.max(0, Math.min(280, rect.top - 14))}px`;
  menu.showPopover({ source: anchor });
  anchor.setAttribute("aria-expanded", "true");
  const stillOpen = () => chatModelRequest === request && shownChatId === request.id && menu.matches(":popover-open");
  try {
    chat.models = await api("models", "list", { id: request.id });
    if (!stillOpen()) return;
    const { model, effort } = chatModelSettings(session(request.id), chat);
    const item = (label, chosen, run) => {
      const option = button("", () => chosen && active(request.id) ? menu.hidePopover() : run());
      option.setAttribute("aria-pressed", String(chosen));
      option.append(el("span", "", label));
      if (chosen) {
        const marker = el("span", "", "✓");
        marker.setAttribute("aria-hidden", "true");
        option.append(marker);
      }
      return option;
    };
    const items = effortPicker ? (model?.efforts || []).map(({ reasoningEffort: level }) =>
      item(tr(reasoningLabels[level] || level), (effort || model.defaultEffort) === level, () => applyChatModel(request.id, model, level)))
      : chat.models.map(choice => {
        const same = choice.id === model?.id;
        const level = same && choice.efforts?.some(option => option.reasoningEffort === effort)
          ? effort : choice.defaultEffort;
        return item(choice.name || choice.id, same, () => applyChatModel(request.id, choice, level || null));
      });
    menu.replaceChildren(...items);
    if (!items.length) menu.append(el("p", "", tr(model ? "Bu model için düşünme seçeneği yok." : "Önce bir model seç.")));
    menu.append(el("p", "chat-model-blocked"));
    paintChatModelControls(session(request.id), chat);
    if (document.activeElement === anchor) menu.querySelector("button:not(:disabled)")?.focus();
  } catch (err) {
    if (stillOpen()) menu.replaceChildren(el("p", "", tr(err?.message || String(err))));
  }
}

function reconcileChatPrompt(view) {
  const pending = view.pending;
  const last = view.turns.at(-1);
  if (pending && last?.prompt === pending.text.trim() && last.position > pending.position) {
    view.pending = null;
    return true;
  }
  return false;
}

// Only completed, non-interactive history may be reused. Key by log position
// so moving the 60-turn window forward does not redraw every older response.
const staticChatTurns = new WeakMap();
function sameChatTurn(a, b) {
  return a.state === b.state && a.prompt === b.prompt && a.answer === b.answer
    && a.steps?.length === b.steps?.length
    && (!a.steps || a.steps.every((step,i) => step.kind === b.steps[i].kind && step.text === b.steps[i].text));
}

function chatStepList(steps) {
  const list = el("ol", "chat-step-list");
  for (const step of steps) {
    const item = el("li");
    if (step.kind === "commentary") item.append(renderChatText(step.text));
    else item.append(
      el("span", "chat-tool-kind", tr({ command: "Komut", edit: "Dosya düzenleme", tool: "Araç" }[step.kind])),
      el("code", "", step.text),
    );
    list.append(item);
  }
  return list;
}

// Older pages never participate in prompt matching or interactive questions.
// Only the active view owns DOM pages. Offscreen pages keep their height and
// byte range so that paging back down does not retain the entire transcript.
let chatHistoryFrame = 0;
function resetChatHistory(view, before = null) {
  view.historyRequest = null;
  view.historyError = false;
  view.before = view.tailBefore = before;
  if (shownChatId && chatViews.get(shownChatId) === view) {
    $("#chat-history").replaceChildren();
    $("#chat-history-status").hidden = true;
  }
}

function historyBlock(view, entries, end) {
  const node = el("div", "chat-history-page");
  node.dataset.end = String(end);
  node.dataset.from = String(entries[0].position);
  paintChatTurns(view, false, { node, entries });
  return node;
}

function updateChatTail(view, update) {
  const previous = view.turns;
  const first = update.turns[0]?.position;
  const shift = first == null ? -1 : previous.findIndex(t => t.position === first);
  const scroll = $("#chat-scroll");
  if (shift > 0 && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop >= 55) {
    // New prompts push completed turns out of the live window. Keep the
    // displaced prefix between the old pages and the new live window.
    $("#chat-history").append(historyBlock(view, previous.slice(0, shift), first));
  } else if (shift !== 0) {
    resetChatHistory(view, update.before);
  }
  view.tailBefore = update.before ?? null;
  view.turns = update.turns;
}

function scheduleChatHistory() {
  if (chatHistoryFrame || !shownChatId || typeof requestAnimationFrame !== "function") return;
  chatHistoryFrame = requestAnimationFrame(() => {
    chatHistoryFrame = 0;
    if (shownChatId) fillChatHistory(shownChatId).catch(error);
  });
}

async function fillChatHistory(id) {
  const view = chatViews.get(id);
  const scroll = $("#chat-scroll");
  const list = $("#chat-history");
  const status = $("#chat-history-status");
  if (!view || !scroll.clientHeight) return;
  $("#chat-latest").hidden = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < scroll.clientHeight;
  if (!view.conversation || view.historyRequest || view.historyError) return;
  const bounds = scroll.getBoundingClientRect();
  let restore = null;
  for (const page of list.children) {
    const rect = page.getBoundingClientRect();
    const distance = Math.max(bounds.top - rect.bottom, rect.top - bounds.bottom);
    if (page.firstChild && distance > bounds.height * 2 && !page.contains(document.activeElement)) {
      page.style.height = rect.height + "px";
      page.replaceChildren();
    } else if (!page.firstChild && distance < bounds.height && (!restore || distance <= 0)) {
      restore = page;
    }
  }
  const before = restore ? Number(restore.dataset.end) : view.before;
  if (!before || (!restore && scroll.scrollTop > 240)) return;
  const conversationId = view.conversation;
  const request = view.historyRequest = {};
  const current = () => shownChatId === id && chatViews.get(id) === view
    && view.historyRequest === request && session(id)?.conversationId === conversationId;
  status.textContent = tr("Önceki mesajlar yükleniyor…");
  status.disabled = true;
  status.hidden = false;
  try {
    const result = await api("chat", "older", { id, conversationId, before });
    if (!current()) return;
    if (result.conversationId !== conversationId || (result.before != null && !(result.before < before)))
      throw Error("Invalid history cursor");
    const entries = restore ? result.turns.filter(t => t.position >= Number(restore.dataset.from)) : result.turns;
    if (restore && entries[0]?.position !== Number(restore.dataset.from)) throw Error("History changed");
    if (entries.length) {
      const block = historyBlock(view, entries, before);
      const prior = restore?.getBoundingClientRect();
      const top = scroll.scrollTop;
      if (restore) restore.replaceWith(block);
      else list.prepend(block);
      if (!prior || prior.bottom <= bounds.top)
        scroll.scrollTop = top + block.getBoundingClientRect().height - (prior?.height || 0);
    }
    if (!restore) view.before = result.before;
    paintChatEmpty(view);
  } catch {
    if (!current()) return;
    view.historyError = true;
    status.textContent = tr("Önceki mesajlar yüklenemedi. Tekrar dene");
    status.disabled = false;
  } finally {
    if (current()) {
      view.historyRequest = null;
      status.hidden = !view.historyError;
      scheduleChatHistory();
    }
  }
}

function paintChatTurns(view, initial = false, page = null) {
  const scroll = $("#chat-scroll");
  const turns = page?.node || $("#chat-turns");
  const opened = new Set(initial ? [] : [...turns.querySelectorAll("details[open]")].map(node => node.dataset.turn));
  const follow = initial || scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 55;
  const history = new Map();
  if (!initial) for (const node of turns.children) {
    const entry = staticChatTurns.get(node);
    if (entry) history.set(entry.position, node);
  }
  const draw = (entry, index) => {
    const reusable = entry.position != null && index < view.turns.length - 1 && entry.state !== "working";
    const previous = reusable && history.get(entry.position);
    if (previous && sameChatTurn(staticChatTurns.get(previous), entry)) {
      history.delete(entry.position);
      return previous;
    }
    const turn = el("article", "chat-turn");
    if (reusable) staticChatTurns.set(turn, entry);
    turn.append(el("div", "chat-prompt", entry.prompt));
    if (entry.steps?.length) {
      const details = el("details", "chat-steps");
      details.dataset.turn = String(entry.position ?? index);
      details.open = opened.has(details.dataset.turn);
      details.append(el("summary", "", countLabel(entry.steps.length, "{count} işlem")));
      const steps = entry.steps;
      details.ontoggle = () => {
        const list = details.querySelector(".chat-step-list");
        if (details.open && !list) details.append(chatStepList(steps));
        if (!details.open) list?.remove();
      };
      if (details.open) details.ontoggle();
      turn.append(details);
    }
    if (entry.answer) {
      const answer = el("div", "chat-answer");
      const provider = session(shownChatId)?.provider;
      const questionKey = `${shownChatId}:${view.conversation}:${entry.position}:${entry.answer}`;
      const question = !page && !view.pending && view.answeredQuestionKey !== questionKey
        && entry === view.turns.at(-1) && entry.state === "completed"
        ? chatReplyQuestion(entry.answer) : null;
      answer.append(el("strong", "chat-answer-name", `${icons[provider]} ${names[provider]}`));
      if (!question || question.before) answer.append(renderChatText(question ? question.before : entry.answer));
      if (question) {
        const id = shownChatId;
        const key = questionKey;
        const card = createChatQuestion(view, key, question.question, question.choices, response => {
          const selected = selectedChatSession();
          const latest = view.turns.at(-1);
          if (selected?.id !== id || shownChatId !== id || chatViews.get(id) !== view
            || latest?.position !== entry.position || latest?.answer !== entry.answer
            || view.loadError || view.sending || view.pending) throw Error(tr("Soru değişti. Güncel seçeneklerden birini seç."));
          return sendChat(selected, view, response.text || String(response.choice));
        });
        card.classList.add("chat-reply-question");
        answer.append(card);
      }
      turn.append(answer);
    } else if (entry.state === "interrupted") {
      turn.append(el("p", "help", tr("Yanıt kesildi.")));
    } else if (!page && entry.state === "working") {
      turn.append(el("p", "help", tr(active(shownChatId) ? "Yanıt bekleniyor…" : "Bu istek için yanıt kaydedilmedi.")));
    }
    return turn;
  };
  const nodes = (page?.entries || view.turns).map(draw);
  if (!page && view.pending) nodes.push(draw({ prompt: view.pending.text, state: "working" }, view.turns.length));
  const keep = new Set(nodes);
  for (const node of [...turns.children]) if (!keep.has(node)) node.remove();
  nodes.forEach((node,i) => {
    const current = turns.children[i];
    if (!current) turns.append(node);
    else if (current !== node) turns.insertBefore(node, current);
  });
  if (page) return;
  paintChatEmpty(view);
  if (follow) scroll.scrollTop = scroll.scrollHeight;
  scheduleChatHistory();
}

function chatReplyQuestion(answer) {
  const lines = answer.split(/\r?\n/);
  const matchChoice = line => line.match(/^([1-9])(?:[.)]\s+|\s+[-–—]\s+)(.+)$/);
  // Only offer choices from an explicit question at the end of the latest reply.
  // Numbered instructions and code samples remain ordinary message text.
  if (lines.some(line => /^\s*(```|~~~)/.test(line))) return null;
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  const last = lines.at(-1);
  const questionAfter = last && !/^\s/.test(last) && !matchChoice(last) && last.endsWith("?") ? lines.pop() : null;
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  const start = lines.findLastIndex(line => matchChoice(line)?.[1] === "1");
  if (start < 0) return null;
  const choices = [];
  let gap = false;
  for (const line of lines.slice(start)) {
    const choice = matchChoice(line);
    if (choice) {
      if (Number(choice[1]) !== choices.length + 1 || !choice[2].trim()) return null;
      choices.push({ label: choice[2], description: "" });
      gap = false;
    } else if (line.trim()) {
      const current = choices.at(-1);
      if (!current || gap || !/^[ \t]+\S/.test(line)) return null;
      current.description = [current.description, line.trim()].filter(Boolean).join(" ");
    } else gap = true;
  }
  const before = lines.slice(0, start);
  while (before.length && !before.at(-1).trim()) before.pop();
  const question = questionAfter || (before.at(-1)?.trim().endsWith("?") ? before.pop().trim() : null);
  const asksForChoice = question && /\b(?:which|choose|select|prefer|would you|do you want|should (?:i|we)|how should)\b|hangisi|hangileri|hangi |neyi |neleri |seç|tercih|ister misin|nasıl (?:ilerle|yap|devam)/i.test(question);
  return choices.length >= 2 && asksForChoice ? { question, choices, before: before.join("\n").trimEnd() } : null;
}

function renderChatText(text) {
  const output = el("div", "chat-rich");
  const lines = text.split(/\r?\n/);
  const appendInline = (parent, line) => {
    for (const part of line.split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*)/g)) {
      if (part.startsWith("\x60") && part.endsWith("\x60") && part.length > 2)
        parent.append(el("code", "", part.slice(1, -1)));
      else if (part.startsWith("**") && part.endsWith("**") && part.length > 4)
        parent.append(el("strong", "", part.slice(2, -2)));
      else parent.append(part);
    }
  };
  const cells = line => {
    const result=[];let value="",ticks=0;
    for(let i=0;i<line.length;i++){
      const ch=line[i];
      if(ch==="\\"&&i+1<line.length){const next=line[++i];value+=(next==="|"?"|":"\\"+next);continue;}
      if(ch==="`"){
        let end=i+1;while(line[end]==="`")end++;
        const size=end-i;if(!ticks)ticks=size;else if(ticks===size)ticks=0;
        value+=line.slice(i,end);i=end-1;continue;
      }
      if(ch==="|"&&!ticks){result.push(value.trim());value="";}else value+=ch;
    }
    result.push(value.trim());
    if(line.trimStart().startsWith("|")&&result[0]==="")result.shift();
    if(line.trimEnd().endsWith("|")&&result.at(-1)==="")result.pop();
    return result;
  };
  const pipeRow=line=>line?.includes("|")?cells(line):null;
  const alignedRow=line=>!!line && !/^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s)/.test(line)
    && /\S(?:[^\n]*?)(?: {2,}|\t+)\S/.test(line.trim());
  let paragraph = null, list = null, code = null, tableCells = 0;
  for (let lineIndex=0;lineIndex<lines.length;lineIndex++) {
    const line=lines[lineIndex];
    if (/^\s*\x60{3}/.test(line)) {
      if (code) code = null;
      else {
        code = el("code");
        const pre = el("pre");
        pre.append(code);
        output.append(pre);
      }
      paragraph = list = null;
    } else if (code) code.append(line + "\n");
    else if (/^\s*[┌╭╔+][─━═-]{2,}.*[┐╮╗+]\s*$/.test(line)) {
      const block=[line];
      while(lineIndex+1<lines.length&&/^\s*[│║|├┼┤└┘╰╯╚╝╠╬╣╩╦+]/.test(lines[lineIndex+1]))block.push(lines[++lineIndex]);
      output.append(el("pre","chat-table-source",block.join("\n")));
      paragraph=list=null;
    }
    else if (pipeRow(line)&&pipeRow(lines[lineIndex+1])?.length===pipeRow(line).length
      && pipeRow(lines[lineIndex+1]).every(cell=>/^:?-{3,}:?$/.test(cell))) {
      let end=lineIndex+2;
      while(end<lines.length&&lines[end].trim()&&pipeRow(lines[end]))end++;
      const size=(end-lineIndex-1)*pipeRow(line).length;
      if(tableCells+size>1000){
        // Preserve every row without multiplying a long response into tens
        // of thousands of DOM cells. Ordinary tables retain semantic markup.
        output.append(el("pre","chat-table-source",lines.slice(lineIndex,end).join("\n")));
        lineIndex=end-1;paragraph=list=null;continue;
      }
      tableCells+=size;
      const header=pipeRow(line),alignment=pipeRow(lines[++lineIndex]).map(cell=>cell.startsWith(":")&&cell.endsWith(":")?"center":cell.endsWith(":")?"right":"left");
      const wrapper=el("div","chat-table-scroll"),table=el("table"),head=el("thead"),row=el("tr"),body=el("tbody");
      wrapper.tabIndex=0;wrapper.setAttribute("role","region");wrapper.setAttribute("aria-label",tr("Tablo"));
      for(const [index,value] of header.entries()){
        const cell=el("th");cell.setAttribute("scope","col");cell.style.textAlign=alignment[index];appendInline(cell,value);row.append(cell);
      }
      head.append(row);table.append(head,body);
      while(lineIndex+1<end){
        const values=pipeRow(lines[++lineIndex]),row=el("tr");
        for(let index=0;index<header.length;index++){
          const cell=el("td");cell.style.textAlign=alignment[index];appendInline(cell,values[index]||"");row.append(cell);
        }
        body.append(row);
      }
      wrapper.append(table);output.append(wrapper);paragraph=list=null;
    }
    else if (alignedRow(line)&&alignedRow(lines[lineIndex+1])) {
      const block=[line];while(alignedRow(lines[lineIndex+1]))block.push(lines[++lineIndex]);
      output.append(el("pre","chat-table-source",block.join("\n")));paragraph=list=null;
    }
    else if (!line.trim()) paragraph = list = null;
    else {
      const item = line.match(/^\s*([-*]|\d+[.)])\s+(.+)/);
      const heading = line.match(/^\s*#{1,6}\s+(.+)/);
      if (item) {
        paragraph = null;
        const tag = /^\d/.test(item[1]) ? "OL" : "UL";
        if (list?.tagName !== tag) {
          list = el(tag.toLowerCase());
          output.append(list);
        }
        const row = el("li");
        appendInline(row, item[2]);
        list.append(row);
      } else if (heading) {
        paragraph = list = null;
        const title = el("h3");
        appendInline(title, heading[1]);
        output.append(title);
      } else {
        list = null;
        if (paragraph) paragraph.append(" ");
        else {
          paragraph = el("p");
          output.append(paragraph);
        }
        appendInline(paragraph, line);
      }
    }
  }
  return output;
}

async function sendChatMessage(event) {
  event.preventDefault();
  const selected = selectedChatSession();
  if (!selected || selected.id !== shownChatId || $("#chat-send").disabled) return;
  const view = chatView(selected.id);
  const draft = view.draft;
  const images = view.images;
  const text = [draft.trim(), imagePrompt(images, selected.provider)].filter(Boolean).join("\n\n");
  try {
    await sendChat(selected, view, text, { draft, images });
  } catch (err) {
    // The visible composer already reports this error. Keep the toast when
    // the user has since moved to another view.
    if (shownChatId !== selected.id || chatViews.get(selected.id) !== view || !view.sendError) throw err;
    window.reportDiagnosticError?.(err);
  }
}

async function sendChat(selected, view, text, composer) {
  const id = selected.id;
  const bindingRevision = view.bindingRevision;
  const recovery = composer && recoverableChatDraft(view);
  const ticket = recovery || view.ticket;
  const pending = { text, position: view.turns.at(-1)?.position ?? -1 };
  const latestQuestion = view.turns.at(-1);
  const answeredQuestionKey = !view.pending && latestQuestion?.state === "completed" && typeof latestQuestion.answer === "string"
    && chatReplyQuestion(latestQuestion.answer)
    ? `${id}:${view.conversation}:${latestQuestion.position}:${latestQuestion.answer}` : null;
  view.sending = true;
  view.sendError = null;
  paintChatComposer(selected, view);
  try {
    await api("chat", recovery ? "submit_draft" : "send", { id, ...ticket, text });
    if (view.bindingRevision !== bindingRevision) return false;
    view.failedDraft = null;
    if (answeredQuestionKey) view.answeredQuestionKey = answeredQuestionKey;
    view.pending = pending;
    reconcileChatPrompt(view);
    if (composer && view.draft === composer.draft) {
      view.draft = "";
      if (shownChatId === id) $("#chat-input").value = "";
    }
    if (composer) {
      view.images = view.images.filter(image => !composer.images.includes(image));
      if (shownChatId === id) paintChatImages(view);
    }
    if (shownChatId === id) paintChatTurns(view);
    return true;
  } catch (err) {
    if (view.bindingRevision===bindingRevision && chatViews.get(id)===view) {
      view.sendError=typeof err==="string"?err:err?.message||String(err);
      if (composer && ticket && !composer.images.length && !/[\r\n\t]/.test(text))
        view.failedDraft = { runId: ticket.runId, text };
    }
    throw err;
  } finally {
    view.ticket = null;
    view.recoveryTicket = null;
    view.sending = false;
    if (shownChatId === id) {
      paintChatComposer(session(id), view);
      scheduleChatRead();
    }
  }
}

async function stopChatSession() {
  const id=shownChatId,runId=db.active.find(item=>item.id===id)?.runId;
  if(!id||!runId)return;
  const view=chatView(id);if(view.stopping)return;
  const bindingRevision=view.bindingRevision;
  view.stopping=runId;paintChatComposer(session(id),view);
  try {
    await api("terminal","stop",{id,runId});
    const deadline=Date.now()+7000;
    let state=await api("app","state");
    while(state.active.some(run=>run.id===id&&run.runId===runId)){
      if(Date.now()>=deadline)throw Error(tr("Terminal henüz durmadı. Durduktan sonra tekrar dene."));
      await new Promise(resolve=>setTimeout(resolve,100));
      state=await api("app","state");
    }
    if(view.bindingRevision===bindingRevision && chatViews.get(id)===view
      && !state.active.some(run=>run.id===id&&run.runId!==runId)) {
      view.ticket=null;view.sendError=null;view.terminalPrompt=null;view.terminalControl=null;
      view.recoveryTicket=null;view.failedDraft=null;
      view.terminalRunId=null;view.promptRevision=(view.promptRevision||0)+1;
    }
    await sync();
  } finally {
    view.stopping=null;
    if(shownChatId===id&&chatViews.get(id)===view){paintChatComposer(session(id),view);scheduleChatRead();scheduleChatInteraction();}
  }
}

function initChatControls() {
  const scroll = $("#chat-scroll");
  scroll.addEventListener("scroll", scheduleChatHistory, { passive: true });
  $("#chat-history-status").onclick = () => {
    const view = chatViews.get(shownChatId);
    if (view) view.historyError = false;
    $("#chat-history-status").hidden = true;
    scheduleChatHistory();
  };
  $("#chat-latest").onclick = () => {
    const view = chatViews.get(shownChatId);
    if (view) resetChatHistory(view, view.tailBefore);
    scroll.scrollTop = scroll.scrollHeight;
    scheduleChatHistory();
  };
  $("#session-terminal-view").onclick = () => setChatView(false);
  $("#session-chat-view").onclick = () => setChatView(true);
  $("#chat-answer-terminal").onclick = () => {
    const id = shownChatId;
    if (!id) return;
    setChatView(false);
    requestAnimationFrame(() => {
      if (!shownChatId && focusId === id) views.get(id)?.term.focus();
    });
  };
  $("#chat-show-terminal-output").onclick = () => {
    const id = shownChatId;
    if (!id) return;
    const view = chatView(id);
    view.terminalPreviewOpen = !view.terminalPreviewOpen;
    paintChatComposer(session(id), view);
    if (view.terminalPreviewOpen) readChatInteraction().catch(error);
  };
  $("#chat-approval").onchange = (event) => selectChatApproval(event.target.value).catch(error);
  $("#chat-attach-image").onclick = async () => {
    const id = shownChatId;
    if (!id) return;
    try {
      await collectChatAttachments(id, () => chooseSessionImages(id));
    } catch (err) { error(err); }
  };
  $("#chat-model").onclick = (event) => openChatModelMenu(event.currentTarget, false).catch(error);
  $("#chat-effort").onclick = (event) => openChatModelMenu(event.currentTarget, true).catch(error);
  $("#chat-model-menu").addEventListener("beforetoggle", (event) => {
    if (event.newState === "closed") {
      chatModelRequest?.anchor.setAttribute("aria-expanded", "false");
      chatModelRequest = undefined;
    }
  });
  $("#chat-bind").onclick = () => {
    if (shownChatId && !active(shownChatId)) bindHistory(shownChatId).catch(error);
  };
  $("#chat-start").onclick = () => {
    if (shownChatId && !active(shownChatId)) toggleTerminal(shownChatId).catch(error);
  };
  $("#chat-stop").onclick = () => stopChatSession().catch(error);
  $("#chat-composer").onsubmit = event => sendChatMessage(event).catch(error);
  initAttachmentDrop();
  $("#chat-input").addEventListener("paste", (event) => {
    const image = [...(event.clipboardData?.files || [])].find(file => file.type.startsWith("image/"));
    const id = shownChatId;
    if (!id || !image) return;
    event.preventDefault();
    collectChatAttachments(id, async () => {
      const attachment = await saveClipboardImage(id, image);
      return attachment ? [attachment] : [];
    }).catch(error);
  });
  $("#chat-input").oninput = (event) => {
    if (!shownChatId) return;
    const view = chatView(shownChatId);
    view.draft = event.target.value;
    paintChatComposer(session(shownChatId), view);
  };
  $("#chat-input").onkeydown = (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "v" && shownChatId) {
      event.preventDefault();
      const id = shownChatId;
      const input = event.currentTarget;
      collectChatAttachments(id, async (stillBound) => {
        const attachment = await api("clipboard", "read_attachment", { id });
        if (attachment) return [attachment];
        const text = await api("clipboard", "read");
        if (text && shownChatId === id && stillBound()) {
          input.setRangeText(text, input.selectionStart, input.selectionEnd, "end");
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return [];
      }).catch(error);
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    $("#chat-composer").requestSubmit();
  };
}
