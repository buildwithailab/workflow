"use strict";

// Official app icons, distributed by Atlassian for product interfaces:
// https://atlassian.design/foundations/logos/
const sidebarToolLogos = {"jira": "<svg width=\"48\" height=\"48\" viewBox=\"0 0 48 48\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\">\n<path d=\"M0 12C0 5.37258 5.37258 0 12 0H36C42.6274 0 48 5.37258 48 12V36C48 42.6274 42.6274 48 36 48H12C5.37258 48 0 42.6274 0 36V12Z\" fill=\"#1868DB\"/>\n<g clip-path=\"url(#clip0_1_5403)\">\n<path d=\"M17.9475 31.0469H15.2429C11.1638 31.0469 8.23755 28.5484 8.23755 24.8899H22.7804C23.5341 24.8899 24.0218 25.4252 24.0218 26.1837V40.8178C20.3861 40.8178 17.9475 37.8731 17.9475 33.7684V31.0469ZM25.1303 23.7745H22.4257C18.3466 23.7745 15.4203 21.3206 15.4203 17.6621H29.9631C30.7168 17.6621 31.2489 18.1528 31.2489 18.9113V33.5454C27.6132 33.5454 25.1303 30.6007 25.1303 26.496V23.7745ZM32.3573 16.5467H29.6527C25.5736 16.5467 22.6473 14.0482 22.6473 10.3896H37.1902C37.9439 10.3896 38.4316 10.925 38.4316 11.6389V26.273C34.7959 26.273 32.3573 23.3283 32.3573 19.2236V16.5467Z\" fill=\"white\"/>\n</g>\n<defs>\n<clipPath id=\"clip0_1_5403\">\n<rect width=\"30.1941\" height=\"30.4281\" fill=\"white\" transform=\"translate(8.23755 10.3901)\"/>\n</clipPath>\n</defs>\n</svg>", "confluence": "<svg width=\"48\" height=\"48\" viewBox=\"0 0 48 48\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\">\n<path d=\"M0 12C0 5.37258 5.37258 0 12 0H36C42.6274 0 48 5.37258 48 12V36C48 42.6274 42.6274 48 36 48H12C5.37258 48 0 42.6274 0 36V12Z\" fill=\"#1868DB\"/>\n<g clip-path=\"url(#clip0_1_6000)\">\n<path d=\"M34.7396 28.5301C27.3329 24.9487 25.1691 24.4136 22.0484 24.4136C18.3866 24.4136 15.2658 25.9367 12.4779 30.2179L12.0202 30.9177C11.6457 31.494 11.5625 31.6998 11.5625 31.9468C11.5625 32.1938 11.6873 32.3996 12.145 32.6878L16.847 35.6105C17.0967 35.7752 17.3048 35.8575 17.5128 35.8575C17.7625 35.8575 17.9289 35.734 18.1786 35.3635L18.9276 34.2109C20.0927 32.4408 21.1329 31.8645 22.4645 31.8645C23.6296 31.8645 25.0027 32.1938 26.7087 33.0171L31.6188 35.3224C32.1181 35.5693 32.659 35.4458 32.9087 34.8695L35.2389 29.765C35.4886 29.1887 35.3221 28.8182 34.7396 28.5301ZM13.1437 19.5149C20.5504 23.0963 22.7141 23.6314 25.8349 23.6314C29.4966 23.6314 32.6174 22.1083 35.4053 17.8271L35.8631 17.1273C36.2376 16.551 36.3208 16.3452 36.3208 16.0982C36.3208 15.8512 36.1959 15.6454 35.7382 15.3572L31.0362 12.4345C30.7866 12.2698 30.5785 12.1875 30.3705 12.1875C30.1208 12.1875 29.9544 12.311 29.7047 12.6815L28.9557 13.8341C27.7906 15.6042 26.7504 16.1805 25.4188 16.1805C24.2537 16.1805 22.8806 15.8512 21.1745 15.0279L16.2645 12.7226C15.7652 12.4757 15.2242 12.5992 14.9746 13.1755L12.6444 18.28C12.3947 18.8563 12.5612 19.2268 13.1437 19.5149Z\" fill=\"white\"/>\n</g>\n<defs>\n<clipPath id=\"clip0_1_6000\">\n<rect width=\"24.7583\" height=\"23.67\" fill=\"white\" transform=\"translate(11.5625 12.1875)\"/>\n</clipPath>\n</defs>\n</svg>", "bitbucket": "<svg width=\"48\" height=\"48\" viewBox=\"0 0 48 48\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\">\n<path d=\"M0 12C0 5.37258 5.37258 0 12 0H36C42.6274 0 48 5.37258 48 12V36C48 42.6274 42.6274 48 36 48H12C5.37258 48 0 42.6274 0 36V12Z\" fill=\"#94C748\"/>\n<path d=\"M35.6852 23.5267L33.7129 35.5747C33.5843 36.3036 33.0698 36.7323 32.3409 36.7323H15.6195C14.8906 36.7323 14.3761 36.3036 14.2475 35.5747L10.7746 14.0941C10.6459 13.3652 11.0318 12.8936 11.7178 12.8936H36.2426C36.9286 12.8936 37.3145 13.3652 37.1858 14.0941L36.2426 19.7536C36.1139 20.5683 35.6423 20.9113 34.8706 20.9113H20.1214C19.907 20.9113 19.7784 21.0399 19.8213 21.2971L20.9789 28.4145C21.0218 28.586 21.1504 28.7146 21.3219 28.7146H26.6385C26.81 28.7146 26.9386 28.586 26.9815 28.4145L27.7961 23.2694C27.8819 22.6263 28.3106 22.369 28.9109 22.369H34.6991C35.5566 22.369 35.8138 22.7978 35.6852 23.5267Z\" fill=\"#101214\"/>\n</svg>"};
sidebarToolLogos.sonarqube='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#126ED3"/><g fill="none" stroke="white" stroke-width="1.7" stroke-linecap="round"><path d="M6 6c6 0 12 6 12 12M6 11c3 0 7 4 7 7M6 16l2 2"/></g></svg>';
sidebarToolLogos.fortify='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#174A87"/><path d="M12 4 19 7v5c0 4-7 8-7 8s-7-4-7-8V7z" fill="none" stroke="white" stroke-width="1.5"/><path d="M9 15V9h6m-6 3h4" fill="none" stroke="white" stroke-width="1.5"/></svg>';
sidebarToolLogos.database='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#6B57A8"/><g fill="none" stroke="white" stroke-width="1.5"><ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 4 14 4 14 0V6M5 12c0 4 14 4 14 0"/></g></svg>';
const sidebarServices = [["jira", "Jira"], ["confluence", "Confluence"], ["bitbucket", "Bitbucket"], ["sonarqube", "SonarQube"],["fortify","Fortify SSC"],["database","Database"]];
let sidebarConnections = null, sidebarConnectionsRevision = 0;
let toolbarQuotaSignature = null, toolbarQuotaKey = null;
const toolbarQuotaButtons = new Map();
let toolbarQuotaPinned = false, toolbarQuotaCloseTimer = null, toolbarQuotaChanging = false;

function initSidebarTools() {
  const root=$("#sidebar-tools"),items=el("div","sidebar-tool-items"),more=button("…",()=>{
    const panel=$("#sidebar-tools-overflow");
    if(panel.matches(":popover-open")){panel.hidePopover();return;}
    panel.showPopover();const r=more.getBoundingClientRect();panel.style.left=Math.max(8,Math.min(r.right-panel.offsetWidth,window.innerWidth-panel.offsetWidth-8))+"px";panel.style.top=Math.min(r.bottom+6,window.innerHeight-panel.offsetHeight-8)+"px";
  },"sidebar-tool-more");
  more.id="sidebar-tools-more";more.setAttribute("aria-label",tr("Diğer araçlar"));more.setAttribute("aria-haspopup","menu");more.hidden=true;
  const overflow=el("div","sidebar-tools-overflow");overflow.id="sidebar-tools-overflow";overflow.setAttribute("popover","auto");overflow.setAttribute("role","menu");
  root.append(items,more,overflow);
  for(const [kind,name] of sidebarServices) {
    for(const alternate of [false,true]) {
      const control=button("",()=>{if(overflow.matches(":popover-open"))overflow.hidePopover();openAtlassianConnections(kind);},alternate?"sidebar-tool-option":"sidebar-tool");
      control.dataset[alternate?"toolService":"service"]=kind;control.setAttribute("aria-haspopup","dialog");
      const logo=el("img");logo.src="data:image/svg+xml,"+encodeURIComponent(sidebarToolLogos[kind]);logo.alt="";logo.width=logo.height=24;
      const status=el("span","sidebar-tool-state");status.setAttribute("aria-hidden","true");control.append(logo);
      if(alternate)control.append(el("span","",name));control.append(status);(alternate?overflow:items).append(control);
    }
  }
  const resize=new ResizeObserver(layoutSidebarTools);resize.observe(root.parentElement);
  initToolbarQuota();renderSidebarTools();layoutSidebarTools();refreshSidebarTools().catch(()=>{});
}
function layoutSidebarTools(){
  const root=$("#sidebar-tools"),more=$("#sidebar-tools-more"),panel=$("#sidebar-tools-overflow");if(!root||!more)return;
  const parent=root.parentElement,style=getComputedStyle(parent),first=root.querySelector('.sidebar-tool'),row=root.querySelector('.sidebar-tool-items');if(!first)return;
  const width=parseFloat(getComputedStyle(first).width)||28,gap=parseFloat(getComputedStyle(row).gap)||0;
  const teamsMinimum=getComputedStyle($('.teams-info')).display==='none'?(parseFloat(getComputedStyle($('.teams-icon')).width)||26):78;
  const available=Math.max(0,parent.clientWidth-(parseFloat(style.paddingLeft)||0)-(parseFloat(style.paddingRight)||0)-(parseFloat(style.gap)||0)-teamsMinimum);
  const total=sidebarServices.length,allWidth=total*width+(total-1)*gap;
  const count=allWidth<=available?total:Math.max(0,Math.min(total-1,Math.floor((available-26)/(width+gap))));
  for(const [i,[kind]] of sidebarServices.entries()){
    root.querySelector('[data-service="'+kind+'"]').hidden=i>=count;
    root.querySelector('[data-tool-service="'+kind+'"]').hidden=i<count;
  }
  more.hidden=count===total;if(more.hidden&&panel.matches(':popover-open'))panel.hidePopover();
}
function renderSidebarTools() {
  const root=$("#sidebar-tools");if(!root)return;root.setAttribute("aria-label",tr("Araçlar"));
  const more=$("#sidebar-tools-more");if(more)more.setAttribute("aria-label",tr("Diğer araçlar"));
  for(const [kind,name] of sidebarServices){
    const saved=sidebarConnections?.[kind],state=!saved?"loading":saved.unavailable?"unavailable":saved.configured?"connected":"disconnected";
    const text=tr(!saved?"Bağlantı durumu alınıyor…":saved.unavailable?"Bağlantı durumu alınamadı.":saved.configured?"Bağlantı kayıtlı":"Bağlantı yok");
    for(const control of root.querySelectorAll('[data-service="'+kind+'"],[data-tool-service="'+kind+'"]')){
      control.dataset.state=state;control.title=name+" · "+text;control.setAttribute("aria-label",name+" · "+text);control.querySelector(".sidebar-tool-state").textContent=state==="connected"?"✓":"";
    }
  }
}
async function refreshSidebarTools() {
  const revision=++sidebarConnectionsRevision;
  const [services,database]=await Promise.allSettled([api("atlassian","status"),api("database","status")]);
  const status=services.status==='fulfilled'?services.value:Object.fromEntries(sidebarServices.filter(([kind])=>kind!=='database').map(([kind])=>[kind,{unavailable:true}]));
  status.database=database.status==='fulfilled'?database.value:{unavailable:true};
  if(revision===sidebarConnectionsRevision){sidebarConnections=status;renderSidebarTools();}
  if(services.status==='rejected'&&database.status==='rejected')throw services.reason;
  return status;
}

function sidebarQuotaAccount(provider) {
  if(!provider?.installed)return null;
  return provider.accounts.find(account=>account.id===defaultAccount && isConnected(account))
    || provider.accounts.find(isConnected) || null;
}

function sidebarQuotaWindow(window) {
  const label=usageLabel(window.label||tr("Kullanım"));
  let short=label;
  const period=/^(\d+)[ -]*(saat(?:lik)?|hour(?:ly)?|gün(?:lük)?|day)/i.exec(label);
  if(period)short=period[1]+(/^(saat|hour)/i.test(period[2])?(uiLanguage==="en"?"h":"s"):(uiLanguage==="en"?"d":"g"));
  else if(/hafta|weekly/i.test(label))short=uiLanguage==="en"?"7d":"7g";
  const known=typeof window.remainingPercent==="number" && Number.isFinite(window.remainingPercent)
    && window.remainingPercent>=0 && window.remainingPercent<=100;
  const unlimited=window.unlimited===true;
  const text=unlimited?"∞":known?new Intl.NumberFormat(uiLocale,{style:"percent",maximumFractionDigits:1}).format(window.remainingPercent/100):"—";
  return {label,short,text,left:known?window.remainingPercent:null,unlimited};
}

function toolbarQuotaSelection() {
  return toolbarQuotaEntries().find(({provider,account})=>usageKey(provider.id,account.id)===toolbarQuotaKey)||null;
}
function toolbarQuotaEntries() {
  return providers.flatMap(provider=>{
    const account=sidebarQuotaAccount(provider);
    return account?[{provider,account}]:[];
  });
}
function providerUsageValue(id,account) {
  return account?.usage;
}

function toolbarQuotaSummary(data) {
  const windows=data?.state==="ready"?(data.windows||[]).map(sidebarQuotaWindow):[];
  // Preserve the provider's primary-window order; never average quota windows.
  const measured=windows.find(window=>window.left!==null && !window.unlimited);
  return measured || {text:windows.length && windows.every(window=>window.unlimited)?"∞":"—",left:null,label:""};
}

function closeToolbarQuota() {
  if(toolbarQuotaChanging)return;
  clearTimeout(toolbarQuotaCloseTimer);
  toolbarQuotaPinned=false;
  const panel=$("#toolbar-quota-popover");
  if(panel?.matches(":popover-open")) {
    toolbarQuotaChanging=true;
    try {panel.hidePopover();} finally {toolbarQuotaChanging=false;}
  }
  for(const anchor of toolbarQuotaButtons.values())anchor.setAttribute("aria-expanded","false");
}
function positionToolbarQuota() {
  const panel=$("#toolbar-quota-popover"),anchor=toolbarQuotaButtons.get(toolbarQuotaKey);
  if(!panel?.matches(":popover-open")||!anchor)return;
  const rect=anchor.getBoundingClientRect(),box=panel.getBoundingClientRect();
  panel.style.left=Math.max(10,Math.min(innerWidth-box.width-10,rect.right-box.width))+"px";
  panel.style.top=Math.max(10,Math.min(innerHeight-box.height-10,rect.bottom+8))+"px";
}
function openToolbarQuota(pin=false,key=toolbarQuotaKey) {
  if(toolbarQuotaChanging || $("#toolbar-quota").hidden)return;
  if(key!==toolbarQuotaKey){toolbarQuotaPinned=false;toolbarQuotaKey=key;renderToolbarQuota();}
  const anchor=toolbarQuotaButtons.get(toolbarQuotaKey);
  if(!anchor)return;
  clearTimeout(toolbarQuotaCloseTimer);
  toolbarQuotaPinned=toolbarQuotaPinned||pin;
  const panel=$("#toolbar-quota-popover");
  if(!panel.matches(":popover-open")) {
    toolbarQuotaChanging=true;
    try {panel.showPopover();} finally {toolbarQuotaChanging=false;}
  }
  for(const button of toolbarQuotaButtons.values())button.setAttribute("aria-expanded",String(button===anchor));
  positionToolbarQuota();
}
function scheduleToolbarQuotaClose() {
  clearTimeout(toolbarQuotaCloseTimer);
  toolbarQuotaCloseTimer=setTimeout(()=>{
    const anchor=toolbarQuotaButtons.get(toolbarQuotaKey),panel=$("#toolbar-quota-popover");
    if(!toolbarQuotaPinned && !anchor?.matches(":hover") && !panel.matches(":hover")
      && !panel.contains(document.activeElement))closeToolbarQuota();
  },180);
}
function initToolbarQuota() {
  const panel=$("#toolbar-quota-popover");
  panel.onpointerenter=()=>clearTimeout(toolbarQuotaCloseTimer);
  panel.onpointerleave=scheduleToolbarQuotaClose;
  panel.addEventListener("focusout",scheduleToolbarQuotaClose);
  panel.addEventListener("toggle",()=>{
    if(!panel.matches(":popover-open")){toolbarQuotaPinned=false;for(const anchor of toolbarQuotaButtons.values())anchor.setAttribute("aria-expanded","false");}
  });
  document.addEventListener("keydown",event=>{if(event.key==="Escape")closeToolbarQuota();});
  window.addEventListener("resize",positionToolbarQuota);
  document.addEventListener("scroll",positionToolbarQuota,true);
  $("#toolbar-quota-refresh").onclick=()=>{
    const selected=toolbarQuotaSelection();
    if(selected && !usageInFlight.has(usageKey(selected.provider.id,selected.account.id)))
      return refreshProviderUsage(selected.provider.id,selected.account.id,true);
  };
}
function renderToolbarQuota() {
  const root=$("#toolbar-quota");
  if(!root)return;
  const entries=toolbarQuotaEntries(),items=$("#toolbar-quota-items");
  root.hidden=!$("#providers-section").hidden||!entries.length;
  const keys=new Set(entries.map(({provider,account})=>usageKey(provider.id,account.id)));
  for(const [key,anchor] of toolbarQuotaButtons){
    if(keys.has(key))continue;
    if(key===toolbarQuotaKey){closeToolbarQuota();toolbarQuotaKey=null;}
    anchor.remove();toolbarQuotaButtons.delete(key);
  }
  for(const {provider,account} of entries){
    const key=usageKey(provider.id,account.id),data=providerUsageValue(provider.id,account),summary=toolbarQuotaSummary(data);
    let anchor=toolbarQuotaButtons.get(key);
    if(!anchor){
      anchor=button("",()=>toolbarQuotaPinned&&toolbarQuotaKey===key?closeToolbarQuota():openToolbarQuota(true,key),"quiet toolbar-quota-toggle");
      anchor.dataset.provider=provider.id;anchor.dataset.accountId=account.id;
      anchor.setAttribute("aria-expanded","false");anchor.setAttribute("aria-controls","toolbar-quota-popover");
      anchor.append(el("span","provider-icon "+provider.id,icons[provider.id]),el("span","toolbar-quota-summary","—"));
      const meter=el("span","toolbar-quota-mini-meter");meter.setAttribute("aria-hidden","true");meter.append(el("i"));anchor.append(meter);
      anchor.onpointerenter=event=>{if(event.pointerType!=="touch")openToolbarQuota(false,key);};
      anchor.onpointerleave=scheduleToolbarQuotaClose;anchor.onfocus=()=>openToolbarQuota(false,key);anchor.onblur=scheduleToolbarQuotaClose;
      toolbarQuotaButtons.set(key,anchor);items.append(anchor);
    }
    const label=names[provider.id]+" · "+accountLabel(account)+" · "+(summary.label?summary.label+": ":"")+summary.text+" · "+tr("Sağlayıcı kotası");
    anchor.title=label;anchor.setAttribute("aria-label",label);
    anchor.querySelector('.toolbar-quota-summary').textContent=summary.text;
    const meter=anchor.querySelector('.toolbar-quota-mini-meter'),fill=meter.firstElementChild;
    meter.hidden=summary.left===null;fill.style.width=(summary.left??0)+"%";
    fill.className=summary.left!==null&&summary.left<=10?"critical":summary.left!==null&&summary.left<=25?"low":"";
  }
  if(root.hidden)closeToolbarQuota();
  const selected=toolbarQuotaSelection();
  if(!selected)return;
  const {provider,account}=selected,data=providerUsageValue(provider.id,account),pending=usageInFlight.has(usageKey(provider.id,account.id));
  const key=usageKey(provider.id,account.id),anchor=toolbarQuotaButtons.get(key),panel=$("#toolbar-quota-popover"),refresh=$("#toolbar-quota-refresh");
  const summary=toolbarQuotaSummary(data);
  const label=names[provider.id]+" · "+accountLabel(account)+" · "+(summary.label?summary.label+": ":"")+summary.text+" · "+tr("Sağlayıcı kotası");
  anchor.title=label;anchor.setAttribute("aria-label",label);
  panel.setAttribute("aria-label",label);panel.dataset.usageProvider=provider.id;panel.dataset.accountId=account.id;
  panel.setAttribute("aria-busy",String(pending));
  refresh.title=tr("Yenile");refresh.setAttribute("aria-label",tr("Yenile"));
  refresh.setAttribute("aria-disabled",String(pending));
  const signature=JSON.stringify([uiLanguage,key,account.name,data,pending]);
  if(toolbarQuotaSignature===signature)return;
  toolbarQuotaSignature=signature;
  $("#toolbar-quota-provider").textContent=names[provider.id];
  $("#toolbar-quota-account").textContent=accountLabel(account);
  const body=$("#toolbar-quota-windows");body.replaceChildren();
  const windows=data?.state==="ready"?(data.windows||[]).map(sidebarQuotaWindow):[];
  for(const window of windows) {
    const row=el("div","toolbar-quota-window"),meter=el("div","toolbar-quota-meter");
    row.append(el("span","",window.label),el("span","toolbar-quota-value",window.unlimited?tr("Sınırsız"):window.text+tr(" kaldı")));
    if(window.left!==null && !window.unlimited) {
      const fill=el("i");fill.style.width=window.left+"%";
      if(window.left<=10)fill.className="critical";else if(window.left<=25)fill.className="low";
      meter.setAttribute("role","progressbar");meter.setAttribute("aria-label",window.label+tr(" kalan kullanım"));
      meter.setAttribute("aria-valuemin","0");meter.setAttribute("aria-valuemax","100");meter.setAttribute("aria-valuenow",String(window.left));meter.append(fill);
    }
    row.append(meter);body.append(row);
  }
  if(!windows.length) {
    body.append(el("div","toolbar-quota-missing",pending?tr("Kullanım alınıyor…"):"—"));
    if(!pending)body.append(el("div","help",tMessage(data?.message)||tr("Kullanım alınamadı. Yeniden dene.")));
  }
  $("#toolbar-quota-updated").textContent=data?.updatedAt && !Number.isNaN(new Date(data.updatedAt).getTime())
    ?tr("Son güncelleme: ")+new Date(data.updatedAt).toLocaleTimeString(uiLocale):"";
  positionToolbarQuota();
}
