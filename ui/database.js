"use strict";
async function openDatabaseConnections(back=null,selected=null) {
  const root=el("div","database-connections");
  modal(tr("Database"),root,undefined,undefined,back);
  $("#dialog-footer button").textContent=tr("Kapat");
  onDialogLeave(()=>root.querySelectorAll('input[type="password"]').forEach(input=>input.value=""));
  root.append(el("p","help",tr("Bağlantı dizesi sistem kasasında kalır; modele yalnız bağlantı adı ve izinli araç yanıtları gönderilir.")));
  root.append(el("p","help",tr("Yetkiler Workflow araçları için geçerlidir. Veritabanı hesabını da en az yetkiyle oluştur.")));
  const loading=el("p","help",tr("Bağlantı bilgileri alınıyor…"));root.append(loading);
  let status;
  try{status=await api("database","status");}catch(e){if(root.isConnected){loading.className="dialog-error";loading.textContent=uiError(e);}return;}
  if(!root.isConnected)return;loading.remove();
  const catalog=el("div","database-catalog"),editor=el("div","database-editor");root.append(catalog,editor);
  const items=status.items||[];
  const remove=saved=>{
    modal(tr("Bağlantıyı kaldır")+" · "+saved.name,
      el("p","help",tr("Bu kayıt ve kasadaki bağlantı dizesi Workflow’dan kaldırılır. Veritabanındaki veriler korunur.")),async()=>{
        await api("database","remove",{id:saved.id,revision:saved.revision});
        await refreshSidebarTools().catch(()=>{});
        await openDatabaseConnections(back);
        toast(tr("Bağlantı kaldırıldı."));
      },tr("Kaldır"),()=>openDatabaseConnections(back,saved.id));
    $("#dialog-footer .primary").classList.replace("primary","danger");
  };
  const edit=saved=>{
    editor.replaceChildren();catalog.querySelectorAll("button[data-id]").forEach(b=>b.classList.toggle("selected",b.dataset.id===saved?.id));
    const form=el("section","atlassian-connection");form.dataset.kind="database";
    const name=input(saved?.name||""),engine=el("select"),connection=input("");
    name.maxLength=80;name.autocomplete="off";name.setAttribute("aria-label",tr("Bağlantı adı"));
    for(const [value,label] of [["sqlserver","SQL Server"],["postgresql","PostgreSQL"]]){const option=el("option","",label);option.value=value;engine.append(option);}engine.value=saved?.engine||"sqlserver";engine.setAttribute("aria-label",tr("Veritabanı türü"));
    connection.type="password";connection.maxLength=1600;connection.autocomplete="new-password";connection.spellcheck=false;
    connection.placeholder=tr(saved?"Boş: kayıtlı bağlantı dizesi korunur":"Bağlantı dizesi");connection.setAttribute("aria-label",tr("Bağlantı dizesi"));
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
      const controls=[...root.querySelectorAll("button,input,select")];controls.forEach(n=>n.disabled=true);
      message.className="help";message.textContent=tr(action==="test"?"Bağlantı test ediliyor…":"İşlem sürüyor…");
      const args={...(saved?{id:saved.id,revision:saved.revision}:{}),name:name.value.trim(),engine:engine.value,connectionString:connection.value,
        permissions:Object.fromEntries(Object.entries(checks).map(([key,node])=>[key,node.checked])),projectIds:projectInputs.filter(n=>n.checked).map(n=>n.value)};
      try{
        const result=await api("database",action,args);
        if(action!=="test")await refreshSidebarTools().catch(()=>{});
        if(!root.isConnected)return;
        if(action==="test"){message.textContent=tr("Bağlantı testi başarılı.");return;}
        if(action==="remove"){items.splice(items.findIndex(item=>item.id===saved.id),1);saved=null;}
        else {saved=result.connection;const index=items.findIndex(item=>item.id===saved.id);if(index<0)items.push(saved);else items[index]=saved;}
        paintCatalog();edit(saved);toast(tr(action==="remove"?"Bağlantı kaldırıldı.":"Bağlantı kaydedildi."));
      }catch(e){if(form.isConnected){message.className="dialog-error";message.textContent=uiError(e);}}
      finally{connection.value="";args.connectionString="";controls.forEach(n=>{if(n.isConnected)n.disabled=false;});}
    };
    actions.append(button(tr("Test et"),()=>act("test")),button(tr("Kaydet"),()=>act("save"),"primary"));
    if(saved)actions.append(button(tr("Bağlantıyı kaldır"),()=>remove(saved),"danger"));
    form.append(field(tr("Bağlantı adı"),name),field(tr("Veritabanı türü"),engine),field(tr("Bağlantı dizesi"),connection),
      el("p","help",tr("SQL Server: ADO.NET bağlantı dizesi. PostgreSQL: URI veya anahtar=değer biçimi. TLS sertifikası doğrulanır.")),permissions,projects,
      el("p","help",tr("Yeni izinler yeni isteklere uygulanır. Başlamış bir SQL işlemi sunucuda tamamlanmış olabilir; sonucu belirsiz işlem otomatik tekrarlanmaz.")),message,actions);
    editor.append(form);
  };
  const paintCatalog=()=>{
    catalog.replaceChildren();
    for(const saved of items){
      const entry=el("div","database-entry-group");
      const row=button("",()=>edit(saved),"database-entry");row.dataset.id=saved.id;
      row.append(el("strong","",saved.name),el("small","",saved.engine==="sqlserver"?"SQL Server":"PostgreSQL"));
      const discard=button("×",()=>remove(saved),"icon quiet database-entry-remove",tr("Bağlantıyı kaldır"));
      discard.setAttribute("aria-label",tr("Bağlantıyı kaldır")+" · "+saved.name);discard.dataset.removeConnection=saved.id;
      entry.append(row,discard);catalog.append(entry);
    }
    catalog.append(button("+ "+tr("Yeni bağlantı"),()=>edit(null),"quiet"));
  };
  paintCatalog();edit(items.find(item=>item.id===selected)||null);
}
