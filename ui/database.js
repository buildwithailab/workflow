"use strict";
async function openDatabaseConnections(back=null,selected=null) {
  const root=el("div","database-connections");
  let editorEpoch=0,closed=false;
  const clearStrings=()=>root.querySelectorAll('.database-connection-string').forEach(input=>input.value="");
  modal(tr("Database"),root,undefined,undefined,back);
  $("#dialog-footer button").textContent=tr("Kapat");
  onDialogLeave(()=>{closed=true;editorEpoch++;clearStrings();});
  const active=()=>!closed&&root.isConnected&&$("#dialog").open;
  root.append(el("p","help",tr("Bağlantı dizesi sistem kasasında kalır; modele yalnız bağlantı adı ve izinli araç yanıtları gönderilir.")));
  root.append(el("p","help",tr("Yetkiler Workflow araçları için geçerlidir. Veritabanı hesabını da en az yetkiyle oluştur.")));
  const loading=el("p","help",tr("Bağlantı bilgileri alınıyor…"));root.append(loading);
  let status;
  try{status=await api("database","status");}catch(e){if(active()){loading.className="dialog-error";loading.textContent=uiError(e);}return;}
  if(!active())return;loading.remove();
  const catalog=el("div","database-catalog"),editor=el("div","database-editor");root.append(catalog,editor);
  const items=status.items||[],invalidItems=status.invalidItems||[];
  const recoveryName=saved=>saved.name||tr("Sorunlu bağlantı {number}",{number:invalidItems.indexOf(saved)+1});
  const recoveryReason=saved=>tr(({format:"Bağlantı kaydı eksik veya uyumsuz.",identity:"Bağlantı kimliği doğrulanamadı.",duplicate:"Bağlantı kimliği başka bir kayıtla çakışıyor.",catalog:"Bağlantı listesi beklenen biçimde değil."})[saved.reason]||"Bağlantı kaydı eksik veya uyumsuz.");
  const recoveryNotice=el("p","help database-recovery-notice");root.insertBefore(recoveryNotice,catalog);
  const remove=saved=>{
    const invalid=!!saved.recoveryKey;
    const content=el("p","help",tr(invalid?"Yalnız seçili sorunlu kayıt ve güvenle eşleşen kasa kaydı Workflow’dan kaldırılır. Diğer bağlantılar ve veritabanındaki veriler korunur.":"Bu kayıt ve güvenle eşleşen kasa kaydı Workflow’dan kaldırılır. Veritabanındaki veriler korunur."));let left=false;
    modal(tr("Bağlantıyı kaldır")+" · "+(invalid?recoveryName(saved):saved.name),
      content,async()=>{
        await api("database",invalid?"recover_remove":"remove",invalid?{recoveryKey:saved.recoveryKey}:{id:saved.id,revision:saved.revision});
        refreshSidebarTools().catch(()=>{});
        if(left||!content.isConnected||!$("#dialog").open)return;
        await openDatabaseConnections(back);
        toast(tr("Bağlantı kaldırıldı."));
      },tr("Kaldır"),()=>openDatabaseConnections(back,saved.recoveryKey||saved.id));
    onDialogLeave(()=>{left=true;});
    $("#dialog-footer .primary").classList.replace("primary","danger");
  };
  const edit=saved=>{
    if(!active())return;
    const invalid=!!saved?.recoveryKey;
    const epoch=++editorEpoch;clearStrings();
    editor.replaceChildren();catalog.querySelectorAll("button[data-id],button[data-recovery-key]").forEach(b=>b.classList.toggle("selected",invalid?b.dataset.recoveryKey===saved.recoveryKey:b.dataset.id===saved?.id));
    const form=el("section","atlassian-connection");form.dataset.kind="database";
    const current=()=>active()&&epoch===editorEpoch&&form.isConnected;
    const name=input(saved?.name||""),engine=el("select"),connection=input("");
    name.maxLength=80;name.autocomplete="off";name.setAttribute("aria-label",tr("Bağlantı adı"));
    if(invalid){const option=el("option","",tr("Veritabanı türünü seç"));option.value="";option.disabled=true;engine.append(option);}
    for(const [value,label] of [["sqlserver","SQL Server"],["postgresql","PostgreSQL"]]){const option=el("option","",label);option.value=value;engine.append(option);}engine.value=saved?.engine||(invalid?"":"sqlserver");engine.setAttribute("aria-label",tr("Veritabanı türü"));
    connection.className="database-connection-string";connection.type="password";connection.maxLength=1600;connection.autocomplete="new-password";connection.spellcheck=false;
    connection.placeholder=tr(saved&&!invalid?"Boş: kayıtlı bağlantı dizesi korunur":"Bağlantı dizesi");connection.setAttribute("aria-label",tr("Bağlantı dizesi"));
    const reveal=button(tr("Göster"),()=>{const show=connection.type==="password";connection.type=show?"text":"password";reveal.textContent=tr(show?"Gizle":"Göster");reveal.setAttribute("aria-pressed",String(show));},"quiet");
    reveal.setAttribute("aria-pressed","false");
    const connectionField=el("div","database-secret-field");connectionField.append(connection,reveal);
    const permissions=el("fieldset","database-permissions");permissions.append(el("legend","",tr("Modelin yapabilecekleri")));
    const checks={};
    for(const [key,label] of [["schema","Şema ve tanım okuma"],["read","Sınırlı veri okuma"],["sql","Serbest SQL: yazma, DDL ve prosedür dahil"]]){
      const row=el("label","database-permission"),check=el("input");check.type="checkbox";check.checked=saved?.permissions?.[key]===true;check.dataset.permission=key;checks[key]=check;row.append(check,document.createTextNode(tr(label)));permissions.append(row);
    }
    const warning=el("p","help database-sql-warning",tr("Serbest SQL diğer okuma yetkilerini de kapsar. Bağlantıdaki hesabın izin verdiği verileri değiştirebilir veya silebilir. Varsayılan olarak kapalıdır."));
    permissions.append(warning);const paintWarning=()=>{warning.hidden=!checks.sql.checked;};checks.sql.onchange=paintWarning;paintWarning();
    const projects=el("fieldset","database-projects");projects.append(el("legend","",tr("Erişebilen projeler")));
    const projectInputs=[];
    for(const project of (db.projects||[]).filter(p=>!p.removed)){
      const row=el("label","database-permission"),check=el("input");check.type="checkbox";check.value=project.id;check.checked=saved?.projectIds?.includes(project.id)||(!saved&&project.id===projectId);check.dataset.projectId=project.id;projectInputs.push(check);row.append(check,document.createTextNode(project.name));projects.append(row);
    }
    if(!projectInputs.length)projects.append(el("p","help",tr("Projeyi ekledikten sonra bu bağlantıya erişim verebilirsin.")));
    const message=el("p","help"),actions=el("div","atlassian-actions");
    const act=async action=>{
      if(!current())return;
      const controls=[...root.querySelectorAll("button,input,select")].map(node=>[node,node.disabled]);controls.forEach(([node])=>node.disabled=true);
      message.className="help";message.textContent=tr(action==="test"?"Bağlantı test ediliyor…":"İşlem sürüyor…");
      const args={...(invalid?{recoveryKey:saved.recoveryKey}:saved?{id:saved.id,revision:saved.revision}:{}),name:name.value.trim(),engine:engine.value,connectionString:connection.value,
        permissions:Object.fromEntries(Object.entries(checks).map(([key,node])=>[key,node.checked])),projectIds:projectInputs.filter(n=>n.checked).map(n=>n.value)};
      try{
        const result=await api("database",invalid&&action==="save"?"recover_save":action,args);
        if(action!=="test")refreshSidebarTools().catch(()=>{});
        if(!current())return;
        if(action==="test"){message.textContent=tr("Bağlantı testi başarılı.");return;}
        // Any write can change recovery locators for the remaining records.
        // Refetch instead of retaining keys from the previous catalog revision.
        await openDatabaseConnections(back,result.connection.id);toast(tr("Bağlantı kaydedildi."));
      }catch(e){if(current()){message.className="dialog-error";message.textContent=uiError(e);}}
      finally{args.connectionString="";if(current())controls.forEach(([node,disabled])=>{if(node.isConnected)node.disabled=disabled;});}
    };
    const test=button(tr("Test et"),()=>act("test")),save=button(tr("Kaydet"),()=>act("save"),"primary");actions.append(test,save);
    if(saved)actions.append(button(tr("Bağlantıyı kaldır"),()=>remove(saved),"danger"));
    if(invalid)form.append(el("p","database-recovery-warning",recoveryReason(saved)+" "+tr("Bu bağlantı kullanıma kapalı. Ayarlarını, izinlerini ve erişebilen projeleri kontrol edip kaydet.")));
    form.append(field(tr("Bağlantı adı"),name),field(tr("Veritabanı türü"),engine),field(tr("Bağlantı dizesi"),connectionField),
      el("p","help",tr("Bağlantı testi isteğe bağlıdır. Test başarısız olsa da kaydedebilirsin. Bağlantı ayarları test veya sorgu sırasında denetlenir.")),
      el("p","help",tr("SQL Server: ADO.NET bağlantı dizesi. PostgreSQL: URI veya anahtar=değer biçimi. TLS sertifikası doğrulanır.")),permissions,projects,
      el("p","help",tr("Yeni izinler yeni isteklere uygulanır. Başlamış bir SQL işlemi sunucuda tamamlanmış olabilir; sonucu belirsiz işlem otomatik tekrarlanmaz.")),message,actions);
    editor.append(form);
    if(saved){
      const waiting=invalid?[...form.querySelectorAll("input,select,button")]:[connection,reveal,test,save];
      for(const node of waiting)node.disabled=true;
      message.textContent=tr("Bağlantı dizesi alınıyor…");
      api("database",invalid?"recover_edit":"edit",invalid?{recoveryKey:saved.recoveryKey}:{id:saved.id,revision:saved.revision}).then(result=>{
        if(current()){
          connection.value=result.connectionString||"";
          if(invalid){name.value=result.connection?.name||"";engine.value=result.connection?.engine||"";}
          message.textContent=invalid&&!result.connectionStringAvailable?tr("Kayıtlı bağlantı dizesi güvenle eşleştirilemedi. Kaydetmek için bağlantı dizesini yeniden gir."):"";
        }
        result.connectionString="";
      }).catch(error=>{if(current()){message.className="dialog-error";message.textContent=uiError(error);}})
        .finally(()=>{if(current())for(const node of waiting)node.disabled=false;});
    }
  };
  const paintCatalog=()=>{
    recoveryNotice.hidden=!invalidItems.length;
    recoveryNotice.textContent=tr("{count} sorunlu kayıt korundu. Düzenleyebilir veya kaldırabilirsin; diğer bağlantılar kullanılabilir.",{count:invalidItems.length});
    catalog.replaceChildren();
    for(const saved of items){
      const entry=el("div","database-entry-group");
      const row=button("",()=>edit(saved),"database-entry");row.dataset.id=saved.id;
      row.append(el("strong","",saved.name),el("small","",saved.engine==="sqlserver"?"SQL Server":"PostgreSQL"));
      const discard=button("×",()=>remove(saved),"icon quiet database-entry-remove",tr("Bağlantıyı kaldır"));
      discard.setAttribute("aria-label",tr("Bağlantıyı kaldır")+" · "+saved.name);discard.dataset.removeConnection=saved.id;
      entry.append(row,discard);catalog.append(entry);
    }
    for(const saved of invalidItems){
      const entry=el("div","database-entry-group database-entry-invalid");
      const row=button("",()=>edit(saved),"database-entry");row.dataset.recoveryKey=saved.recoveryKey;
      row.append(el("strong","",recoveryName(saved)),el("small","",tr("Düzenleme gerekli")));row.title=recoveryReason(saved);
      const discard=button("×",()=>remove(saved),"icon quiet database-entry-remove",tr("Bağlantıyı kaldır"));
      discard.setAttribute("aria-label",tr("Bağlantıyı kaldır")+" · "+recoveryName(saved));discard.dataset.removeRecovery=saved.recoveryKey;
      entry.append(row,discard);catalog.append(entry);
    }
    const add=button("+ "+tr("Yeni bağlantı"),()=>edit(null),"quiet");
    add.disabled=invalidItems.some(item=>item.reason==="catalog");if(add.disabled)add.title=tr("Önce sorunlu bağlantı listesini düzenle veya kaldır.");catalog.append(add);
  };
  paintCatalog();edit(items.find(item=>item.id===selected)||invalidItems.find(item=>item.recoveryKey===selected)||invalidItems.find(item=>item.reason==="catalog")||null);
}
