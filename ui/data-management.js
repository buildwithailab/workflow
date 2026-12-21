"use strict";

function formatStorageSize(bytes) {
  const value=Math.max(0,Number(bytes)||0);
  if(value<1024) return value+" B";
  if(value<1024*1024) return (value/1024).toFixed(1)+" KiB";
  if(value>=1024**3) return (value/1024**3).toFixed(2)+" GiB";
  return (value/(1024*1024)).toFixed(1)+" MiB";
}

function resetClientLayout(eraseDrafts=false) {
  for(const id of [...views.keys()]) disposeTerminalView(id);
  for(const card of sessionCards.values()) card.remove();
  sessionCards.clear();
  sessionPanels.clear();
  for(const view of chatViews.values()) view.open=false;
  if(eraseDrafts) {
    resetVerificationViews();
    resetSessionUsage();
    chatViews.clear();
    $("#chat-turns").replaceChildren();
    $("#chat-input").value="";
    $("#chat-terminal-output").textContent="";
    $("#chat-images")?.replaceChildren();
    $("#chat-terminal-prompt-text").replaceChildren();
    $("#chat-terminal-choices").replaceChildren();
    $("#chat-terminal-prompt").hidden=true;
  }
  for(const key of Object.keys(projectFocus)) delete projectFocus[key];
  for(const key of Object.keys(projectFolders)) delete projectFolders[key];
  for(const key of Object.keys(folderLayout)) delete folderLayout[key];
  collapsedSessionFolders.clear();
  for(const key of ["agentloom-layout","agentloom-widths","agentloom-sections"]) localStorage.removeItem(key);
  for(const side of Object.values(sidePanels)) document.documentElement.style.removeProperty(side.variable);
  for(const handle of $$("[data-resize]")) $("#"+handle.dataset.resize)?.style.removeProperty("height");
  projectId=folderId=focusId=null;
  mode="map"; camera={x:25,y:40,z:0.75}; panel="browser";
  changesPreference="git";
  changesHistory=false;
  document.body.classList.remove("no-left","no-right","grid","focus");
  $("#providers-section").hidden=true;
}

function rollbackBackupSetting(back) {
  const section=el("section","rollback-setting");
  const enabled=db.preferences?.rollbackBackup===true;
  const {label,input}=check(tr("Geri alma yedeği"),enabled);
  input.id="rollback-backup";
  input.setAttribute("aria-describedby","rollback-help");
  const note=el("p","help",tr("Yeni oturumlarda dosyaların başlangıç durumunu saklar. Mevcut oturumlar ve yedekleri değişmez."));
  note.id="rollback-help";
  section.append(label,note);
  async function save(value) {
    const state=await api("app","preferences",{rollbackBackup:value});
    db.preferences.rollbackBackup=state.preferences.rollbackBackup;
  }
  input.onchange=async()=>{
    if(input.checked) {
      input.checked=false;
      const cancel=()=>openDataManagement(back);
      const warning=el("p","",tr("Geri alma yedeği yeni oturumların açılışını yavaşlatır ve ek disk alanı kullanır. Büyük projelerde bekleme süresi uzayabilir."));
      modal(tr("Geri alma yedeği açılsın mı?"),[warning,el("p","help",tr("Yeni oturumlarda dosyaları ve seçili satırları başlangıç durumuna geri alabilirsin."))],async()=>{
        await save(true);
        if(warning.isConnected && $("#dialog").open) await openDataManagement(back);
      },tr("Yedeği aç"),cancel);
      $("#dialog-footer button").onclick=cancel;
      return;
    }
    input.disabled=true;
    try { await save(false); }
    catch(e) { input.checked=true; error(e); }
    finally { input.disabled=false; }
  };
  return section;
}

function backupCleanupSetting(last) {
  const section=el("section","rollback-setting backup-cleanup");
  const {label,input}=check(tr("Kullanılmayan yedekleri otomatik temizle"),db.preferences?.autoBackupCleanup!==false);
  input.id="backup-cleanup-auto";
  const schedule=el("div","backup-schedule");
  const time=el("input");
  time.type="time"; time.id="backup-cleanup-time"; time.required=true;
  time.value=db.preferences?.backupCleanupTime??"21:00";
  const caption=el("label","",tr("Her gün"));
  caption.htmlFor=time.id;
  const save=button(tr("Saati kaydet"),()=>{});
  save.id="backup-cleanup-save";
  const update=()=>{save.disabled=!time.validity.valid || time.value===(db.preferences?.backupCleanupTime??"21:00");};
  time.oninput=update;
  update();
  const help=el("p","help",tr("Yerel saat kullanılır. Workflow kapalıysa kontrol aynı gün uygulamayı açtığında yapılır. Kullanılan yedekler, arşivler ve proje dosyaları korunur."));
  const status=el("p","help");status.id="backup-cleanup-status";status.setAttribute("aria-live","polite");
  function renderStatus(record) {
    status.classList.toggle("dialog-error",record?.failed===true);
    if(!record?.checkedAt){status.textContent=tr("Henüz kontrol yapılmadı.");return;}
    const date=new Date(record.checkedAt).toLocaleString();
    status.textContent=record.failed ? tr("Son kontrol tamamlanamadı ({date}).",{date}) :
      tr("Son kontrol {date} · {size} boşaltıldı",{date,size:formatStorageSize(record.bytes)});
  }
  renderStatus(last);
  const persist=async patch=>{
    input.disabled=true;time.disabled=true;save.disabled=true;
    try {
      const state=await api("app","preferences",patch);
      for(const key of Object.keys(patch))db.preferences[key]=state.preferences[key];
      if(patch.backupCleanupTime)toast(tr("Temizlik saati kaydedildi."));
    } catch(e) {
      input.checked=db.preferences?.autoBackupCleanup!==false;
      time.value=db.preferences?.backupCleanupTime??"21:00";
      error(e);
    } finally {input.disabled=false;time.disabled=false;update();}
  };
  input.onchange=()=>persist({autoBackupCleanup:input.checked});
  save.onclick=()=>persist({backupCleanupTime:time.value});
  schedule.append(caption,time,save);
  const inspect=button(tr("Depolama kullanımını göster"),()=>{},"quiet");
  inspect.id="backup-cleanup-preview";
  const details=el("div");
  const render=plan=>{
    const list=el("dl","data-stats");
    for(const [key,value] of [["Çalışma alanları",plan.workspaces],["Arşiv klasörleri",plan.archive],
      ["Ortak yedekler",plan.total],["Temizlenebilir yedekler",plan.bytes]]) {
      list.append(el("dt","",tr(key)),el("dd","",value==null?tr("Hesaplanamadı"):formatStorageSize(value)));
    }
    const clean=button(tr("Şimdi temizle"),()=>{});
    clean.id="backup-cleanup-now";clean.disabled=!plan.count;
    clean.onclick=busy(clean,async()=>{
      inspect.disabled=true;
      try {
        const result=await api("data_management","backup_clean",{revision:plan.revision,confirmation:"CLEAN"});
        renderStatus({...result,checkedAt:new Date()});
        render({...plan,total:plan.total-result.bytes,count:0,bytes:0});
      } catch(e) {details.replaceChildren();throw e;}
      finally {inspect.disabled=false;}
    });
    details.replaceChildren(list,clean);
  };
  inspect.onclick=busy(inspect,async()=>{
    details.replaceChildren();
    const plan=await api("data_management","backup_preview");
    if(section.isConnected)render(plan);
  });
  section.append(label,schedule,help,status,inspect,details);
  return section;
}

async function openDataManagement(back = null) {
  const box=el("div","data-management");
  box.id="data-management";
  box.textContent=tr("Yükleniyor…");
  modal(tr("Veri yönetimi"),box,undefined,undefined,back);
  $("#dialog-footer button").textContent=tr("Kapat");
  async function refresh() {
    const status=await api("data_management","status");
    if(!box.isConnected || !$("#dialog").open) return;
    const stats=el("dl","data-stats");
    for(const [label,value] of [
      ["Kayıtlı proje",status.projects],["Oturum",status.sessions],["Arşivlenmiş oturum",status.archived],
      ["Yüklü terminal görünümü",views.size+" / "+MAX_TERMINAL_VIEWS],
      ["Bellekteki terminal süreçleri",status.retainedTerminals],
      ["Çalışma alanı kaydı",formatStorageSize(status.workspaceBytes)],
      ["Kaydedilmiş terminal çıktısı",formatStorageSize(status.terminalBytes)]]) {
      stats.append(el("dt","",tr(label)),el("dd","",value));
    }
    const help=el("p","help",tr("Arşivler otomatik yüklenmez. Terminal görünümleri gerektiğinde, konuşma geçmişi sayfalar halinde açılır."));
    const memory=button(tr("Önbellekleri boşalt"),()=>{});
    memory.id="data-clear-memory";
    memory.onclick=busy(memory,async()=>{
      await api("data_management","clear_memory");
      renderChatView();
      toast(tr("Önbellekler ve geçici tarayıcı hata görüntüleri boşaltıldı. Hesaplar, taslaklar ve geçmiş kayıtları korundu."));
      await refresh();
    });
    const layout=button(tr("Görünüm düzenini sıfırla"),()=>{
      modal(tr("Görünüm düzenini sıfırla"),el("p","help",tr("Kart konumları ve panel düzeni varsayılana döner. Hesaplar, oturumlar, taslaklar ve proje dosyaları korunur. Çalışan terminaller durdurulmaz.")),async()=>{
        await api("data_management","reset_layout");
        resetClientLayout();
        await sync(); setMode("map"); await openPanel("browser");
      },tr("Sıfırla"),()=>openDataManagement(back));
    });
    layout.id="data-reset-layout";
    const reset=button(tr("Proje ve oturum kayıtlarını sıfırla"),()=>confirmReset(status),"danger");
    reset.id="data-reset-records"; reset.disabled=!status.hasRecords && !status.managedFolders;
    const resetHelp=el("p","help",tr("Kayıtlar önce yedeklenir. İstersen sonraki ekranda Workflow kopyalarını da ayrı onayla silebilirsin. Ana kaynak klasörleri, hesaplar ve sağlayıcı konuşmaları korunur."));
    const actions=el("div","data-actions"); actions.append(memory,layout);
    const records=el("section","data-records"); records.append(resetHelp,reset);
    if(status.lastReset?.id && !status.lastReset.destructive && !status.pendingCleanup && !status.hasRecords) {
      const restore=button(tr("Son sıfırlamayı geri al"),()=>{
        modal(tr("Son sıfırlamayı geri al"),el("p","help",tr("Yerel yedekteki proje ve oturum kayıtları geri gelir. Dosyalar değiştirilmez ve hiçbir sağlayıcı başlatılmaz. Bu işlem yalnızca liste boşken kullanılabilir.")),async()=>{
          await api("data_management","restore_records",{confirmation:"RESTORE"});
          resetClientLayout(); await sync(); setMode("map");
        },tr("Geri yükle"),()=>openDataManagement(back));
      });
      restore.id="data-restore-records"; records.append(restore);
    }
    const reload=button(tr("Yenile"),refresh,"quiet");
    box.replaceChildren(rollbackBackupSetting(back),backupCleanupSetting(status.backupCleanup),stats,help,actions,records,reload);
    if(status.pendingCleanup) records.prepend(el("p","dialog-error",tr("Önceki dosya temizliği yarım kaldı. Bazı kopyalar silinmiş olabilir. Sıfırlama ekranında dosya temizliğini seçip güncel önizlemeyi onaylayarak tamamlayabilirsin.")));
    if(status.limited) box.append(el("p","help",tr("Boyut hesabı dosya sınırında durdu; gösterilen değer en az bu kadardır.")));
  }
  function confirmReset(status) {
    const content=el("div");
    content.append(el("p","",tr("{projects} proje ve {sessions} oturum kaydı çalışma alanından kaldırılacak.",{projects:status.projects,sessions:status.sessions})),
      el("p","help",tr("Önce terminalleri, hesap girişini, önizlemeleri ve dahili tarayıcı sekmelerini kapat. Gönderilmemiş taslaklar kapanır. Hesaplar ve diskteki dosyalar korunur.")));
    const deleteFiles=el("input"); deleteFiles.type="checkbox"; deleteFiles.id="data-delete-workspaces";
    const deleteLabel=el("label","update-toggle");
    deleteLabel.append(deleteFiles,document.createTextNode(tr("Workflow'un ayrı çalışma alanlarını ve arşiv kopyalarını da sil")));
    const previewBox=el("div","cleanup-preview"); previewBox.hidden=true;
    const confirmation=el("input"); confirmation.id="data-reset-confirmation";
    confirmation.autocomplete="off";
    const required=el("span","",tr("Onaylamak için SIFIRLA yaz"));
    const confirmLabel=el("label","form-field"); confirmLabel.append(required,confirmation);
    content.append(deleteLabel,previewBox,confirmLabel);
    let preview=null,loading=false,generation=0;
    const expected=()=>deleteFiles.checked?"SIL VE SIFIRLA":"SIFIRLA";
    modal(tr("Proje ve oturum kayıtlarını sıfırla"),content,async()=>{
      if(confirmation.value.trim()!==expected() || loading) throw Error(required.textContent);
      if(deleteFiles.checked && (!preview || preview.blocked.length)) throw Error(tr("Önce dosya temizleme önizlemesini tamamla."));
      const result=await api("data_management","reset_records",{revision:status.revision,confirmation:"RESET",
        ...(deleteFiles.checked?{deleteWorkspaces:true,fileConfirmation:"DELETE",cleanupFingerprint:preview.fingerprint}:{})});
      resetClientLayout(true); await sync(); setMode("map");
      toast(tr(result.filesRemoved
        ? "Kayıtlar ve Workflow kopyaları temizlendi. Ana kaynak klasörleri ve hesaplar korundu."
        : "Kayıtlar yedeklenerek sıfırlandı. Veri yönetiminden geri alabilirsin."));
    },tr("Yedekle ve sıfırla"),()=>openDataManagement(back));
    const apply=$("#dialog-footer .primary");
    function controls() {
      required.textContent=tr(deleteFiles.checked?"Onaylamak için SIL VE SIFIRLA yaz":"Onaylamak için SIFIRLA yaz");
      apply.textContent=tr(deleteFiles.checked?"Kopyaları sil ve sıfırla":"Yedekle ve sıfırla");
      apply.disabled=loading || confirmation.value.trim()!==expected()
        || (deleteFiles.checked && (!preview || preview.blocked.length || (!preview.folders.length && !status.pendingCleanup)))
        || (!deleteFiles.checked && (!status.hasRecords || status.pendingCleanup));
    }
    confirmation.oninput=controls;
    deleteFiles.onchange=async()=>{
      const revision=++generation;
      confirmation.value=""; preview=null; loading=deleteFiles.checked;
      previewBox.hidden=!deleteFiles.checked;
      previewBox.replaceChildren(el("p","help",tr("Klasörler inceleniyor…"))); controls();
      if(!deleteFiles.checked) return;
      try {
        const result=await api("data_management","cleanup_preview");
        if(revision!==generation || !content.isConnected) return;
        preview=result;
        const summary=el("p","",tr("{folders} ayrı klasör · {files} dosya · {size}",{
          folders:result.folders.length,files:result.files,size:formatStorageSize(result.bytes)}));
        previewBox.replaceChildren(summary,el("p","help",tr("Bu kopyalardaki birleştirilmemiş değişiklikler de kalıcı olarak silinir. Dosyalar yedeğe alınmaz; bu seçim geri alınamaz. Ana kaynak kod ve Git dalları korunur.")));
        const list=el("ul","cleanup-targets");
        for(const folder of result.folders) {
          const row=el("li"); row.append(el("strong","",folder.name),el("small","",folder.path)); list.append(row);
        }
        previewBox.append(list);
        for(const issue of result.blocked) {
          const row=el("p","dialog-error"); row.textContent=issue.path+" · "+issue.reason; previewBox.append(row);
        }
        if(!result.folders.length) previewBox.append(el("p","help",tr("Silinebilecek doğrulanmış ayrı çalışma alanı yok.")));
      } catch(e) { if(revision===generation && content.isConnected) previewBox.replaceChildren(el("p","dialog-error",uiError(e))); }
      finally { if(revision===generation) { loading=false; controls(); } }
    };
    controls();
  }
  await refresh();
}
