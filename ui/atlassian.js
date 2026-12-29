"use strict";

async function openAtlassianConnections(selectedKind = null, back = null) {
  if(selectedKind==="database")return openDatabaseConnections(back);
  const services=[["jira", "Jira"], ["confluence", "Confluence"], ["bitbucket", "Bitbucket"], ["sonarqube", "SonarQube"],["fortify","Fortify SSC"]];
  const selected=services.find(([kind])=>kind===selectedKind);
  if(selectedKind && !selected)return;
  const box = el("div", "atlassian-connections");
  box.append(el("p", "help", tr("Oturum araçları, kayıtlı token’ın sunucudaki yetkileriyle okuma ve yazma işlemleri yapabilir. Sonuçlar seçili modele iletilir. Token sistem kasasında kalır.")));
  if (!selected) box.append(restFallbackControl());
  modal(selected?selected[1]+" · "+tr("Bağlantılar"):tr("Bağlantılar"), box,undefined,undefined,back);
  onDialogLeave(() => {
    for (const field of box.querySelectorAll('input[type="password"]')) field.value = "";
  });
  $("#dialog-footer button").textContent = tr("Kapat");
  if(!selected)box.append(button("Database · "+tr("Bağlantıları yönet"),()=>openDatabaseConnections(()=>openAtlassianConnections(null,back)),"database-settings-link"));
  const loading=el("p","help",tr("Bağlantı bilgileri alınıyor…"));
  loading.setAttribute("role","status");box.append(loading);
  let statuses;
  try {statuses=await refreshSidebarTools();}
  catch(e) {if(box.isConnected){loading.textContent=uiError(e);loading.className="dialog-error";}return;}
  if (!box.isConnected) return;
  loading.remove();
  for (const [kind, name] of selected?[selected]:services) {
    let saved = statuses[kind];
    const card = el("section", "atlassian-connection"), title = el("strong", "", name);
    card.dataset.kind = kind;
    const address = input(saved.baseUrl || "");
    address.type = "url"; address.maxLength = 1024; address.autocomplete = "off";
    address.placeholder = "https://service.example.invalid/" + kind;
    address.setAttribute("aria-label", name + " " + tr("Sunucu adresi"));
    const token = input(""); token.type = "password"; token.maxLength = 1024;
    token.autocomplete = "new-password"; token.spellcheck = false;
    token.setAttribute("aria-label", name + " " + tr("Kişisel erişim token’ı"));
    token.placeholder = tr(saved.configured ? "Boş: kayıtlı token korunur" : "Kişisel erişim token’ı");
    const status = el("p", "help"), actions = el("div", "atlassian-actions");
    const paint = () => {
      status.textContent = tr(saved.unavailable ? "Güvenli token deposuna erişilemiyor." : saved.configured ? "Bağlantı kayıtlı" : "Bağlantı yok");
      remove.disabled = !saved.configured && !saved.unavailable;
    };
    const act = async action => {
      for (const b of actions.children) b.disabled = true;
      address.disabled = token.disabled = true;
      try {
        const result = await api("atlassian", action, { kind, baseUrl: address.value.trim(), token: token.value });
        if(action!=="test")await refreshSidebarTools().catch(()=>{});
        if (!card.isConnected) return;
        if (action === "remove") { saved = {configured:false}; address.value = ""; }
        else if (action === "save") saved = result.connection;
        paint(); status.textContent = tr(action === "test" ? "Bağlantı testi başarılı." : action === "save" ? "Bağlantı kaydedildi." : "Bağlantı kaldırıldı.");
        status.className = "help";
      } catch (e) {
        if (card.isConnected) { status.textContent = uiError(e); status.className = "dialog-error"; }
      } finally {
        if (action !== "test") token.value = "";
        if (card.isConnected) {
          for (const b of actions.children) b.disabled = false;
          remove.disabled = !saved.configured && !saved.unavailable;
          address.disabled = token.disabled = false;
          token.placeholder = tr(saved.configured ? "Boş: kayıtlı token korunur" : "Kişisel erişim token’ı");
        }
      }
    };
    const test = button(tr("Test et"), () => act("test")), save = button(tr("Kaydet"), () => act("save"), "primary"), remove = button(tr("Bağlantıyı kaldır"), () => act("remove"));
    actions.append(test, save, remove);
    card.append(title, field(tr("Sunucu adresi"), address), field(tr("Kişisel erişim token’ı"), token), status, actions);
    if(kind==="fortify")card.append(el("p","help",tr("Fortify SSC REST token’ı kullanılır. UUID biçimindeki token otomatik olarak encoded biçime çevrilir. İşlemler token’ın sunucudaki yetkilerine göre uygulanır.")));
    if(kind==="bitbucket")card.append(el("p","help",tr("Git gönderimi, Workflow aracıyla yalnız kayıtlı HTTPS sunucusuna ve mevcut dala yapılabilir. Git 2.46 veya üstü gerekir. Token modele verilmez; force-push, dal silme ve etiket gönderimi desteklenmez.")));
    box.append(card); paint();
  }
}

function restFallbackControl() {
  const card = el("section", "rest-fallback-setting");
  const toggle = check(tr("MCP bağlanamazsa REST kullan"));
  const control = toggle.input;
  control.id = "rest-fallback";
  const help = el("p", "help", tr("Codex, Claude Code, Copilot ve Gemini, araçları açık oturumlarda yerel komutla kayıtlı servislere ve bağlı oturumlara erişebilir. Konuşma, dosya ve iş isteme izinleri ayrı ayrı uygulanır. Dahili tarayıcı için oturumda ajan erişimi de açık olmalı. Değişiklik açık oturumlarda da geçerlidir."));
  help.id = "rest-fallback-help";
  control.setAttribute("aria-describedby", help.id);
  const error = el("p", "dialog-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  card.append(toggle.label, help, error);
  let saved = false;
  async function update(args) {
    control.disabled = true;
    error.hidden = true;
    try {
      const state = await api("atlassian", "rest_fallback", args);
      saved = state.enabled;
      if (state.unavailable) throw new Error(tr("Yerel REST bağlantısı açılamadı."));
    } catch (e) {
      error.textContent = uiError(e);
      error.hidden = false;
    } finally {
      control.checked = saved;
      control.disabled = false;
    }
  }
  control.onchange = () => update({enabled: control.checked});
  update({});
  return card;
}
