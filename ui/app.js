"use strict";
const $ = (s) => document.querySelector(s),
  $$ = (s) => [...document.querySelectorAll(s)];
const invoke = window.__TAURI__.core.invoke,
  listen = window.__TAURI__.event.listen;
function api(domain, action, args = {}) {
  return invoke("dispatch", { domain, action, args });
}
const names = {
    codex: "Codex",
    claude: "Claude Code",
    copilot: "GitHub Copilot",
    gemini: "Gemini CLI",
  },
  icons = { codex: "⌘", claude: "✳", copilot: "⌥", gemini: "✦" };
let db = {
    projects: [],
    sessions: [],
    active: [],
    links: [],
    jobs: [],
    preferences: {},
  },
  projectId = null,
  folderId = null,
  focusId = null,
  panel = "browser",
  providers = [],
  mode = "map",
  camera = { x: 25, y: 40, z: 0.75 },
  gesture = null,
  connecting = null,
  browserPage = null,
  browserTabs = [],
  browserJson = null,
  jsonPretty = true,
  jsonVisible = false,
  fileDirectory = "",
  fileScope = "",
  fileSelection = null,
  fileReadRevision = 0,
  changesPreference = "git",
  changesHistory = false,
  changesMode = null,
  changesScope = "",
  changeSelection = null,
  changeRevision = 0,
  historyRevision = 0,
  changeDiff = null,
  gitState = null,
  selectedCommit = null,
  baseCommit = null,
  lastTransfer = null,
  lastRestore = null,
  panelGeneration = 0,
  summaryDiffRevision = 0,
  summaryTraceRevision = 0,
  toastTimer,
  dialogSubmit = null,
  dialogCloseGuard = null;
const views = new Map(),
  sessionCards = new Map(),
  activity = new Map(),
  starting = new Set(),
  gitSelected = new Set();
const projectFocus = Object.create(null);
const projectFolders = Object.create(null);
const folderLayout = Object.create(null);
const collapsedSessionFolders = new Set();
const expandedSessionFolders = new Set();
let previews = {};
const ctx = () => ({ projectId, ...(focusId ? { sessionId: focusId } : {}) });
// Workspace snapshots replace the arrays as a unit. Keep only the current
// snapshot's indexes, including sessions needed for history lookups.
let indexedWorkspace;
function workspaceIndex() {
  if (indexedWorkspace?.source === db) return indexedWorkspace;
  const projects = new Map(db.projects.map(p => [p.id, p]));
  const sessions = new Map(), byProject = new Map();
  const running = new Set(), activeIds = new Set(db.active.map(run => run.id));
  for (const s of db.sessions) {
    sessions.set(s.id, s);
    if (!byProject.has(s.projectId))
      byProject.set(s.projectId, { sessions: [], folders: new Map(), archived: new Set() });
    const group = byProject.get(s.projectId);
    const key = s.folderId || null;
    if (s.archived) { group.archived.add(key); continue; }
    if (activeIds.has(s.id)) running.add(s.projectId);
    group.sessions.push(s);
    if (!group.folders.has(key)) group.folders.set(key, []);
    group.folders.get(key).push(s);
  }
  return indexedWorkspace = { source: db, projects, sessions, byProject, running, activeIds };
}
const session = (id) => workspaceIndex().sessions.get(id),
  project = () => workspaceIndex().projects.get(projectId),
  active = (id) => workspaceIndex().activeIds.has(id);
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function button(text, fn, cls = "", title = "") {
  const b = el("button", cls, text);
  b.type = "button";
  if (title) b.title = title;
  b.onclick = (e) => {
    e.stopPropagation();
    Promise.resolve(fn(e)).catch(error);
  };
  return b;
}
const workspaceMenu = el("div", "workspace-action-menu");
workspaceMenu.id = "workspace-action-menu";
workspaceMenu.setAttribute("popover", "auto");
workspaceMenu.setAttribute("role", "menu");
document.body.append(workspaceMenu);
let workspaceMenuAnchor;
function positionWorkspaceMenu() {
  if (!workspaceMenuAnchor?.isConnected) {
    workspaceMenu.hidePopover();
    return;
  }
  const anchor = workspaceMenuAnchor.getBoundingClientRect();
  const { width, height } = workspaceMenu.getBoundingClientRect();
  workspaceMenu.style.left = Math.max(8, Math.min(anchor.right - width, innerWidth - width - 8)) + "px";
  const below = anchor.bottom + 4;
  const above = anchor.top - height - 4;
  const top = below + height > innerHeight - 8 && above >= 8 ? above : below;
  workspaceMenu.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + "px";
}
workspaceMenu.addEventListener("beforetoggle", (event) => {
  if (event.newState !== "closed") return;
  workspaceMenuAnchor?.setAttribute("aria-expanded", "false");
  workspaceMenuAnchor = null;
});
workspaceMenu.onkeydown = (event) => {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const choices = [...workspaceMenu.querySelectorAll("button:not(:disabled)")];
  const index = choices.indexOf(document.activeElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
    : (index + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
  event.preventDefault();
  choices[next]?.focus();
};
function workspaceMenuButton(label, actions, cls) {
  const trigger = button("⋯", () => {
    const wasOpen = workspaceMenu.matches(":popover-open") && workspaceMenuAnchor === trigger;
    workspaceMenu.hidePopover();
    if (wasOpen) return;
    const items = actions();
    if (!items.length) return;
    workspaceMenu.setAttribute("aria-label", label);
    for (const item of items) {
      item.setAttribute("role", "menuitem");
      const select = item.onclick;
      item.onclick = (event) => {
        workspaceMenu.hidePopover();
        return select(event);
      };
    }
    workspaceMenu.replaceChildren(...items);
    workspaceMenuAnchor = trigger;
    trigger.setAttribute("aria-expanded", "true");
    workspaceMenu.showPopover({ source: trigger });
    positionWorkspaceMenu();
    workspaceMenu.querySelector("button:not(:disabled)")?.focus();
  }, cls, label);
  trigger.setAttribute("aria-label", label);
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", workspaceMenu.id);
  return trigger;
}
function error(e) {
  window.reportDiagnosticError?.(e);
  toast(tMessage(typeof e === "string" ? e : e?.message || String(e)), true);
}
function toast(text, bad = false) {
  clearTimeout(toastTimer);
  $("#toast span").textContent = text;
  $("#toast").classList.toggle("error", bad);
  $("#toast").hidden = false;
  toastTimer = setTimeout(
    () => ($("#toast").hidden = true),
    bad ? 18000 : 6000,
  );
}
$("#toast button").onclick = () => ($("#toast").hidden = true);
const pendingButtonActions = new WeakSet();
function setButtonLoading(button, pending) {
  button.classList.toggle("button-loading", !!pending);
  button.setAttribute("aria-busy", String(!!pending));
}
function busy(b, fn) {
  return async (...args) => {
    if (b.disabled || pendingButtonActions.has(b)) return;
    pendingButtonActions.add(b);
    b.disabled = true;
    setButtonLoading(b, true);
    try {
      return await fn(...args);
    } catch (e) {
      error(e);
    } finally {
      pendingButtonActions.delete(b);
      b.disabled = false;
      // Keep the live label, SVG and listeners intact, including render updates.
      setButtonLoading(b, false);
    }
  };
}

let dialogBack = null;
function onDialogLeave(cleanup) {
  const dialog=$("#dialog");
  const leave=()=>{dialog.removeEventListener("close",leave);dialog.removeEventListener("workflow-dialog-navigate",leave);cleanup();};
  dialog.addEventListener("close",leave,{once:true});
  dialog.addEventListener("workflow-dialog-navigate",leave,{once:true});
}
function modal(title, content, submit, label = tr("Kaydet"), back = null) {
  hideBrowser();
  $("#dialog").dispatchEvent(new Event("workflow-dialog-navigate"));
  dialogBack=typeof back==="function"?back:null;
  $("#dialog-back").hidden=!dialogBack;
  $("#dialog-title").textContent = title;
  $("#dialog-body").replaceChildren(
    ...(Array.isArray(content) ? content : [content]),
  );
  $("#dialog-footer").replaceChildren();
  const close = button(tr("Vazgeç"), closeModal);
  $("#dialog-footer").append(close);
  dialogSubmit = null;
  if (submit) {
    const save = button(label, () => {}, "primary");
    save.onclick = busy(save, async () => {
      const err = $("#dialog .dialog-error");
      err?.remove();
      try {
        await submit();
        if (save.isConnected && $("#dialog").open) closeModal();
      } catch (e) {
        if (save.isConnected && $("#dialog").open)
          $("#dialog-body").append(el("p", "dialog-error", uiError(e)));
        throw e;
      }
    });
    $("#dialog-footer").append(save);
    dialogSubmit = () => save.click();
  }
  $("#dialog").showModal();
}
function closeModal() {
  if (dialogCloseGuard && !dialogCloseGuard()) return;
  $("#dialog").close();
  dialogSubmit = null;
  scheduleViewport();
}

const teamsButton = $("#teams");
const teamsControl = teamsButton.closest(".teams-control");
const teamsSelfLink = "https://teams.microsoft.com/l/chat/48%3Anotes/conversations";
let teamsTimer;

function paintTeams(connection) {
  teamsControl.dataset.state = connection.state;
  const label = tr({
    connected: "Bağlı",
    disconnected: "Giriş gerekli",
    "signing-in": "Giriş bekleniyor",
  }[connection.state]);
  const status = $("#teams-state");
  if (status.textContent !== label) status.textContent = label;
  const connected = connection.state === "connected";
  const signingIn = connection.state === "signing-in";
  $("#teams-action").textContent = tr(connected ? "Aç" : signingIn ? "Devam et" : "Bağlan");
  const actionLabel = tr(connected ? "Teams’i aç" : signingIn ? "Teams girişine devam et" : "Teams’e bağlan");
  teamsButton.setAttribute("aria-label", actionLabel);
  teamsButton.title = actionLabel;
  renderSidebarTools();
}

function checkTeams(delay = 0) {
  clearTimeout(teamsTimer);
  teamsTimer = setTimeout(async () => {
    try {
      paintTeams(await api("teams", "status"));
    } catch {
      paintTeams({ state: "disconnected" });
    }
    checkTeams(teamsControl.dataset.state === "signing-in" ? 1250 : 20000);
  }, delay);
}

function teamsLink(value = "") {
  const link = el("input");
  link.type = "url";
  link.spellcheck = false;
  link.placeholder = "https://teams.microsoft.com/l/chat/…";
  link.value = value;
  return link;
}

function canSetTeamsDestination(s) {
  return !!s && !s.archived && !s.login && s.tools !== false;
}

function teamsDestination(s) {
  const link = teamsLink(s.teamsChatLink || "");
  modal(tr("Teams hedefi") + " · " + s.name, [
    field(tr("Teams sohbet bağlantısı"), link),
    button(tr("Kendi sohbetim"), () => { link.value = teamsSelfLink; }, "quiet"),
    el("p", "help", tr("Bu oturumun ajanı, burada kaydettiğin sohbete mesaj gönderebilir. Erişimi kaldırmak için alanı boş bırakıp kaydet.")),
  ], () => api("teams", "set_target", { sessionId: s.id, link: link.value }));
}

teamsButton.onclick = async () => {
  if (teamsButton.disabled) return;
  teamsButton.disabled = true;
  try {
    if (teamsControl.dataset.state === "connected") {
      await api("teams", "show");
    } else {
      paintTeams(await api("teams", "connect"));
    }
  } catch (e) {
    error(e);
  } finally {
    teamsButton.disabled = false;
    checkTeams(1000);
  }
};

$("#dialog-close").onclick = closeModal;
$("#dialog-back").onclick = () => {
  if(dialogCloseGuard && !dialogCloseGuard())return;
  dialogBack?.();
};
$("#dialog").addEventListener("close", () => {dialogBack=null;$("#dialog-back").hidden=true;scheduleViewport();});
$("#dialog").addEventListener("cancel", (e) => {
  if (!dialogCloseGuard) return;
  e.preventDefault();
  closeModal();
});
$("#dialog").addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) &&
      (e.key === "Enter" || (dialogCloseGuard && e.key.toLowerCase() === "s"))) {
    e.preventDefault();
    dialogSubmit?.();
  }
});
function field(label, input) {
  const box = el("div", "form-field"),
    caption = el("label", "", label);
  const control = input.matches("input, select, textarea")
    ? input
    : input.querySelector("input, select, textarea");
  if (control) {
    control.id ||= "field-" + crypto.randomUUID();
    caption.htmlFor = control.id;
  }
  box.append(caption, input);
  return box;
}
function input(value = "", placeholder = "") {
  const n = el("input");
  n.value = value;
  n.placeholder = placeholder;
  return n;
}
function check(text, checked = false) {
  const label = el("label", "check");
  const n = el("input");
  n.type = "checkbox";
  n.checked = checked;
  label.append(n, document.createTextNode(text));
  return { label, input: n };
}
function select(options, value) {
  const n = el("select");
  for (const o of options) n.add(new Option(o.label || o.name || o.id, o.id));
  if (value) n.value = value;
  return n;
}
async function chooseFolder() {
  return window.__TAURI__.core.invoke("plugin:dialog|open", {
    options: { directory: true, multiple: false },
  });
}
// Ignore late snapshots for records whose deletion was already confirmed.
// IDs are never reused. These tombstones last only for this UI process.
let workspaceStateRequest = 0, latestWorkspaceRevision = -1;
const deletedWorkspaceSessions = new Set(), deletedWorkspaceProjects = new Set();
function applyWorkspaceState(state) {
  const revision=Number.isSafeInteger(state.workspaceRevision)?state.workspaceRevision:null;
  if(revision!==null && revision<latestWorkspaceRevision)return false;
  if(revision!==null)latestWorkspaceRevision=revision;
  db = {...state,
    sessions:state.sessions.filter(s=>!deletedWorkspaceSessions.has(s.id)),
    projects:state.projects.filter(p=>!deletedWorkspaceProjects.has(p.id)),
    active:(state.active||[]).filter(s=>!deletedWorkspaceSessions.has(s.id))};
  render();
  return true;
}
function acceptDeletedWorkspace(scope,preview,state) {
  ++workspaceStateRequest;
  for(const item of preview.sessions)deletedWorkspaceSessions.add(item.id);
  if(scope.scope==="project")deletedWorkspaceProjects.add(scope.projectId);
  applyWorkspaceState(state);
}
async function sync() {
  const request=++workspaceStateRequest;
  const state=await api("app", "state");
  if(request===workspaceStateRequest)applyWorkspaceState(state);
  return db;
}
function visibleSessions() {
  return folderMembers(folderId);
}
function projectSessions() {
  return workspaceIndex().byProject.get(projectId)?.sessions || [];
}
function foldersFor(id) {
  return workspaceIndex().projects.get(id)?.sessionFolders || [];
}
function knownFolder(pid, id) {
  return foldersFor(pid).some((folder) => folder.id === id) ? id : null;
}
function folderOptions(pid) {
  return [{ id: "", label: tr("Genel") },
    ...foldersFor(pid).map((folder) => ({ id: folder.id, label: folder.name }))];
}
function sidebarFolders(pid) {
  const group = workspaceIndex().byProject.get(pid);
  const show = (key, hidden) => group?.folders.has(key) || (!hidden && !group?.archived.has(key));
  const folders = [];
  if (show(null, workspaceIndex().projects.get(pid)?.generalFolderHidden))
    folders.push({ id: "", label: tr("Genel") });
  for (const folder of foldersFor(pid))
    if (show(folder.id, folder.hidden)) folders.push({ id:folder.id, label:folder.name });
  return folders;
}
function folderLayoutKey(project = projectId, folder = folderId) {
  return JSON.stringify([project, folder]);
}
function status(id) {
  if (starting.has(id)) return { key: "working", label: tr("Açılıyor…") };
  if (!active(id)) return { key: "stopped", label: tr("Kapalı") };
  return activity.get(id) || { key: "running", label: tr("Açık") };
}
function stateBadge(id) {
  const s = status(id),
    n = el("span", "state");
  n.dataset.state = s.key;
  n.append(el("i", "dot"), el("span", "", s.label));
  return n;
}
function refreshStateBadge(badge, id) {
  const current = status(id);
  if (badge.dataset.state !== current.key || badge.lastElementChild.textContent !== current.label)
    badge.replaceWith(stateBadge(id));
}
function selectProject(id) {
  if (!db.projects.some((p) => p.id === id && !p.removed)) return;
  selectScope(id, projectFolders[id]);
  render();
  refreshPanel();
  remember();
}
function selectScope(pid, requestedFolder) {
  const next = knownFolder(pid, requestedFolder);
  const key = folderLayoutKey(pid, next);
  if (pid && !collapsedSessionFolders.has(key)) expandedSessionFolders.add(key);
  if (projectId === pid && folderId === next) return;
  if (projectId) folderLayout[folderLayoutKey()] = { focusId, camera };
  projectId = pid;
  folderId = next;
  const saved = folderLayout[folderLayoutKey()];
  focusId = saved?.focusId || projectFocus[pid] || null;
  camera = saved?.camera || { x: 25, y: 40, z: 0.75 };
  fileDirectory = "";
  browserPage = null;
  applyCamera();
}
function selectFolder(id) {
  selectScope(projectId, id);
  render();
  remember();
  refreshPanel().catch(error);
}
function clickSessionFolder(id) {
  const key = folderLayoutKey(projectId, id);
  if (searchKey(sessionSearch.value)) {
    if (filteredCollapsed.has(id)) filteredCollapsed.delete(id);
    else filteredCollapsed.add(id);
    renderSessionList();
    return;
  }
  if (!expandedSessionFolders.has(key)) {
    expandedSessionFolders.add(key);
    collapsedSessionFolders.delete(key);
    selectFolder(id);
    return;
  }
  expandedSessionFolders.delete(key);
  collapsedSessionFolders.add(key);
  renderSessionList();
  remember();
}
function selectSession(id, center = false, tab = null) {
  const s = session(id);
  if (!s || s.archived) return;
  selectScope(s.projectId, s.folderId);
  focusId = id;
  render();
  const failed = views.get(id);
  if (failed?.attachFailed) attach(failed,s).catch(error);
  if (tab) openPanel(tab).catch(error);
  else refreshPanel();
  remember();
  if (center && mode === "map") centerCard();
  if (center && mode === "grid")
    views.get(id)?.card.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function render() {
  db.projects ??= [];
  db.sessions ??= [];
  db.links ??= [];
  db.jobs ??= [];
  db.active ??= [];
  if (!project() || project()?.removed)
    selectScope(db.projects.find((p) => !p.removed)?.id || null, null);
  if (folderId !== knownFolder(projectId, folderId)) selectScope(projectId, null);
  const folders = sidebarFolders(projectId);
  if (folders.length && !folders.some((folder) => folder.id === (folderId || ""))) {
    selectScope(projectId, folders[0].id);
  }
  const sessions = visibleSessions();
  if (
    !sessions.some((s) => s.id === focusId)
  )
    focusId = sessions[0]?.id || null;
  renderProjectRail();
  renderSessionList();
  renderSessionTabs();
  renderCards();
  renderProviderCards();
  $("#project-title").textContent = project()?.name || tr("Çalışma alanı");
  $("#project-title").title = $("#project-title").textContent;
  const count = sessions.length;
  $("#session-count").textContent = countLabel(count, "{count} oturum");
  $("#panel-context").textContent =
    (project()?.name || "") +
    (session(focusId) ? " · " + session(focusId).name : "");
  const running = sessions.filter((s) => active(s.id)).length;
  $("#running-status span").textContent = running
    ? countLabel(running, "{count} oturum çalışıyor")
    : tr("Çalışan oturum yok");
  $("#empty").hidden = sessions.length > 0;
  if (!sessions.length) {
    $("#empty h2").textContent = tr(projectId ? "Bu klasörde henüz oturum yok." : "Bir sonraki işine yer aç.");
    $("#empty p").textContent = tr(projectId
      ? "Bu klasörde çalışmaya başlamak için yeni bir oturum aç."
      : "Proje ekle, bir sağlayıcı seç ve ilk oturumunu başlat.");
  }
  $("#empty").style.marginTop = "100px";
  const bs = $("#browser-session");
  if (bs.options.length !== sessions.length || sessions.some((s, i) =>
    bs.options[i].value !== s.id || bs.options[i].textContent !== names[s.provider] + " · " + s.name))
    bs.replaceChildren(...sessions.map(s => new Option(names[s.provider] + " · " + s.name, s.id)));
  bs.value = focusId || "";
  paintBrowserPermission();
  if (panel === "links") renderLinks();
  renderChatView();
  scheduleNotificationContext();
}
function projectInitials(name) {
  const words = name.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) || [];
  const initials = words.length > 1
    ? words.slice(0, 2).map((word) => [...word][0]).join("")
    : words[0] || "·";
  return [...initials.toLocaleUpperCase(uiLocale)].slice(0, 2).join("");
}
function renderProjectRail() {
  const root = $("#project-switcher");
  const focused = root.contains(document.activeElement) ? document.activeElement.dataset.projectId : null;
  const { running } = workspaceIndex();
  const projects = db.projects.filter(p => !p.removed);
  const notices = notificationEntries();
  const key = JSON.stringify([projects.map(p=>[p.id,p.name,running.has(p.id)]), notices.map(n=>[n.projectId,n.kind])]);
  if (root.projectKey === key) {
    if (root.dataset.selected !== (projectId || "")) {
      root.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
      const selected = [...root.children].find(b => b.dataset.projectId === projectId);
      selected?.setAttribute("aria-pressed", "true");
      selected?.scrollIntoView({ block:"nearest" });
      root.dataset.selected = projectId || "";
    }
    return;
  }
  const entries = projects.map((p) => {
    const live = running.has(p.id);
    const label = live ? p.name + " · " + tr("Açık oturum var") : p.name;
    const b = button(projectInitials(p.name), () => selectProject(p.id), "icon rail-project", label);
    b.dataset.projectId = p.id;
    b.dataset.color = String([...p.id].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 5);
    b.dataset.running = String(live);
    const attention = notificationProjectBadge(p.id, notices);
    if (attention) {
      b.append(attention.badge);
      b.title = label + " · " + attention.label;
    }
    b.setAttribute("aria-label", b.title || label);
    b.setAttribute("aria-pressed", String(p.id === projectId));
    return b;
  });
  root.replaceChildren(...entries);
  root.projectKey = key;
  entries.find((b) => b.dataset.projectId === focused)?.focus({ preventScroll: true });
  if (root.dataset.selected !== projectId) {
    root.dataset.selected = projectId || "";
    entries.find((b) => b.dataset.projectId === projectId)?.scrollIntoView({ block: "nearest" });
  }
}
function searchKey(text) {
  return text.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll("ı", "i");
}
function bindListSearch(control, refresh) {
  control.oninput = refresh;
  control.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Escape" && control.value) {
      event.preventDefault();
      event.stopPropagation();
      control.value = "";
      refresh();
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
    }
  };
}
const linkPreview = createSessionLinkPreview($("#project-sessions"));
const sessionSearch = $("#session-search"), filteredCollapsed = new Set();
bindListSearch(sessionSearch, () => {
  filteredCollapsed.clear();
  renderSessionList();
  $("#project-sessions").scrollTop = 0;
});

// Only retain nodes for the current sidebar and tab strip. Selection and
// activity changes should not rebuild every button or dismiss an open menu.
const rowKey = s => [s.id, s.name, s.provider];

// Group the full project before folder and text filters. This is only a
// visual relationship: a directed permission never grants reverse access.
function sessionLinkGroups(members, links) {
  const result = new Map();
  if (!links?.length) return result;
  const graph = new Map(members.map(s => [s.id, []]));
  for (const {source, target} of links) {
    if (source === target || !graph.has(source) || !graph.has(target)) continue;
    graph.get(source).push(target);
    graph.get(target).push(source);
  }
  let index = 0;
  for (const [id, neighbors] of graph) {
    if (!neighbors.length || result.has(id)) continue;
    let label = "";
    for (let n = ++index; n; n = Math.floor((n - 1) / 26))
      label = String.fromCharCode(65 + (n - 1) % 26) + label;
    const group = {label, color:(index - 1) % 8, count:0};
    const pending = [id];
    result.set(id, group);
    while (pending.length) {
      group.count++;
      for (const other of graph.get(pending.pop())) {
        if (result.has(other)) continue;
        result.set(other, group);
        pending.push(other);
      }
    }
  }
  return result;
}
function refreshSessionButtons(root, key, tabs) {
  if (root.rowsKey !== key) return false;
  for (const b of root.sessionButtons) {
    const id = b.dataset.sessionId, selected = id === focusId;
    const attr = tabs ? "aria-selected" : "aria-pressed";
    if (b.getAttribute(attr) !== String(selected)) {
      b.setAttribute(attr, String(selected));
      if (tabs) b.tabIndex = selected ? 0 : -1;
      else b.classList.toggle("active", selected);
    }
    refreshStateBadge(b.lastElementChild, id);
  }
  return true;
}
function renderSessionList() {
  const root = $("#project-sessions");
  const focused = root.contains(document.activeElement) ? document.activeElement : null;
  const hasProject = !!project();
  if (!hasProject || sessionSearch.dataset.projectId !== projectId) linkPreview.close();
  if (sessionSearch.dataset.projectId !== (projectId || "")) {
    sessionSearch.dataset.projectId = projectId || "";
    sessionSearch.value = "";
    filteredCollapsed.clear();
  }
  sessionSearch.parentElement.hidden = !hasProject;
  $("#project-rules").hidden = $("#remove-project").hidden = $("#add-session-folder").hidden = !hasProject;
  if (!hasProject) {
    root.rowsKey = null;
    root.sessionButtons = [];
    root.replaceChildren(el("p", "help", tr("Bir proje seç.")));
    return;
  }
  const query = searchKey(sessionSearch.value);
  const groups = [];
  for (const folder of sidebarFolders(projectId)) {
    const key = folder.id || null;
    const members = folderMembers(key);
    const match = !query || searchKey(folder.label).includes(query);
    const entries = match ? members : members.filter(s => searchKey(s.name).includes(query));
    if (!match && !entries.length) continue;
    const expanded = query ? !filteredCollapsed.has(key) : expandedSessionFolders.has(folderLayoutKey(projectId, key));
    groups.push({ folder, key, entries, expanded, total:members.length });
  }
  const groupIndex = workspaceIndex().byProject.get(projectId);
  const links = linkPreview.visible && groupIndex ? (groupIndex.linkGroups ??= sessionLinkGroups(groupIndex.sessions, db.links)) : new Map();
  const sidebarKey = s => [...rowKey(s), links.get(s.id)];
  const signature = JSON.stringify([projectId,folderId,!!query,groups.map(g =>
    [g.key,g.folder.label,g.total,g.entries.length,g.expanded,g.expanded && g.entries.map(sidebarKey)])]);
  if (refreshSessionButtons(root, signature, false)) {
    linkPreview.refresh();
    return;
  }
  if (workspaceMenuAnchor && root.contains(workspaceMenuAnchor)) workspaceMenu.hidePopover();
  const entry = (s) => {
    const b = button("", () => selectSession(s.id), "session-entry" + (s.id === focusId ? " active" : ""), s.name);
    b.dataset.sessionId = s.id;
    b.setAttribute("aria-pressed", String(s.id === focusId));
    const group = links.get(s.id);
    b.append(
      el("span", "provider-icon " + s.provider, icons[s.provider]),
      el("span", "name", s.name),
      stateBadge(s.id),
    );
    b.ondblclick = () => rename(s.id);
    const row = el("div", "session-entry-row");
    const options = workspaceMenuButton(tr("Oturum seçenekleri"), () => sessionMenu(s.id), "icon quiet session-entry-options");
    options.dataset.sessionOptions = s.id;
    if (group) row.append(linkPreview.badge(s, group));
    row.append(b, options);
    return row;
  };
  root.replaceChildren(...groups.map(({folder,key,entries,expanded,total}) => {
    const count = entries.length === total ? total : entries.length + "/" + total;
    const selected = key === folderId;
    const group = el("section", "session-folder");
    const row = el("div", "session-folder-row");
    const children = el("div", "session-folder-children");
    children.id = "session-folder-children-" + folder.id;
    const choose = button("", () => clickSessionFolder(key), "session-folder-select", folder.label);
    choose.dataset.folderId = folder.id;
    choose.setAttribute("aria-expanded", String(expanded));
    choose.setAttribute("aria-controls", children.id);
    if (selected) choose.setAttribute("aria-current", "true");
    const chevron = el("span", "session-folder-chevron");
    chevron.setAttribute("aria-hidden", "true");
    choose.append(
      chevron,
      el("span", "session-folder-icon"),
      el("span", "name", folder.label),
      el("span", "folder-count", count),
    );
    row.append(choose);
    if (selected && entries.length === total) {
      if (key) {
        const menu = workspaceMenuButton(tr("Klasör ayarları"), () => folderMenu(key, folder.label), "icon quiet");
        menu.dataset.folderMenu = folder.id;
        row.append(menu);
      } else {
        const menu = workspaceMenuButton(tr("Klasör ayarları"), () => folderMenu(null, folder.label), "icon quiet");
        menu.dataset.folderMenu = "";
        row.append(menu);
      }
    }
    children.hidden = !expanded;
    if (expanded)
      children.append(...(entries.length ? entries.map(entry) : [el("p", "help", tr("Henüz oturum yok."))]));
    group.append(row, children);
    return group;
  }));
  if (query && !groups.length) root.append(el("p", "help", tr("Klasör veya oturum bulunamadı.")));
  root.rowsKey = signature;
  root.sessionButtons = root.querySelectorAll(".session-entry");
  linkPreview.refresh(true);
  if (focused) {
    const { sessionId, sessionOptions, folderId, folderMenu, linkSession } = focused.dataset;
    [...root.querySelectorAll("button")].find((b) =>
      (sessionId !== undefined && b.dataset.sessionId === sessionId) ||
      (sessionOptions !== undefined && b.dataset.sessionOptions === sessionOptions) ||
      (linkSession !== undefined && b.dataset.linkSession === linkSession) ||
      (folderId !== undefined && b.dataset.folderId === folderId) ||
      (folderMenu !== undefined && b.dataset.folderMenu === folderMenu),
    )?.focus({ preventScroll: true });
  }
}

function renderSessionTabs() {
  const root = $("#session-tabs");
  const previousFocus = root.contains(document.activeElement) ? document.activeElement.dataset.sessionId : null;
  const sessions = visibleSessions();
  const signature = JSON.stringify(sessions.map(rowKey));
  const reused = refreshSessionButtons(root, signature, true);
  const tabs = reused ? root.sessionButtons : sessions.map((s) => {
    const selected = s.id === focusId;
    const tab = button("", () => selectSession(s.id, true), "session-tab", s.name);
    tab.id = "session-tab-" + s.id;
    tab.dataset.sessionId = s.id;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(selected));
    tab.setAttribute("aria-controls", "viewport");
    tab.tabIndex = selected ? 0 : -1;
    tab.append(el("span", "provider-icon " + s.provider, icons[s.provider]),
      el("span", "name", s.name), stateBadge(s.id));
    return tab;
  });
  $("#session-tabbar").hidden = !tabs.length;
  if (!reused) {
    root.replaceChildren(...tabs);
    root.rowsKey = signature;
    root.sessionButtons = tabs;
  }
  const selected = tabs.find((b) => b.dataset.sessionId === focusId);
  const viewport = $("#viewport");
  if (selected) {
    viewport.setAttribute("role", "tabpanel");
    viewport.setAttribute("aria-labelledby", selected.id);
    if (root.dataset.selected !== focusId) selected.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (previousFocus) selected.focus({ preventScroll: true });
  } else {
    viewport.removeAttribute("role");
    viewport.removeAttribute("aria-labelledby");
  }
  root.dataset.selected = focusId || "";
}

$("#session-tabs").onkeydown = (event) => {
  const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
  if (!keys.includes(event.key)) return;
  const tabs = [...$("#session-tabs").children];
  const index = tabs.indexOf(event.target);
  if (index < 0) return;
  event.preventDefault();
  const target = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
    : (index + tabs.length + (event.key === "ArrowLeft" ? -1 : 1)) % tabs.length;
  selectSession(tabs[target].dataset.sessionId, true);
};

function folderNameDialog(key = null, name = "") {
  if (!projectId) return;
  const pid = projectId;
  const fieldName = input(name);
  fieldName.maxLength = 80;
  fieldName.required = true;
  modal(tr(key ? "Klasörü yeniden adlandır" : "Oturum klasörü ekle"),
    field(tr("Klasör adı"), fieldName), async () => {
      const folder = await api("app", key ? "folder_rename" : "folder_create",
        { projectId: pid, folderId: key, name: fieldName.value });
      await sync();
      if (pid === projectId) selectFolder(folder.id);
    }, tr(key ? "Kaydet" : "Klasörü oluştur"));
  fieldName.focus();
}

function folderMembers(key) {
  return workspaceIndex().byProject.get(projectId)?.folders.get(key) || [];
}

function folderMenu(key, name) {
  const pid = projectId;
  const members = folderMembers(key);
  return [
    ...(key ? [button(tr("Klasörü yeniden adlandır"), () => folderNameDialog(key, name))] : []),
    button(tr("Klasörü arşive taşı"), () => archiveFolder(name, members, key)),
    ...(key ? [button(tr("Klasörü kaldır"), () => modal(tr("Klasörü kaldır"),
      el("p", "help", tr("Oturumlar Genel klasörüne taşınacak.")), async () => {
        await api("app", "folder_remove", { projectId: pid, folderId: key });
        collapsedSessionFolders.delete(folderLayoutKey(pid, key));
        expandedSessionFolders.delete(folderLayoutKey(pid, key));
        await sync();
        if (pid === projectId) selectFolder(null);
      }, tr("Kaldır")))] : []),
    button(tr("Klasörü ve oturumları sil"), () => deleteRecords({scope:"folder",projectId:pid,folderId:key},name), "danger"),
  ];
}

async function archiveFolder(name, members, key = folderId) {
  if (!members.length) {
    await api("app","folder_hide",{projectId,folderId:key});
    await sync();
    return;
  }
  const state = await api("app", "state");
  const runs = await Promise.all(members.map((member) => archiveProcesses(member, state)));
  if (runs.some(({ terminal, preview }) => terminal || preview)) {
    folderArchiveDialog(name, members, true);
  } else {
    await applyFolderArchive(members, true);
  }
}

function folderArchiveDialog(name, members, archive) {
  const title = tr(archive ? "Klasörü arşive taşı" : "Klasörü geri getir");
  const description = archive
    ? tr("Bu klasördeki {count} oturum arşivlenecek. Çalışan terminaller ve önizlemeler durdurulacak. Workflow’un oluşturduğu çalışma klasörleri de taşınacak.", { count: members.length })
    : tr("Bu klasördeki {count} oturum kendi projesine geri getirilecek.", { count: members.length });
  modal(title + " · " + name, el("p", "help", description),
    () => applyFolderArchive(members, archive, archive), title);
}

async function applyFolderArchive(members, archive, stop = false) {
  const failures = [];
  let changed = 0;
  const owner = db.projects.find((p) => p.id === members[0].projectId);
  if (!archive && owner?.removed) await api("app", "add_project", { directory: owner.directory });
  for (const member of members) {
    try {
      const state = await api("app", "state");
      const current = state.sessions.find((s) => s.id === member.id && s.projectId === member.projectId
        && (s.folderId || null) === (member.folderId || null));
      if (!current) throw Error(tr("Oturum artık bu klasörde değil."));
      if (!!current.archived === archive) continue;
      if (stop) {
        const { terminal, preview } = await archiveProcesses(current, state);
        await stopArchiveProcesses(current.id, terminal, preview);
      }
      await api("app", "session_patch", { id: current.id, archived: archive });
      changed++;
    } catch (err) {
      failures.push(member.name + " · " + uiError(err));
    }
  }
  await sync();
  refreshPanel().catch(error);
  if (failures.length) {
    const summary = tr("{count} oturum taşındı. Şu oturumlar taşınamadı.", { count: changed });
    throw Error([summary, ...failures].join("\n"));
  }
  if (!archive) selectSession(members[0].id);
  toast(tr(archive ? "Klasördeki oturumlar arşive taşındı." : "Klasördeki oturumlar geri getirildi."));
}
$("#add-session-folder").onclick = () => folderNameDialog();

function moveSessionDialog(s) {
  const destination = select(folderOptions(s.projectId), s.folderId || "");
  modal(tr("Klasöre taşı"), field(tr("Oturum klasörü"), destination), async () => {
    await api("app", "folder_move_session", {
      projectId: s.projectId, id: s.id, folderId: destination.value || null,
    });
    await sync();
    selectSession(s.id, true);
  }, tr("Taşı"));
}
$("#project-rules").onclick = () => {
  const p = project();
  if (p) editProjectInstructions(p).catch(error);
};
$("#remove-project").onclick = () => {
  const p = project();
  if (!p) return;
  modal(tr("Proje seçenekleri") + " · " + p.name, [
    button(tr("Projeyi listeden kaldır"),()=>removeProject(p)),
    button(tr("Projeyi ve oturumlarını sil"),()=>deleteRecords({scope:"project",projectId:p.id},p.name),"danger"),
    el("p","help",tr("Ana proje klasörü ve Git dalları korunur.")),
  ]);
};
function removeProject(p) {
  modal(
    tr("Projeyi listeden kaldır"),
    el("p", "help", p.name + tr(" listeden kaldırılacak. Proje dosyaları korunur. Açık oturumlarını önce durdur.")),
    async () => {
      await api("app", "remove_project", { id: p.id });
      if (projectId === p.id) projectId = null;
      await sync();
    },
    tr("Kaldır"),
  );
}

async function deleteRecords(scope, name, fromHistory=false) {
  const preview=await api("record_delete","preview",scope);
  const box=el("div","delete-records");
  box.append(el("p","",tr("{count} oturumun Workflow geçmişi, ekleri ve oluşturulmuş ayrı çalışma alanları kalıcı olarak silinecek.",{count:preview.sessions.length})),
    el("p","help",tr("Ana proje klasörü ve Git dalları korunur.")),
    el("p","help",tr("Çalışan seçili terminaller ve önizlemeler durdurulur; tarayıcı sekmeleri kapatılır. Bu işlem geri alınamaz.")),
    el("p","help",tr("Bağlı konuşmanın sağlayıcıdaki yerel CLI geçmişi de silinir. Sağlayıcının sunucuda tuttuğu kopyalar bu işlemin kapsamı dışındadır.")));
  const progress=el("p","help delete-progress");progress.setAttribute("role","status");progress.setAttribute("aria-live","polite");box.append(progress);
  const title=tr(scope.scope==="project"?"Projeyi ve oturumlarını sil":scope.scope==="folder"?"Klasörü ve oturumları sil":"Oturumu kalıcı sil");
  modal(title + " · " + name,box,async()=>{
    progress.textContent=tr("Seçili oturumlar durduruluyor…");
    const state=await api("app","state");
    for(const member of preview.sessions) {
      const current=state.sessions.find(s=>s.id===member.id);
      if(!current)continue;
      const {terminal,preview:runningPreview}=await archiveProcesses(current,state);
      await stopArchiveProcesses(member.id,terminal,runningPreview);
      const pages=(await api("browser","tabs",{sessionId:member.id})).tabs || [];
      for(const page of pages)await api("browser","close",{sessionId:member.id,pageId:page.id});
    }
    // Let final PTY output drain before the backend removes transcript files.
    if(preview.running)await new Promise(resolve=>setTimeout(resolve,300));
    const unlisten=await listen("record-delete",({payload})=>{
      if(payload.revision===preview.revision)progress.textContent=tr(payload.stage);
    });
    let result;
    try {result=await api("record_delete","delete",{...scope,revision:preview.revision,confirmation:"DELETE"});}
    finally {unlisten();}
    const removed=new Set(preview.sessions.map(s=>s.id));
    for(const [pid,id] of Object.entries(projectFocus))if(removed.has(id)||scope.scope==="project"&&pid===scope.projectId)delete projectFocus[pid];
    for(const key of Object.keys(folderLayout)) {
      const [pid,fid]=JSON.parse(key);
      if(pid===scope.projectId&&(scope.scope==="project"||scope.scope==="folder"&&fid===(scope.folderId||null))){delete folderLayout[key];collapsedSessionFolders.delete(key);expandedSessionFolders.delete(key);}
      else if(removed.has(folderLayout[key].focusId))folderLayout[key].focusId=null;
    }
    if(scope.scope==="project")delete projectFolders[scope.projectId];
    else if(scope.scope==="folder"&&projectFolders[scope.projectId]===(scope.folderId||null))projectFolders[scope.projectId]=null;
    for(const id of removed){activity.delete(id);delete previews[id];sessionPanels.delete(id);}
    acceptDeletedWorkspace(scope,preview,result.state);
    // Deletion is durable now. Unrelated connection probes must not keep this
    // dialog spinning, and an older state request must not resurrect the row.
    refreshPanel().catch(error);refreshSidebarTools().catch(()=>{});
    remember();
    toast(tr("Seçili kayıtlar kalıcı olarak silindi."));
    if(fromHistory)archiveList();
  },tr("Kalıcı olarak sil"));
  $("#dialog-footer .primary").classList.replace("primary","danger");
}
async function editProjectInstructions(project) {
  const saved = await api("app", "project_instructions_read", { projectId: project.id });
  const editor = el("textarea");
  editor.value = saved.text;
  editor.rows = 12;
  editor.spellcheck = false;
  const note = el("p", "help", tr("Workflow talimatları yerel olarak saklar ve oturum bir sonraki kez başlatıldığında Codex, Claude Code, Copilot veya Gemini’ye iletir. Uzun talimatlar her oturumda daha fazla bağlam kullanabilir."));
  const rules = field(tr("Ortak talimatlar"), editor);
  const caption = el("div", "instructions-caption");
  const size = el("span", "instructions-size");
  size.id = "instructions-size";
  editor.setAttribute("aria-describedby", size.id);
  caption.append(rules.querySelector("label"), size);
  rules.prepend(caption);
  modal(tr("Proje talimatları") + " · " + project.name, [
    note, rules,
  ], async () => {
    await api("app", "project_instructions_save", {
      projectId: project.id, revision: saved.revision, text: editor.value,
    });
    toast(tr("Proje talimatları kaydedildi."));
  });
  // HTML maxlength counts UTF-16 units and silently clips pasted text.
  // Measure the complete value as UTF-8, just like the file writer.
  const encoder = new TextEncoder();
  const save = $("#dialog-footer .primary");
  const limit = saved.maxBytes / 1024;
  const format = new Intl.NumberFormat(uiLocale, { maximumFractionDigits: 2 });
  const byteLabel = count => count === 1 ? tr("1 bayt") : tr("{count} bayt", { count: format.format(count) });
  const updateSize = () => {
    const bytes = encoder.encode(editor.value).length;
    const excess = bytes - saved.maxBytes;
    size.title = byteLabel(bytes);
    const used = bytes > 0 && bytes < 1024 ? size.title : format.format(Math.floor(bytes * 100 / 1024) / 100);
    size.textContent = excess > 0
      ? tr("{limit} KB sınırı {extra} aşıldı", { limit, extra: byteLabel(excess) })
      : used + " / " + limit + " KB";
    size.classList.toggle("over-limit", excess > 0);
    editor.setAttribute("aria-invalid", String(excess > 0));
    save.disabled = excess > 0 || pendingButtonActions.has(save);
  };
  editor.addEventListener("input", updateSize);
  updateSize();
  editor.focus();
}
async function rename(id) {
  const s = session(id),
    name = input(s.name);
  modal(tr("Oturumun adı"), field(tr("Ad"), name), async () => {
    if (name.value.trim().length > 100) throw Error(tr("En fazla 100 karakter"));
    await api("app", "session_patch", {
      id,
      name: name.value.trim() || tr("Oturum"),
    });
    await sync();
  });
  name.select();
}
const usageInFlight = new Map();
function createUsageQueue(limit = 4) {
  const waiting = [];
  let active = 0;
  function drain() {
    while (active < limit && waiting.length) {
      const { work, resolve, reject } = waiting.shift();
      active++;
      Promise.resolve().then(work).then(resolve, reject).finally(() => { active--; drain(); });
    }
  }
  return work => new Promise((resolve, reject) => { waiting.push({ work, resolve, reject }); drain(); });
}
const scheduleUsage = createUsageQueue();
let usageConfigurationRevision = 0;
const defaultAccount = "default";
const accountLabel = (account) =>
  account.id === defaultAccount ? tr("Varsayılan hesap") : account.name;
const providerInfo = (id) => providers.find((p) => p.id === id);
const providerAccount = (id, accountId = defaultAccount) =>
  providerInfo(id)?.accounts.find((account) => account.id === accountId);
const usageKey = (provider, accountId) => provider + ":" + accountId;
function usageRow(w) {
  const row = el("div", "usage-window"),
    line = el("div", "usage-line");
  row.dataset.window = w.id;
  const windowLabel = usageLabel(w.label);
  line.append(el("span", "", windowLabel));
  if (w.unlimited) {
    line.append(el("strong", "usage-left", tr("Sınırsız")));
    row.append(line);
    return row;
  }
  const left = Math.max(0, Math.min(100, Number(w.remainingPercent)));
  const label = new Intl.NumberFormat(uiLocale, {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(left / 100);
  line.append(el("strong", "usage-left", label + tr(" kaldı")));
  const meter = el("div", "usage-meter"),
    fill = el("i");
  fill.style.width = left + "%";
  if (left <= 10) fill.className = "critical";
  else if (left <= 25) fill.className = "low";
  meter.setAttribute("role", "progressbar");
  meter.setAttribute("aria-label", windowLabel + tr(" kalan kullanım"));
  meter.setAttribute("aria-valuemin", "0");
  meter.setAttribute("aria-valuemax", "100");
  meter.setAttribute("aria-valuenow", String(left));
  meter.append(fill);
  row.append(line, meter);
  if (Number.isFinite(w.spent) && Number.isFinite(w.budget)) {
    const number = new Intl.NumberFormat(uiLocale, { maximumFractionDigits: 2 });
    row.append(el("small", "usage-budget-amount", tr("Harcama / Bütçe") + ": " + number.format(w.spent) + " / " + number.format(w.budget)));
  }
  if (w.resetsAt) {
    const date = new Date(w.resetsAt);
    if (!Number.isNaN(date.getTime()))
      row.title = tr("Yenilenme: ") + date.toLocaleString(uiLocale);
  }
  return row;
}
function renderProviderCards() {
  const box = $("#provider-cards");
  box.replaceChildren();
  const count = providers.filter((p) => p.installed && p.accounts.some(isConnected)).length + "/" + Object.keys(names).length;
  $("#provider-count").textContent = count;
  $("#show-providers").setAttribute("aria-label", tr("Sağlayıcılar") + " " + count);
  for (const id of Object.keys(names)) {
    const p = providerInfo(id),
      card = el("div", "provider-card"),
      row = el("div", "row");
    card.dataset.provider = id;
    const refresh = button(
      "↻",
      () => Promise.allSettled(p.accounts.map((a) => refreshProviderUsage(id, a.id, true))),
      "icon quiet",
      tr("Kullanımı yenile"),
    );
    refresh.disabled = !p?.installed ||
      p.accounts.some((a) => usageInFlight.has(usageKey(id, a.id)));
    row.append(
      el("span", "provider-icon " + id, icons[id]),
      el("strong", "grow", names[id]),
      el("small", "", p?.installed ? tr("● Kurulu") : tr("○ Kurulu değil")),
      refresh,
    );
    const usageList = el("div", "provider-account-list");
    const accounts = p?.accounts || [];
    for (const account of accounts) {
      const section = el("section", "provider-account");
      section.dataset.accountId = account.id;
      if (accounts.length > 1) section.append(el("strong", "provider-account-name", accountLabel(account)));
      section.append(renderAccountUsage(p, account));
      usageList.append(section);
    }
    if (!accounts.length) usageList.append(el("p", "usage-message", tr("Kullanım alınıyor…")));
    const actions = el("div", "row provider-actions");
    if (p && !p.installed) actions.append(button(tr("Kur"), () => openProviderSetup(1, id)));
    const data = providerAccount(id)?.usage;
    if (data?.connection === "connected") {
      actions.append(el("span", "provider-connected", tr("✓ Hesap bağlı")));
    } else if (p?.installed && data && !usageInFlight.has(usageKey(id, defaultAccount))) {
      const label =
        data.connection === "expired"
          ? tr("Girişi yenile")
          : data.connection === "signed-out"
            ? tr("Hesabı bağla")
            : tr("Hesap girişini aç");
      actions.append(button(label, () => openProviderLogin(id)));
    }
    const manage = button(tr("Hesaplar"), () => openProviderAccounts(id));
    manage.hidden = id === "gemini";
    manage.disabled = !p?.installed;
    actions.append(
      manage,
      button(
        tr("Program seç"),
        async () => {
          const selected = await invoke("plugin:dialog|open", {
            options: { multiple: false, directory: false },
          });
          if (selected) {
            await api("app", "provider_path", { provider: id, path: selected });
            await scanProviders();
          }
        },
        "quiet",
      ),
    );
    card.append(row, usageList, actions);
    box.append(card);
  }
  renderToolbarQuota();
}
const isConnected = (account) =>
  account.id === defaultAccount ? account.usage?.connection === "connected"
    : account.usage?.connection === "connected" || (account.verified && !account.usage?.connection);

function setupExternalLink(label, url) {
  const link = el("a", "setup-download-link", label + " ↗");
  link.href = url;
  link.title = url;
  link.onclick = (event) => {
    event.preventDefault();
    api("app", "external", { url }).catch(error);
  };
  return link;
}

function portableDownloadLink(id, option, row) {
  const label = tr("Tarayıcıda indir");
  const link = option.downloadUrl
    ? setupExternalLink(label, option.downloadUrl)
    : button(label + " ↗", () => {}, "setup-download-link");
  link.setAttribute("aria-label", names[id] + " · " + label);
  if (id !== "claude") return link;

  // This host needs a concrete version. The user's browser may have access
  // even if the desktop process cannot fetch the short /latest response.
  let manual;
  link.onclick = busy(link, async () => {
    const version = manual?.value.trim();
    if (version && !manual.reportValidity()) return;
    let url;
    try {
      url = await api("app", "claude_download_url", { version: version || null });
    } catch (e) {
      if (!link.isConnected || !$("#dialog").open) return;
      if (manual) throw e;
      const fallback = el("div", "setup-version");
      const message = el("small", "", tr("Sürüm alınamadı. Güncel numarayı girip tekrar dene."));
      message.setAttribute("role", "status");
      manual = el("input");
      manual.placeholder = "x.y.z";
      manual.pattern = "[0-9]+[.][0-9]+[.][0-9]+";
      manual.maxLength = 32;
      manual.setAttribute("aria-label", tr("Claude Code sürümü"));
      fallback.append(message, setupExternalLink(tr("Güncel sürümü gör"), option.source + "/latest"), manual);
      row.append(fallback);
      return;
    }
    if (link.isConnected && $("#dialog").open) await api("app", "external", { url });
  });
  return link;
}

async function openProviderSetup(step = 0, selectedProvider = null, back = null) {
  const steps = [tr("Algıla"), tr("Kur"), tr("Giriş yap")];
  const options = step === 1 ? await api("app", "provider_install_options") : null;
  const content = el("div", "setup-content");
  const progress = el("ol", "setup-steps");
  steps.forEach((label, i) => {
    const item = el("li", "", label);
    if (i === step) item.setAttribute("aria-current", "step");
    progress.append(item);
  });
  content.append(progress);
  if (step === 1 && Object.values(options).some(methods => methods.some(m => m.id === "winget")))
    content.append(el("small", "setup-network", tr("Windows proxy ayarları otomatik algılanır. Mevcut ağ ayarların korunur.")));
  const list = el("div", "setup-list");
  const installed = (id) => providerInfo(id)?.installed;
  for (const id of selectedProvider ? [selectedProvider] : Object.keys(names)) {
    const row = el("section", "setup-row");
    const header = el("div", "row");
    header.append(el("strong", "grow", names[id]),
      el("small", "", installed(id) ? tr("● Kurulu") : tr("○ Kurulu değil")));
    row.append(header);
    if (step === 1) {
      for (const option of options[id]) {
        const portable = option.id === "portable";
        if (installed(id) && !portable) continue;
        const command = el("div", "row setup-command");
        const action = tr(portable ? "İndir" : "Kur");
        const install = button(action, () => {
          const confirmation = el("div", "setup-content");
          if (portable) {
            confirmation.append(
              el("strong", "", names[id] + " · " + tr("Taşınabilir paket")),
              el("code", "setup-source", option.source.startsWith("https://") ? option.source : "https://github.com/" + option.source + "/releases"),
              el("p", "", tr("Paket Workflow klasörüne indirilir. SHA-256 ve sürüm doğrulanınca yeni oturumlarda bu kopya kullanılır. PATH değişmez.")),
            );
            if (id === "gemini") confirmation.append(el("small", "", tr("Node.js 22+ gerekli.")));
          } else {
            confirmation.append(el("p", "", tr("Bu komut bilgisayarına {provider} kurar.", { provider: names[id] })),
              el("code", "setup-source", option.command));
          }
          const status = el("small", "setup-status");
          status.setAttribute("role", "status");
          confirmation.append(status);
          modal(tr("Kurulumu onayla"), confirmation, async () => {
            status.textContent = tr(portable ? "Paket bilgileri alınıyor…" : "Kuruluyor…");
            const unlisten = portable ? await listen("provider-download", ({payload}) => {
              if (payload.provider === id) status.textContent = payload.percent < 100
                ? tr("İndiriliyor…") + " " + payload.percent + "%"
                : tr("Paket ve sürüm doğrulanıyor…");
            }) : null;
            try {
              await api("app", "provider_install", { provider: id, method: option.id, confirmed: true });
              status.textContent = tr("Sağlayıcılar taranıyor…");
            } catch (e) {
              status.textContent = "";
              throw e;
            } finally { unlisten?.(); }
            await scanProviders();
            if(!confirmation.isConnected || !$("#dialog").open)return;
            $("#dialog").addEventListener("close", () => openProviderSetup(1, selectedProvider,back).catch(error), { once: true });
          }, action,()=>openProviderSetup(1,selectedProvider,back));
        });
        install.disabled = !option.available;
        if (portable) {
          const info = el("div", "grow setup-package");
          info.append(el("strong", "", tr("Taşınabilir paket")),
            el("small", "", id === "gemini" ? "Windows x64 · Node.js 22+" : "Windows x64 · SHA-256"));
          const downloads = el("div", "setup-downloads");
          downloads.append(install, portableDownloadLink(id, option, row));
          command.append(info, downloads);
        } else command.append(el("code", "grow", option.command), install);
        row.append(command);
        if (!option.available) row.append(el("small", "", tr(portable ? "Node.js 22+ gerekli." :
          option.id === "npm" ? "npm ve Node.js 22+ gerekli." : "WinGet bulunamadı.")));
      }
    }
    if (step === 2 && installed(id)) {
      if (providerInfo(id).accounts.some(isConnected)) row.append(el("small", "provider-connected", tr("✓ Hesap bağlı")));
      else row.append(button(tr("Hesabı bağla"), async () => {
        await openProviderLogin(id);
        if ($("#dialog").open)
          $("#dialog").addEventListener("close", () => openProviderSetup(2,null,back).catch(error), { once: true });
      }));
    }
    list.append(row);
  }
  const actions = el("div", "row");
  const rescan = button(tr("Yeniden tara"), () => {});
  rescan.onclick = busy(rescan, async () => {
    await scanProviders();
    if (content.isConnected && $("#dialog").open) await openProviderSetup(step, selectedProvider,back);
  });
  actions.append(rescan);
  if (step === 1 && selectedProvider)
    actions.append(button(tr("Tüm sağlayıcılar"), () => openProviderSetup(1,null,back)));
  if (step > 0) actions.append(button(tr("Geri"), () => openProviderSetup(step - 1,selectedProvider,back)));
  content.append(list, actions);
  modal(tr("Sağlayıcı kurulumu"), content, async () => {
    if (step < 2)
      $("#dialog").addEventListener("close", () => openProviderSetup(step + 1,null,back).catch(error), { once: true });
  }, step === 2 ? tr("Bitir") : tr("Sonraki"),back);
  const skip = $("#dialog-footer button");
  skip.textContent = tr("Atla");
}
function renderAccountUsage(provider, account) {
    const usage = el("div", "provider-usage"), data = providerUsageValue(provider.id,account);
    usage.setAttribute("aria-busy", String(usageInFlight.has(usageKey(provider.id, account.id))));
    if (data?.state === "ready" && data.windows?.length) {
      data.windows.slice(0, 2).forEach((w) => usage.append(usageRow(w)));
      if (data.windows.length > 2) {
        const extra = el("details", "usage-extra");
        extra.append(
          el("summary", "", tr("Diğer limitler · ") + (data.windows.length - 2)),
        );
        data.windows.slice(2).forEach((w) => extra.append(usageRow(w)));
        usage.append(extra);
      }
      usage.title =
        tr("Son güncelleme: ") +
        new Date(data.updatedAt).toLocaleTimeString(uiLocale);
    } else
      usage.append(
        el(
          "span",
          "usage-message",
          !provider.installed
            ? tr("Kullanım için CLI kurulumu gerekli.")
            : tMessage(data?.message) || (account.verified ? tr("Kullanım alınıyor…") : tr("Giriş bekleniyor.")),
        ),
      );
    return usage;
}
async function refreshProviderUsage(id, accountId = defaultAccount, force = false) {
  const p = providerInfo(id);
  if (!p?.installed || !providerAccount(id, accountId)) return;
  const key = usageKey(id, accountId);
  if (usageInFlight.has(key)) return usageInFlight.get(key);
  const executable = p.executable;
  const configuration = usageConfigurationRevision;
  const request = scheduleUsage(() => {
    if (configuration !== usageConfigurationRevision || providerInfo(id)?.executable !== executable || !providerAccount(id, accountId)) return null;
    return api("app", "provider_usage", { provider: id, accountId, refresh: force });
  });
  usageInFlight.set(key, request);
  renderProviderCards();
  try {
    const result = await request;
    const current = providerAccount(id, accountId);
    if (result && current && providerInfo(id)?.executable === executable && configuration === usageConfigurationRevision)
      current.usage={...result,connection:result.connection??current.usage?.connection};
  } catch {
    const current = providerAccount(id, accountId);
    if (current && providerInfo(id)?.executable === executable && configuration === usageConfigurationRevision) {
      current.usage = {
        connection:current.usage?.connection,
        state: "unavailable",
        message: tr("Kullanım alınamadı. Yeniden dene."),
      };
    }
  } finally {
    usageInFlight.delete(key);
    renderProviderCards();
    if (
      (providerInfo(id)?.executable !== executable || configuration !== usageConfigurationRevision)
      && providerInfo(id)?.installed && providerAccount(id,accountId)
    )
      refreshProviderUsage(id, accountId);
  }
}
async function refreshProviderUsageAll(include = () => true) {
  const expanded=!$("#providers-section").hidden;
  const entries=providers.filter(provider=>provider.installed && include(provider.id)).flatMap(provider=>provider.accounts
    .filter(account=>expanded||account.id===defaultAccount||account.verified||isConnected(account))
    .map(account=>({provider,account})));
  await Promise.allSettled(entries.map(({provider,account})=>refreshProviderUsage(provider.id,account.id)));
}
let usagePollTimers = [];
function restartUsagePolling(commands = db.preferences?.providerUsageCommands) {
  usagePollTimers.forEach(timer => clearInterval(timer));
  const command = commands?.claude?.command;
  const customClaude = typeof command === "string" && !!command.trim();
  const poll = (minutes, include) => setInterval(() => {
    if (document.visibilityState === "visible")
      refreshProviderUsageAll(include).catch(() => {});
  }, minutes * 60_000);
  usagePollTimers = [poll(2, id => !customClaude || id !== "claude")];
  if (customClaude) usagePollTimers.push(poll(5, id => id === "claude"));
}
async function scanProviders() {
  const found = await api("app", "providers");
  providers = found.map((p) => ({
    ...p,
    accounts: p.accounts.map((account) => ({
      ...account,
      usage: providerInfo(p.id)?.executable === p.executable
        ? providerAccount(p.id, account.id)?.usage
        : undefined,
    })),
  }));
  renderProviderCards();
  renderCards();
  if($("#providers-section").hidden)refreshProviderUsageAll().catch(()=>{});
  else await refreshProviderUsageAll();
}
const terminalLocations = new Map();

function shortTerminalPath(directory, projectDirectory) {
  const windows = /^[a-z]:|^\\\\/i.test(directory);
  const separator = windows ? "\\" : "/";
  const normalize = value => (windows ? (value || "").replaceAll("\\", "/") : value || "").replace(/\/+$/, "");
  const full = normalize(directory);
  const source = normalize(projectDirectory);
  if (/^[a-z]:$/i.test(full) || !full) return directory;
  const parent = source.includes("/") ? source.slice(0, source.lastIndexOf("/")) : "";
  const compare = value => /^[a-z]:|^\/\//i.test(full) ? value.toLowerCase() : value;
  if (parent && compare(full).startsWith(compare(parent) + "/")) {
    const name = parent.slice(parent.lastIndexOf("/") + 1);
    return (name + full.slice(parent.length)).replaceAll("/", separator);
  }
  // Isolated copies live in application storage; retain the project's useful name.
  return (source || full).split("/").filter(Boolean).slice(-2).join(separator) || directory;
}

function paintTerminalLocation(s, v) {
  const branch = terminalLocations.get(s.directory)?.branch;
  v.pathMode.hidden = !branch;
  v.pathMode.textContent = branch ? "⑂" : "";
  v.pathValue.textContent = branch || shortTerminalPath(s.directory,
    db.projects.find(project => project.id === s.projectId)?.directory);
  v.path.dataset.kind = branch ? "branch" : "folder";
  v.path.title = s.directory;
}

async function refreshTerminalLocations(force = false) {
  const visible = visibleSessions().filter(s => views.has(s.id) && !views.get(s.id).chatOnly);
  const directories = new Map(visible.map(s => [s.directory, s]));
  await Promise.allSettled([...directories].map(async ([directory, s]) => {
    let entry = terminalLocations.get(directory);
    if (entry?.reading || (!force && entry && Date.now() - entry.checkedAt < 5000)) return;
    if (!entry) terminalLocations.set(directory, entry = {});
    entry.reading = true;
    try {
      const state = await api("git", "current_branch", { projectId: s.projectId, sessionId: s.id });
      entry.branch = state.branch || null;
    } catch {
      entry.branch = null;
    } finally {
      entry.checkedAt = Date.now();
      entry.reading = false;
      for (const owner of visibleSessions().filter(owner => owner.directory === directory)) {
        const view = views.get(owner.id);
        if (view) paintTerminalLocation(owner, view);
      }
    }
  }));
}

const MAX_TERMINAL_VIEWS = 8;
let terminalRenderTimer;
function terminalCardBox(s, index) {
  return { x: s.position?.x ?? 40 + (index % 2) * 780,
    y: s.position?.y ?? 50 + Math.floor(index / 2) * 580,
    width: s.size?.width || 720, height: s.size?.height || 500 };
}

function terminalMountPlan(sessions, selected, kind, position, viewport, rectangles, chatOpen = false) {
  const chosen = sessions.find(s => s.id === selected) || sessions[0];
  if (!chosen) return new Set();
  if (kind === "focus" || chatOpen) return new Set([chosen.id]);
  const ranked = sessions.map((s, index) => {
    const box = terminalCardBox(s, index);
    const rect = kind === "map" ? { x: position.x + box.x * position.z, y: position.y + box.y * position.z,
      width: box.width * position.z, height: box.height * position.z } : rectangles.get(s.id);
    if (!rect) return { id: s.id, distance: index + 1, visible: index < MAX_TERMINAL_VIEWS };
    const visible = rect.x + rect.width >= -150 && rect.x <= viewport.width + 150
      && rect.y + rect.height >= -150 && rect.y <= viewport.height + 150;
    return { id: s.id, visible, distance: Math.hypot(rect.x + rect.width / 2 - viewport.width / 2,
      rect.y + rect.height / 2 - viewport.height / 2) };
  }).filter(row => row.visible && row.id !== chosen.id).sort((a, b) => a.distance - b.distance);
  return new Set([chosen.id, ...ranked.slice(0, MAX_TERMINAL_VIEWS - 1).map(row => row.id)]);
}

function disposeTerminalView(id, keepCard = false) {
  const v = views.get(id);
  if (!v) return;
  v.closeHistory?.();
  if (v.subscription && v.runId) api("terminal", "detach", { id, runId: v.runId, subscription: v.subscription }).catch(() => {});
  v.attachGeneration = (v.attachGeneration || 0) + 1;
  v.queue.length = 0;
  v.queuedBytes = 0;
  clearTimeout(v.activityTimer);
  clearTimeout(v.resizeTimer);
  clearTimeout(v.inputPaintTimer);
  v.observer.disconnect();
  v.releaseTheme();
  v.term.dispose();
  if (!keepCard) v.card.remove();
  views.delete(id);
}

function createDeferredCard(s) {
  const card = el("article", "session-card deferred-terminal");
  card.dataset.id = s.id;
  const head = el("header", "card-header");
  head.append(el("span", "provider-icon " + s.provider, icons[s.provider]),
    el("strong", "deferred-name", s.name));
  const state = el("span", "deferred-state");
  state.append(stateBadge(s.id));
  head.append(state);
  const content = el("div", "deferred-terminal-content");
  content.append(el("p", "help", tr("Terminal görünümü gerektiğinde yüklenir.")),
    button(tr("Oturumu göster"), () => selectSession(s.id, true)));
  card.append(head, content);
  card.addEventListener("click", e => {
    if (!e.target.closest("button")) selectSession(s.id);
  });
  return card;
}

function scheduleTerminalRendering() {
  clearTimeout(terminalRenderTimer);
  terminalRenderTimer = setTimeout(renderCards, 70);
}

function renderCards() {
  const sessions = visibleSessions();
  const cards = $("#cards"), scroller = $("#viewport");
  // Replacing a preview with xterm can move WKWebView's scroll position
  // during layout. Preserve only the current grid, never a different list.
  const keepGrid = mode === "grid" && !shownChatId && cards.childElementCount === sessions.length &&
    sessions.every((s, index) => cards.children[index].dataset.id === s.id);
  const gridTop = keepGrid ? scroller.scrollTop : null;
  cards.classList.toggle("multiple-sessions", sessions.length > 1);
  const ids = new Set(sessions.map(s => s.id));
  const viewport = scroller.getBoundingClientRect();
  const rectangles = new Map((mode === "grid" ? [...sessionCards] : []).map(([id, card]) => {
    const r = card.getBoundingClientRect();
    return [id, { x: r.x - viewport.x, y: r.y - viewport.y, width: r.width, height: r.height }];
  }));
  const mounted = terminalMountPlan(sessions, focusId, mode, camera, viewport, rectangles, !!chatViews.get(focusId)?.open);
  for (const [id, card] of sessionCards) {
    if (!ids.has(id)) {
      disposeTerminalView(id);
      card.remove();
      sessionCards.delete(id);
    }
  }
  let addedShell = false;
  sessions.forEach((s, index) => {
    let v = views.get(s.id);
    let previous = sessionCards.get(s.id);
    if (!mounted.has(s.id)) {
      if (v || !previous) {
        const deferred = createDeferredCard(s);
        if (previous) previous.replaceWith(deferred); else cards.append(deferred);
        disposeTerminalView(s.id, true);
        sessionCards.set(s.id, deferred);
        previous = deferred;
        addedShell = true;
      }
      previous.classList.toggle("focused", s.id === focusId);
      const title = previous.querySelector(".deferred-name");
      if (title.textContent !== s.name) title.textContent = s.name;
      refreshStateBadge(previous.querySelector(".deferred-state").firstElementChild, s.id);
      const box = terminalCardBox(s, index);
      Object.assign(previous.style, { left: box.x + "px", top: box.y + "px", width: box.width + "px", height: box.height + "px" });
      return;
    }
    const chatOnly = s.id === focusId && !s.login && !!chatViews.get(s.id)?.open;
    if (!v) {
      v = createCard(s, index);
      views.set(s.id, v);
      sessionCards.set(s.id, v.card);
      if (previous) previous.replaceWith(v.card); else cards.append(v.card);
      if (!chatOnly) attach(v, s).catch(error);
    }
    if (chatOnly) pauseTerminalDisplay(v, s.id);
    else if (v.chatOnly) attach(v, s).catch(error);
    v.card.hidden = false;
    v.card.classList.toggle("focused", s.id === focusId);
    v.title.textContent = s.name;
    v.title.title = s.name;
    const st = status(s.id);
    v.state.replaceWith((v.state = stateBadge(s.id)));
    v.control.textContent = starting.has(s.id)
      ? "◌"
      : active(s.id)
        ? "■"
        : "▶";
    v.control.title = active(s.id)
      ? tr("Oturumu durdur")
      : s.login
        ? tr("Hesap girişini başlat")
        : tr("Aynı konuşmaya devam et");
    v.control.disabled = starting.has(s.id);
    setButtonLoading(v.control, starting.has(s.id));
    v.control.setAttribute("aria-label", starting.has(s.id) ? tr("Açılıyor…") : v.control.title);
    v.model.textContent = v.observedModel || s.model || tr("Model seç⌄");
    const agentCount = active(s.id) && !s.login ? 1 + v.childAgents.size : 0;
    v.agentBadge.textContent = countLabel(agentCount, "{count} ajan");
    v.model.disabled = s.login === true;
    v.model.title = s.login ? tr("Hesap girişinde model kullanılmaz") : tr("Model seç");
    v.model.hidden = s.login === true;
    paintPreview(s.id, v);
    v.summary.hidden = s.login === true;
    v.notice.hidden = !s.login;
    if (s.login) {
      v.notice.replaceChildren(
        el(
          "span",
          "",
          active(s.id)
            ? tr("Hesap girişi açık. Terminaldeki adımları tamamla.")
            : tr("Bu kart hesap girişi içindir. Projede çalışmak için konuşmaya geç."),
        ),
      );
      if (!active(s.id))
        v.notice.append(
          button(tr("Konuşmaya geç"), () => conversationFromLogin(s.id), "primary"),
        );
    }
    v.term.options.disableStdin = !active(s.id);
    paintTerminalLocation(s, v);
    const account = providerAccount(s.provider, s.accountId || defaultAccount);
    v.account.hidden =
      (!s.accountId || s.accountId === defaultAccount) &&
      (providerInfo(s.provider)?.accounts.length || 0) < 2;
    v.account.textContent = account ? accountLabel(account) : tr("Kaldırılmış hesap");
    v.account.title = tr("Sağlayıcı hesabı · ") + v.account.textContent;
    v.card.style.left = (s.position?.x ?? 40 + (index % 2) * 780) + "px";
    v.card.style.top =
      (s.position?.y ?? 50 + Math.floor(index / 2) * 580) + "px";
    v.card.style.width = (s.size?.width || 720) + "px";
    v.card.style.height = (s.size?.height || 500) + "px";
    v.overlay.hidden = active(s.id) || v.hasOutput;
    v.overlayText.textContent =
      tr("Bu oturum kapalı. Üstteki ▶ ile aynı konuşmaya devam et.");
  });
  // Restore synchronously so a later user scroll or zoom always wins.
  if (gridTop !== null && scroller.scrollTop !== gridTop) scroller.scrollTop = gridTop;
  drawEdges();
  refreshTerminalLocations().catch(() => {});
  requestAnimationFrame(fitTerminals);
  if (addedShell && mode === "grid") scheduleTerminalRendering();
}
function terminalClipboard(term, host, writableRun, onInput, sessionId) {
  const mac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
  let inputQueue = Promise.resolve(), pasting = false, pastedInput;
  let inputGeneration = 0, pendingInput = 0;
  const enqueue = (action, affectsDraft = true) => {
    if (affectsDraft) pendingInput++;
    inputQueue = inputQueue.then(action).catch(error).finally(() => {
      if (affectsDraft) pendingInput--;
    });
    return inputQueue;
  };
  term.onData((data) => {
    if (pasting) {
      pastedInput = onInput(data);
      return;
    }
    const run = writableRun();
    const generation = inputGeneration;
    // xterm reports focus changes when the user clicks an action outside the terminal.
    // Keep those reports ordered without treating them as pending draft text.
    const focusReport = data === "\x1b[I" || data === "\x1b[O";
    enqueue(() => {
      if (generation === inputGeneration && run && host.isConnected && writableRun() === run)
        return onInput(data);
    }, !focusReport);
  });
  const copy = async () => {
    const text = term.getSelection();
    if (!text) throw Error(tr("Kopyalamak için terminalde metin seç."));
    await api("clipboard", "write", { text });
  };
  const readClipboard = async () => {
    const attachment = sessionId && await api("clipboard", "read_attachment", { id: sessionId });
    return attachment || api("clipboard", "read");
  };
  const paste = (readPayload = readClipboard) => {
    const run = writableRun();
    if (!run || term.options.disableStdin) {
      error(tr("Yapıştırmak için oturumun terminalini başlat."));
      return;
    }
    const generation = inputGeneration;
    return enqueue(async () => {
      const canPaste = () => host.isConnected && writableRun() === run && !term.options.disableStdin;
      if (generation !== inputGeneration || !canPaste()) return;
      const payload = await readPayload();
      const attachment = typeof payload === "object" ? payload : null;
      // A stopped, replaced or detached terminal must not receive a pending paste.
      if (!canPaste()) {
        await discardScreenshot(sessionId, attachment);
        return;
      }
      let text = attachment ? " " + imagePrompt(attachment.attachments || [attachment], session(sessionId)?.provider) + " " : payload;
      if (!text) throw Error(tr(mac ? "Panodan yapıştırılabilir metin alınamadı." : "Windows panosundan yapıştırılabilir metin alınamadı."));
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) {
        inputGeneration++;
        throw Error(tr("Pano metninde terminal denetim karakterleri var. Metni temizleyip tekrar dene."));
      }
      const bracketed = term.modes.bracketedPasteMode && !term.options.ignoreBracketedPasteMode;
      if (!bracketed && /[\r\n\t]/.test(text)) {
        // Discard keystrokes buffered before the user makes a decision, including Enter.
        inputGeneration++;
        if (!(await confirmTerminalPaste()) || !canPaste()) return;
        text = text.replace(/\r\n|[\r\n\t]/g, " ");
      }
      pasting = true;
      try {
        pastedInput = undefined;
        term.paste(text);
      } finally {
        pasting = false;
      }
      await pastedInput;
    });
  };
  host.addEventListener("paste", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const image = sessionId && [...(e.clipboardData?.files || [])].find(file => file.type.startsWith("image/"));
    if (image) {
      paste(() => saveClipboardImage(sessionId, image));
      return;
    }
    paste(() => e.clipboardData?.getData("text/plain") ?? "");
  }, true);
  term.attachCustomKeyEventHandler((e) => {
    const key = e.key.toLowerCase();
    const modifier = (e.ctrlKey || e.metaKey) && !e.altKey;
    const copyKey = modifier &&
      ((key === "c" && (e.metaKey || e.shiftKey || term.hasSelection())) ||
       (key === "insert" && !e.shiftKey));
    const pasteKey = (modifier && key === "v") ||
      (key === "insert" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey);
    if (copyKey || pasteKey) {
      e.preventDefault();
      if (e.type === "keydown") Promise.resolve(copyKey ? copy() : paste()).catch(error);
      return false;
    }
    if (e.type === "keydown" && e.shiftKey && ["PageUp", "PageDown"].includes(e.key)) {
      e.preventDefault();
      term.scrollPages(e.key === "PageUp" ? -1 : 1);
      return false;
    }
    return true;
  });
  const menu = el("div", "terminal-menu");
  menu.setAttribute("popover", "auto");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", tr("Terminal"));
  const item = (label, shortcut, action) => {
    const b = button("", () => {
      menu.hidePopover();
      term.focus();
      return action();
    });
    b.setAttribute("role", "menuitem");
    b.append(el("span", "", label), el("kbd", "", shortcut));
    menu.append(b);
    return b;
  };
  const copyButton = item(tr("Kopyala"), mac ? "Cmd+C" : "Ctrl+Shift+C", copy);
  const pasteButton = item(tr("Yapıştır"), mac ? "Cmd+V" : "Ctrl+V", paste);
  const imageButton = sessionId && item(tr("Dosya ekle…"), "", async () => {
    const run = writableRun();
    if (!run) return;
    const images = await chooseSessionImages(sessionId);
    if (!images.length || writableRun() !== run || !host.isConnected) return;
    const selected = session(sessionId);
    if (!selected || selected.login) return;
    await paste(() => " " + imagePrompt(images, selected.provider) + " ");
    term.focus();
  });
  host.append(menu);
  host.addEventListener("contextmenu", (e) => {
    // Preserve mouse reporting in full-screen CLI applications (Shift overrides it).
    if (term.modes.mouseTrackingMode !== "none" && !e.shiftKey) return;
    e.preventDefault();
    e.stopPropagation();
    copyButton.disabled = !term.hasSelection();
    pasteButton.disabled = !writableRun() || term.options.disableStdin;
    if (imageButton) imageButton.disabled = pasteButton.disabled;
    menu.showPopover();
    const rect = host.getBoundingClientRect();
    const x = e.clientX || rect.left + 12, y = e.clientY || rect.top + 12;
    menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4)) + "px";
    menu.style.top = Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4)) + "px";
    (copyButton.disabled ? pasteButton : copyButton).focus();
  }, true);
  menu.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      menu.hidePopover();
      term.focus();
    } else if (["ArrowDown", "ArrowUp"].includes(e.key)) {
      e.preventDefault();
      const next = document.activeElement === copyButton ? pasteButton : copyButton;
      if (!next.disabled) next.focus();
    }
  });
  return {
    hasPendingInput: () => pendingInput > 0,
    attachFiles: (paths) => paste(async () => {
      const files = await attachmentReferences(sessionId, paths);
      return " " + imagePrompt(files, session(sessionId)?.provider) + " ";
    }),
  };
}

function confirmTerminalPaste() {
  if ($("#terminal-paste-confirmation")) return Promise.resolve(false);
  const dialog = el("dialog");
  dialog.id = "terminal-paste-confirmation";
  dialog.setAttribute("aria-labelledby", "terminal-paste-title");
  const header = el("header", "dialog-header");
  const title = el("h2", "", tr("Terminale yapıştır"));
  title.id = "terminal-paste-title";
  header.append(title);
  const body = el("div", "dialog-body");
  body.append(el("p", "help", tr("Bu terminalde satır sonları komutu çalıştırabilir. Satır sonları ve sekmeler boşluğa çevrilsin mi?")));
  const footer = el("footer", "dialog-footer");
  const cancel = button(tr("Vazgeç"), () => dialog.close());
  cancel.autofocus = true;
  footer.append(cancel, button(tr("Tek satır olarak yapıştır"), () => dialog.close("paste"), "primary"));
  dialog.append(header, body, footer);
  document.body.append(dialog);
  hideBrowser();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      scheduleViewport();
      resolve(dialog.returnValue === "paste");
    }, { once: true });
    dialog.showModal();
  });
}

function createCard(s, index) {
  const card = el("article", "session-card");
  card.dataset.id = s.id;
  const head = el("header", "card-header"),
    title = el("strong", "", s.name),
    model = button(s.model || tr("Model seç⌄"), () => openModels(s.id)),
    control = button("▶", () => toggleTerminal(s.id), "icon"),
    preview = button(tr("Önizleme"), () => usePreview(s.id), "preview-button"),
    link = button(
      "⛓",
      () => {},
      "link-handle",
      tr("Başka oturuma bağlamak için sürükle"),
    ),
    agentBadge = el("span", "badge", countLabel(0, "{count} ajan")),
    state = stateBadge(s.id);
  head.append(
    el("span", "provider-icon " + s.provider, icons[s.provider]),
    title,
    button("✎", () => rename(s.id), "icon quiet", tr("Adı değiştir")),
    agentBadge,
    model,
    preview,
    workspaceMenuButton(tr("Oturum seçenekleri"), () => sessionMenu(s.id), "icon"),
    link,
    state,
    control,
    button("×", () => archiveSession(s.id), "icon quiet", tr("Arşive taşı")),
  );
  card.append(head);
  const notice = el("div", "card-notice");
  notice.hidden = true;
  card.append(notice);
  const host = el("div", "terminal-host"),
    overlay = el("div", "terminal-overlay"),
    overlayText = el("p", "", tr("Oturum hazırlanıyor…"));
  overlay.append(overlayText);
  host.append(overlay);
  const foot = el("div", "card-footer"),
    path = el("span", "card-path"),
    pathMode = el("span", "card-path-mode"),
    pathTail = el("span", "card-path-value"),
    pathValue = el("bdi"),
    account = el("span", "card-account"),
    summary = button(
      tr("Özet"),
      () => selectSession(s.id, false, "summary"),
      "card-summary",
    );
  pathValue.dir = "ltr";
  pathTail.append(pathValue);
  path.append(pathMode, pathTail);
  account.hidden = true;
  const earlier = button(tr("Önceki çıktı"), async () => {
    if (!v.ready || starting.has(s.id) || views.get(s.id) !== v) return;
    if (active(s.id)) {
      if (v.runId) showTerminalOutput(v);
      return;
    }
    try { await attach(v, session(s.id), false, true); } catch (e) { error(e); }
  }, "card-summary", tr("Önceki terminal çıktısını yükle"));
  const recent = button(tr("Son çıktı"), () => {
    if (v.ready && !active(s.id) && !starting.has(s.id)) attach(v, session(s.id)).catch(error);
  }, "card-summary");
  earlier.hidden = recent.hidden = true;
  const reviewHint = el("span", "card-review-hint", tr("Onaydan önce PgDn veya Boşluk ile komutun tamamını görüntüle."));
  reviewHint.hidden = true;
  reviewHint.title = reviewHint.textContent;
  foot.append(reviewHint, path, account, earlier, recent, newSessionUsageButton(s.id), summary);
  card.append(host, foot);
  const term = createWorkflowTerminal({
      cols: 120,
      rows: 36,
      fontFamily: 'Consolas, "Cascadia Code", monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 2000,
      allowProposedApi: false,
      theme: workflowTheme.terminalTheme(),
      minimumContrastRatio: document.documentElement.dataset.theme === "light" ? 4.5 : 1,
    }),
    fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  const holder = el("div");
  holder.style.cssText = "position:absolute;inset:9px 3px 3px 10px";
  host.prepend(holder);
  const v = {
    earlier, recent, holder, reviewHint,
    releaseTheme: workflowTheme.bindTerminal(term),
    card,
    head,
    title,
    model,
    control,
    preview,
    link,
    state,
    path,
    pathMode,
    pathValue,
    account,
    summary,
    notice,
    host,
    overlay,
    overlayText,
    term,
    fit,
    runId: null,
    seq: 0,
    ready: false,
    replaying: true,
    queue: [],
    queuedBytes: 0,
    outputBusy: false,
    needsSnapshot: false,
    attachGeneration: 0,
    subscription: null,
    hasOutput: false,
    inputDraft: "",
    busy: false,
    activityText: "",
    activityTimer: null,
    nativeActivity: null,
    agentBadge,
    childAgents: new Set(),
    observedModel: null,
  };
  if (!s.login) bindTerminalHistory(v, s.id);
  term.onWriteParsed(() => {
    observeTerminal(s.id, v);
    if (!v.inputPaintPending || v.replaying || v.chatOnly) return;
    // Render the final wrapped draft once after a burst of cursor moves.
    // Repaint existing cells only. Never replay input or scroll the viewport.
    clearTimeout(v.inputPaintTimer);
    v.inputPaintTimer = setTimeout(() => {
      v.inputPaintPending = false;
      if (views.get(s.id) === v && v.ready && !v.chatOnly && !v.replaying && !v.card.hidden)
        term.refresh(0, term.rows - 1);
    }, 110);
  });
  const sendInput = async (data) => {
    const runId = v.runId;
    await v.resizeWork;
    if (
      v.replaying || v.holder.inert ||
      !active(s.id) ||
      !v.runId || v.runId !== runId || views.get(s.id) !== v ||
      /^\x1b\[[?0-9;]*[Rc]$/.test(data)
    )
      return;
    if (data === "\r") v.inputDraft = "";
    else if (data === "\x7f") v.inputDraft = v.inputDraft.slice(0, -1);
    else if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~"))
      v.inputDraft += data.slice(6, -6);
    else if (!/^[\x00-\x1f\x7f]/.test(data)) v.inputDraft += data;
    if (data !== "\x1b[I" && data !== "\x1b[O") v.inputPaintPending = true;
    return api("terminal", "write", { id: s.id, runId: v.runId, data });
  };
  const clipboard = terminalClipboard(term, host, () =>
    views.get(s.id) === v && !v.chatOnly && !v.holder.inert && v.ready && !v.replaying && active(s.id) ? v.runId : null,
    sendInput, s.login ? null : s.id,
  );
  v.hasPendingInput = clipboard.hasPendingInput;
  v.attachFiles = clipboard.attachFiles;
  const observer = new ResizeObserver(() => {
    clearTimeout(v.resizeTimer);
    v.resizeTimer = setTimeout(() => {
      fitOne(v);
      drawEdges();
    }, 70);
  });
  v.observer = observer;
  observer.observe(holder);
  function activateCard() {
    if (focusId !== s.id) {
      // The map drag handle cancels native focus changes on pointerdown.
      // Never leave keyboard input attached to a different highlighted card.
      const previous = views.get(focusId);
      if (previous?.holder.contains(document.activeElement)) previous.term.blur();
      focusId = s.id;
      renderSessionList();
      renderSessionTabs();
      renderChatView();
      scheduleTerminalRendering();
      $$(".session-card").forEach((c) =>
        c.classList.toggle("focused", c.dataset.id === s.id),
      );
      drawEdges();
      refreshPanel();
      remember();
    }
  }
  holder.addEventListener("focusin", () => {
    if (!shownChatId && views.get(s.id) === v) activateCard();
  });
  card.addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".card-summary")) activateCard();
  });
  head.addEventListener("click", e => {
    if (e.target.closest("button") || e.button !== 0 || focusId !== s.id || shownChatId) return;
    if (v.ready && !v.replaying && !holder.inert && active(s.id)) term.focus();
  });
  head.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button") || mode !== "map" || e.button !== 0) return;
    e.preventDefault();
    head.setPointerCapture(e.pointerId);
    gesture = {
      kind: "card",
      id: s.id,
      x: e.clientX,
      y: e.clientY,
      left: parseFloat(card.style.left) || 0,
      top: parseFloat(card.style.top) || 0,
    };
  });
  link.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    connecting = { source: s.id, x: e.clientX, y: e.clientY };
    link.setPointerCapture(e.pointerId);
  });
  card.addEventListener("pointerup", () => {
    if (!gesture) {
      const width = card.offsetWidth,
        height = card.offsetHeight;
      if (
        mode === "map" &&
        (width !== (session(s.id).size?.width || 720) ||
          height !== (session(s.id).size?.height || 500))
      )
        saveCard(s.id, { size: { width, height } });
    }
  });
  return v;
}
const TERMINAL_QUEUE_LIMIT = 768 * 1024;
const TERMINAL_WRITE_CHUNK = 16 * 1024;
const terminalAttachRequests = new Map();
const terminalResizeRequests = new Map();

// A read-only viewer has no PTY, clipboard bridge, or subscription. The live
// terminal stays mounted and continues to acknowledge output in the background.
function showTerminalOutput(v) {
  const id = v.card.dataset.id, runId = v.runId;
  const box = el("div", "terminal-output-history"), nav = el("div", "row history-pagination");
  const host = el("div", "output-page"), count = el("span", "help");
  let index = 0, reading = false, closed = false;
  const ends = [null];
  const newer = button(tr("Daha yeni"), () => load(index - 1));
  const older = button(tr("Daha eski"), () => load(index + 1));
  nav.append(newer, count, older);
  box.append(nav, host);
  modal(tr("Önceki çıktı") + " · " + session(id).name, box);
  const term = createWorkflowTerminal({
    disableStdin:true, cursorBlink:false, scrollback:2000, fontSize:13,
    fontFamily:v.term.options.fontFamily, theme:workflowTheme.terminalTheme(),
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  const current = () => !closed && box.isConnected && $("#dialog").open
    && views.get(id) === v && v.runId === runId && active(id);
  onDialogLeave(() => { closed = true; term.dispose(); });
  async function load(page) {
    if (reading || page < 0 || page >= ends.length || !current()) return;
    reading = newer.disabled = older.disabled = true;
    try {
      const packet = await api("terminal", "output_page", {id, runId, before:ends[page]});
      if (!current() || packet.runId !== runId) return;
      // Freeze the upper byte boundary so output arriving while reading
      // older pages cannot create a gap on the way back to page one.
      if (page === 0 && ends[0] == null) ends[0] = packet.end;
      term.reset();
      fit.fit();
      await new Promise(resolve => term.write(decode(packet.data || ""), resolve));
      if (!current()) return;
      index = page;
      if (packet.offset > 0 && (ends[page] == null || packet.offset < ends[page]))
        ends[page+1] = packet.offset;
      count.textContent = tr("Sayfa {page}", {page:index+1});
      if (packet.data) term.scrollToBottom();
      else count.textContent = tr("Henüz çıktı yok.");
      term.focus();
    } catch (e) { if (current()) error(e); }
    finally {
      reading = false;
      newer.disabled = !current() || index === 0;
      older.disabled = !current() || index+1 >= ends.length;
    }
  }
  load(0);
}

function terminalViewCurrent(v, generation) {
  return views.get(v.card.dataset.id) === v && v.attachGeneration === generation;
}

async function writeTerminalBytes(v, bytes, generation) {
  // Await parsing so a fast CLI cannot fill xterm's internal write queue.
  for (let offset = 0; offset < bytes.length; offset += TERMINAL_WRITE_CHUNK) {
    if (!terminalViewCurrent(v, generation)) return;
    v.outputDone = new Promise(resolve => v.term.write(bytes.subarray(offset, offset + TERMINAL_WRITE_CHUNK), resolve));
    await v.outputDone;
  }
}

// Apply geometry at its byte boundary, including UTF-8/CSI split writes.
// Changing xterm dimensions before an older output chunk corrupts TUI cursors.
async function applyTerminalFrame(term, packet, bytes, write, current = () => true) {
  const validSize = size => Number.isInteger(size.cols) && size.cols >= 20 && size.cols <= 500
    && Number.isInteger(size.rows) && size.rows >= 5 && size.rows <= 300;
  const hasSize = packet.cols !== undefined || packet.rows !== undefined;
  const changes = packet.resizes || [];
  let previous = 0;
  if ((hasSize && !validSize(packet)) || !Array.isArray(changes) || changes.length > 1024)
    throw Error(tr("Terminal görüntüsü yüklenemedi. Oturumu yeniden seç."));
  for (const change of changes) {
    if (!validSize(change) || !Number.isInteger(change.offset) || change.offset < previous || change.offset > bytes.length)
      throw Error(tr("Terminal görüntüsü yüklenemedi. Oturumu yeniden seç."));
    previous = change.offset;
  }
  const resize = size => {
    if (term.cols !== size.cols || term.rows !== size.rows) term.resize(size.cols, size.rows);
  };
  if (!current()) return;
  // Normalized screens may span several asynchronous writes. Keep the previous
  // painted screen until the complete replacement has been parsed (DEC 2026).
  const atomic = packet.reset === true || packet.screen === true;
  let synchronized = false;
  try {
    if (atomic) {
      synchronized = true;
      await write(new Uint8Array([27,91,63,50,48,50,54,104]));
      if (!current()) return;
    }
    if (hasSize) resize(packet);
    if (atomic && packet.scrollback) {
      // Place the newly scrolled plain rows above the viewport. A screen
      // repaint must neither duplicate them nor clear existing scrollback.
      const encode = new TextEncoder();
      await write(encode.encode("\x1b[?1049l\x1b[r\x1b[0m\x1b[H\x1b[2J"));
      if (!current()) return;
      await write(decode(packet.scrollback));
      if (!current()) return;
      await write(encode.encode("\r\n".repeat(term.rows-1) + "\x1b[H"));
      if (!current()) return;
    }
    let offset = 0;
    for (const change of changes) {
      if (change.offset > offset) await write(bytes.subarray(offset, change.offset));
      if (!current()) return;
      resize(change);
      offset = change.offset;
    }
    if (offset < bytes.length && current()) await write(bytes.subarray(offset));
  } finally {
    if (synchronized && current()) await write(new Uint8Array([27,91,63,50,48,50,54,108]));
  }
}

function queueTerminalPacket(v, p) {
  if (v.needsSnapshot) return;
  // Count both payload bytes and per-packet overhead, including empty packets.
  const size = (p.data?.length || 0) + (p.scrollback?.length || 0) + 128;
  if (v.queuedBytes + size > TERMINAL_QUEUE_LIMIT) {
    v.queue.length = 0;
    v.queuedBytes = 0;
    v.needsSnapshot = true;
  } else {
    v.queue.push(p);
    v.queuedBytes += size;
  }
}

function drainTerminalPackets(v) {
  if (!v.ready || v.outputBusy || views.get(v.card.dataset.id) !== v) return;
  if (v.needsSnapshot) {
    // The native parser continues independently. Recover its current screen,
    // rather than replaying or retaining an arbitrarily large output burst.
    attach(v, session(v.card.dataset.id), true).catch(error);
    return;
  }
  while (v.queue.length && v.ready && !v.outputBusy) {
    const packet = v.queue.shift();
    v.queuedBytes -= (packet.data?.length || 0) + (packet.scrollback?.length || 0) + 128;
    terminalPacket(packet);
  }
}

// Chat reads the native PTY parser. It needs the run identity but no xterm
// replay or output subscription. Keep pending input and view state intact.
function pauseTerminalDisplay(v, id) {
  v.closeHistory?.();
  const runId = db.active.find(r => r.id === id)?.runId || null;
  if (v.chatOnly && v.runId === runId) return;
  if (v.subscription && v.runId)
    api("terminal", "detach", { id, runId: v.runId, subscription: v.subscription }).catch(() => {});
  ++v.attachGeneration;
  v.chatOnly = true;
  v.subscription = null;
  v.resizeTarget = null;
  v.resizeApplied = null;
  v.inputPaintPending = false;
  clearTimeout(v.inputPaintTimer);
  v.outputBusy = v.needsSnapshot = v.attachFailed = v.replaying = false;
  v.queue.length = v.queuedBytes = 0;
  bindTerminalActivity(id, v, runId);
  v.runId = runId;
  v.ready = true;
  scheduleTerminalActivity(id, v);
}

async function attach(v, s, screenOnly = false, expanded = false) {
  if (!s || views.get(s.id) !== v) return;
  v.closeHistory?.();
  if (s.id === focusId && !s.login && chatViews.get(s.id)?.open) return pauseTerminalDisplay(v, s.id);
  v.chatOnly = false;
  if (!v.term.element) v.term.open(v.holder);
  const historyPage = expanded ? { earlier: true, before: v.historyOffset } : { preview: true };
  v.earlier.hidden = v.recent.hidden = true;
  const generation = ++v.attachGeneration;
  v.ready = false;
  v.replaying = true;
  v.queue.length = 0;
  v.queuedBytes = 0;
  v.needsSnapshot = false;
  let snapshot;
  try {
    // Serialize subscriptions for this session, including replaced views. A
    // delayed old request must never replace the selected renderer's stream.
    const previous = terminalAttachRequests.get(s.id) || Promise.resolve();
    const request = previous.catch(() => {}).then(() => terminalViewCurrent(v, generation)
      ? api("terminal", "attach", { id: s.id, screenOnly, subscribe: true, ...historyPage }) : null);
    terminalAttachRequests.set(s.id, request);
    try { snapshot = await request; }
    finally { if (terminalAttachRequests.get(s.id) === request) terminalAttachRequests.delete(s.id); }
    await v.outputDone;
    if (!snapshot || !terminalViewCurrent(v, generation)) {
      if (snapshot?.subscription) api("terminal", "detach", { id:s.id, runId:snapshot.runId, subscription:snapshot.subscription }).catch(() => {});
      return;
    }
  } catch (e) {
    if (terminalViewCurrent(v, generation)) {
      v.queue.length = 0;
      v.queuedBytes = 0;
      v.needsSnapshot = false;
      v.outputBusy = false;
      v.attachFailed = true;
      v.overlay.hidden = false;
      v.overlayText.textContent = tr("Terminal görüntüsü yüklenemedi. Oturumu yeniden seç.");
    }
    throw e;
  }
  v.outputBusy = false;
  v.attachFailed = false;
  bindTerminalActivity(s.id, v, snapshot.runId || null);
  v.runId = snapshot.runId || null;
  v.subscription = snapshot.subscription || null;
  v.frame = snapshot.frame;
  v.seq = snapshot.seq || 0;
  v.normalizedScreen = snapshot.screen === true;
  v.resizeApplied = null;
  v.term.reset();
  const bytes = decode(snapshot.data || "");
  v.hasOutput = bytes.length > 0;
  await applyTerminalFrame(v.term, snapshot, bytes,
    part => writeTerminalBytes(v, part, generation), () => terminalViewCurrent(v, generation));
  if (!terminalViewCurrent(v, generation)) return;
  v.earlier.hidden = v.runId ? !!s.login : !snapshot.expandable;
  v.historyOffset = !v.runId ? snapshot.offset : undefined;
  v.recent.hidden = !expanded || !!v.runId;
  v.host.title = expanded && !v.runId ? tr("Önceki çıktı")
    : snapshot.truncated ? tr("Son terminal çıktısı gösteriliyor. Tam geçmiş diskte korunuyor.") : "";
  v.ready = true;
  v.replaying = false;
  acknowledgeTerminalOutput(v, snapshot);
  drainTerminalPackets(v);
  v.overlay.hidden = v.hasOutput || active(s.id);
  fitOne(v);
  if (expanded && !v.runId) v.term.scrollToTop();
  if(v.focusRequested)revealTerminalFocus(v);
}
function decode(b64) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(b64);
  const raw = atob(b64), bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
async function acknowledgeTerminalOutput(v, packet) {
  if (!v.subscription || !v.runId || packet.subscription !== v.subscription) return;
  const id = v.card.dataset.id;
  const current = () => views.get(id) === v && v.subscription === packet.subscription && v.frame === packet.frame;
  for (let attempt=0; attempt<2; attempt++) {
    if (!current() || !active(id)) return;
    try {
      const accepted = await api("terminal", "ack", { id, runId: v.runId,
        subscription: v.subscription, seq: packet.seq, frame: packet.frame });
      if (accepted || !current()) return;
    } catch {}
    if (!attempt) await new Promise(resolve => setTimeout(resolve,150));
  }
  if (current() && active(id)) {
    v.attachFailed = true;
    v.ready = false;
    v.replaying = true;
    error(tr("Terminal görüntüsü yüklenemedi. Oturumu yeniden seç."));
  }
}
function bindTerminalActivity(id, v, runId) {
  if (v.runId === runId) return;
  v.nativeActivity = null;
  if (v.reviewHint) v.reviewHint.hidden = true;
  v.activityText = "";
  activity.delete(id);
}
function terminalPacket(p) {
  const v = views.get(p.id);
  if (!v || (v.chatOnly && p.exitCode === undefined)) return;
  if (!v.ready || v.outputBusy) {
    // Once bound, packets from a superseded run cannot consume queue space.
    if (v.ready && p.runId !== v.runId) return;
    queueTerminalPacket(v, p);
    return;
  }
  if (p.runId !== v.runId) return;
  if (p.exitCode !== undefined) {
    activity.delete(p.id);
    sync().then(() => {
      if (views.get(p.id) === v) return attach(v, session(p.id));
    }).catch(error);
    return;
  }
  if (v.subscription && p.subscription !== v.subscription) return;
  if (v.subscription && p.frame <= v.frame) return;
  if (p.seq < v.seq || (p.seq === v.seq && !p.reset && !p.geometry)) return;
  v.seq = p.seq;
  v.frame = p.frame;
  v.hasOutput = true;
  v.overlay.hidden = true;
  if (p.reset) {
    // Only the transition from raw output needs a fresh parser. Resetting the
    // terminal on every screen update paints a blank view between each write.
    if (!v.normalizedScreen) v.term.reset();
    v.normalizedScreen = true;
    v.host.title = tr("Son terminal çıktısı gösteriliyor. Tam geçmiş diskte korunuyor.");
  }
  const bytes = decode(p.data || "");
  const generation = v.attachGeneration;
  v.outputBusy = true;
  applyTerminalFrame(v.term, p, bytes,
    part => writeTerminalBytes(v, part, generation), () => terminalViewCurrent(v, generation)).then(() => {
    if (terminalViewCurrent(v,generation)) acknowledgeTerminalOutput(v,p);
  }).catch(e => {
    if (terminalViewCurrent(v,generation)) { v.attachFailed=true; v.ready=false; v.replaying=true; error(e); }
  }).finally(() => {
    if (!terminalViewCurrent(v, generation)) return;
    v.outputBusy = false;
    if(v.focusRequested)revealTerminalFocus(v);
    drainTerminalPackets(v);
    if (v.fitPending && !v.outputBusy) fitOne(v);
  });
  const text = new TextDecoder()
    .decode(bytes)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  v.activityText = (v.activityText + text).slice(-6000);
  // Output includes cursor/spinner redraws while a permission is still pending.
  // Keep the current run's verified screen state until the next screen sample.
  detectActivity(p.id, v);
}
function detectActivity(id, v) {
  const text = v.activityText.slice(-2200);
  const current = v.nativeActivity?.runId === v.runId ? v.nativeActivity : null;
  if (v.reviewHint) v.reviewHint.hidden = !current?.reviewRequired;
  let s;
  if (current?.promptKind === "approval" || current?.promptKind === "question")
    s = { key: "permission", label: tr(current.promptKind === "question" ? "Yanıt bekliyor" : "İzin bekliyor") };
  else if (current?.ready)
    s = { key: "completed", label: tr("Tamamlandı") };
  else if (/Working \(|Thinking|esc to interrupt|ctrl.c to interrupt|Running…/i.test(text.slice(-1200)))
    s = { key: "working", label: tr("Çalışıyor") };
  else s = { key: "running", label: tr("Açık") };
  const old = activity.get(id);
  activity.set(id, s);
  if (s.key !== old?.key || s.label !== old?.label) {
    if (session(id)?.projectId === projectId) {
      renderSessionList();
      renderSessionTabs();
    }
    const view = views.get(id);
    if (view) view.state.replaceWith((view.state = stateBadge(id)));
  }
}
// Sample the shared live-screen parser after xterm has parsed a burst. History
// words such as /permissions never establish a pending approval on their own.
function scheduleTerminalActivity(id, v) {
  if (v.activityTimer != null || !v.runId || !active(id) || views.get(id) !== v) return;
  v.activityTimer = setTimeout(() => {
    v.activityTimer = null;
    readTerminalActivity(id, v).catch(() => {});
  }, 80);
}
async function readTerminalActivity(id, v) {
  if (v.activityReading) { v.activityAgain = true; return; }
  const runId = v.runId, seq = v.seq;
  if (!runId || !active(id) || views.get(id) !== v) return;
  v.activityReading = true;
  try {
    const current = await api("terminal", "activity", { id, runId });
    if (v.runId !== runId || current.runId !== runId || current.exited || !active(id) || views.get(id) !== v) return;
    if (v.seq !== seq) { v.activityAgain = true; return; }
    v.nativeActivity = current;
    detectActivity(id, v);
  } finally {
    v.activityReading = false;
    if (v.activityAgain) {
      v.activityAgain = false;
      scheduleTerminalActivity(id, v);
    }
  }
}
function observeTerminal(id, v) {
  scheduleTerminalActivity(id, v);
  const b = v.term.buffer.active;
  const rows = [];
  for (let i = Math.max(0, b.length - 10); i < b.length; i++)
    rows.push(b.getLine(i)?.translateToString(true) || "");
  const footer = rows
    .reverse()
    .find((l) =>
      /^\s*(?:gpt[- .]|gemini-|claude[- ]|sonnet\b|opus\b|haiku\b|model:)/i.test(l),
    );
  if (footer) {
    const m = footer.match(
      /(?:gpt[-\w.]+|gemini-[-\w.]+|claude[-\w.]+|(?:Sonnet|Opus|Haiku)\s*[\d.]*)/i,
    );
    if (m) {
      v.observedModel = m[0];
      if (session(id)?.provider === "codex") {
        v.observedEffort = footer.slice(m.index + m[0].length)
          .match(/^\s+(none|minimal|low|medium|high|xhigh|max|ultra)\b/i)?.[1]?.toLowerCase();
      }
      v.model.textContent = m[0];
    }
  }
  const text = v.activityText;
  for (const m of text.matchAll(
    /(Started|Completed|Closed)\s+[`']?([^\s`']+\/root\/[^\s`']+|\/root\/[^\s`']+)/g,
  )) {
    if (m[1] === "Started") v.childAgents.add(m[2]);
    else v.childAgents.delete(m[2]);
  }
  const agentCount = active(id) && !session(id)?.login ? 1 + v.childAgents.size : 0;
  v.agentBadge.textContent = countLabel(agentCount, "{count} ajan");
}
function revealTerminalFocus(v){
  if(!v.focusRequested)return;
  const id=v.card.dataset.id;
  if(views.get(id)!==v||focusId!==id||mode!=="focus"||!$('#chat-view').hidden||$('#dialog')?.open){v.focusRequested=false;return;}
  if(!v.ready||v.replaying||v.outputBusy||v.resizeWork)return;
  const focused=document.activeElement;
  if(focused?.matches('input,textarea')&&!v.host.contains(focused)){v.focusRequested=false;return;}
  v.focusRequested=false;
  v.closeHistory?.();
  v.term.refresh(0,v.term.rows-1);v.term.focus();
}
function fitOne(v) {
  if (v.chatOnly || v.card.hidden || !v.card.isConnected || !v.host.clientWidth || !v.host.clientHeight) return;
  if (!v.ready || v.replaying || v.outputBusy) { v.fitPending = true; return; }
  v.fitPending = false;
  try {
    const size = v.fit.proposeDimensions();
    if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return;
    const cols = Math.max(20, Math.min(500, Math.floor(size.cols))),
      rows = Math.max(5, Math.min(300, Math.floor(size.rows)));
    if (!active(v.card.dataset.id) || !v.runId) {
      if (v.term.cols !== cols || v.term.rows !== rows) v.term.resize(cols, rows);
      return;
    }
    const target = { runId: v.runId, cols, rows };
    v.resizeTarget = target;
    if (v.resizeWork || (v.resizeApplied?.runId === target.runId
      && v.resizeApplied.cols === cols && v.resizeApplied.rows === rows)) return;
    const id = v.card.dataset.id;
    const generation = v.attachGeneration;
    const current = run => views.get(id) === v && !v.chatOnly && v.runId === run && active(id);
    const sameDisplay = run => current(run) && generation === v.attachGeneration;
    // Only one native resize is in flight. A newer target replaces a queued
    // target, so a slow response cannot leave the provider at an older width.
    v.resizeWork = (async () => {
      while (v.resizeTarget && sameDisplay(v.resizeTarget.runId)) {
        const next = v.resizeTarget;
        if (v.resizeApplied?.runId === next.runId && v.resizeApplied.cols === next.cols && v.resizeApplied.rows === next.rows) break;
        const previous = terminalResizeRequests.get(id) || Promise.resolve();
        const request = previous.catch(() => {}).then(() => sameDisplay(next.runId)
          ? api("terminal", "resize", { id, ...next }) : null);
        terminalResizeRequests.set(id, request);
        try { await request; }
        finally { if (terminalResizeRequests.get(id) === request) terminalResizeRequests.delete(id); }
        if (!sameDisplay(next.runId)) return;
        v.resizeApplied = next;
      }
    })().finally(() => {
      v.resizeWork = null;
      if ((generation !== v.attachGeneration || v.resizeTarget?.runId !== target.runId)
        && current(v.resizeTarget?.runId)) fitOne(v);
      if(v.focusRequested)revealTerminalFocus(v);
    });
    v.resizeWork.catch(() => {});
  } catch {}
}
function fitTerminals() {
  for (const v of views.values()) fitOne(v);
}
async function conversationFromLogin(id) {
  await api("app", "conversation_from_login", { id });
  await sync();
  await toggleTerminal(id);
}
function showSharingWarnings(scan) {
  const { files, truncated } = scan;
  const title = tr(files.length ? "Hassas olabilecek proje dosyaları" : truncated ? "Dosya taraması eksik kaldı" : "Çalışma alanı taraması");
  const body = el("div");
  if (files.length) {
    body.append(el("p", "help", tr("Bu dosyalar kimlik bilgileri içerebilir. Sağlayıcı kendi araçlarıyla çalışma alanındaki dosyalara erişebilir.")));
    const list = el("ul");
    for (const file of files) list.append(el("li", "", file));
    body.append(list);
  } else {
    body.append(el("p", "help", tr("Taranan kısımda hassas olabilecek dosya bulunmadı.")));
  }
  if (truncated) body.append(el("p", "help", tr("Bazı dosyalar tam olarak taranamadı.")));
  modal(title,body);
  $("#dialog-footer button").textContent=tr("Kapat");
}
async function rescanSessionFiles(id) {
  try {
    const scan = await api("app", "sharing_warnings", { sessionId:id });
    showSharingWarnings(scan);
  } catch (e) {
    error(e);
  }
}
async function toggleTerminal(id) {
  if (starting.has(id)) return;
  if (active(id)) {
    await api("terminal", "stop", { id, runId: views.get(id)?.runId });
    toast(tr("Oturum durduruluyor"));
    return;
  }
  starting.add(id);
  renderCards();
  if (shownChatId === id) paintChatComposer(session(id), chatView(id));
  try {
    // Start the provider at the actual card size. A default-width first paint
    // arriving after the first resize leaves pieces of the old prompt behind.
    const view = views.get(id);
    const size = view && !view.chatOnly && !view.card.hidden && view.host.clientWidth && view.host.clientHeight
      ? view.fit.proposeDimensions() : null;
    const snapshot = await api("terminal", "start", { id, cols: size?.cols, rows: size?.rows });
    await sync();
    const v = views.get(id);
    if (v) await attach(v, session(id));
    return snapshot;
  } finally {
    starting.delete(id);
    renderCards();
    if (shownChatId === id) paintChatComposer(session(id), chatView(id));
    await sync();
  }
}

function hasUnmovedArchive(s) {
  return s.archived && !s.archivedFromDirectory && ["worktree", "copy"].includes(s.workspaceKind);
}

async function archiveProcesses(selected, state) {
  const id = selected.id;
  if (starting.has(id)) throw Error(tr("Oturum açılıyor. Biraz sonra tekrar dene."));
  const preview = selected.preview || previews[id] ? await api("preview", "status", { sessionId: id }) : null;
  return {
    terminal: state.active.find((run) => run.id === id),
    preview: ["starting", "ready"].includes(preview?.state) ? preview : null,
  };
}

async function stopArchiveProcesses(id, terminal, preview) {
  if (preview) await api("preview", "stop", { sessionId: id, runId: preview.runId });
  if (!terminal) return;
  await api("terminal", "stop", { id, runId: terminal.runId });
  const deadline = Date.now() + 5000;
  while ((await api("app", "state")).active.some((run) => run.runId === terminal.runId)) {
    if (Date.now() >= deadline) throw Error(tr("Terminal henüz durmadı. Durduktan sonra tekrar dene."));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function archiveSession(id, fromHistory = false) {
  const selected = session(id);
  if (!selected || (selected.archived && !hasUnmovedArchive(selected))) return;
  const dialog = $("#dialog");
  const origin = dialog.open && $("#dialog-body").firstElementChild;
  const { terminal, preview } = await archiveProcesses(selected, await api("app", "state"));
  const save = async () => {
    await api("app", "session_patch", { id, archived: true });
    await sync();
    refreshPanel().catch(error);
    toast(tr("Oturum arşive taşındı."));
  };
  if (!terminal && !preview) {
    await save();
    if (origin && dialog.open && $("#dialog-body").firstElementChild === origin) {
      if (fromHistory) archiveList();
      else closeModal();
    }
    return;
  }
  modal(
    tr("Oturumu arşivle") + " · " + selected.name,
    el("p", "help", tr("Bu oturumun çalışan terminali ve varsa açık önizlemesi durdurulacak. Konuşma ve çalışma alanı arşivde korunur.")),
    async () => {
      await stopArchiveProcesses(id, terminal, preview);
      await save();
    },
    tr("Durdur ve arşivle"),
  );
}
function sessionMenu(id) {
  const s = session(id);
  if (!s || s.archived) return [];
  const bind = button(tr("Konuşma seç / doğrula"), () => bindHistory(id));
  if (active(id) && s.conversationId) {
    bind.disabled = true;
    bind.title = tr("Konuşmayı değiştirmek için önce oturumu durdur");
  }
  return [
    button(tr(db.preferences?.sessionUsageVisible===false ? "Kullanım göstergesini göster" : "Kullanım göstergesini gizle"),()=>saveSessionUsagePreferences({sessionUsageVisible:db.preferences?.sessionUsageVisible===false})),
    button(tr("Konuşma geçmişini oku"), () => showTranscript(id)),
    bind,
    ...(foldersFor(s.projectId).length ? [button(tr("Klasöre taşı"), () => moveSessionDialog(s))] : []),
    ...(s.workspaceKind === "direct"
      ? []
      : [button(tr("Eklentiler"), () => sessionAddons(id))]),
    ...(s.login ? [] : [button(tr("Önizleme ayarları"), () => previewSettings(s))]),
    ...(s.initialPrompt ? [button(tr("Şablon istemini göster"), () => {
      const prompt = el("pre", "template-prompt", s.initialPrompt);
      const copy = button(tr("Kopyala"), () => api("clipboard", "write", { text: s.initialPrompt }));
      modal(tr("Şablon istemi"), [prompt, copy]);
    })] : []),
    ...(canSetTeamsDestination(s)
      ? [button(tr("Teams hedefi"), () => teamsDestination(s))]
      : []),
    button(tr("Çalışma klasörünü aç"), () =>
      api("app", "reveal", { sessionId: id }),
    ),
    button(tr("Oturum bilgileri"), () => showSessionInfo(s)),
    ...(!s.login ? [button(tr("Çalışma alanını yeniden tara"), () => rescanSessionFiles(id))] : []),
    ...(!s.login ? [button(tr("Workflow araç bağlantısı"), () => showWorkflowTools(s))] : []),
    button(tr("Arşive taşı"), () => archiveSession(id)),
    button(tr("Oturumu kalıcı sil"), () => deleteRecords({scope:"session",projectId:s.projectId,id},s.name), "danger"),
  ];
}
async function showWorkflowTools(s) {
  try {
    const status = await api("terminal", "mcp_status", {id:s.id});
    const message = !status.enabled ? "Bu oturumun MCP erişimi kapalı."
      : status.copilotSavedDisabled && !status.catalogRequested ? "Copilot ayarlarında workflow MCP sunucusu devre dışı kayıtlı. Terminalde /mcp ile sunucunun durumunu kontrol edip istersen etkinleştir."
      : !status.running ? "Araçlar bir sonraki oturum başlangıcında yüklenir."
      : status.catalogRequested ? "Sağlayıcı Workflow araç listesini istedi. Araç kullanımı ayrıca sağlayıcının izinlerine bağlıdır."
      : "Sağlayıcı henüz Workflow araç listesini istemedi. Terminalde /mcp ile sunucu durumunu ve izinlerini kontrol et.";
    const details = [el("p","help",tr(message))];
    const rest = {
      off: "REST yedeği kapalı. Ayarlar → Bağlantılar bölümünden açabilirsin.",
      standby: "MCP etkin. REST yedeği beklemede.",
      available: status.browserAccess
        ? "MCP bağlantısı yok. Yerel komutla kayıtlı servislere, izin verilen oturumlara ve dahili tarayıcıya erişilebilir. Sağlayıcı komut onayı isteyebilir."
        : "MCP bağlantısı yok. REST komutu kayıtlı servisler ve izin verilen oturumlar için kullanılabilir. Dahili tarayıcıda ajan erişimi kapalı.",
      unavailable: "REST bağlantı durumu doğrulanamadı."
    }[status.restFallback];
    if (rest) details.push(el("p","help",tr(rest)));
    details.push(el("p","help",tr("Bu kontrol oturumu başlatmaz veya mesaj göndermez.")));
    modal(tr("Workflow araç bağlantısı"), details);
  } catch(e) { error(e); }
}
function showSessionInfo(s) {
  const details = el(
    "p",
    "help",
    s.directory +
      tr("\nKonuşma: ") +
      (s.conversationId ||
        (s.workspaceKind === "direct" && s.provider === "codex"
          ? tr("Konuşma seç / doğrula ile bağla")
          : tr("İlk mesajdan sonra kaydedilir"))),
  );
  modal(tr("Oturum bilgileri") + " · " + s.name, details);
}
async function showTranscript(id, fromHistory = false) {
  const box = el("div");
  if (fromHistory) box.append(button(tr("Oturum geçmişine dön"), archiveList, "history-back"));
  if (session(id)?.archivedFromDirectory) {
    box.append(button(tr("Arşiv klasörünü aç"), () => api("app", "reveal", { sessionId: id }), "history-back"));
  }
  const navigation = el("div","row history-pagination"), content = el("div");
  const pages = [null];
  let index=0, reading=false, next=null;
  const newer = button(tr("Daha yeni"),() => load(index-1));
  const older = button(tr("Daha eski"),() => { if(next!=null) { pages[index+1]=next; return load(index+1); } });
  const count = el("span","help");
  navigation.append(newer,count,older);
  box.append(navigation,content);
  modal(session(id).name + tr(" · Geçmiş"), box);
  async function load(pageIndex) {
    if(reading || pageIndex<0) return;
    reading=true; newer.disabled=older.disabled=true;
    try {
      const result = await api("history","messages",{id,...(pages[pageIndex]!=null?{beforeByte:pages[pageIndex]}:{})});
      if(!box.isConnected || !$("#dialog").open) return;
      index=pageIndex; next=result.nextBeforeByte;
      count.textContent=tr("Sayfa {page}",{page:index+1});
      content.replaceChildren(...result.messages.map(m => {
        const row=el("article","transcript-message "+m.role);
        row.append(el("strong","",m.role==="user"?tr("Sen"):names[result.provider]),el("pre","",m.text));
        return row;
      }));
      if(!result.messages.length) content.append(el("p","help",tr(next!=null
        ? "Bu bölümde görüntülenecek mesaj yok. Daha eski kayıtları açabilirsin."
        : "Yapılandırılmış mesaj kaydı henüz bulunamadı. Kartta kaydedilmiş terminal çıktısı görüntülenir.")));
      if(result.truncatedMessages || result.skippedOversize) content.prepend(el("p","help",tr("Büyük kayıtlar bu görünümde kısaltıldı veya atlandı. Özgün geçmiş diskte korunuyor.")));
    } catch(e) { error(e); }
    finally { reading=false; newer.disabled=index===0; older.disabled=next==null; }
  }
  await load(0);
}
async function bindHistory(id) {
  const found = await api("history", "list", { id });
  const choice = select(
    found.map((t) => ({
      id: t.id,
      label: t.id.slice(0, 8) + " · " + (t.createdAt || ""),
    })),
    session(id).conversationId,
  );
  modal(
    tr("Konuşmayı seç"),
    [
      el(
        "p",
        "help",
        session(id).workspaceKind === "direct"
          ? tr("Bu klasördeki sağlayıcı konuşmaları listelenir. Sürdürmek istediğin konuşmayı seç.")
          : tr("Yalnız bu oturumun çalışma alanına ait kayıtlar listelenir. Bağlamak terminale giriş göndermez."),
      ),
      choice,
    ],
    async () => {
      await api("history", "bind", { id, conversationId: choice.value });
      await sync();
    },
  );
}
function modelChangeBlock(id) {
  if (!active(id)) return "";
  const view = views.get(id);
  if (!view?.ready || !view.runId) return tr("Terminalin hazırlanmasını bekle.");
  const state = status(id).key;
  let codexPromptReady = false;
  if (session(id)?.provider === "codex") {
    const buffer = view.term.buffer.active;
    const lines = Array.from(
      { length: view.term.rows },
      (_, row) =>
        buffer.getLine(buffer.baseY + row)?.translateToString(true) || "",
    );
    const screen = lines.join("\n");
    if (
      /Update available/i.test(screen) &&
      /Update now|Skip until next version|esc skip|esc to skip/i.test(screen)
    )
      return tr("Codex güncelleme ekranında bekliyor. Terminalde Esc ile geç veya güncellemeyi tamamla, ardından modeli uygula.");
    if (
      /Do you trust|Do you want to proceed|Would you like to run the following|Allow[\s\S]{0,150}to run tool|Allow for this session|Approve for this session/i.test(
        screen,
      )
    )
      return tr("Codex terminalde bir onay bekliyor. Kararını terminalde verip model seçimine dön.");
    codexPromptReady = lines
      .filter((line) => line.trim())
      .slice(-8)
      .some((line) => /^\s*[›❯>]?\s*Ask Codex to do anything\s*$/i.test(line));
  }
  if (view.hasPendingInput() || view.inputDraft.trim())
    return tr("Terminalde bir taslak var. Modeli uygulamadan önce taslağı temizle veya gönder.");
  if (state === "working")
    return tr("Ajan çalışıyor. Yanıtı bitirip girişe döndüğünde modeli uygula.");
  if (state === "permission" && !codexPromptReady)
    return tr("Ajan terminalde bir onay bekliyor. Kararını terminalde verip model seçimine dön.");
  return "";
}

async function openModels(id) {
  const s = session(id);
  if (!s) return;
  const choices = select([], ""), effort = select([], s.effort), approval = select([], s.approvalMode || "default");
  approval.replaceChildren(...approvalOptions(s.provider));
  approval.value = s.approvalMode || "default";
  const effortField = field(tr("Düşünme seviyesi"), effort);
  effortField.hidden = !["codex", "claude", "copilot"].includes(s.provider);
  const explanation = el("p", "help");
  const loadState = el("p", "help", tr("Model listesi yükleniyor…"));
  loadState.setAttribute("role", "status");
  const refresh = button(tr("Model listesini yenile"), () => load(true));
  const approvalHelp = el("p", "help", tr(s.provider === "gemini"
    ? "Gemini CLI model ve onay seçimlerini bir sonraki başlangıçta uygular."
    : s.provider === "copilot"
    ? "Copilot düşünme seviyesi sonraki başlangıçta uygulanır. Onay seviyesi, çalışan oturum girişe hazırken değiştirilebilir."
    : !active(id) ? "Seçimin bu oturumun sonraki başlangıcında kullanılır."
    : s.provider === "claude" ? "Onay ve düşünme seviyesi terminalin bir sonraki başlangıcında uygulanır."
    : "Onay seviyesi terminalin bir sonraki başlangıcında uygulanır."));
  let models = [], loaded = false, loading = false, modelEdited = false, effortReady = false;
  let approvalInitial = approval.value, approvalEdited = false, saving = false;
  const ownDialog = () => choices.isConnected && $("#dialog").open;
  const controls = () => {
    if (!ownDialog()) return;
    save.disabled = saving || loading || (!loaded && approval.value === approvalInitial);
    choices.disabled = saving || !loaded || loading;
    effort.disabled = saving || loading || !loaded || !models.find(m => m.id === choices.value)?.efforts?.length;
    refresh.disabled = saving || loading;
    approval.disabled = saving || (s.provider === "copilot" && !active(id));
  };
  function updateEffort() {
    const model = models.find(m => m.id === choices.value);
    const previous = effortReady ? effort.value : s.effort;
    effort.replaceChildren(...(model?.efforts || []).map(option =>
      new Option(tr(reasoningLabels[option.reasoningEffort] || option.reasoningEffort), option.reasoningEffort)));
    effort.disabled = saving || loading || !effort.options.length;
    if (s.provider === "claude" && effort.options.length)
      effort.insertBefore(new Option(tr("Sağlayıcı varsayılanı"), ""), effort.firstChild);
    const desired = previous ?? (s.provider === "claude" ? "" : model?.defaultEffort);
    if ([...effort.options].some(option => option.value === desired)) effort.value = desired;
    else if ([...effort.options].some(option => option.value === model?.defaultEffort)) effort.value = model.defaultEffort;
    explanation.textContent = ["codex", "claude", "copilot"].includes(s.provider) && loaded && !effort.options.length
      ? tr("Sağlayıcı bu modelin düşünme seviyelerini bildirmedi. Listeyi yenileyebilir veya CLI sürümünü kontrol edebilirsin.") : "";
    explanation.hidden = !explanation.textContent;
    if (!effort.options.length) effort.add(new Option(tr("Seviye bilgisi yok"), ""));
    effortReady = true;
  }
  choices.onchange = () => { modelEdited = true; updateEffort(); };
  effort.onchange = () => { modelEdited = true; };
  approval.onchange = () => { approvalEdited = true; controls(); };
  modal(tr("Model seç"), [
    field("Model", choices), effortField, explanation,
    field(tr("Onay seviyesi"), approval), approvalHelp,
    loadState, refresh,
    ...(active(id) ? [el("p", "help", modelChangeBlock(id)
      || tr("Ajan giriş beklerken uygula. Terminalde yazılmış bir taslak varsa önce temizle."))] : []),
  ], async () => {
    if (session(id)?.provider !== s.provider || session(id)?.accountId !== s.accountId)
      throw Error(tr("Model listesi değişti; listeyi yeniden aç."));
    const approvalChanged = approval.value !== approvalInitial;
    const selectedEffort = !effort.disabled ? effort.value || null : null;
    if (loading || (!loaded && !approvalChanged)) throw Error(tr("Model listesi yükleniyor…"));
    saving = true;
    controls();
    try {
      if (loaded && (modelEdited || !approvalChanged)) {
        const blocked = modelChangeBlock(id);
        if (blocked) throw Error(blocked);
        const v = views.get(id);
        await api("models", "apply", { id, model: choices.value,
          effort: ["codex", "claude", "copilot"].includes(s.provider) ? selectedEffort : null,
          runId: v?.runId, seq: v?.seq });
        modelEdited = false;
        if (s.provider === "gemini" && active(id)) toast(tr("Gemini CLI model ve onay seçimlerini bir sonraki başlangıçta uygular."));
        if (s.provider === "claude" && active(id))
          toast(tr("Claude Code düşünme seviyesi terminalin bir sonraki başlangıcında uygulanır; açık terminal yeniden başlatılmaz."));
        if (s.provider === "copilot" && active(id))
          toast(tr("Copilot düşünme seviyesi terminalin bir sonraki başlangıcında uygulanır."));
      }
      if (approvalChanged) {
        const ticket = s.provider === "copilot" ? (await api("chat", "read", { id })).ticket : null;
        if (s.provider === "copilot" && !ticket)
          throw Error(tr("Copilot girişe döndüğünde onay seviyesi değiştirilebilir."));
        await api("chat", "approval", { id, mode: approval.value, ...ticket });
        approvalInitial = approval.value;
        if (active(id) && s.provider !== "copilot")
          toast(tr("Onay seviyesi terminalin bir sonraki başlangıcında uygulanır."));
      }
      await sync();
    } finally { saving = false; controls(); }
  }, tr("Uygula"));
  const save = $("#dialog-footer .primary");
  async function load(force = false) {
    if (loading) return;
    loading = true;
    loadState.textContent = tr("Model listesi yükleniyor…");
    loadState.hidden = false;
    controls();
    try {
      const result = await api("models", "list", { id, refresh: force });
      if (!ownDialog()) return;
      models = result;
      loaded = true;
      const chosen = choices.value || views.get(id)?.observedModel || s.model;
      choices.replaceChildren(...models.map(m => new Option(m.name || m.id, m.id)));
      choices.value = (models.find(m => m.id === chosen || m.name === chosen) || models.find(m => m.default) || models[0])?.id || "";
      loadState.hidden = true;
    } catch (err) {
      if (!ownDialog()) return;
      loaded = false;
      models = [];
      choices.replaceChildren(new Option(tr("Model listesi alınamadı"), ""));
      loadState.textContent = uiError(err);
    } finally {
      loading = false;
      if (ownDialog()) { updateEffort(); controls(); }
    }
  }
  choices.add(new Option(tr("Yükleniyor…"), ""));
  effort.add(new Option(tr("Yükleniyor…"), ""));
  effort.disabled = true;
  controls();
  if (s.provider === "copilot" && active(id)) api("chat", "read", { id }).then(state => {
    if (ownDialog() && !approvalEdited && state.liveApprovalMode) {
      approval.value = state.liveApprovalMode;
      approvalInitial = approval.value;
      controls();
    }
  }).catch(() => {});
  await load();
}

function applyCamera() {
  const world = $("#world");
  world.style.transform =
    `translate(${camera.x}px,${camera.y}px) scale(${camera.z})`;
  world.style.setProperty("--edge-node-scale", Math.max(1, 0.6 / camera.z));
  const scale = mode === "grid" ? camera.gridZoom || 1 : camera.z;
  world.style.setProperty("--selection-width", 2 / scale + "px");
  world.style.setProperty("--grid-zoom", camera.gridZoom || 1);
  linkTooltip.hidden = true;
  $("#zoom").textContent = Math.round(scale * 100) + "%";
  scheduleNotificationContext();
  scheduleTerminalRendering();
}
function saveCard(id, patch) {
  Object.assign(session(id), patch);
  drawEdges();
  return api("app", "session_patch", { id, ...patch }).catch(error);
}
function setMode(value) {
  mode = value;
  document.body.classList.toggle("grid", mode !== "map");
  document.body.classList.toggle("focus", mode === "focus");
  $("#fit").textContent = tr(mode === "grid" ? "Boyutu sıfırla" : "Tümünü göster");
  for (const n of ["map", "grid", "focus"])
    $("#view-" + n).classList.toggle("selected", n === mode);
  applyCamera();
  renderCards();
  drawEdges();
  fitTerminals();
  scheduleNotificationContext();
  remember();
}
function zoom(amount, x, y) {
  if (mode === "focus") setMode("map");
  const viewport = $("#viewport");
  const rect = viewport.getBoundingClientRect();
  x ??= rect.width / 2;
  y ??= rect.height / 2;
  if (mode === "grid") {
    // Keep the pointed-at row visible even if the new grid fits another column.
    const anchor = document.elementFromPoint(rect.left + x, rect.top + y)?.closest(".session-card")
      || sessionCards.get(focusId);
    const before = anchor?.getBoundingClientRect();
    const old = camera.gridZoom || 1;
    const scale = Math.max(0.5, Math.min(1.5, old * amount));
    if (old === scale) return;
    camera.gridZoom = scale;
    applyCamera();
    if (before?.height) {
      const after = anchor.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1, (rect.top + y - before.top) / before.height));
      viewport.scrollTop += after.top - before.top + fraction * (after.height - before.height);
    }
    remember();
    return;
  }
  const z = Math.max(0.2, Math.min(1.5, camera.z * amount)),
    ratio = z / camera.z;
  camera.x = x - (x - camera.x) * ratio;
  camera.y = y - (y - camera.y) * ratio;
  camera.z = z;
  applyCamera();
  remember();
}
function fitMap() {
  const cards = visibleSessions().map(terminalCardBox);
  if (!cards.length) return;
  const left = Math.min(...cards.map((c) => c.x)),
    top = Math.min(...cards.map((c) => c.y)),
    right = Math.max(
      ...cards.map((c) => c.x + c.width),
    ),
    bottom = Math.max(
      ...cards.map((c) => c.y + c.height),
    );
  const r = $("#viewport").getBoundingClientRect();
  camera.z = Math.max(
    0.2,
    Math.min(
      1,
      (r.width - 70) / (right - left),
      (r.height - 80) / (bottom - top),
    ),
  );
  camera.x = (r.width - (right - left) * camera.z) / 2 - left * camera.z;
  camera.y = (r.height - (bottom - top) * camera.z) / 2 - top * camera.z;
  applyCamera();
  remember();
}
function focusCard() {
  if(!session(focusId))return;
  setMode("focus");
  const v=views.get(focusId);
  if(!v)return;
  v.focusRequested=true;
  requestAnimationFrame(()=>{if(views.get(v.card.dataset.id)!==v)return;fitOne(v);revealTerminalFocus(v);});
}
function centerCard() {
  const c = views.get(focusId)?.card;
  if (!c) return;
  const r = $("#viewport").getBoundingClientRect();
  camera.z = Math.min(
    1,
    (r.width - 40) / c.offsetWidth,
    (r.height - 40) / c.offsetHeight,
  );
  camera.x =
    (r.width - c.offsetWidth * camera.z) / 2 -
    parseFloat(c.style.left) * camera.z;
  camera.y =
    (r.height - c.offsetHeight * camera.z) / 2 -
    parseFloat(c.style.top) * camera.z;
  applyCamera();
  remember();
}
function linkPermissionNames(link) {
  const names = [];
  if (link.read) names.push(tr("Konuşma"));
  if (link.files) names.push(tr("Dosya"));
  if (link.work) names.push(tr("İş"));
  return names.length ? names : [tr("İzin yok")];
}

const linkTooltip = el("div", "link-tooltip");
linkTooltip.hidden = true;
linkTooltip.setAttribute("aria-hidden", "true");
document.body.append(linkTooltip);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") linkTooltip.hidden = true;
});

function showLinkTooltip(node, direction, permissions, needsReapproval) {
  const rect = node.getBoundingClientRect();
  linkTooltip.replaceChildren(
    el("strong", "", direction),
    el("span", "", permissions.join(" · ")),
  );
  if (needsReapproval)
    linkTooltip.append(el("span", "link-reapproval", tr("Yeniden onay gerekli")));
  linkTooltip.hidden = false;
  const left = rect.left + (rect.width - linkTooltip.offsetWidth) / 2;
  const below = rect.bottom + 6;
  const top = below + linkTooltip.offsetHeight <= innerHeight - 8
    ? below : rect.top - linkTooltip.offsetHeight - 6;
  linkTooltip.style.left = Math.max(8, Math.min(left, innerWidth - linkTooltip.offsetWidth - 8)) + "px";
  linkTooltip.style.top = Math.max(8, top) + "px";
}

function edgeRoute(a, b, reciprocal) {
  const ax = a.offsetLeft, ay = a.offsetTop, bx = b.offsetLeft, by = b.offsetTop;
  const aw = a.offsetWidth, ah = a.offsetHeight, bw = b.offsetWidth, bh = b.offsetHeight;
  const dx = bx + bw / 2 - (ax + aw / 2), dy = by + bh / 2 - (ay + ah / 2);
  const horizontalGap = Math.max(bx - (ax + aw), ax - (bx + bw));
  const verticalGap = Math.max(by - (ay + ah), ay - (by + bh));
  const horizontal = horizontalGap >= 0 || (verticalGap < 0 && Math.abs(dx) >= Math.abs(dy));
  const direction = (horizontal ? dx : dy) >= 0 ? 1 : -1;
  // Keep reciprocal links and their nodes separately clickable.
  const lane = reciprocal ? direction * (horizontal ? 46 : 58) : 0;
  const x1 = horizontal ? ax + (direction > 0 ? aw : 0) : ax + aw / 2 + lane;
  const x2 = horizontal ? bx + (direction < 0 ? bw : 0) : bx + bw / 2 + lane;
  const spread = horizontal && horizontalGap < 100 ? 36 : 0;
  const y1 = horizontal ? ay + 132 + lane - spread : ay + (direction > 0 ? ah : 0);
  const y2 = horizontal ? by + 132 + lane + spread : by + (direction < 0 ? bh : 0);
  const bend = direction * Math.max(12, Math.abs(horizontal ? x2 - x1 : y2 - y1) / 2);
  const controlX = horizontal ? bend : 0, controlY = horizontal ? 0 : bend;
  return {
    d: `M${x1} ${y1}C${x1 + controlX} ${y1 + controlY},${x2 - controlX} ${y2 - controlY},${x2} ${y2}`,
    x: (x1 + x2) / 2,
    y: (y1 + y2) / 2,
  };
}

function drawEdges() {
  const group = $("#edge-lines");
  const labels = $("#edge-labels");
  const focusedNode = document.activeElement?.dataset.linkDirection;
  linkTooltip.hidden = true;
  group.replaceChildren();
  labels.replaceChildren();
  for (const card of sessionCards.values()) card.classList.remove("linked-focus");
  if (mode !== "map") return;
  const highlight = panel === "summary" && focusId;
  const directions = new Set(db.links.map(({ source, target }) => source + ":" + target));
  for (const link of db.links) {
    const a = sessionCards.get(link.source),
      b = sessionCards.get(link.target);
    if (!a || !b || a.hidden || b.hidden) continue;
    const route = edgeRoute(a, b, directions.has(link.target + ":" + link.source));
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", route.d);
    const focused =
      highlight && (link.source === focusId || link.target === focusId);
    const emphasis = focused ? " edge-focused" : highlight ? " edge-muted" : "";
    const reapproval = link.needsReapproval ? " edge-reapproval" : "";
    if (focused) (link.source === focusId ? b : a).classList.add("linked-focus");
    const direction = link.source + ":" + link.target;
    const edit = () => openLink(link.source, link.target);
    path.setAttribute("class", "edge" + emphasis + reapproval);
    path.setAttribute("marker-end", link.needsReapproval ? "url(#arrow-reapproval)" : "url(#arrow)");
    path.onclick = () => edit().catch(error);
    const permissions = linkPermissionNames(link);
    const description = session(link.source).name + " → " + session(link.target).name;
    const accessibleLabel = [description, ...permissions];
    if (link.needsReapproval) accessibleLabel.push(tr("Yeniden onay gerekli"));
    const node = button("", async () => {
      linkTooltip.hidden = true;
      await edit();
      $("#dialog").addEventListener("close", () => {
        [...labels.children].find((b) => b.dataset.linkDirection === direction)
          ?.focus({ preventScroll: true });
      }, { once: true });
    }, "link-node" + emphasis + reapproval);
    node.setAttribute("aria-label", accessibleLabel.join(" · "));
    node.dataset.linkId = link.id;
    node.dataset.linkDirection = direction;
    node.style.left = route.x + "px";
    node.style.top = route.y + "px";
    const icon = el("span", link.needsReapproval ? "link-warning-mark" : "", link.needsReapproval ? "!" : "⛓\uFE0E");
    icon.setAttribute("aria-hidden", "true");
    node.append(icon);
    const showPermissions = () => showLinkTooltip(node, description, permissions, link.needsReapproval);
    node.onpointerenter = showPermissions;
    node.onpointerleave = () => {
      if (!node.matches(":focus-visible")) linkTooltip.hidden = true;
    };
    node.onfocus = () => {
      if (node.matches(":focus-visible")) showPermissions();
    };
    node.onblur = () => {
      if (!node.matches(":hover")) linkTooltip.hidden = true;
    };
    group.append(path);
    labels.append(node);
    if (direction === focusedNode && !$("#dialog").open) node.focus({ preventScroll: true });
  }
}
// Delegate to the persistent surface: a preview can become a live terminal
// between clicks. In focus mode leave double-click selection to the terminal.
$("#cards").addEventListener("dblclick", (e) => {
  if (mode === "focus" || shownChatId || gesture || connecting || e.button !== 0 ||
      e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
      e.target.closest("button, a, input, textarea, select, [role=button], [contenteditable], .terminal-reader, .preview-output, .card-notice, .xterm-viewport")) return;
  const card = e.target.closest(".session-card");
  const id = card?.dataset.id;
  if (!id || sessionCards.get(id) !== card) return;
  e.preventDefault();
  e.stopPropagation();
  if (focusId !== id) selectSession(id);
  if (focusId !== id || shownChatId) return;
  views.get(id)?.term.clearSelection();
  focusCard();
}, true);
$("#viewport").addEventListener("pointerdown", (e) => {
  if (
    shownChatId || mode !== "map" ||
    e.button !== 0 ||
    e.target.closest(".session-card") ||
    e.target.closest(".edge, .link-node")
  )
    return;
  e.preventDefault();
  $("#viewport").setPointerCapture(e.pointerId);
  gesture = { kind: "pan", x: e.clientX, y: e.clientY, camera: { ...camera } };
});
$("#viewport").addEventListener("scroll", scheduleTerminalRendering, { passive: true });
function drawConnectionPreview() {
  document.getElementById("connection-preview")?.remove();
  if (!connecting) return;
  const origin = views.get(connecting.source)?.link.getBoundingClientRect(),
    r = $("#viewport").getBoundingClientRect();
  if (!origin) return;
  const x1 = (origin.x + origin.width / 2 - r.x - camera.x) / camera.z,
    y1 = (origin.y + origin.height / 2 - r.y - camera.y) / camera.z,
    x2 = (connecting.x - r.x - camera.x) / camera.z,
    y2 = (connecting.y - r.y - camera.y) / camera.z;
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.id = "connection-preview";
  p.setAttribute("class", "edge");
  p.setAttribute("stroke-dasharray", "6 5");
  p.style.pointerEvents = "none";
  p.setAttribute(
    "d",
    `M${x1} ${y1} C${x1 + 80} ${y1},${x2 - 80} ${y2},${x2} ${y2}`,
  );
  $("#edge-lines").append(p);
}
window.addEventListener("pointermove", (e) => {
  if (connecting) {
    connecting.x = e.clientX;
    connecting.y = e.clientY;
    drawConnectionPreview();
    return;
  }
  if (!gesture) return;
  if (gesture.kind === "pan") {
    camera.x = gesture.camera.x + e.clientX - gesture.x;
    camera.y = gesture.camera.y + e.clientY - gesture.y;
    applyCamera();
  } else {
    const c = views.get(gesture.id).card;
    c.style.left = gesture.left + (e.clientX - gesture.x) / camera.z + "px";
    c.style.top = gesture.top + (e.clientY - gesture.y) / camera.z + "px";
    drawEdges();
  }
});
window.addEventListener("pointerup", (e) => {
  if (connecting) {
    const source = connecting.source;
    connecting = null;
    drawConnectionPreview();
    const target = document.elementsFromPoint(e.clientX, e.clientY)
      .map((element) => element.closest(".session-card"))
      .find(Boolean)?.dataset.id;
    if (target && target !== source) openLink(source, target).catch(error);
    return;
  }
  if (gesture) {
    if (gesture.kind === "card") {
      const c = views.get(gesture.id).card;
      saveCard(gesture.id, {
        position: { x: parseFloat(c.style.left), y: parseFloat(c.style.top) },
      });
    }
    gesture = null;
    remember();
  }
});
$("#viewport").addEventListener(
  "wheel",
  (e) => {
    if (shownChatId || mode === "focus" || gesture || connecting || e.altKey || e.shiftKey || !e.deltaY) return;
    // Keep zoom continuous across live terminals. Intercept before xterm can
    // report the wheel to a CLI. Explicit history and preview panes scroll.
    if (!e.ctrlKey && !e.metaKey) {
      if (e.target.closest(".terminal-reader, .preview-output, .card-notice")) return;
      if (mode === "grid" && !e.target.closest(".session-card")) return;
    }
    e.preventDefault();
    e.stopPropagation();
    const r = $("#viewport").getBoundingClientRect();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1;
    const delta = Math.max(-180, Math.min(180, e.deltaY * unit));
    zoom(Math.exp(-delta * 0.002), e.clientX - r.left, e.clientY - r.top);
  },
  { capture: true, passive: false },
);
$("#zoom-out").onclick = () => zoom(1 / 1.15);
$("#zoom-in").onclick = () => zoom(1.15);
$("#fit").onclick = () => {
  if (mode === "grid") return zoom(1 / (camera.gridZoom || 1));
  if (mode === "focus") setMode("map");
  fitMap();
};
$("#focus-card").onclick = focusCard;
for (const m of ["map", "grid", "focus"])
  $("#view-" + m).onclick = () => m==="focus"?focusCard():setMode(m);
function remember() {
  if (projectId) {
    if (focusId) projectFocus[projectId] = focusId;
    projectFolders[projectId] = folderId;
    folderLayout[folderLayoutKey()] = { focusId, camera };
  }
  localStorage.setItem(
    "agentloom-layout",
    JSON.stringify({
      projectId,
      focusId,
      mode,
      camera,
      projectFocus,
      folderId,
      projectFolders,
      folderLayout,
      collapsedSessionFolders: [...collapsedSessionFolders],
      expandedSessionFolders: [...expandedSessionFolders],
      panel,
      sessionPanels: Object.fromEntries(Array.from(sessionPanels, ([id, choice]) => [id, choice.panel])),
      noLeft: document.body.classList.contains("no-left"),
      noRight: document.body.classList.contains("no-right"),
      showProviders: !$("#providers-section").hidden,
    }),
  );
}
function settingsLink(label, open) {
  return button(tr(label),()=>open(()=>{
    openSettings();
    [...$("#dialog-body").querySelectorAll("button")].find(button=>button.textContent===tr(label))?.focus();
  }));
}
function openSettings() {
  const language = select([
    { id: "tr", label: "Türkçe" },
    { id: "en", label: "English" },
  ], uiLanguage);
  language.id = "language-select";
  language.onchange = () => {
    localStorage.setItem("workflow-language", language.value);
    remember();
    location.reload();
  };
  modal(tr("Ayarlar"), [
    field(tr("Arayüz dili"), language),
    settingsLink("Görünüm", openAppearance),
    notificationSettings(),
    settingsLink("Oturum kullanımı",openSessionUsageSettings),
    settingsLink("Kota sorgulama",openUsageCommands),
    settingsLink("Bağlantılar",back=>openAtlassianConnections(null,back)),
    settingsLink("Veri yönetimi",openDataManagement),
    settingsLink("Hata günlükleri",openDiagnosticsSettings),
    settingsLink("Sağlayıcı kurulumu",back=>openProviderSetup(0,null,back)),
    settingsLink("Hakkında ve güncellemeler", openAbout),
  ]);
  $("#dialog-footer button").textContent = tr("Kapat");
}
$("#app-settings").onclick = openSettings;

function openAppearance(back = null) {
  const box = el("fieldset", "appearance-options");
  box.append(el("legend", "", tr("Tema")));
  const note = el("p", "help", tr("Görünüm anında uygulanır. Açık oturumlar aynı şekilde devam eder."));
  note.setAttribute("role", "status");
  const options = [
    ["dark", "Koyu", "Sakin ve odaklı", "M19 15.5A8 8 0 0 1 8.5 5 8 8 0 1 0 19 15.5Z"],
    ["light", "Açık tema", "Aydınlık ve yalın", "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0"],
    ["system", "Sistem", "Cihazının görünümünü izle", "M3 4h18v13H3ZM8 21h8m-4-4v4"],
  ];
  for (const [value, name, description, path] of options) {
    const label = el("label", "appearance-option");
    label.dataset.appearance = value;
    const radio = document.createElement("input");
    radio.type = "radio"; radio.name = "appearance"; radio.value = value;
    radio.checked = workflowTheme.getPreference() === value;
    const preview = el("span", "appearance-preview");
    preview.setAttribute("aria-hidden", "true");
    preview.append(el("span", "appearance-preview-rail"), el("span", "appearance-preview-content"));
    const title = el("span", "appearance-title");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true");
    const shape = document.createElementNS(svg.namespaceURI, "path");
    shape.setAttribute("d", path); svg.append(shape);
    title.append(svg, el("strong", "", tr(name)));
    label.append(radio, preview, title, el("span", "help", tr(description)));
    radio.onchange = () => {
      const saved = workflowTheme.setPreference(value);
      note.textContent = tr(saved ? "Görünüm anında uygulanır. Açık oturumlar aynı şekilde devam eder." : "Görünüm değişti ancak tercih kaydedilemedi. Uygulamayı yeniden açınca tekrar seçmen gerekebilir.");
    };
    box.append(label);
  }
  const links = check(tr("Sol menüde oturum bağlantılarını göster"), linkPreview.visible);
  links.input.id = "show-session-links";
  links.input.onchange = () => {
    if (!linkPreview.setVisible(links.input.checked))
      note.textContent = tr("Görünüm değişti ancak tercih kaydedilemedi. Uygulamayı yeniden açınca tekrar seçmen gerekebilir.");
    renderSessionList();
  };
  modal(tr("Görünüm"), [box, links.label, note],undefined,undefined,back);
  $("#dialog-footer button").textContent = tr("Kapat");
  const refresh = () => {
    for (const input of box.querySelectorAll("input")) input.checked = input.value === workflowTheme.getPreference();
  };
  window.addEventListener("workflow-theme-change", refresh);
  onDialogLeave(() => window.removeEventListener("workflow-theme-change", refresh));
}

async function openUsageCommands(back = null) {
  const box = el("div", "quota-command-settings"), fields = [];
  box.textContent=tr("Yükleniyor…");
  modal(tr("Kota sorgulama"),box,undefined,undefined,back);
  let settings;
  try {settings=await api("app", "usage_commands_read");}
  catch(e) {if(box.isConnected)box.textContent=uiError(e);return;}
  if(!box.isConnected || !$("#dialog").open)return;
  box.replaceChildren();
  box.append(el("p", "help", tr("Boş bırakılan sağlayıcılarda otomatik kota sorgusu kullanılır. Özel komut, seçili hesabın ortamıyla çalışır.")));
  for (const [provider, name] of [["codex", "Codex"], ["claude", "Claude Code"], ["copilot", "GitHub Copilot"]]) {
    const section = el("section", "quota-command-provider");
    const kind = select([{ id: "provider", label: tr("Sağlayıcı içi /komut") }, { id: "shell", label: tr("Sistem komutu") }], settings[provider]?.kind || "provider");
    kind.id = "quota-kind-" + provider;
    const command = document.createElement("textarea");
    command.id = "quota-command-" + provider;
    command.rows = 2; command.maxLength = 4096;
    command.value = settings[provider]?.command || "";
    command.spellcheck = false;
    command.placeholder = tr("Boş: otomatik sorgu");
    section.append(el("strong", "", name), field(tr("Komut türü"), kind), field(tr("Kota komutu"), command));
    if (provider === "claude") section.append(el("p", "help", tr("Claude Code için özel kota sorgusu pencere görünürken 5 dakikada bir çalışır. Sağlayıcı içi komutlarda Claude’un hazır olması için 45 saniye, yanıt için 25 saniye beklenir.")));
    fields.push({ provider, kind, command }); box.append(section);
  }
  const help = el("details", "quota-command-help");
  help.append(el("summary", "", tr("Desteklenen çıktı biçimleri")),
    el("p", "help", tr("Sağlayıcı içi komut / ile başlar. Açık oturumlarına yazılmaz; giriş veya izin soruları otomatik yanıtlanmaz. Sistem komutu Windows’ta PowerShell, macOS’ta sh ile çalışır.")),
    el("p", "help", tr("Sistem komutları ve Codex sorguları ayrı kota dizininde başlar. Betik dosyaları için tam yol kullan. Claude ve Copilot sorguları proje eklentilerine erişimi korur; kota konuşmaları oturum geçmişinden ayrı tutulur.")),
    el("p", "help", tr("Çıktı Spend ve Budget satırları veya JSON olmalı. Komut en fazla 25 saniye çalışır. Parola ve anahtarları komuta yazma; hesabının mevcut ortamını kullan.")),
    el("pre", "", 'Spend $25.00\nBudget $100.00\n\n{"spent":25,"budget":100}\n\n{"windows":[{"label":"Daily","remainingPercent":75}]}'));
  box.append(help);
  modal(tr("Kota sorgulama"), box, async () => {
    const commands = Object.fromEntries(fields.map(({ provider, kind, command }) => [provider, { kind: kind.value, command: command.value.trim() }]));
    await api("app", "usage_commands_save", { commands });
    usageConfigurationRevision++;
    for (const provider of providers) for (const account of provider.accounts) account.usage = undefined;
    restartUsagePolling(commands);
    await window.workflow.refresh();
    toast(tr("Kota komutları kaydedildi."));
    refreshProviderUsageAll().catch(error);
  },undefined,back);
}

async function openAbout(back = null) {
  const panel = el("div", "about-updates");
  panel.id = "about-updates";
  panel.textContent = tr("Yükleniyor…");
  modal(tr("Hakkında ve güncellemeler"), panel,undefined,undefined,back);
  $("#dialog-footer button").textContent = tr("Kapat");
  paintUpdate(await api("updates", "status"), panel);
}

const updateNotice = $("#update-notice");
let dismissedUpdateVersion;

async function restartForUpdate() {
  if (dialogCloseGuard && !dialogCloseGuard()) return;
  await api("updates", "install");
}

$("#update-now").onclick = busy($("#update-now"), restartForUpdate);
$("#dismiss-update").onclick = () => {
  dismissedUpdateVersion = updateNotice.dataset.version;
  updateNotice.hidden = true;
};

function paintUpdate(state, panel) {
  renderAbout(state, panel);
  const version = state.pendingVersion;
  if (!version || version === dismissedUpdateVersion) {
    updateNotice.hidden = true;
    return;
  }
  if (updateNotice.dataset.version !== version) {
    updateNotice.dataset.version = version;
    updateNotice.querySelector("[role=status]").textContent = tr("{version} güncellemesi hazır.", { version });
  }
  updateNotice.hidden = false;
}

function updateDiagnostic(state) {
  const kinds=['rate_limited','access_denied','not_published','untrusted','network','timeout','tls','server','storage','no_update'];
  const kind=kinds.includes(state.errorKind)?state.errorKind:'unknown';
  const version=typeof state.version==='string'&&/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(state.version)?state.version:'unknown';
  const operation=['check','download','install'].includes(state.operation)?state.operation:'unknown';
  const rows=[`Workflow: ${version}`,`Code: WF-UPDATE-${kind.toUpperCase()}`,`Operation: ${operation}`];
  if(['windows','macos'].includes(state.platform))rows.push('Platform: '+state.platform);
  if(['x86_64','aarch64'].includes(state.arch))rows.push('Architecture: '+state.arch);
  if(['proxy','request','response','body','verify'].includes(state.stage))rows.push('Stage: '+state.stage);
  if(['github.com','release-assets.githubusercontent.com','objects.githubusercontent.com','buildwithailab.github.io'].includes(state.host))rows.push('Server: '+state.host);
  if(Number.isInteger(state.httpStatus)&&state.httpStatus>=100&&state.httpStatus<=599)rows.push('HTTP: '+state.httpStatus);
  if(typeof state.nativeCode==='string'&&/^(?:-?\d{1,10}|0x[0-9a-f]{8})$/i.test(state.nativeCode))rows.push('System code: '+state.nativeCode);
  if(Number.isFinite(state.retryAt)&&!Number.isNaN(new Date(state.retryAt*1000).getTime()))rows.push('Retry after: '+new Date(state.retryAt*1000).toISOString());
  return rows.join('\n');
}
function renderAbout(state, panel = $("#about-updates")) {
  if (!panel?.isConnected || !$("#dialog").open || panel.getAttribute("aria-busy") === "true") return;
  const snapshot = JSON.stringify(state);
  if (panel.dataset.snapshot === snapshot) return;
  panel.dataset.snapshot = snapshot;
  const run = async (action, args) => {
    panel.setAttribute("aria-busy", "true");
    panel.querySelectorAll("button, input").forEach(control => { control.disabled = true; });
    status.textContent = tr("Güncelleme işlemi devam ediyor…");
    try {
      await api("updates", action, args);
    } catch (e) {
      error(e);
    } finally {
      panel.removeAttribute("aria-busy");
      delete panel.dataset.snapshot;
      paintUpdate(await api("updates", "status"), panel);
    }
  };
  const installed = el("strong", "", tr("Kurulu sürüm {version}", { version: state.version }));
  const auto = el("input");
  auto.type = "checkbox";
  auto.checked = state.automatic;
  auto.disabled = !state.supported;
  auto.onchange = () => run("automatic", { enabled: auto.checked }).catch(error);
  const toggle = el("label", "update-toggle");
  toggle.append(auto, document.createTextNode(tr("Otomatik güncelle")));
  const help = el("p", "help", tr(state.supported
    ? "Workflow açıkken her gün kontrol eder. İndirilen güncelleme uygulama kapatıldığında kurulur."
    : "Otomatik güncelleme Windows x64 ve Apple Silicon macOS release derlemelerinde kullanılabilir."));
  const status = el("p", "update-status");
  status.setAttribute("role", "status");
  const actions = el("div", "update-actions");
  actions.append(
    button(tr("Güncellemeleri kontrol et"), () => run("check")),
    button(tr("GitHub sürümleri"), () => api("updates", "open_releases"), "quiet"),
  );
  if (state.available?.downloadable && state.pendingVersion !== state.available.version) {
    actions.append(button(tr("Güncellemeyi indir"), () => run("download"), "primary"));
  }
  if (state.pendingVersion) {
    const install = button(tr("Güncelle ve yeniden başlat"), () => {}, "primary");
    install.onclick = busy(install, restartForUpdate);
    actions.append(install);
    status.textContent = tr("{version} güncellemesi hazır.", { version: state.pendingVersion });
  } else if (state.available) {
    status.textContent = tr("{version} güncellemesi var.", { version: state.available.version });
  } else if (state.checkedAt && !state.error) {
    status.textContent = tr("Daha yeni bir sürüm bulunamadı.");
  }
  panel.replaceChildren(installed, toggle, help, actions, status);
  if (state.pendingVersion) {
    panel.append(el("p", "help", tr("Yeniden başlatma açık oturumları durdurur.")));
  }
  if (state.error) panel.append(el("p", "dialog-error", tr(state.error)));
  if(state.error){
    const diagnostic=updateDiagnostic(state),details=el('details','update-error-details');details.open=true;
    details.append(el('summary','',tr('Hata detayı')),el('pre','',diagnostic),button(tr('Detayları kopyala'),async()=>{
      await api('clipboard','write',{text:diagnostic});toast(tr('Kopyalandı'));
    },'quiet'));
    panel.append(details);
  }
  if (state.error && Number.isFinite(state.httpStatus)) {
    panel.append(el("p", "help", tr("Sunucu yanıtı: HTTP {status}", { status: state.httpStatus })));
  }
  if (state.error && Number.isFinite(state.retryAt) && !Number.isNaN(new Date(state.retryAt * 1000).getTime())) {
    panel.append(el("p", "help", tr("Yeniden deneme zamanı: {time}", {
      time: new Date(state.retryAt * 1000).toLocaleString(uiLanguage),
    })));
  }

  if (state.checkedAt) {
    const time = new Date(state.checkedAt * 1000).toLocaleString(uiLanguage);
    panel.append(el("p", "help", tr("Son kontrol {time}", { time })));
  }
  const addNotes = (label, notes) => {
    if (!notes?.trim()) return;
    const section = el("section", "update-notes");
    section.append(el("strong", "", label), el("p", "", notes));
    panel.append(section);
  };
  addNotes(tr("Bu sürümdeki yenilikler"), state.installedNotes);
  if (state.available) {
    addNotes(tr("{version} sürümündeki yenilikler", { version: state.available.version }), state.available.notes);
  }
}
function panelToggle(side) {
  document.body.classList.toggle("no-" + side);
  if (side === "right") refreshPanel().catch(error);
  remember();
  requestAnimationFrame(() => {
    fitTerminals();
    scheduleViewport();
  });
}
$("#toggle-left").onclick = () => panelToggle("left");
$("#toggle-right").onclick = () => panelToggle("right");
$("#panel-close").onclick = () => {
  document.body.classList.add("no-right");
  remember();
  refreshPanel().catch(error);
  fitTerminals();
};
$("#panel-expand").onclick = () => {
  setPanelWidth("right", $("#layout").clientWidth * 0.65);
  savePanelWidths();
  fitTerminals();
  scheduleViewport();
};
const sidePanels = {
  left: { selector: ".sidebar", variable: "--sidebar" },
  right: { selector: ".inspector", variable: "--inspector" },
};
function setPanelWidth(side, width) {
  const layout = $("#layout"),
    style = getComputedStyle(layout),
    panel = sidePanels[side],
    other = sidePanels[side === "left" ? "right" : "left"],
    otherWidth = $(other.selector).getBoundingClientRect().width,
    fixedWidth = $(".project-rail").offsetWidth + $("#left-resizer").offsetWidth + $("#right-resizer").offsetWidth,
    minimum = parseFloat(style.getPropertyValue(panel.variable + "-min")),
    center = parseFloat(style.getPropertyValue("--main-min"));
  const root = document.documentElement.style;
  if (otherWidth) root.setProperty(other.variable, otherWidth + "px");
  root.setProperty(
    panel.variable,
    Math.max(
      minimum,
      Math.min(width, layout.clientWidth - center - otherWidth - fixedWidth),
    ) + "px",
  );
}
function savePanelWidths() {
  const style = getComputedStyle(document.documentElement);
  localStorage.setItem(
    "agentloom-widths",
    JSON.stringify({
      left: style.getPropertyValue("--sidebar"),
      right: style.getPropertyValue("--inspector"),
    }),
  );
}
function resizer(handle, move, done) {
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    hideBrowser();
    handle.setPointerCapture(e.pointerId);
    const start = { x: e.clientX, y: e.clientY };
    const fn = (event) => move(event, start);
    handle.addEventListener("pointermove", fn);
    const finish = () => {
      handle.removeEventListener("pointermove", fn);
      handle.removeEventListener("lostpointercapture", finish);
      done?.();
      fitTerminals();
      scheduleViewport();
    };
    handle.addEventListener("lostpointercapture", finish);
  });
}
for (const [side, panel] of Object.entries(sidePanels)) {
  const handle = $("#" + side + "-resizer");
  let initialWidth = 0;
  handle.addEventListener("pointerdown", () => {
    initialWidth = $(panel.selector).getBoundingClientRect().width;
  });
  resizer(
    handle,
    (event, start) => {
      const delta = event.clientX - start.x;
      setPanelWidth(side, initialWidth + (side === "left" ? delta : -delta));
    },
    savePanelWidths,
  );
}
for (const n of $$("[data-resize]")) {
  let height = 0;
  n.addEventListener(
    "pointerdown",
    () => (height = $("#" + n.dataset.resize).offsetHeight),
  );
  resizer(
    n,
    (e, start) => {
      const target = $("#" + n.dataset.resize);
      const maximum=target.id==="browser-upper"
        ? Math.max(55,$("#panel-browser").clientHeight-n.offsetHeight-80)
        : window.innerHeight*0.75;
      target.style.height =
        Math.max(
          55,
          Math.min(maximum, height + e.clientY - start.y),
        ) + "px";
    },
    () => {
      const sections = {};
      $$("[data-resize]").forEach(
        (s) =>
          (sections[s.dataset.resize] = $("#" + s.dataset.resize).style.height),
      );
      localStorage.setItem("agentloom-sections", JSON.stringify(sections));
    },
  );
}

async function newProject() {
  const box = el("div"),
    nav = el("div", "row"),
    folder = button(
      tr("Klasörden ekle"),
      async () => {
        const directory = await chooseFolder();
        if (directory) {
          const p = await api("app", "add_project", { directory });
          closeModal();
          await sync();
          selectProject(p.id);
        }
      },
      "selected",
    ),
    clone = button(tr("Git’ten klonla"), () => {
      fields.hidden = false;
      clone.classList.add("selected");
      folder.classList.remove("selected");
    });
  nav.append(folder, clone);
  const fields = el("div");
  fields.hidden = true;
  fields.style.cssText =
    "display:flex;flex-direction:column;gap:12px;margin-top:15px";
  const address = input("", "https://github.com/…/repo.git"),
    parent = input(),
    name = input("", tr("Yeni klasör adı")),
    pick = button(tr("Konum seç"), async () => {
      parent.value = (await chooseFolder()) || parent.value;
    }),
    row = el("div", "row");
  parent.classList.add("grow");
  row.append(parent, pick);
  fields.append(
    field(tr("Git depo adresi"), address),
    field(tr("Kaydedilecek ana klasör"), row),
    field(tr("Yeni klasör adı"), name),
    el(
      "p",
      "help",
      tr("Bilgisayarındaki Git hesabı / SSH bağlantısı kullanılır. Adrese parola veya erişim anahtarı ekleme."),
    ),
  );
  box.append(nav, fields);
  modal(
    tr("Proje ekle"),
    box,
    async () => {
      if (fields.hidden) {
        const directory = await chooseFolder();
        if (directory) {
          const p = await api("app", "add_project", { directory });
          await sync();
          selectProject(p.id);
        }
      } else {
        const p = await api("app", "clone", {
          url: address.value,
          parent: parent.value,
          name: name.value,
        });
        await sync();
        selectProject(p.id);
      }
    },
    tr("Ekle"),
  );
  address.oninput = () => {
    if (!name.value)
      name.value = address.value
        .split("/")
        .pop()
        .replace(/\.git$/, "");
  };
}
function openProviderAccounts(provider) {
  const list = el("div", "provider-account-manager");
  const name = input("", tr("Örn. İş"));
  const connect = (accountId) => openProviderLogin(provider, accountId);
  const rows = el("div");
  list.append(rows);
  const changeMembership = async (accountId, removed) => {
    await api("app", removed ? "provider_account_remove" : "provider_account_restore", { provider, accountId });
    await scanProviders();
    await sync();
    if (list.isConnected && $("#dialog").open) paintRows();
    toast(tr(removed ? "Hesap Workflow’dan kaldırıldı. Geçmiş ve yerel dosyalar korundu." : "Hesap yeniden eklendi."));
  };
  const paintRows = () => {
    rows.replaceChildren();
    for (const account of providerInfo(provider).accounts) {
      const row = el("div", "row account-manager-row");
      row.dataset.accountId = account.id;
      const label = el("div", "grow");
      const running = db.sessions.some((session) => session.provider === provider &&
        session.accountId === account.id && active(session.id));
      label.append(
        el("strong", "", accountLabel(account)),
        el("small", "", account.id === defaultAccount
          ? tr("Bilgisayardaki mevcut sağlayıcı girişi")
          : running ? tr("Kaldırmak için bu hesaba bağlı çalışan oturumları durdur.")
          : account.verified ? tr("Hesap bağlandı") : tr("Giriş bekleniyor")),
      );
      row.append(label, button(
        account.verified ? tr("Girişi aç") : tr("Hesabı bağla"),
        () => connect(account.id),
      ));
      if (account.id !== defaultAccount) {
        const remove = button(tr("Kaldır"), () => {}, "quiet", tr("Hesabı Workflow’dan kaldır"));
        remove.disabled = running;
        remove.onclick = busy(remove, () => changeMembership(account.id, true));
        row.append(remove);
      }
      rows.append(row);
    }
    const removed = providerInfo(provider).removedAccounts || [];
    if (removed.length) {
      const details = el("details", "removed-provider-accounts");
      details.append(el("summary", "", tr("Kaldırılan hesaplar") + " · " + removed.length));
      for (const account of removed) {
        const row = el("div", "row account-manager-row");
        row.dataset.removedAccountId = account.id;
        const restore = button(tr("Geri ekle"), () => {});
        restore.onclick = busy(restore, () => changeMembership(account.id, false));
        row.append(el("strong", "grow", accountLabel(account)), restore);
        details.append(row);
      }
      rows.append(details);
    }
  };
  paintRows();
  const add = button(tr("Hesap ekle"), () => {}, "primary");
  add.onclick = busy(add, async () => {
    const err = list.querySelector(".dialog-error");
    err?.remove();
    try {
      const account = await api("app", "provider_account_add", { provider, name: name.value });
      providerInfo(provider).accounts.push(account);
      renderProviderCards();
      renderCards();
      if (list.isConnected && $("#dialog").open) await connect(account.id);
    } catch (e) {
      list.append(el("p", "dialog-error", uiError(e)));
    }
  });
  list.append(field(tr("Yeni hesap adı"), name), add,
    el("p", "help", tr("Kaldırılan hesapların oturum geçmişi ve yerel dosyaları korunur. Eski oturumlar başka bir hesaba geçirilmez.")));
  modal(names[provider] + tr(" · Hesaplar"), list);
}
async function openProviderLogin(provider, accountId = defaultAccount) {
  const dialog = $("#dialog");
  const notice = el(
    "p",
    "form-note",
    provider === "gemini" ? tr("Workflow ayrı bir Gemini profili kullanır. Hesap için /auth, kullanım için /stats yaz.")
      : accountId === defaultAccount
      ? tr("Bu giriş Workflow’daki tüm projelerde kullanılabilir.")
      : tr("Sağlayıcının giriş ekranında bu profile bağlamak istediğin hesabı seç."),
  );
  const host = el("div", "terminal-host login-terminal");
  const status = el("p", "form-note", tr("Giriş ekranı açılıyor…"));
  status.setAttribute("role", "status");
  modal(names[provider] + tr(" · Hesap girişi"), [notice, host, status]);
  const close = $("#dialog-footer button");
  close.textContent = tr("Kapat");
  let runId, timer;
  let closed = false;
  let ended = false;
  let since = 0;
  let normalizedScreen = false;
  const term = createWorkflowTerminal({
    cols: 120,
    rows: 36,
    cursorBlink: true,
    scrollback: 2000,
    theme: workflowTheme.terminalTheme(),
    minimumContrastRatio: document.documentElement.dataset.theme === "light" ? 4.5 : 1,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  const releaseTheme = workflowTheme.bindTerminal(term);
  terminalClipboard(term, host, () => !closed && !ended ? runId : null, (data) => {
    if (!/^\x1b\[[?0-9;]*[Rc]$/.test(data)) return call("write", { data });
  });
  const call = (action, args) =>
    api("provider_login", action, { runId, ...args });
  dialog.addEventListener(
    "close",
    () => {
      closed = true;
      clearTimeout(timer);
      releaseTheme();
      term.dispose();
      if (runId) call("close").catch(error);
    },
    { once: true },
  );
  const poll = async () => {
    try {
      const result = await call("poll", { since });
      if (closed) return;
      since = result.seq;
      if (result.reset) {
        if (!normalizedScreen) term.reset();
        normalizedScreen = true;
      }
      const data=result.data?decode(result.data):new Uint8Array();
      await applyTerminalFrame(term, result, data, async bytes => {
        for (let offset=0; offset<bytes.length && !closed; offset+=16*1024)
          await new Promise(resolve => term.write(bytes.subarray(offset,offset+16*1024),resolve));
      }, () => !closed);
      if (closed) return;
      if (result.exited) {
        ended = true;
        status.textContent = tr("Hesap durumu kontrol ediliyor…");
        if (accountId !== defaultAccount) {
          await api("app", "provider_account_verify", { provider, accountId });
          const account = providerAccount(provider, accountId);
          if (account) account.verified = true;
        }
        await usageInFlight.get(usageKey(provider, accountId))?.catch(() => {});
        await refreshProviderUsage(provider, accountId);
        if (closed) return;
        status.textContent =
          accountId !== defaultAccount ||
          providerAccount(provider, accountId)?.usage?.connection === "connected"
            ? tr("Hesap bağlı.")
            : tr("Hesap bağlantısı doğrulanamadı. Giriş ekranındaki sonucu kontrol et.");
        return;
      }
      timer = setTimeout(poll, 200);
    } catch (e) {
      if (!closed) status.textContent = uiError(e);
    }
  };
  try {
    ({ runId } = await api("provider_login", "start", { provider, accountId }));
    if (closed || !dialog.open) {
      await call("close");
      return;
    }
    const size = fit.proposeDimensions();
    if (size) await call("resize", { cols: Math.max(20, Math.min(500, Math.floor(size.cols))),
      rows: Math.max(5, Math.min(300, Math.floor(size.rows))) });
    if (closed) return;
    status.textContent = tr("Sağlayıcının giriş adımlarını takip et.");
    term.focus();
    poll();
  } catch (e) {
    if (!closed) status.textContent = uiError(e);
  }
}
// Only an explicit choice on creation can send a permission command. Never
// replay it when attaching, switching views or resuming the session.
async function applyInitialCopilotApproval(id, runId, mode) {
  const current = () => runId && db.active.some(item => item.id === id && item.runId === runId);
  const deadline = performance.now() + 15000;
  const busyInput = () => views.get(id)?.hasPendingInput() || chatView(id).sending;
  try {
    while (current() && performance.now() < deadline && !busyInput()) {
      const state = await api("chat", "interaction", { id });
      if (!current() || state.terminalRunId !== runId || state.mismatch || state.terminalPrompt || busyInput()) break;
      if (state.ticket) {
        if (state.ticket.runId !== runId || state.ticket.inputRevision !== 0) break;
        await api("chat", "approval", { id, mode, ...state.ticket });
        await sync();
        return;
      }
      if (state.blocked !== "composer") break;
      await new Promise(resolve => setTimeout(resolve, 180));
    }
  } catch {
    // A late or failed confirmation is not permission to retry the command.
  }
  if (current()) toast(tr("Copilot onay seviyesi doğrulanamadı. Oturumun model ayarlarından kontrol et."), true);
}

async function newSession(provider = "codex") {
  if (!db.projects.some((p) => !p.removed)) {
    await newProject();
    return;
  }
  const projects = select(
      db.projects
        .filter((p) => !p.removed)
        .map((p) => ({ id: p.id, label: p.name })),
      projectId,
    ),
    folders = select([], ""),
    providerChoice = el("div", "provider-choices"),
    accountChoice = select([]),
    name = input("", tr("Örn. API geliştirme")),
    workspaceMode = select(
      [
        { id: "isolated", label: tr("Ayrı çalışma alanı") },
        { id: "direct", label: tr("Mevcut klasör ve dal") },
      ],
      "isolated",
    ),
    branchChoice = select([{ id:"", label:tr("Otomatik dal oluştur") }], ""),
    workspaceNote = el("p", "form-note"),
    tools = check(tr("Oturum ve tarayıcı bağlantı araçları"), true),
    addonChoices = [];
  let selected = provider;
  const accountModel = el("div", "session-account-model");
  const modelControls = el("div", "session-model-controls");
  const modelChoice = select([]);
  modelChoice.id = "new-session-model";
  const modelRefresh = button("↻", () => loadModels(true), "icon quiet");
  modelRefresh.title = tr("Model listesini yenile");
  modelRefresh.setAttribute("aria-label", modelRefresh.title);
  const modelNote = el("small", "help");
  modelNote.setAttribute("role", "status");
  modelNote.hidden = true;
  modelControls.append(modelChoice, modelRefresh);
  accountModel.append(field(tr("Hesap"), accountChoice), field(tr("Model"), modelControls));

  const launchLevels = el("div", "session-account-model");
  const effortChoice = select([]), approvalChoice = select([]);
  effortChoice.id = "new-session-effort";
  approvalChoice.id = "new-session-approval";
  launchLevels.append(field(tr("Düşünme seviyesi"), effortChoice), field(tr("Onay seviyesi"), approvalChoice));
  const approvalNote = el("small", "help", tr("Copilot, onay seçimini boş giriş satırı hazır olduğunda uygular."));
  approvalNote.hidden = true;
  approvalChoice.onchange = () => {
    approvalNote.hidden = selected !== "copilot" || approvalChoice.value === "default";
  };
  let modelRevision = 0, modelTimer, launchModels = [];
  function paintEffort(preserve = false) {
    const previous = preserve && effortChoice.value;
    const model = launchModels.find(m => m.id === modelChoice.value);
    const levels = (model?.efforts || []).map(({ reasoningEffort }) =>
      new Option(tr(reasoningLabels[reasoningEffort] || reasoningEffort), reasoningEffort));
    const placeholder = levels.length ? "Sağlayıcı varsayılanı"
      : selected === "gemini" || modelChoice.value ? "Seviye bilgisi yok" : "Önce model seç";
    effortChoice.replaceChildren(new Option(tr(placeholder), ""), ...levels);
    effortChoice.disabled = !levels.length;
    if (previous && levels.some(level => level.value === previous)) effortChoice.value = previous;
  }
  function loadModels(refresh = false) {
    clearTimeout(modelTimer);
    const revision = ++modelRevision;
    const previous = refresh && modelChoice.value ? modelChoice.selectedOptions[0] : null;
    const fallback = new Option(tr("Sağlayıcı varsayılanı"), "");
    const scope = { projectId: projects.value, provider: selected, accountId: accountChoice.value };
    if (!previous) {
      modelChoice.replaceChildren(fallback);
      launchModels = [];
      paintEffort();
    }
    effortChoice.disabled = true;
    if (!refresh) {
      approvalChoice.replaceChildren(...approvalModes(selected).map(mode => new Option(tr(approvalLabels[mode]), mode)));
      approvalChoice.value = "default";
      approvalNote.hidden = true;
    }
    modelNote.hidden = true;
    modelChoice.disabled = modelRefresh.disabled = true;
    modelChoice.setAttribute("aria-busy", "true");
    setButtonLoading(modelRefresh, true);
    // Do not start a CLI lookup for every intermediate provider during quick switches.
    modelTimer = setTimeout(async () => {
      const current = () => revision === modelRevision && modelChoice.isConnected && $("#dialog").open;
      if (!current()) return;
      let models = [];
      try {
        models = await api("models", "for_project", { ...scope, refresh });
      } catch {
        // A missing CLI or unavailable account must not block the default launch path.
      }
      if (!current()) return;
      const options = models.map(m => new Option(m.name || m.id, m.id));
      const stale = previous && !models.some(m => m.id === previous.value);
      if (stale) {
        previous.disabled = true;
        options.push(previous);
      }
      modelChoice.replaceChildren(fallback, ...options);
      modelChoice.value = previous?.value || "";
      launchModels = models;
      paintEffort(!!previous);
      modelChoice.disabled = modelRefresh.disabled = false;
      modelChoice.setAttribute("aria-busy", "false");
      setButtonLoading(modelRefresh, false);
      modelNote.hidden = !!models.length && !stale;
      modelNote.textContent = tr(stale
        ? "Seçilen model doğrulanamadı. Listeyi yenile veya başka bir seçim yap."
        : "Model listesi alınamadı. Varsayılanla devam edebilir veya listeyi yenileyebilirsin.");
    }, refresh ? 0 : 150);
  }
  modelChoice.onchange = () => { modelNote.hidden = true; paintEffort(); };
  accountChoice.onchange = () => loadModels();
  function paint() {
    const saved = accountChoice.value;
    accountChoice.replaceChildren();
    const accounts = providerInfo(selected)?.accounts || [
      { id: defaultAccount, name: tr("Varsayılan hesap"), verified: true },
    ];
    for (const account of accounts) {
      const option = new Option(
        accountLabel(account) + (account.verified ? "" : tr(" · Giriş bekleniyor")),
        account.id,
      );
      option.disabled = !account.verified;
      accountChoice.add(option);
    }
    if (accounts.some((a) => a.id === saved && a.verified)) accountChoice.value = saved;
    providerChoice.replaceChildren(
      ...Object.keys(names).map((id) => {
        const b = button(
          "",
          () => {
            if (selected === id) return;
            selected = id;
            paint();
            loadModels();
          },
          id === selected ? "selected" : "",
        );
        b.append(
          el("span", "provider-icon " + id, icons[id]),
          el("span", "", names[id]),
        );
        return b;
      }),
    );
  }
  paint();
  const catalog = await api("addons", "list");
  const addonsBox = el("div");
  addonsBox.append(el("small", "", tr("Eklentiler · İsteğe bağlı")));
  for (const a of catalog) {
    const c = check(a.name);
    c.input.disabled = !a.installed;
    c.label.title = a.installed
      ? tMessage(a.description)
      : tr("Önce Eklentiler bölümünden kur");
    addonChoices.push([a.id, c.input]);
    addonsBox.append(c.label);
  }
  let workspaceRevision = 0, branchRows = [];
  branchChoice.id = "workspace-branch";
  const branchControls = el("div", "workspace-branch-controls");
  const branchRefresh = button("↻", () => paintWorkspace(), "icon quiet");
  branchRefresh.title = tr("Dal listesini yenile");
  branchRefresh.setAttribute("aria-label", tr("Dal listesini yenile"));
  branchControls.append(branchChoice, branchRefresh);
  const branchField = field(tr("Git dalı · İsteğe bağlı"), branchControls);
  const branchSearchBox = el("div", "list-search");
  const branchSearch = input("", tr("Dal ara"));
  branchSearch.id = "workspace-branch-search";
  branchSearch.type = "search";
  branchSearch.spellcheck = false;
  branchSearch.autocomplete = "off";
  branchSearch.setAttribute("aria-label", branchSearch.placeholder);
  branchSearch.setAttribute("aria-controls", branchChoice.id);
  branchSearchBox.append(branchSearch);
  branchControls.before(branchSearchBox);
  const branchEmpty = el("small", "help", tr("Eşleşen dal yok."));
  branchEmpty.setAttribute("role", "status");
  branchEmpty.hidden = true;
  branchField.append(branchEmpty);
  branchField.hidden = true;
  const branchNote = el("p", "form-note");
  branchNote.hidden = true;
  function paintBranchNote() {
    branchNote.textContent = tr(branchChoice.value
      ? "Seçtiğin dalın kendi dosyaları açılır. Proje klasöründeki kaydedilmemiş değişiklikler bu dala kopyalanmaz."
      : "Boş bırakırsan mevcut çalışma durumundan otomatik bir dal oluşturulur. Uzak dallar son yerel kayda göredir; otomatik fetch veya push yapılmaz.");
  }
  function filterBranches() {
    const previous = branchChoice.value;
    const query = searchKey(branchSearch.value);
    const options = [new Option(tr("Otomatik dal oluştur"), "")];
    let hits = 0, retained = false;
    for (const row of branchRows) {
      const match = !query || row.search.includes(query);
      if (match) hits++;
      if (row.ref === previous) retained = true;
      else if (!match) continue;
      const option = new Option(row.label, row.ref);
      option.disabled = row.localExists || row.inUse;
      options.push(option);
    }
    // A filter or refresh must never silently switch an explicit choice to automatic.
    if (previous && !retained) {
      const stale = branchChoice.selectedOptions[0];
      if (!stale.dataset.stale) stale.textContent += " · " + tr("Artık kullanılamıyor");
      stale.dataset.stale = "true";
      stale.disabled = true;
      options.push(stale);
    }
    branchChoice.replaceChildren(...options);
    branchChoice.value = previous;
    branchEmpty.hidden = !query || hits > 0;
  }
  bindListSearch(branchSearch, filterBranches);
  branchChoice.onchange = () => {
    if (branchSearch.value) filterBranches();
    paintBranchNote();
  };
  async function paintWorkspace(reset = false) {
    const revision = ++workspaceRevision;
    const direct = workspaceMode.value === "direct";
    if (reset) {
      branchRows = [];
      branchSearch.value = "";
      branchChoice.value = "";
      filterBranches();
    }
    addonsBox.hidden = direct;
    branchField.hidden = branchNote.hidden = direct;
    branchSearch.disabled = branchChoice.disabled = branchRefresh.disabled = true;
    setButtonLoading(branchRefresh, !direct);
    workspaceNote.textContent = direct
      ? tr("Dosyalar doğrudan proje klasöründe değişir. Oturuma özel eklentiler için ayrı çalışma alanını seç.")
      : tr("Git deposunda ayrı bir worktree ve dal, Git yoksa ayrı bir klasör kopyası açılır.");
    workspaceNote.textContent += " " + tr(db.preferences?.rollbackBackup === true
      ? "Geri alma yedeği açık." : "Geri alma yedeği kapalı.");
    try {
      if (direct) {
        const state = await api("git", "current_branch", { projectId:projects.value });
        if (revision === workspaceRevision && state.branch)
          workspaceNote.textContent = tr("Seçili dal ") + state.branch + " · " + workspaceNote.textContent;
        return;
      }
      const catalog = await api("git", "workspace_branches", { projectId:projects.value });
      if (revision !== workspaceRevision || !branchChoice.isConnected) return;
      branchField.hidden = branchNote.hidden = !catalog.available;
      branchRows = (catalog.branches || []).map(row => ({
        ...row,
        search: searchKey(row.name + " " + row.ref),
        label: row.name + (row.remote ? " · " + tr("Uzak dal") : "")
          + (row.localExists ? " · " + tr("Yerel dalı seç") : row.inUse ? " · " + tr("Kullanımda") : ""),
      }));
      filterBranches();
      branchSearch.disabled = branchChoice.disabled = !catalog.available;
      branchRefresh.disabled = false;
      paintBranchNote();
    } catch (e) {
      if (revision !== workspaceRevision) return;
      branchField.hidden = branchNote.hidden = direct;
      if (direct) return;
      branchRows = [];
      filterBranches();
      branchRefresh.disabled = false;
      branchNote.textContent = tr("Dal listesi alınamadı. Otomatik dalı kullanabilir veya listeyi yenileyebilirsin.");
      branchChoice.disabled = !!branchChoice.value;
    } finally {
      if (revision === workspaceRevision) setButtonLoading(branchRefresh, false);
    }
  }
  function paintFolders() {
    const options = folderOptions(projects.value);
    folders.replaceChildren(...options.map((option) => new Option(option.label, option.id)));
    folders.value = (projects.value === projectId ? folderId : knownFolder(projects.value, projectFolders[projects.value])) || "";
    folderField.hidden = options.length === 1;
  }
  const folderField = field(tr("Oturum klasörü"), folders);
  projects.onchange = () => {
    paintFolders();
    paintWorkspace(true);
    loadModels();
  };
  workspaceMode.onchange = () => paintWorkspace(true);
  paintFolders();
  paintWorkspace();
  modal(
    tr("Yeni oturum"),
    [
      field(tr("Proje"), projects),
      folderField,
      providerChoice,
      accountModel,
      modelNote,
      launchLevels,
      approvalNote,
      field(tr("Oturum adı"), name),
      field(tr("Çalışma alanı"), workspaceMode),
      branchField,
      branchNote,
      workspaceNote,
      tools.label,
      addonsBox,
    ],
    async () => {
      if (modelChoice.value && (modelChoice.disabled || modelChoice.selectedOptions[0]?.disabled))
        throw Error(tr("Seçilen model doğrulanamadı. Listeyi yenile veya başka bir seçim yap."));
      const selectedBranch = workspaceMode.value === "isolated" ? branchChoice.value : "";
      const branch = branchRows.find(row=>row.ref===selectedBranch);
      if (selectedBranch && (!branch || branch.inUse || branch.localExists || branchChoice.disabled))
        throw Error(tr("Dal listesi değişti; listeyi yenileyip yeniden seç."));
      const approvalMode = approvalChoice.value;
      const s = await api("app", "create_session", {
        projectId: projects.value,
        folderId: folders.value || null,
        provider: selected,
        accountId: accountChoice.value,
        model: modelChoice.value || null,
        effort: effortChoice.disabled ? null : effortChoice.value || null,
        approvalMode,
        name: name.value || names[selected] + tr(" · Oturum"),
        workspaceMode: workspaceMode.value,
        workspaceBranch: selectedBranch || null,
        workspaceBranchHead: branch?.head || null,
        tools: tools.input.checked,
        addons:
          workspaceMode.value === "direct"
            ? []
            : addonChoices.filter(([, n]) => n.checked).map(([id]) => id),
      });
      await sync();
      selectSession(s.id, mode === "grid");
      const launched = await toggleTerminal(s.id);
      if (s.provider === "copilot" && launched?.runId && approvalMode !== "default")
        void applyInitialCopilotApproval(s.id, launched.runId, approvalMode);
      if (mode === "map" && focusId === s.id) fitMap();
    },
    tr("Oturumu aç"),
  );
  loadModels();
}
async function addonLibrary() {
  const catalog = await api("addons", "list");
  const box = el("div");
  for (const a of catalog) {
    const row = el("div", "provider-card");
    row.style.marginBottom = "12px";
    row.append(el("h3", "", a.name), el("p", "help", tMessage(a.description)));
    row.append(el("p", "help", a.previousVersion && !a.installed
      ? tr("Kurulu {previous} → doğrulanmış {version}", { previous: a.previousVersion.slice(0, 12), version: a.version })
      : tr("Sürüm {version}", { version: a.version })));
    row.append(
      button(
        a.installed ? tr("Kurulu · Yeniden kur") : a.previousVersion ? tr("Yükselt") : tr("Kur"),
        () => reviewAddonInstall(a),
        "primary",
      ),
    );
    box.append(row);
  }
  box.append(
    el(
      "p",
      "help",
      tr("Eklentileri oturum oluştururken veya oturumun ⋯ menüsünden etkinleştir."),
    ),
  );
  modal(tr("Eklenti kütüphanesi"), box);
}
function reviewAddonInstall(addon) {
  const box = el("div");
  box.append(el("p", "help", tr("Sürüm {version}", { version: addon.version })));
  const source = button(tr("Sürüm kaynağını aç"), () => api("app", "external", { url: addon.source }), "quiet");
  box.append(source, el("h3", "", tr("Oturuma eklenen dosyalar")));
  const list = el("ul");
  for (const file of addon.files) list.append(el("li", "", file));
  box.append(list);
  if (addon.command) {
    box.append(el("p", "help", tr(/Mac/.test(navigator.platform) ? "Kurulum, özeti doğrulanan Mac programını geçici çalışma alanında çalıştırır." : "Kurulum, özeti doğrulanan Windows programını geçici çalışma alanında çalıştırır.")));
    box.append(el("code", "", addon.command));
  } else {
    box.append(el("p", "help", tr("Kurulum yalnızca doğrulanmış beceri belgelerini indirir.")));
  }
  if (addon.previousVersion && !addon.installed) {
    box.append(el("p", "help", tr("Bu sürüm kütüphanedeki eski sürümün yerini alır. Etkin oturumlar yeni dosyaları yeniden açıldığında alır.")));
    if (addon.changedFiles?.length) {
      box.append(el("h3", "", tr("Sürümde değişen dosyalar")));
      const changes = el("ul");
      const labels = { added: "Eklendi", modified: "Değişti", removed: "Kaldırıldı" };
      for (const change of addon.changedFiles)
        changes.append(el("li", "", change.file + " · " + tr(labels[change.status])));
      box.append(changes);
    } else if (!addon.changedFiles) {
      box.append(el("p", "help", tr("Eski kurulumun doğrulanmış dosya kaydı yok.")));
    }
  }
  closeModal();
  modal(addon.name, box, async () => {
    await api("addons", "install", { id: addon.id, revision: addon.revision });
    toast(addon.name + tr(" kütüphaneye kuruldu"));
  }, addon.previousVersion && !addon.installed ? tr("Yükselt") : tr("Kur"));
}
async function sessionAddons(id) {
  const s = session(id),
    catalog = await api("addons", "list"),
    box = el("div"),
    choices = [];
  for (const a of catalog) {
    const c = check(a.name, (s.addons || []).includes(a.id));
    c.input.disabled = !a.installed;
    choices.push([a.id, c.input]);
    box.append(c.label);
  }
  box.append(
    el(
      "p",
      "help",
      tr("Seçim bu oturumun ayrı çalışma alanına uygulanır. Açık terminal varsa önce durdur."),
    ),
  );
  modal(tr("Oturum eklentileri"), box, async () => {
    await api("addons", "select", {
      id,
      addons: choices.filter(([, c]) => c.checked).map(([id]) => id),
    });
    await sync();
  });
}
function archiveList() {
  const box = el("div");
  box.id = "session-history";
  const projects = new Map(db.projects.map((p) => [p.id, p]));
  const running = new Set(db.active.map((run) => run.id));
  const order = (s) => s.lastUsedAt || s.createdAt || "";
  const sessions = [...db.sessions].sort((a, b) => order(b).localeCompare(order(a)));
  const group = (label, rows, empty, expanded = true) => {
    const section = el("details", "session-history-group");
    section.open = expanded;
    const heading = el("summary", "", tr(label));
    heading.append(el("span", "folder-count", rows.length));
    section.append(heading);
    if (!rows.length) section.append(el("p", "help", tr(empty)));
    return section;
  };
  const sessionRow = (s, grouped = false) => {
    const owner = projects.get(s.projectId);
    const row = el("div", "archive-row");
    row.dataset.sessionId = s.id;
    const title = el("span", "archive-session-label");
    const context = grouped ? names[s.provider] : [owner?.name, names[s.provider]].filter(Boolean).join(" · ");
    title.append(el("strong", "", s.name), el("small", "", context));
    const action = button(tr(s.archived ? "Geri getir" : "Arşive taşı"), () => {});
    action.onclick = busy(action, async () => {
      if (!s.archived) {
        await archiveSession(s.id, true);
        return;
      }
      if (owner?.removed) await api("app", "add_project", { directory: owner.directory });
      await api("app", "session_patch", { id: s.id, archived: false });
      closeModal();
      await sync();
      selectSession(s.id);
    });
    row.append(title, button(tr("Geçmiş"), () => showTranscript(s.id, true)), action,
      button(tr("Sil"),()=>deleteRecords({scope:"session",projectId:s.projectId,id:s.id},s.name,true),"danger"));
    if (hasUnmovedArchive(s)) {
      const move = button(tr("Klasörü arşive taşı"), () => {}, "legacy-archive-move");
      move.onclick = busy(move, () => archiveSession(s.id, true));
      row.append(move);
    }
    return row;
  };
  const archived = sessions.filter((s) => s.archived);
  const archive = group("Arşiv", archived, "Arşivlenmiş oturum yok.");
  archive.dataset.historyGroup = "archive";
  const byFolder = new Map();
  for (const s of archived) {
    const key = folderLayoutKey(s.projectId, s.folderId || null);
    if (!byFolder.has(key)) byFolder.set(key, []);
    byFolder.get(key).push(s);
  }
  for (const members of byFolder.values()) {
    const first = members[0];
    const folder = folderOptions(first.projectId).find((item) => item.id === (first.folderId || ""));
    const name = folder?.label || tr("Genel");
    const owner = projects.get(first.projectId);
    const detail = el("details", "archive-folder-group");
    detail.open = true;
    const heading = el("summary", "", [owner?.name, name].filter(Boolean).join(" · "));
    heading.append(el("span", "folder-count", members.length));
    detail.append(heading,
      button(tr("Klasörü geri getir"), () => folderArchiveDialog(name, members, false), "archive-folder-restore"),
      ...members.map((s) => sessionRow(s, true)));
    archive.append(detail);
  }
  const closed = sessions.filter((s) => !s.archived && !running.has(s.id));
  const closedGroup = group("Kapalı oturumlar", closed, "Kapalı oturum yok.");
  closedGroup.append(...closed.map((s) => sessionRow(s)));
  const open = sessions.filter((s) => !s.archived && running.has(s.id));
  box.append(archive, closedGroup);
  if (open.length) {
    const openGroup = group("Açık oturumlar", open, "", false);
    openGroup.append(...open.map((s) => sessionRow(s)));
    box.append(openGroup);
  }
  modal(tr("Oturum geçmişi"), box);
}
function editTemplate(entry, projectId, destinationId) {
  const template = entry.template;
  const content = el("div", "setup-content");
  const name = input(template.name);
  name.maxLength = 160;
  const fromMap = check(tr("Oturumları ve bağlantıları mevcut haritadan al"));
  fromMap.input.disabled = !visibleSessions().length;
  const editor = el("div", "setup-list");
  const rows = template.sessions.map((session, index) => {
    const section = el("details", "setup-row");
    const heading = el("summary", "", session.name);
    const sessionName = input(session.name);
    sessionName.maxLength = 160;
    sessionName.oninput = () => { heading.textContent = sessionName.value || session.name; };
    const provider = select(Object.entries(names).map(([id, label]) => ({ id, label })), session.provider);
    const workspace = select([
      { id: "isolated", label: tr("Ayrı klasör") },
      { id: "direct", label: tr("Mevcut klasör") },
    ], session.workspaceMode);
    const model = input(session.model || "", tr("Varsayılan model"));
    model.maxLength = 128;
    provider.onchange = () => { model.value = provider.value === session.provider ? session.model || "" : ""; };
    const prompt = el("textarea");
    prompt.rows = 3;
    prompt.maxLength = 4000;
    prompt.value = session.initialPrompt || "";
    section.append(heading, field(tr("Oturum adı"), sessionName), field(tr("Sağlayıcı"), provider),
      field(tr("Çalışma alanı"), workspace), field(tr("Model"), model), field(tr("Şablon istemi"), prompt));
    if (!index) section.open = true;
    editor.append(section);
    return () => ({
      name: sessionName.value.trim(), provider: provider.value, workspaceMode: workspace.value,
      model: model.value.trim() || null, initialPrompt: prompt.value || null, position: session.position,
    });
  });
  const permissions = template.links.map((link) => {
    const section = el("details", "setup-row");
    const read = check(tr("Konuşma"), link.read);
    const files = check(tr("Dosya"), link.files);
    const work = check(tr("İş"), link.work);
    section.append(el("summary", "", template.sessions[link.source].name + " → " + template.sessions[link.target].name),
      read.label, files.label, work.label);
    editor.append(section);
    return () => ({ ...link, read: read.input.checked, files: files.input.checked, work: work.input.checked });
  });
  fromMap.input.onchange = () => { editor.hidden = fromMap.input.checked; };
  content.append(field(tr("Şablon adı"), name), fromMap.label, editor);
  modal(tr("Şablonu düzenle"), content, async () => {
    const update = fromMap.input.checked
      ? { projectId, folderId, name: name.value }
      : { template: { ...template, name: name.value.trim(), sessions: rows.map((row) => row()), links: permissions.map((read) => read()) } };
    await api("templates", "update", { id: entry.id, revision: entry.revision, ...update });
    $("#dialog").addEventListener("close", () => openTemplates(entry.id, destinationId).catch(error), { once: true });
  });
  $("#dialog-footer button").onclick = () => openTemplates(entry.id, destinationId).catch(error);
  name.focus();
}

function templateTitle(entry) {
  const builtInTitles = {
    "builtin:0": "Kod + İnceleme",
    "builtin:1": "Özellik geliştirme",
    "builtin:2": "Hata ayıklama",
    "builtin:3": "Güvenlik Taraması",
  };
  return uiLanguage === "tr" && Object.hasOwn(builtInTitles, entry.id)
    ? builtInTitles[entry.id] : entry.template.name;
}

async function openTemplates(selectedId, destinationId = projectId) {
  const entries = await api("templates", "list");
  const templateSelect = select(entries.map((entry) => ({ id: entry.id, label: templateTitle(entry) })), selectedId);
  const projects = db.projects.filter((p) => !p.removed);
  const destination = select(projects.map((p) => ({ id: p.id, label: p.name })), destinationId);
  const content = el("div", "setup-content");
  const preview = el("div", "setup-list");
  const installed = Object.keys(names).filter((id) => providerInfo(id)?.installed);
  let choices = [];
  const selection = () => entries.find((entry) => entry.id === templateSelect.value);
  const edit = button(tr("Şablonu düzenle"), () => editTemplate(selection(), projectId, destination.value));
  const remove = button(tr("Şablonu sil"), () => {
    const entry = selection();
    const target = destination.value;
    modal(tr("Şablonu sil"), el("p", "", tr("“{name}” şablonu silinsin mi?", { name: entry.template.name })), async () => {
      await api("templates", "delete", { id: entry.id, revision: entry.revision });
      $("#dialog").addEventListener("close", () => openTemplates(undefined, target).catch(error), { once: true });
    }, tr("Sil"));
    $("#dialog-footer button").onclick = () => openTemplates(entry.id, target).catch(error);
    $("#dialog-footer button").focus();
  }, "danger");
  const render = () => {
    const entry = selection();
    const { template } = entry;
    edit.hidden = remove.hidden = !entry.revision;
    const options = [
      { id: "", label: tr("Sağlayıcı seç") },
      ...installed.map((id) => ({ id, label: names[id] })),
    ];
    choices = [];
    preview.replaceChildren(...template.sessions.map((session, index) => {
      const saved = entry.selectedProviders?.[index];
      const provider = Object.hasOwn(names, saved) ? saved : session.provider;
      const available = installed.includes(provider);
      const choice = select(options, available ? provider : "");
      choices.push(choice);
      const label = session.name + " · " + tr(session.workspaceMode === "direct" ? "Mevcut klasör" : "Ayrı klasör");
      const row = el("section", "setup-row");
      row.append(field(label, choice));
      if (!available)
        row.append(el("small", "link-reapproval", tr("{provider} kurulu değil. Başka bir sağlayıcı seç.", { provider: names[provider] })));
      return row;
    }));
    if (template.links.length) {
      const links = el("ul", "template-links");
      for (const link of template.links) links.append(el("li", "",
        template.sessions[link.source].name + " → " + template.sessions[link.target].name +
        " · " + linkPermissionNames(link).join(" · ")));
      preview.append(links);
    }
    const apply = $("#dialog-footer .primary");
    const validateSelection = () => { apply.disabled = !destination.value || choices.some((choice) => !choice.value); };
    choices.forEach((choice) => { choice.onchange = validateSelection; });
    destination.onchange = validateSelection;
    validateSelection();
  };
  const actions = el("div", "row template-actions");
  const capture = button(tr("Haritayı şablon olarak kaydet"), () => {
    const name = input("", tr("Şablon adı"));
    modal(tr("Haritayı şablon olarak kaydet"), field(tr("Şablon adı"), name), async () => {
      const entry = await api("templates", "capture", { projectId, folderId, name: name.value });
      $("#dialog").addEventListener("close", () => openTemplates(entry.id).catch(error), { once: true });
    });
    name.focus();
  });
  capture.disabled = visibleSessions().length === 0;
  const chooseTemplateFile = (action) => invoke("plugin:dialog|" + action, {
    options: { filters: [{ name: "JSON", extensions: ["json"] }],
      ...(action === "save" ? { defaultPath: "workflow-template.json" } : {}) },
  });
  actions.append(capture,
    button(tr("İçe aktar"), async () => {
      const path = await chooseTemplateFile("open");
      if (path) {
        const entry = await api("templates", "import", { path });
        await openTemplates(entry.id);
      }
    }),
    button(tr("Dışa aktar"), async () => {
      const id = selection().id;
      const path = await chooseTemplateFile("save");
      if (path) {
        await api("templates", "export", { id, path });
        toast(tr("Şablon dışa aktarıldı."));
      }
    }),
    edit, remove,
  );
  content.append(actions, field(tr("Şablon"), templateSelect), field(tr("Hedef proje"), destination), preview);
  if (!projects.length) content.append(el("p", "help", tr("Şablonu uygulamadan önce bir proje ekle.")));
  content.append(el("p", "help", tr("Oturumlar ve bağlantılar oluşturulur. Oturumları haritadan başlatabilirsin.")));
  modal(tr("İş akışı şablonları"), content, async () => {
    const target = destination.value;
    const targetFolder = target === projectId ? folderId : knownFolder(target, projectFolders[target]);
    await api("templates", "apply", { id: selection().id, projectId: target, folderId: targetFolder, providers: choices.map((choice) => choice.value) });
    await sync();
    selectProject(target);
    setMode("map");
    fitMap();
  }, tr("Oturumları oluştur"));
  templateSelect.onchange = render;
  render();
}

$("#new-session").onclick = busy($("#new-session"), () => newSession());
const templateMenu = $("#session-template-menu");
const templateItems = $("#session-template-items");
function positionTemplateMenu() {
  const { left, bottom, width } = $(".sidebar-actions").getBoundingClientRect();
  const top = bottom + 5;
  templateMenu.style.left = left + "px";
  templateMenu.style.top = top + "px";
  templateMenu.style.width = width + "px";
  templateMenu.style.maxHeight = Math.min(280, innerHeight - top - 8) + "px";
}
templateMenu.addEventListener("beforetoggle", (event) => {
  if (event.newState === "open") positionTemplateMenu();
});
templateMenu.addEventListener("toggle", async (event) => {
  if (event.newState !== "open") return;
  const loading = el("p", "muted", tr("Yükleniyor…"));
  templateItems.replaceChildren(loading);
  try {
    const entries = await api("templates", "list");
    if (loading.parentElement !== templateItems) return;
    templateItems.replaceChildren(...entries.map((entry) => {
      const label = templateTitle(entry);
      const item = button(label, () => {
        templateMenu.hidePopover();
        return openTemplates(entry.id);
      }, "", label);
      item.dataset.templateId = entry.id;
      return item;
    }));
  } catch (e) {
    if (loading.parentElement === templateItems) {
      loading.remove();
      error(e);
    }
  }
});
$("#manage-session-templates").onclick = () => {
  templateMenu.hidePopover();
  openTemplates().catch(error);
};
$("#add-project").onclick = () => newProject().catch(error);
$("#addons").onclick = () => addonLibrary().catch(error);
$("#archive").onclick = archiveList;
$("#refresh").onclick = busy($("#refresh"), async () => {
  await scanProviders();
  await sync();
  await refreshPanel();
});
$("#show-providers").onclick = () => {
  const section = $("#providers-section");
  section.hidden = !section.hidden;
  $("#show-providers").setAttribute("aria-expanded", String(!section.hidden));
  renderToolbarQuota();
  remember();
  refreshProviderUsageAll().catch(() => {});
  fitTerminals();
};

// The inspector belongs to the selected session, independently of Terminal/Chat.
// Save only the tab name. The Changes subview resets to Git on restart.
const sessionPanels = new Map();
function rememberPanel() {
  if (focusId) sessionPanels.set(focusId, { panel, changesPreference, changesHistory });
}
function paintPanel(tab) {
  panel = tab;
  for (const n of ["browser", "files", "changes", "links", "summary"])
    $("#panel-" + n).hidden = n !== tab;
  $$("#panel-tabs button").forEach((b) =>
    b.classList.toggle("selected", b.dataset.tab === tab),
  );
  $("#panel-title").textContent = {
    browser: tr("Tarayıcı"),
    files: tr("Dosyalar"),
    changes: tr("Değişiklikler"),
    links: tr("Oturum Bağlantıları"),
    summary: tr("Oturum Özeti"),
  }[tab];
  drawEdges();
}
async function openPanel(tab, reveal = true, changesView = "git") {
  if (tab === "git" || tab === "changes") {
    changesPreference = changesView === "session" ? "session" : "git";
    changesHistory = false;
    tab = "changes";
  }
  if (reveal) document.body.classList.remove("no-right");
  paintPanel(tab);
  rememberPanel();
  await refreshPanel();
  remember();
  fitTerminals();
}
$$("#panel-tabs button").forEach(
  (b) => (b.onclick = () => openPanel(b.dataset.tab).catch(error)),
);
$("#panel-refresh").onclick = busy($("#panel-refresh"), () => refreshPanel());
// Only the latest visible review may enter Git. Discard intermediate
// selections and let an in-progress read stop between Git commands.
let activeReview = null, nextReviewId = Date.now();
function reviewCurrent(token) {
  return token === panelGeneration && panel === "changes" && !document.body.classList.contains("no-right");
}
async function readPanelGitState(token, context) {
  await new Promise(resolve => setTimeout(resolve, 160));
  if (!reviewCurrent(token)) return;
  if (activeReview) await activeReview.promise.catch(() => {});
  if (!reviewCurrent(token)) return;
  const reviewId = ++nextReviewId;
  const promise = api("git", "state", { ...context, reviewStats: true, reviewId });
  activeReview = { reviewId, promise };
  try { return await promise; }
  finally { if (activeReview?.reviewId === reviewId) activeReview = null; }
}
async function refreshPanel() {
  const choice = sessionPanels.get(focusId);
  if (choice) {
    if (choice.panel !== panel) paintPanel(choice.panel);
    changesPreference = choice.changesPreference;
    changesHistory = choice.changesHistory;
  } else rememberPanel();
  const token = ++panelGeneration;
  if (activeReview && !activeReview.cancelled) {
    activeReview.cancelled = true;
    api("git", "cancel_review", { reviewId: activeReview.reviewId }).catch(() => {});
  }
  $("#panel-context").textContent =
    (project()?.name || "") +
    (session(focusId) ? " · " + session(focusId).name : "");
  const hidden = document.body.classList.contains("no-right");
  if (panel !== "browser" || hidden) hideBrowser();
  if (hidden) return;
  if (panel === "summary") return loadSummary(token);
  if (!projectId && !["files", "changes"].includes(panel)) return;
  try {
    if (panel === "files") await loadFiles(token);
    if (panel === "changes") await loadChangesPanel(token);
    if (panel === "links") renderLinks();
    if (panel === "browser") await loadBrowser();
  } catch (e) {
    if (token === panelGeneration) error(e);
  }
}
function renderSummaryHeader(s) {
  $("#summary-name").textContent = s.name;
  $("#summary-meta").textContent = [
    names[s.provider],
    status(s.id).label,
    s.lastUsedAt
      ? tr("Son başlatma ") + new Date(s.lastUsedAt).toLocaleString(uiLocale)
      : tr("Henüz başlatılmadı"),
  ].join(" · ");
  const rows = db.links
    .filter((link) => link.source === s.id || link.target === s.id)
    .map((link) => {
      const outgoing = link.source === s.id;
      const other = session(outgoing ? link.target : link.source);
      return button(
        (outgoing ? "→ " : "← ") + (other?.name || tr("Oturum")),
        () => openLink(link.source, link.target),
        "summary-link",
      );
    });
  $("#summary-links").replaceChildren(
    ...(rows.length ? rows : [el("p", "help", tr("Bağlı oturum yok."))]),
  );
}
function sessionComparisonAvailable(s) {
  return !!s && !(s.workspaceKind === "direct" && s.rollbackBackup === false);
}
function noBackupNote() {
  return tr("Bu oturum oluşturulurken geri alma yedeği kapalıydı.") + " " +
    tr("Yeni oturumlar için Ayarlar → Veri yönetimi bölümünden açabilirsin.");
}
function sessionDiff(sid, path) {
  const action = session(sid)?.rollbackBackup === false ? "transfer_preview" : "diff";
  return api("files", action, { sessionId: sid, path });
}
async function loadSummary(token) {
  const s = session(focusId);
  const hasSession = !!s && !s.login;
  $("#summary-empty").hidden = hasSession;
  $("#summary-content").hidden = !hasSession;
  if (!hasSession) return;

  renderSummaryHeader(s);
  const files = $("#summary-files"),
    count = $("#summary-file-count"),
    diff = $("#summary-diff");
  diff.hidden = true;
  diff.replaceChildren();
  count.textContent = tr("Dosya farkı");
  $("#summary-file-note").textContent =
    s.workspaceKind === "direct"
      ? tr("Başlangıca göre net fark. Ortak klasördeki tüm düzenlemeler dahildir.")
      : tr("Oturumun ilk açıldığı andan bugüne kalan net fark.");
  files.replaceChildren(el("p", "help", tr("Dosyalar karşılaştırılıyor…")));
  $("#summary-trace").replaceChildren();
  $("#summary-trace-count").textContent = tr("Tarayıcı adımları yükleniyor…");
  $("#summary-all-trace").disabled = true;
  $("#summary-all-trace").onclick = () => openTrace(s.id).catch(error);
  const trace = loadSummaryTrace(s.id, token);
  if (!sessionComparisonAvailable(s)) {
    $("#summary-file-note").textContent = noBackupNote();
    files.replaceChildren();
    return trace;
  }
  if (s.rollbackBackup === false) $("#summary-file-note").textContent =
    tr("Liste oturum başından beri değişen dosyaları gösterir. Önizleme ana projenin güncel haliyle karşılaştırır.");
  try {
    const rows = await api("files", "changes", { sessionId: s.id });
    if (token !== panelGeneration) return;
    count.textContent = countLabel(rows.length, "{count} dosya değişti");
    files.replaceChildren(
      ...rows.map((item) => {
        const row = button(
          "",
          () => showSummaryDiff(s.id, item.path, row, token),
          "file-row",
        );
        row.setAttribute("aria-pressed", "false");
        row.title = item.path;
        row.append(el("span", "status", item.status), el("code", "", item.path));
        return row;
      }),
    );
    if (!rows.length)
      files.append(el("p", "help", tr("Başlangıç kaydına göre değişiklik yok.")));
  } catch (e) {
    if (token === panelGeneration)
      files.replaceChildren(el("p", "help", tr("Dosya farkı alınamadı. ") + uiError(e)));
  }
  await trace;
}
async function showSummaryDiff(sid, path, row, token) {
  const revision = ++summaryDiffRevision;
  const diff = $("#summary-diff");
  for (const item of $("#summary-files").children)
    item.setAttribute("aria-pressed", String(item === row));
  diff.hidden = false;
  diff.replaceChildren(el("h4", "", path), el("p", "help", tr("Fark yükleniyor…")));
  const current = () =>
    token === panelGeneration && revision === summaryDiffRevision;
  try {
    const result = await sessionDiff(sid, path);
    if (!current()) return;
    const body = el("div", "diff-view");
    renderDiff(body, result, null, true);
    diff.replaceChildren(el("h4", "", path), body,
      button(tr("Değişikliklerde aç"), async () => {
        changesPreference = "session";
        changesHistory = false;
        changeSelection = { kind: "session", path, scope: sid };
        await openPanel("changes", true, "session");
      }, "quiet"));
  } catch (e) {
    if (current())
      diff.replaceChildren(
        el("h4", "", path),
        el("p", "help", tr("Fark alınamadı. ") + uiError(e)),
      );
  }
}
async function loadFiles(token = panelGeneration) {
  const context = ctx();
  const scope = context.sessionId || context.projectId;
  if (scope !== fileScope) fileDirectory = "";
  fileScope = scope;
  fileSelection = null;
  ++fileReadRevision;
  $("#file-edit").hidden = true;
  $("#file-title").textContent = tr("Bir dosya seç");
  $("#file-preview").replaceChildren();
  $("#file-path").textContent = context.projectId ? fileDirectory || "/" : "";
  $("#file-list").replaceChildren();
  if (!context.projectId) {
    $("#file-list").append(el("p", "empty", tr("Bir proje seç.")));
    return;
  }
  const entries = await api("files", "list", { ...context, path: fileDirectory });
  if (token !== panelGeneration) return;
  for (const e of entries) {
    const row = button("", async () => {
      if (e.directory) {
        fileDirectory = e.path;
        await refreshPanel();
      } else {
        await showFile({ ...context, path: e.path }, token);
      }
    }, "file-row");
    row.append(
      el("span", "status", e.directory ? "▱" : "≡"),
      el("code", "", e.name),
    );
    $("#file-list").append(row);
  }
}
async function showFile(target, token = panelGeneration) {
  const revision = ++fileReadRevision;
  const current = () => token === panelGeneration && revision === fileReadRevision;
  fileSelection = null;
  $("#file-edit").hidden = true;
  $("#file-title").textContent = target.path;
  $("#file-preview").replaceChildren(el("p", "help", tr("Dosya yükleniyor…")));
  try {
    const result = await api("files", "read", target);
    if (!current()) return;
    if (result.image) {
      const img = el("img");
      img.src = result.image;
      img.style.maxWidth = "100%";
      $("#file-preview").replaceChildren(img);
    } else {
      $("#file-preview").replaceChildren(el("pre", "", result.text));
      fileSelection = target;
      $("#file-edit").hidden = false;
    }
  } catch (e) {
    if (current()) $("#file-preview").replaceChildren(el("p", "help", uiError(e)));
  }
}
$("#file-edit").onclick = busy($("#file-edit"), async () => {
  const target = fileSelection;
  const token = panelGeneration;
  if (!target) return;
  const source = await api("files", "edit_read", target);
  if (fileSelection !== target || token !== panelGeneration || $("#dialog").open) return;
  const s = session(target.sessionId);
  const destination = s && s.workspaceKind !== "direct"
    ? tr("Ayrı oturum çalışma alanı · ") + s.name
    : tr("Proje klasörü · ") + project()?.name;
  const editor = el("textarea", "file-editor");
  editor.value = source.text;
  editor.spellcheck = false;
  editor.wrap = "off";
  editor.setAttribute("aria-label", tr("Dosya içeriği"));
  const leave = el("div", "row file-editor-leave");
  leave.hidden = true;
  const keep = button(tr("Düzenlemeye dön"), () => {
    leave.hidden = true;
    editor.focus();
  });
  leave.append(
    el("span", "grow", tr("Kaydedilmemiş düzenlemeler var.")),
    keep,
    button(tr("Taslağı sil"), () => {
      dialogCloseGuard = null;
      closeModal();
    }),
  );
  let saving = false;
  modal(tr("Dosyayı düzenle"), [
    el("div", "file-editor-location", target.path + " · " + destination),
    editor,
    leave,
  ], async () => {
    leave.hidden = true;
    saving = editor.readOnly = true;
    try {
      await api("files", "edit_save", { ...target, revision: source.revision, text: editor.value });
      dialogCloseGuard = null;
      toast(tr("Dosya kaydedildi."));
      if (fileSelection === target && token === panelGeneration) showFile(target, token);
    } finally {
      saving = editor.readOnly = false;
    }
  });
  dialogCloseGuard = () => {
    if (saving) return false;
    if (editor.value !== source.text) {
      leave.hidden = false;
      keep.focus();
      return false;
    }
    dialogCloseGuard = null;
    return true;
  };
  const footer = $("#dialog-footer");
  footer.prepend(button(tr("Taslağı kopyala"), async () => {
    await navigator.clipboard.writeText(editor.value);
    toast(tr("Taslak kopyalandı."));
  }, "quiet"));
  editor.focus();
});
$("#files-up").onclick = () => {
  fileDirectory = fileDirectory.split("/").slice(0, -1).join("/");
  refreshPanel().catch(error);
};
$("#files-root").onclick = () => {
  fileDirectory = "";
  refreshPanel().catch(error);
};
$("#files-reveal").onclick = () => api("app", "reveal", ctx()).catch(error);
function setChangesMode(mode) {
  if (mode !== "history") changesPreference = mode;
  changesHistory = mode === "history";
  rememberPanel();
  remember();
  return refreshPanel();
}
for (const mode of ["session", "git", "history"])
  $("#changes-mode-" + mode).onclick = () => setChangesMode(mode);

function showCommitForm(open, focus = false) {
  $("#git-commit-section").hidden = !open;
  $("#show-commit").setAttribute("aria-expanded", String(open));
  if (open && focus) $("#commit-message").focus();
}
$("#show-commit").onclick = () => showCommitForm($("#git-commit-section").hidden, true);

function clearReview(message = "") {
  changeRevision++;
  changeDiff = null;
  $("#change-review").hidden = !message;
  $("#change-file").textContent = "";
  $("#change-comparison").textContent = "";
  $("#change-stats").hidden = true;
  $("#change-restore").hidden = true;
  $("#restore-file").disabled = $("#restore-lines").disabled = true;
  $("#change-diff").replaceChildren(...(message ? [el("p", "help", message)] : []));
}

async function loadChangesPanel(token) {
  const context = ctx(), sid = focusId;
  const scope = sid || projectId || "";
  const scopeChanged = changesScope !== scope;
  if (scopeChanged) {
    changesScope = scope;
    if (changeSelection?.scope !== scope) changeSelection = null;
    selectedCommit = baseCommit = null;
    lastTransfer = null;
    gitSelected.clear();
    $("#commit-message").value = "";
    $("#history-branch").value = "--all";
  }
  const commitFormWasOpen = !scopeChanged && !$("#git-commit-section").hidden;
  clearReview();
  showCommitForm(false);
  changesMode = null;
  gitState = null;
  for (const id of ["changes-session-actions", "changes-git-actions",
    "changes-history-actions", "change-files", "changes-mode-git",
    "changes-mode-session", "changes-mode-history"])
    $("#" + id).hidden = true;
  const empty = $("#changes-empty");
  empty.hidden = false;
  empty.textContent = tr(projectId ? "Değişiklikler yükleniyor…" : "Bir proje seç.");
  if (!projectId) return;
  const state = await readPanelGitState(token, context);
  if (!state || !reviewCurrent(token)) return;
  gitState = state;
  const s = session(sid);
  const comparable = sessionComparisonAvailable(s);
  if (comparable) {
    $("#changes-mode-session").textContent = tr(s.rollbackBackup === false
      ? "Oturum değişiklikleri" : "Oturum başlangıcından beri");
  }
  changesMode = state.available
    ? changesHistory ? "history" : comparable ? changesPreference : "git"
    : comparable ? "session" : null;
  for (const [mode, available] of [
    ["session", comparable], ["git", state.available], ["history", state.available],
  ]) {
    const control = $("#changes-mode-" + mode);
    control.hidden = !available;
    control.setAttribute("aria-pressed", String(changesMode === mode));
  }
  empty.hidden = !!changesMode;
  empty.textContent = sid && !comparable ? noBackupNote() : tr("Oturum farkını görmek için bir oturum seç.");
  if (!changesMode) return;
  $("#change-files").hidden = false;
  $("#change-list").hidden = changesMode !== "session";
  $("#git-lists").hidden = changesMode !== "git";
  $("#history-lists").hidden = changesMode !== "history";
  if (changesMode === "session") await loadSessionReview(context, sid, token);
  else if (changesMode === "git") {
    $("#changes-git-actions").hidden = false;
    showCommitForm(commitFormWasOpen);
    await loadGitReview(context, state, token);
  } else {
    $("#changes-history-actions").hidden = false;
    const choice = $("#history-branch"), value = choice.value;
    choice.replaceChildren(new Option(tr("Tüm dallar"), "--all"),
      ...state.branches.map((b) => new Option(b.name, b.name)));
    choice.value = [...choice.options].some((o) => o.value === value) ? value : "--all";
    await loadHistory(context, token);
  }
}

function reviewFileRow(item, open) {
  const row = el("div", "file-row");
  const path = button("", () => open(row), "change-path", item.path);
  path.setAttribute("aria-pressed", "false");
  path.append(el("span", "status", item.status), el("code", "", item.path));
  if (item.stats) path.append(diffStatsLabel(item.stats));
  row.append(path);
  return row;
}

async function showReview(selection, row, comparison, load, token = panelGeneration) {
  const path = selection.path;
  if (token !== panelGeneration) return;
  clearReview(tr("Fark yükleniyor…"));
  const revision = changeRevision;
  const current = () => token === panelGeneration && revision === changeRevision;
  changeSelection = { ...selection, scope: changesScope };
  for (const item of $$("#change-files .file-row.active")) {
    item.classList.remove("active");
    item.querySelector(".change-path")?.setAttribute("aria-pressed", "false");
  }
  row.classList.add("active");
  row.querySelector(".change-path").setAttribute("aria-pressed", "true");
  $("#change-file").textContent = path;
  $("#change-comparison").textContent = comparison;
  try {
    const response = await load();
    if (!current()) return;
    const result = response.lines || response.binary ? response : reviewPatch(response.patch ?? "");
    if (!result.binary && result.lines?.length) {
      const stats = reviewStats(result.lines);
      $("#change-stats").replaceChildren(diffStatsLabel(stats));
      $("#change-stats").hidden = false;
      const label = row.querySelector(".change-stats") || el("span");
      if (!label.parentElement) row.querySelector(".change-path").append(label);
      label.replaceWith(diffStatsLabel(stats));
    }
    const editable = selection.kind === "session" && session(focusId)?.rollbackBackup !== false;
    $("#change-restore").hidden = !editable;
    $("#restore-file").disabled = !editable;
    changeDiff = result;
    renderDiff($("#change-diff"), result, editable ? () => {
      $("#restore-lines").disabled = !$$("#change-diff input:checked").length;
    } : null);
  } catch (e) {
    if (current()) $("#change-diff").replaceChildren(
      el("p", "help", tr("Fark alınamadı. ") + uiError(e)),
    );
  }
}

async function loadSessionReview(context, sid, token) {
  const direct = session(sid)?.workspaceKind === "direct";
  const backup = session(sid)?.rollbackBackup !== false;
  const list = $("#change-list");
  list.replaceChildren(el("p", "help", tr("Dosyalar karşılaştırılıyor…")));
  $("#transfer-open").hidden = $("#transfer-undo").hidden = direct;
  $("#restore-undo").hidden = !backup;
  $("#restore-undo").disabled = !backup || !lastRestore || lastRestore.sessionId !== sid;
  const [rows, transfers] = await Promise.all([
    api("files", "changes", { ...context, reviewStats: true }),
    direct ? [] : api("files", "transfer_history", context),
  ]);
  if (token !== panelGeneration) return;
  lastTransfer =
    transfers.find((t) => ["applied", "prepared", "reverting"].includes(t.state)) ||
    null;
  $("#transfer-undo").disabled = !lastTransfer;
  $("#changes-session-actions").hidden = false;
  list.replaceChildren();
  if (!backup) list.append(el("p", "help", tr("Liste oturum başından beri değişen dosyaları gösterir. Önizleme ana projenin güncel haliyle karşılaştırır.")));
  const comparison = tr(!backup ? "Ana proje (güncel) → Oturum" : direct
    ? "Oturum başlangıcı → Mevcut dosyalar · Ortak klasördeki tüm düzenlemeler"
    : "Oturum başlangıcı → Mevcut dosyalar");
  const entries = [];
  for (const item of rows) {
    const open = (row) => showReview({ kind: "session", path: item.path },
      row, comparison, () => sessionDiff(sid, item.path), token);
    const row = reviewFileRow(item, open);
    entries.push({ item, row, open });
    list.append(row);
  }
  await openReviewEntry(entries, "session");
  if (!rows.length)
    list.append(el("p", "empty", tr("Başlangıç kaydına göre değişiklik yok.")));
}

async function openReviewEntry(entries, kind) {
  const entry = entries.find(({ item }) => changeSelection?.kind === kind &&
    changeSelection.path === item.path && changeSelection.staged === item.staged)
    ?? entries.find(({ item }) => !item.conflict);
  if (entry) await entry.open(entry.row);
}
async function restore(selected) {
  if (changeSelection?.kind !== "session" || !changeDiff) return;
  const indices = selected
    ? $$("#change-diff input:checked").map((c) => Number(c.dataset.index))
    : undefined;
  const context = ctx(),
    path = changeSelection.path,
    stamp = changeDiff.stamp;
  modal(
    selected ? tr("Seçili satırları geri al") : tr("Dosyayı geri al"),
    el(
      "p",
      "help",
      path +
        tr(" başlangıç durumuna göre geri alınacak. Mevcut içerik geri alma kaydında korunur."),
    ),
    async () => {
      lastRestore = await api("files", "restore", {
        ...context,
        path,
        stamp,
        indices,
      });
      $("#restore-undo").disabled = false;
      await refreshChanges();
    },
    tr("Geri al"),
  );
}
const refreshChanges = () => panel === "changes" ? refreshPanel() : Promise.resolve();
$("#restore-file").onclick = () => restore(false);
$("#restore-lines").onclick = () => restore(true);
$("#restore-undo").onclick = async () => {
  try {
    await api("files", "undo_restore", { ...ctx(), token: lastRestore.id });
    $("#restore-undo").disabled = true;
    await refreshChanges();
  } catch (e) {
    error(e);
  }
};
async function transferDialog() {
  if (!focusId) throw Error(tr("Bir oturum seç"));
  const context = ctx(),
    items = await api("files", "transfer_list", context),
    box = el("div"),
    choices = [];
  for (const item of items) {
    const row = el("div", "provider-card");
    row.style.marginBottom = "8px";
    const c = check(item.path, true),
      resolution = select([
        { id: "", label: tr("Çözüm seç") },
        { id: "main", label: tr("Ana projeyi koru") },
        { id: "session", label: tr("Oturumdaki dosyayı kullan") },
        { id: "manual", label: tr("Elle düzenle") },
      ]);
    resolution.hidden = !item.conflict;
    const manual = el("textarea");
    manual.hidden = true;
    manual.style.cssText = "width:100%;height:150px";
    resolution.onchange = async () => {
      manual.hidden = resolution.value !== "manual";
      if (!manual.hidden) {
        const d = await api("files", "transfer_preview", {
          ...context,
          path: item.path,
        });
        manual.value = d.new || "";
      }
    };
    row.append(c.label);
    if (item.conflict)
      row.append(
        el("p", "help", tr("Ana proje de değişmiş; çakışmayı çöz.")),
        resolution,
        manual,
      );
    row.append(
      button(
        tr("Farkı incele"),
        async () => {
          const d = await api("files", "transfer_preview", {
            ...context,
            path: item.path,
          });
          const pre = el("pre", "code-preview", d.patch || tr("İkili dosya"));
          if (row.querySelector("pre")) row.querySelector("pre").remove();
          else row.append(pre);
        },
        "quiet",
      ),
    );
    box.append(row);
    choices.push({ item, c: c.input, resolution, manual });
  }
  if (!items.length)
    box.append(el("p", "empty", tr("Aktarılacak değişiklik yok.")));
  modal(
    tr("Ana projeye aktar"),
    box,
    async () => {
      lastTransfer = await api("files", "transfer", {
        ...context,
        files: choices
          .filter((x) => x.c.checked)
          .map((x) => ({
            ...x.item,
            resolution: x.resolution.value,
            text: x.manual.value,
          })),
      });
      $("#transfer-undo").disabled = false;
      toast(
        tr("Seçilen değişiklikler ana projeye aktarıldı. Oturum çalışma alanı korundu."),
      );
    },
    tr("Seçilenleri aktar"),
  );
}
$("#transfer-open").onclick = () => transferDialog().catch(error);
$("#transfer-undo").onclick = async () => {
  try {
    await api("files", "undo_transfer", { ...ctx(), token: lastTransfer.id });
    $("#transfer-undo").disabled = true;
    toast(tr("Aktarım geri alındı"));
  } catch (e) {
    error(e);
  }
};

async function loadGitReview(context, state, token) {
  $("#git-branch").textContent = "⑂ " + state.branch;
  $("#git-target").textContent =
    state.upstream || tr("Push hedefi: origin / ") + (state.branch || "");
  $("#git-staged").replaceChildren();
  $("#git-working").replaceChildren();
  const entries = [], workingPaths = new Set();
  let staged = 0,
    working = 0;
  for (const file of state.files) {
    for (const isStaged of [true, false]) {
      const include = isStaged
        ? file.index !== " " && file.index !== "?"
        : file.work !== " " || file.untracked;
      if (!include) continue;
      if (isStaged) staged++;
      else {
        working++;
        if (!file.conflict) workingPaths.add(file.path);
      }
      const item = {
        ...file,
        status: file.conflict ? "!" : file.untracked ? "U" : isStaged ? file.index : file.work,
        stats: isStaged ? file.indexStats : file.workStats,
        staged: isStaged,
      };
      const comparison = tr(isStaged ? "Son commit → Hazırlanan içerik"
        : file.untracked ? "Yeni dosya → Çalışma alanı" : "Hazırlanan içerik → Çalışma alanı");
      const open = (row) => file.conflict ? resolveConflict(file, context, state.stamp, token)
        : showReview({ kind: "git", path: file.path, staged: isStaged },
          row, comparison, () => api("git", "diff", {
            ...context, path: file.path, staged: isStaged,
            oldPath: (isStaged ? file.index : file.work) === "R" ? file.oldPath : undefined,
          }), token);
      const row = reviewFileRow(item, open);
      if (!isStaged && !file.conflict) {
        const box = el("input");
        box.type = "checkbox";
        box.setAttribute("aria-label", tr("Hazırlamak için seç") + " " + file.path);
        box.checked = gitSelected.has(file.path);
        box.onchange = () => {
          if (box.checked) gitSelected.add(file.path);
          else gitSelected.delete(file.path);
          $("#stage-selected").disabled = !gitSelected.size;
        };
        row.prepend(box);
      }
      if (!file.conflict) row.append(
        button(
          isStaged ? "−" : "+",
          () => stage([file.path], isStaged),
          "icon",
          isStaged ? tr("Hazırlananlardan çıkar") : tr("Commit için hazırla"),
        ),
      );
      entries.push({ item, row, open });
      (isStaged ? $("#git-staged") : $("#git-working")).append(row);
    }
  }
  $("#staged-count").textContent = staged;
  $("#working-count").textContent = working;
  for (const path of gitSelected)
    if (!workingPaths.has(path)) gitSelected.delete(path);
  $("#stage-selected").disabled = !gitSelected.size;
  $("#stage-all").disabled = !working;
  $("#unstage-all").disabled = !staged;
  $("#git-commit").disabled = !staged;
  if (!staged)
    $("#git-staged").append(el("p", "help", tr("Henüz hazırlanmış dosya yok.")));
  if (!working) $("#git-working").append(el("p", "help", tr("Değişiklik yok.")));
  await openReviewEntry(entries, "git");
}
async function stage(files, unstage = false) {
  if (!gitState?.available || !files.length) return;
  const context = ctx();
  const sameContext = () => projectId === context.projectId && (focusId || undefined) === context.sessionId;
  await api("git", "stage", {
    ...context,
    stamp: gitState.stamp,
    files,
    unstage,
  });
  if (!sameContext()) return;
  gitSelected.clear();
  await refreshChanges();
  if (sameContext() && !unstage && files.length > 1 && $("#suggest-after-stage").checked)
    await suggestCommit(context.sessionId);
}
$("#stage-all").onclick = () =>
  stage(
    gitState.files
      .filter((f) => f.work !== " " || f.untracked)
      .map((f) => f.path),
  ).catch(error);
$("#stage-selected").onclick = () => stage([...gitSelected]).catch(error);
$("#unstage-all").onclick = () =>
  stage(
    gitState.files
      .filter((f) => f.index !== " " && f.index !== "?")
      .map((f) => f.path),
    true,
  ).catch(error);
$("#git-commit").onclick = busy($("#git-commit"), async () => {
  const scope = changesScope;
  const result = await api("git", "commit", {
    ...ctx(),
    stamp: gitState.stamp,
    message: $("#commit-message").value,
  });
  if (scope === changesScope) $("#commit-message").value = "";
  toast(result.output || tr("Commit oluşturuldu"));
  await refreshChanges();
});
$("#git-push").onclick = busy($("#git-push"), async () => {
  const result = await api("git", "push", {
    ...ctx(),
    stamp: gitState.stamp,
    remote: gitState.remotes.includes("origin")
      ? "origin"
      : gitState.remotes[0],
  });
  toast(result.output || tr("Push tamamlandı"));
  await refreshChanges();
});
$("#git-fetch").onclick = busy($("#git-fetch"), async () => {
  await api("git", "fetch", {
    ...ctx(),
    stamp: gitState.stamp,
    remote: gitState.remotes.includes("origin")
      ? "origin"
      : gitState.remotes[0],
  });
  toast(tr("Uzak depo güncellendi"));
  await refreshChanges();
});
async function suggestCommit(id = focusId) {
  if (!id || !active(id))
    throw Error(tr("Mesaj önerisi için seçili oturumu başlat"));
  const v = views.get(id);
  if (v.inputDraft || ["working", "permission"].includes(status(id).key))
    throw Error(tr("Ajan hazır olmalı ve giriş taslağı boş olmalı"));
  const message =
    "Git indexine hazırlanmış değişiklikleri incele. Yalnızca uygun bir commit mesajı öner. Commit veya push yapma; dosyaları değiştirme.";
  await pasteDraft(id, message);
  toast(
    tr("İstek terminale taslak olarak eklendi. Gönderdikten sonra önerilen mesajı commit alanına yazabilirsin."),
  );
}
$("#git-suggest").onclick = () => suggestCommit().catch(error);
$("#suggest-after-stage").checked =
  localStorage.getItem("agentloom-suggest") === "true";
$("#suggest-after-stage").onchange = (e) =>
  localStorage.setItem("agentloom-suggest", String(e.target.checked));
async function mergeTargetDialog() {
  const context = ctx();
  const catalog = await api("git", "merge_targets", context);
  if (context.projectId !== projectId || context.sessionId !== (focusId || undefined)) return;
  const target = select(catalog.targets.map(name => ({ id: name, label: name })));
  if (catalog.selected) target.value = catalog.selected;
  const direction = el("strong", "merge-direction");
  const status = el("p", "help");
  status.setAttribute("role", "status");
  const files = el("details", "merge-source-files");
  const recovery = el("div", "merge-recovery");
  const box = el("div", "merge-target-form");
  box.append(direction, field(tr("Hedef dal"), target), status, files, recovery,
    el("p", "help", tr("Kaynak oturum aynı dalda kalır. Birleştirme yalnızca seçilen yerel hedef dalı günceller.")));
  let preview = null, revision = 0, applying = false;
  let submit;
  modal(tr("Hedef dala birleştir"), box, async () => {
    if (!preview || applying) throw Error(tr("Önce geçerli bir hedef dal seç."));
    applying = true; target.disabled = true;
    try {
      const result = await api("git", "merge_target_apply", { ...context, target: preview.target, stamp: preview.stamp });
      if (!result.merged) {
        preview = null;
        files.open = true;
        files.replaceChildren(el("summary", "", tr("Çakışan dosyalar")), ...result.conflicts.map(name => el("code", "merge-file", name)));
        const recover = button(tr("Çakışmaları bu oturumda çöz"), () => {});
        recover.onclick = busy(recover, async () => {
          applying = true; target.disabled = true;
          try {
            const resolution = await api("git", "merge_target_resolve", {
              ...context, target: result.target, stamp: result.stamp,
            });
            if (box.isConnected && $("#dialog").open) closeModal();
            if (context.projectId === projectId && context.sessionId === focusId)
              await setChangesMode("git");
            toast(tr(resolution.conflicts.length
              ? "Dosyaları bu oturumda çözerek birleştirmeyi tamamla. Sonra hedef dala birleştirmeyi yeniden dene."
              : "Bu oturumdaki birleştirme sonucunu kontrol et. Ardından hedef dala birleştirmeyi yeniden dene."));
          } finally { applying = false; target.disabled = false; }
        });
        recovery.replaceChildren(recover);
        throw Error(tr("Çakışma bulundu; hedef dal değiştirilmedi. Çakışmaları bu oturumda çözebilirsin."));
      }
      toast(tr("{source} → {target} birleştirildi. Kaynak oturum korundu.", { source: catalog.source, target: result.target }));
      await refreshChanges();
    } catch (e) {
      // A failed/stale application must be reviewed again before another attempt.
      preview = null;
      throw e;
    } finally {
      applying = false; target.disabled = false;
      // modal()'s busy wrapper re-enables submit; keep it blocked until a fresh preview.
      setTimeout(() => { if (submit?.isConnected && !preview) submit.disabled = true; }, 0);
    }
  }, tr("Birleştir"));
  submit = $("#dialog-footer .primary");
  const load = async () => {
    if (applying) return;
    const current = ++revision;
    preview = null; submit.disabled = true;
    status.removeAttribute("title");
    recovery.replaceChildren(); files.replaceChildren();
    box.querySelectorAll(".dialog-error").forEach(node => node.remove());
    $("#dialog-body > .dialog-error")?.remove();
    direction.textContent = catalog.source + " → " + target.value;
    if (!target.value) { status.textContent = tr("Birleştirilecek başka bir yerel dal yok."); return; }
    status.textContent = tr("Birleştirme kontrol ediliyor…");
    try {
      const result = await api("git", "merge_target_preview", { ...context, target: target.value });
      if (current !== revision || !box.isConnected) return;
      if (result.source !== catalog.source) throw Error(tr("Kaynak dal değişti. Birleştirme penceresini yeniden aç."));
      status.textContent = result.unchanged ? tr("Kaynak değişiklikler hedef dalda zaten var.")
        : tr("Kaynak commit: {commits} · Değişen dosya: {files}", { commits: result.commits, files: result.files.length });
      if (result.directory) { status.title = result.directory; }
      if (result.files.length) files.append(el("summary", "", tr("Kaynak dalın değişiklikleri")), ...result.files.map(name => el("code", "merge-file", name)));
      preview = result; submit.disabled = result.unchanged;
    } catch (e) { if (current === revision && box.isConnected) status.textContent = uiError(e); }
  };
  target.onchange = load;
  const refresh = button(tr("Yeniden kontrol et"), load, "quiet");
  box.insertBefore(refresh, files);
  await load();
}

$("#git-more").onclick = () => {
  if (!gitState?.available) return;
  const box = el("div");
  for (const [id, label] of [
    ["branch", tr("Yeni dal")],
    ["switch", tr("Dal değiştir")],
    ["merge_target", tr("Hedef dala birleştir")],
    ["merge", tr("Bu dala başka dalı al")],
    ["pr", tr("Taslak PR oluştur")],
    ["merge_continue", tr("Birleştirmeyi tamamla")],
    ["merge_abort", tr("Birleştirmeyi iptal et")],
  ])
    box.append(button(label, () => id === "merge_target" ? mergeTargetDialog() : gitForm(id)));
  modal(tr("Git işlemleri"), box);
};
function gitForm(action) {
  if (!gitState?.available) return;
  const context = ctx(), stamp = gitState.stamp;
  const choices = select(
    (gitState.branches || []).map((b) => ({ id: b.name, label: b.name })),
  );
  const text = input(),
    body = el("textarea");
  let content,
    request = {};
  if (action === "branch") content = field(tr("Yeni dal adı"), text);
  else if (action === "pr") {
    text.placeholder = tr("PR başlığı");
    body.placeholder = tr("Açıklama");
    content = el("div");
    content.append(
      field(tr("Başlık"), text),
      field(tr("Hedef dal"), choices),
      field(tr("Açıklama"), body),
    );
  } else if (["merge_continue", "merge_abort"].includes(action))
    content = el(
      "p",
      "help",
      action === "merge_abort"
        ? tr("Devam eden Git birleştirmesi iptal edilecek.")
        : tr("Çözümlenmiş dosyalarla birleştirme tamamlanacak."),
    );
  else
    content = field(
      action === "merge" ? tr("Birleştirilecek dal") : tr("Dal"),
      choices,
    );
  modal(
    "Git · " + action,
    content,
    async () => {
      request =
        action === "branch"
          ? { name: text.value }
          : action === "pr"
            ? { title: text.value, body: body.value, base: choices.value }
            : action === "switch"
              ? { name: choices.value }
              : { target: choices.value };
      const r = await api("git", action, {
        ...context,
        stamp,
        ...request,
      });
      toast(r.output || tr("İşlem tamamlandı"));
      await refreshChanges();
    },
    tr("Uygula"),
  );
}
async function resolveConflict(file, context, stamp, token) {
  const revision = ++changeRevision;
  const data = await api("git", "conflict_details", { ...context, path: file.path });
  if (token !== panelGeneration || revision !== changeRevision || $("#dialog").open) return;
  const choice = select([
      ...(data.text === null ? [] : [{ id: "manual", label: tr("Elle düzenle") }]),
      { id: "ours", label: tr("Bizim sürümümüz") },
      { id: "theirs", label: tr("Gelen sürüm") },
    ]),
    editor = el("textarea");
  editor.value = data.text ?? "";
  editor.style.cssText = "width:100%;height:350px;font-family:Consolas";
  choice.onchange = () => { editor.hidden = choice.value !== "manual"; };
  choice.onchange();
  modal(
    tr("Çakışmayı çöz · ") + file.path,
    [choice, editor],
    async () => {
      await api("git", "conflict_resolve", {
        ...context,
        stamp,
        path: file.path,
        choice: choice.value,
        text: editor.value,
        fileStamp: data.hash,
      });
      await refreshChanges();
    },
    tr("Çöz ve hazırla"),
  );
}
async function loadHistory(context = ctx(), token = panelGeneration) {
  const revision = ++historyRevision;
  clearReview();
  $("#history-files").replaceChildren();
  const root = $("#git-history");
  root.replaceChildren(el("p", "help", tr("Yükleniyor…")));
  const from = $("#history-from"), to = $("#history-to"), swap = $("#history-swap");
  from.disabled = to.disabled = swap.disabled = true;
  const history = await api("git", "history", {
    ...context,
    branch: $("#history-branch").value,
  });
  if (token !== panelGeneration || revision !== historyRevision) return;
  root.replaceChildren();
  const hashes = new Set(history.map((commit) => commit.hash));
  if (!hashes.has(selectedCommit)) selectedCommit = history[0]?.hash ?? null;
  if (!hashes.has(baseCommit) || baseCommit === selectedCommit) baseCommit = null;
  const options = (control, first) => {
    control.replaceChildren(...(first ? [first] : []),
      ...history.map((commit) =>
        new Option(commit.hash.slice(0, 7) + " · " + commit.subject, commit.hash)));
    control.disabled = !history.length;
  };
  options(from, new Option(tr("Önceki commit"), ""));
  options(to);
  const selectCommits = async (selected, base = null) => {
    if (token !== panelGeneration || revision !== historyRevision) return;
    selectedCommit = selected;
    baseCommit = base === selected ? null : base;
    from.value = baseCommit || "";
    to.value = selectedCommit || "";
    swap.disabled = !baseCommit;
    for (const row of root.children) {
      row.classList.toggle("active", row.dataset.hash === selectedCommit);
      row.classList.toggle("base", row.dataset.hash === baseCommit);
    }
    const parent = history.find((commit) => commit.hash === selectedCommit)?.parents?.[0];
    if (selectedCommit) await showCommitReview(context, token, parent);
  };
  to.onchange = () => selectCommits(to.value, from.value).catch(error);
  from.onchange = () => selectCommits(to.value, from.value).catch(error);
  swap.onclick = () => selectCommits(from.value, to.value).catch(error);
  let lanes = [];
  const colors = ["var(--accent)", "var(--project-0-ink)", "var(--project-1-ink)", "var(--project-2-ink)", "var(--project-3-ink)"];
  for (const commit of history) {
    const previous = [...lanes];
    let lane = lanes.indexOf(commit.hash);
    if (lane < 0) {
      lane = lanes.length;
      lanes.push(commit.hash);
    }
    const pointLane = lane;
    lanes.splice(lane, 1);
    const parents = commit.parents || [];
    for (let i = 0; i < parents.length; i++)
      if (!lanes.includes(parents[i]))
        lanes.splice(Math.min(pointLane + i, lanes.length), 0, parents[i]);
    const row = button("", (e) => {
      $("#git-history-picker").open = false;
      return e.ctrlKey && selectedCommit && selectedCommit !== commit.hash
        ? selectCommits(selectedCommit, commit.hash) : selectCommits(commit.hash);
    }, "history-row");
    row.dataset.hash = commit.hash;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute(
      "width",
      Math.max(32, (Math.max(previous.length, lanes.length) + 1) * 14),
    );
    svg.setAttribute("height", "38");
    const line = (x1, y1, x2, y2, color) => {
      const n = document.createElementNS(svg.namespaceURI, "path");
      n.setAttribute("d", `M${x1} ${y1} L${x2} ${y2}`);
      n.setAttribute("stroke", color);
      n.setAttribute("stroke-width", "2");
      n.setAttribute("fill", "none");
      svg.append(n);
    };
    previous.forEach((h, i) => {
      if (h === commit.hash)
        line(
          10 + i * 14,
          0,
          10 + pointLane * 14,
          19,
          colors[i % colors.length],
        );
      else {
        const after = lanes.indexOf(h);
        if (after >= 0)
          line(10 + i * 14, 0, 10 + after * 14, 38, colors[i % colors.length]);
      }
    });
    for (const parent of parents) {
      const at = lanes.indexOf(parent);
      line(
        10 + pointLane * 14,
        19,
        10 + at * 14,
        38,
        colors[pointLane % colors.length],
      );
    }
    const dot = document.createElementNS(svg.namespaceURI, "circle");
    dot.setAttribute("cx", 10 + pointLane * 14);
    dot.setAttribute("cy", "19");
    dot.setAttribute("r", "4");
    dot.setAttribute("fill", colors[pointLane % colors.length]);
    svg.append(dot);
    const subject = el("span", "subject");
    if (commit.refs) subject.append(el("span", "ref-tag", commit.refs));
    subject.append(document.createTextNode(commit.subject || ""));
    row.append(svg, subject, el("small", "", commit.hash.slice(0, 7)));
    row.title = commit.subject + "\n" + commit.author + " · " + commit.date;
    root.append(row);
  }
  if (!history.length) root.append(el("p", "empty", tr("Commit geçmişi boş.")));
  await selectCommits(selectedCommit, baseCommit);
}
$("#history-branch").onchange = () => refreshChanges().catch(error);
async function showCommitReview(context, token, parent) {
  clearReview();
  const revision = changeRevision;
  const selected = selectedCommit, base = baseCommit;
  const args = { ...context, commit: selected, from: base };
  const list = $("#history-files");
  list.replaceChildren(el("p", "help", tr("Dosyalar karşılaştırılıyor…")));
  const rows = await api("git", "commit_files", args);
  if (token !== panelGeneration || revision !== changeRevision) return;
  const comparison = ((base || parent)?.slice(0, 8) || tr("Boş ağaç")) +
    " → " + selected.slice(0, 8);
  const entries = [];
  list.replaceChildren();
  for (const item of rows) {
    const open = (row) => showReview({ kind: "history", path: item.path }, row,
      comparison, () => api("git", "commit_diff", { ...args, path: item.path }), token);
    const row = reviewFileRow(item, open);
    list.append(row);
    entries.push({ item, row, open });
  }
  if (!rows.length) list.append(el("p", "empty", tr("Dosya farkı yok.")));
  await openReviewEntry(entries, "history");
}

async function openLink(source, target) {
  if (!source) {
    source = focusId;
  }
  const candidates = projectSessions().filter((s) => s.id !== source),
    choice = select(
      [
        { id: "", label: tr("Hedef oturum seç") },
        ...candidates.map((s) => ({
          id: s.id,
          label: s.name + " · " + names[s.provider],
        })),
      ],
      target,
    ),
    existing = db.links.find((l) => l.source === source && l.target === target),
    read = check(tr("Konuşma geçmişini okuyabilsin")),
    files = check(tr("Dosyalarını okuyabilsin")),
    work = check(tr("Bu oturumdan iş isteyebilsin")),
    status = el("p", "link-reapproval"),
    unlink = button(
      tr("Bağlantıyı kes"),
      async () => {
        await api("app", "unlink", { id: current.id });
        closeModal();
        await sync();
      },
      "danger",
    ),
    box = el("div");
  let current = existing;
  choice.disabled = Boolean(existing);
  status.textContent = tr("Bu bağlantıdaki bir oturumun konuşması değişti. İzinleri yeniden onayla.");
  box.append(
    el(
      "p",
      "help",
      (session(source)?.name || tr("Oturum")) +
        tr(" → seçilen oturum. İzin tek yönlüdür; dosyalar ortak hale gelmez."),
    ),
    field(tr("Hedef oturum"), choice),
    status,
    read.label,
    files.label,
    work.label,
    unlink,
  );
  modal(tr("Oturum bağlantısı"), box, async () => {
    await api("app", "link", {
      source,
      target: choice.value,
      read: read.input.checked,
      files: files.input.checked,
      work: work.input.checked,
    });
    await sync();
  });
  const save = $("#dialog-footer .primary");
  function updateTarget() {
    current = db.links.find((l) => l.source === source && l.target === choice.value);
    read.input.checked = current?.read ?? true;
    files.input.checked = current?.files ?? false;
    work.input.checked = current?.work ?? false;
    status.hidden = !current?.needsReapproval;
    unlink.hidden = !current;
    save.disabled = !choice.value;
    save.textContent = tr(current?.needsReapproval ? "Yeniden onayla" : "Kaydet");
  }
  choice.onchange = updateTarget;
  updateTarget();
}
function renderLinks() {
  const box = $("#links-list");
  box.replaceChildren();
  for (const l of db.links.filter(
    (l) => l.source === focusId || l.target === focusId,
  )) {
    const card = el("article", "link-card");
    card.append(
      el("h3", "", session(l.source)?.name + " → " + session(l.target)?.name),
      el(
        "p",
        "muted",
        [
          l.read ? tr("Konuşma okuma") : "",
          l.files ? tr("Dosya okuma") : "",
          l.work ? tr("İş isteme") : "",
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    );
    if (l.needsReapproval) card.append(el("p", "link-reapproval", tr("Yeniden onay gerekli")));
    const row = el("div", "row");
    row.append(
      button(tr("İzinler"), () => openLink(l.source, l.target)),
      button(tr("Oturuma git"), () => selectSession(l.target, true)),
      button(
        tr("Bağlantıyı kes"),
        async () => {
          await api("app", "unlink", { id: l.id });
          await sync();
        },
        "quiet",
      ),
    );
    card.append(row);
    box.append(card);
  }
  if (!box.childNodes.length)
    box.append(el("p", "help", tr("Bu oturumun henüz bağlantısı yok.")));
  const jobs = $("#jobs-list");
  jobs.replaceChildren();
  for (const j of db.jobs.filter(
    (j) => j.source === focusId || j.target === focusId,
  )) {
    const card = el("article", "job-card");
    card.append(
      el(
        "strong",
        "",
        session(j.source)?.name + " → " + session(j.target)?.name,
      ),
      el("span", "badge", j.state),
      el("pre", "", j.instruction),
    );
    if (j.result) card.append(el("pre", "", j.result));
    if (j.state === "pending") {
      card.append(
        button(tr("Kabul et · taslağa ekle"), async () => {
          selectSession(j.target, true);
          const view = draftTarget(j.target);
          const runId = view.runId;
          view.term.options.disableStdin = true;
          try {
            const result = await api("app", "job", { id: j.id, decision: "accept", runId });
            if (view.runId === runId) view.inputDraft = result.text;
            view.term.focus();
            if (result.saved) {
              toast(tr("Görev taslağa eklendi. Göndermek için terminalde Enter’a bas."));
            } else {
              toast(tr("Taslak eklendi ancak istek durumu diske kaydedilemedi."), true);
            }
          } finally {
            view.term.options.disableStdin = false;
          }
          await sync();
        }),
        button(
          tr("İptal"),
          () => api("app", "job", { id: j.id, decision: "cancel" }),
          "quiet",
        ),
      );
    }
    jobs.append(card);
  }
}
$("#link-add").onclick = () => openLink(focusId).catch(error);

function paintBrowserPermission() {
  const enabled = session(focusId)?.browserAccess !== false;
  $("#browser-access").textContent = enabled
    ? tr("Ajan erişimi açık")
    : tr("Ajan erişimi kapalı");
  $("#browser-access").classList.toggle("selected", enabled);
}
function paintPreview(id, view) {
  const state = previews[id]?.state;
  view.preview.hidden = session(id)?.login === true;
  view.preview.textContent =
    { starting: tr("◌ Önizleme"), ready: tr("● Önizleme"), error: tr("! Önizleme") }[
      state
    ] || tr("▶ Önizleme");
  view.preview.title =
    {
      starting: tr("Sunucu bekleniyor · Ayrıntıları göster"),
      ready: tr("Önizleme hazır · Ayrıntıları göster"),
      error: tr("Önizleme hatası · Ayrıntıları göster"),
    }[state] || tr("Bu oturumun uygulamasını tarayıcıda önizle");
  view.preview.classList.toggle("selected", state === "ready");
  view.preview.classList.toggle("danger", state === "error");
}

async function startPreview(id, settings) {
  const run = await api("preview", "start", { sessionId: id, settings });
  previews[id] = run;
  const view = views.get(id);
  if (view) paintPreview(id, view);
}

async function usePreview(id) {
  const s = session(id);
  const run = await api("preview", "status", { sessionId: id });
  if (!s) return;
  if (run?.state === "starting" || run?.state === "ready") {
    const info = el("p", "help", tMessage(run.message) + "\n" + run.url);
    const box = el("div");
    const output = el("pre", "preview-output", run.log);
    const show = button(tr("Tarayıcıda göster"), async () => {
      await api("preview", "open", { sessionId: id });
      closeModal();
      selectSession(id);
      await openPanel("browser");
    });
    show.disabled = run.state !== "ready";
    const stop = button(
      tr("Önizlemeyi durdur"),
      async () => {
        await api("preview", "stop", { sessionId: id, runId: run.runId });
        closeModal();
      },
      "danger",
    );
    box.append(info, el("div", "row"), output);
    box.children[1].append(show, stop);
    modal(s.name + tr(" · Önizleme"), box);
    const refresh = async () => {
      const current = await api("preview", "status", { sessionId: id });
      if (!box.isConnected || !$("#dialog").open) return;
      info.textContent = tMessage(current.message) + "\n" + current.url;
      output.textContent = current.log;
      show.disabled = current.state !== "ready";
      stop.disabled = !["starting", "ready"].includes(current.state);
    };
    const timer = setInterval(() => refresh().catch(error), 750);
    $("#dialog").addEventListener("close", () => clearInterval(timer), {
      once: true,
    });
    return;
  }
  if (s.preview && (!run || run.state === "stopped")) {
    try {
      await startPreview(id, undefined);
      return;
    } catch (e) {
      previewSettings(s, uiError(e));
      return;
    }
  }
  previewSettings(s, run?.state === "error" ? tMessage(run.message) : "", run?.log);
}

function previewSettings(s, message = "", output = "") {
  const command = input(
    s.preview?.command,
    tr("Örn. dotnet run --urls http://127.0.0.1:5080"),
  );
  const address = input(s.preview?.url, "http://127.0.0.1:5080/");
  const fields = [
    el(
      "p",
      "form-note",
      tr(/Mac/.test(navigator.platform) ? "Komut bu oturumun çalışma alanında zsh ile çalışır. Adres ve port, komutun açtığı yerel sunucuyla aynı olmalı." : "Komut bu oturumun çalışma alanında PowerShell ile çalışır. Adres ve port, komutun açtığı yerel sunucuyla aynı olmalı."),
    ),
    field(tr("Önizleme komutu"), command),
    field(tr("Yerel adres"), address),
  ];
  if (message) fields.push(el("p", "dialog-error", message));
  if (output) fields.push(el("pre", "preview-output", output));
  modal(
    s.name + tr(" · Önizleme"),
    fields,
    () => startPreview(s.id, { command: command.value, url: address.value }),
    tr("Önizlemeyi başlat"),
  );
}

let traceDialog = null;
const traceLabels = {
  open: tr("Sayfa açma"),
  click: tr("Tıklama"),
  double_click: tr("Çift tıklama"),
  right_click: tr("Sağ tıklama"),
  hover: tr("Üzerine gelme"),
  fill: tr("Alan doldurma"),
  type: tr("Metin yazma"),
  select: tr("Seçenek seçme"),
  check: tr("Onay kutusu"),
  key: tr("Tuşa basma"),
  scroll: tr("Kaydırma"),
  drag: tr("Sürükleme"),
  wait: tr("Bekleme"),
  text_contains: tr("Metin kontrolü"),
  text_absent: tr("Metnin yokluğunu kontrol et"),
  url_contains: tr("Adres kontrolü"),
};

async function renderTrace(dialog) {
  const revision = ++dialog.revision;
  const steps = await api("browser", "trace", { sessionId: dialog.sid });
  if (
    traceDialog !== dialog ||
    revision !== dialog.revision ||
    !dialog.list.isConnected
  )
    return;
  dialog.clear.disabled = steps.length === 0;
  dialog.list.replaceChildren(...traceRows(dialog.sid, steps));
  dialog.empty.hidden = steps.length > 0;
}
function traceRows(sid, steps) {
  return steps.map((step) => {
    const row = el("li", "trace-step");
    const title = el(
      "strong",
      "",
      traceLabels[step.operation] || tr("Tarayıcı işlemi"),
    );
    if (step.detail) title.textContent += " · " + step.detail;
    const status = el(
      "span",
      "trace-state",
      step.passed
        ? step.kind === "assert"
          ? tr("✓ Doğrulandı")
          : tr("✓ Tamamlandı")
        : tr("× Başarısız"),
    );
    status.classList.toggle("failed", !step.passed);
    const header = el("div", "row");
    header.append(title, status);
    row.append(
      header,
      el(
        "small",
        "",
        [
          new Date(step.time).toLocaleString(uiLocale),
          step.durationMs + " ms",
          step.url,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    );
    if (step.hasImage) {
      const imageButton = button(
        tr("Hata ekranını göster"),
        async () => {
          const data = await api("browser", "trace_image", {
            sessionId: sid,
            stepId: step.id,
          });
          if (!data || !row.isConnected) return;
          const image = el("img", "trace-image");
          image.alt = tr("Başarısız tarayıcı adımının ekran görüntüsü");
          image.src = data;
          imageButton.replaceWith(image);
        },
        "quiet",
      );
      row.append(imageButton);
    }
    return row;
  });
}
async function loadSummaryTrace(sid, token) {
  const revision = ++summaryTraceRevision;
  const current = () =>
    token === panelGeneration && revision === summaryTraceRevision;
  const count = $("#summary-trace-count");
  try {
    const { steps, passed, failed, total } = await api(
      "browser",
      "trace_summary",
      { sessionId: sid },
    );
    if (!current()) return;
    const checks = steps.filter((step) => step.kind === "assert");
    const verification = passed + failed
      ? tr("{passed} başarılı · {failed} başarısız", { passed, failed })
      : tr("Henüz doğrulama yok");
    count.textContent = total
      ? verification + " · " + countLabel(total, "{count} tarayıcı adımı") +
        (total > steps.length ? countLabel(steps.length, " · son {count} adım listeleniyor") : "")
      : tr("Henüz kayıtlı tarayıcı adımı yok.");
    $("#summary-trace").replaceChildren(...traceRows(sid, checks.reverse()));
    $("#summary-all-trace").disabled = steps.length === 0;
  } catch (e) {
    if (current()) count.textContent = tr("Tarayıcı adımları alınamadı. ") + uiError(e);
  }
}
async function openTrace(sid) {
  if (!sid) return;
  const box = el("div");
  const list = el("ol", "trace-list");
  const empty = el(
    "p",
    "help",
    tr("Bu oturumda henüz ajan tarafından kaydedilmiş test adımı yok."),
  );
  const clear = button(
    tr("Adımları temizle"),
    async () => {
      await api("browser", "trace_clear", { sessionId: sid });
      await renderTrace(dialog);
    },
    "quiet",
  );
  const dialog = { sid, list, empty, clear, revision: 0 };
  box.append(clear, empty, list);
  modal((session(sid)?.name || tr("Tarayıcı")) + tr(" · Test adımları"), box);
  traceDialog = dialog;
  $("#dialog").addEventListener(
    "close",
    () => {
      if (traceDialog === dialog) traceDialog = null;
    },
    { once: true },
  );
  await renderTrace(dialog);
}
$("#browser-trace").onclick = () => openTrace(focusId).catch(error);

async function loadBrowser() {
  $("#browser-trace").disabled = !focusId;
  if (!focusId) {
    browserPage = null;
    browserTabs = [];
    paintBrowserTabs();
    hideBrowser();
    return;
  }
  const sid = focusId,
    result = await api("browser", "tabs", { sessionId: sid });
  if (sid !== focusId) return;
  browserTabs = result.tabs;
  browserPage =
    browserTabs.find((t) => t.id === result.active) || browserTabs[0] || null;
  paintBrowserTabs();
  if (browserPage) {
    $("#address").value = browserPage.url;
    $("#browser-mode").value = browserPage.mode;
    paintPick();
    scheduleViewport();
  } else {
    $("#address").value = "";
    $("#picked").hidden = true;
    hideBrowser();
    $("#browser-surface").replaceChildren(
      el("div", "empty", tr("Bir web adresi aç.")),
    );
  }
}
function paintBrowserTabs() {
  const box = $("#browser-tabs");
  box.replaceChildren();
  for (const t of browserTabs) {
    const b = button(
      "",
      async () => {
        await api("browser", "activate", { sessionId: focusId, pageId: t.id });
        jsonVisible = false;
        await loadBrowser();
      },
      browserPage?.id === t.id ? "selected" : "",
    );
    const label = el("span", "label", t.title || t.url);
    label.title = t.url;
    const close = el("span", "close", "×");
    close.title = tr("Sekmeyi kapat");
    close.onclick = async (e) => {
      e.stopPropagation();
      try {
        await api("browser", "close", { sessionId: t.sessionId, pageId: t.id });
        await loadBrowser();
      } catch (e) {
        error(e);
      }
    };
    b.append(label, close);
    box.append(b);
  }
  const add = button(
    "+",
    () => {
      browserPage = null;
      jsonVisible = false;
      paintBrowserTabs();
      $("#address").value = "";
      $("#address").focus();
      hideBrowser();
      $("#browser-surface").replaceChildren(
        el("div", "empty", tr("Yeni sekme için bir adres gir.")),
      );
    },
    "icon quiet",
    tr("Yeni sekme"),
  );
  add.style.marginLeft = "auto";
  box.append(add);
}
async function openAddress(forceMode) {
  if (!focusId) throw Error(tr("Önce bir oturum seç"));
  const sid = focusId,
    mode = forceMode || $("#browser-mode").value;
  $("#browser-notice").textContent = tr("Sayfa açılıyor…");
  const p = await api("browser", "open", {
    sessionId: sid,
    pageId: browserPage?.id,
    url: $("#address").value,
    mode,
    newTab: !browserPage || browserPage.mode !== mode,
  });
  if (sid !== focusId) return;
  browserPage = p;
  jsonVisible = false;
  browserJson = null;
  await loadBrowser();
  setTimeout(() => pollBrowser().catch(() => {}), 700);
}
$("#browser-open").onclick = busy($("#browser-open"), () => openAddress());
$("#address").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("#browser-open").click();
});
$("#browser-chrome").onclick = busy($("#browser-chrome"), () =>
  openAddress("chrome"),
);
$("#browser-safari").hidden = !/Mac/.test(navigator.platform);
$("#browser-safari").onclick = busy($("#browser-safari"), async () => {
  if (!focusId) throw Error(tr("Önce bir oturum seç"));
  await api("browser","external",{sessionId:focusId,browser:"safari",url:$("#address").value || browserPage?.url || ""});
  const notice=tr("Sayfa Safari’de açıldı. Öğe seçme ve otomasyon için dahili tarayıcıyı veya Chrome’u kullan.");
  $("#browser-notice").textContent=notice;toast(notice);
});
$("#browser-session").onchange = (e) => selectSession(e.target.value);
$("#browser-mode").onchange = () => {
  if (browserPage && $("#address").value) openAddress().catch(error);
};
$("#browser-access").onclick = async () => {
  if (!focusId) return;
  try {
    await api("app", "session_patch", {
      id: focusId,
      browserAccess: session(focusId).browserAccess === false,
    });
    await sync();
  } catch (e) {
    error(e);
  }
};
for (const a of ["back", "forward", "reload"])
  $("#browser-" + a).onclick = async () => {
    try {
      if (!browserPage) return;
      await api("browser", a, { sessionId: focusId, pageId: browserPage.id });
      setTimeout(() => pollBrowser().catch(() => {}), 350);
    } catch (e) {
      error(e);
    }
  };
let pickBusy = false;
async function setPicker(cancel = false) {
  const p = browserPage;
  if (!p) throw Error(tr("Önce bir sayfa aç"));
  if (pickBusy) return;
  pickBusy = true;
  $("#browser-pick").disabled = true;
  try {
    if (!cancel && !p.picking) {
      jsonVisible = false;
      scheduleViewport();
      await new Promise((r) => setTimeout(r, 100));
    }
    const result = await api(
      "browser",
      cancel || p.picking ? "cancel_pick" : "pick",
      { sessionId: focusId, pageId: p.id },
    );
    if (browserPage?.id === p.id) browserPage = result;
  } finally {
    pickBusy = false;
    $("#browser-pick").disabled = false;
    paintPick();
  }
}
$("#browser-pick").onclick = () => setPicker().catch(error);
function paintPick() {
  const picking = browserPage?.picking === true;
  $("#browser-pick").textContent = picking ? tr("× Seçimi iptal et") : tr("✧ Öğe seç");
  $("#browser-pick").setAttribute("aria-pressed", String(picking));
  $("#browser-pick").classList.toggle("selected", picking);
  const p = browserPage?.picked;
  $("#picked").hidden = !p;
  if (p) $("#picked-label").textContent = p.selector || tr("Seçili öğe");
  $("#browser-notice").textContent = browserPage?.loadError
    ? tr(browserPage.loadError)
    : browserPage?.loadNotice
      ? tr(browserPage.loadNotice)
    : browserPage?.picking
    ? tr("Sayfada bir öğeye tıkla. İptal: Esc veya Seçimi iptal et.")
    : browserPage?.mode === "chrome"
      ? tr("Chrome penceresi bağlı.")
      : tr("Önizleme hazır.");
}
$("#clear-pick").onclick = busy($("#clear-pick"), async () => {
  const p = browserPage;
  if (!p?.picked) return;
  const result = await api("browser", "clear_pick", {
    sessionId: focusId,
    pageId: p.id,
    pickId: p.picked.id,
  });
  if (browserPage?.id === p.id) {
    browserPage = result;
    paintPick();
  }
});
function draftTarget(id) {
  const v = views.get(id);
  if (!active(id) || !v?.ready || !v.runId)
    throw Error(tr("Bu oturumun terminalini önce başlat"));
  if (
    v.hasPendingInput() || v.inputDraft.trim() ||
    v.term.options.disableStdin ||
    ["working", "permission"].includes(status(id).key)
  )
    throw Error(tr("Ajanın hazır olmasını bekle ve giriş taslağını temizle"));
  return v;
}
async function pasteDraft(id, text) {
  const v = draftTarget(id);
  await api("terminal", "write", {
    id,
    runId: v.runId,
    data: "\x1b[200~" + text.replace(/[\x00-\x1f\x7f]/g, " ") + "\x1b[201~",
  });
  v.inputDraft = text;
  v.term.focus();
}
$("#attach-pick").onclick = busy($("#attach-pick"), async () => {
  if (!browserPage?.picked) return;
  const context = await api("browser", "attachment", {
    sessionId: focusId,
    pageId: browserPage.id,
    pickId: browserPage.picked.id,
  });
  await pasteDraft(
    focusId,
    tr(
      "{url} sayfasındaki {selector} öğesini incele. HTML ve stil bağlamı {contextFile} dosyasında, ekran görüntüsü ise {screenshot} dosyasında.",
      context,
    ),
  );
  toast(tr("Seçim terminale taslak olarak eklendi. Göndermek için Enter’a bas."));
});
let browserPollBusy = false,
  viewportTimer,
  inspectedDocument = null;
async function pollBrowser() {
  if (
    browserPollBusy ||
    !browserPage ||
    panel !== "browser" ||
    $("dialog[open]") ||
    document.body.classList.contains("no-right")
  )
    return;
  browserPollBusy = true;
  const sid = focusId,
    pid = browserPage.id;
  try {
    const p = await api("browser", "poll", { sessionId: sid, pageId: pid });
    if (focusId !== sid || browserPage?.id !== pid) return;
    const changed = browserPage.url !== p.url;
    browserPage = p;
    const at = browserTabs.findIndex((t) => t.id === pid);
    if (at >= 0) browserTabs[at] = p;
    paintPick();
    if (document.activeElement !== $("#address")) $("#address").value = p.url;
    if (changed) paintBrowserTabs();
    if (p.loadError) {
      inspectedDocument = null;
      browserJson = null;
      jsonVisible = false;
      paintJson();
      scheduleViewport();
      return;
    }
    if (
      !p.picking &&
      !p.picked &&
      (inspectedDocument !== p.id + p.url || changed)
    ) {
      const data = await api("browser", "response", {
        sessionId: sid,
        pageId: pid,
      });
      if (focusId !== sid || browserPage?.id !== pid) return;
      inspectedDocument = p.id + p.url;
      if (data.json !== null && data.json !== undefined) {
        browserJson = { value: data.json, raw: data.text };
        jsonVisible = true;
        paintJson();
        scheduleViewport();
      } else if (changed) {
        browserJson = null;
        jsonVisible = false;
        paintJson();
        scheduleViewport();
      }
    }
  } finally {
    browserPollBusy = false;
  }
}
function paintJson() {
  $("#json-toolbar").hidden = !browserJson;
  $("#json-view").hidden = !browserJson || !jsonVisible;
  $("#browser-surface").hidden = !!browserJson && jsonVisible;
  $("#json-pretty").classList.toggle("selected", jsonPretty);
  $("#json-raw").classList.toggle("selected", !jsonPretty);
  if (!browserJson) return;
  const text = jsonPretty
    ? JSON.stringify(browserJson.value, null, 2)
    : browserJson.raw;
  const target = $("#json-view");
  target.replaceChildren();
  if (!jsonPretty) {
    target.textContent = text;
    return;
  }
  const regex =
    /("(?:\\u[0-9a-fA-F]{4}|\\[^u]|[^\\"])*"\s*:?)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/g;
  let pos = 0;
  for (const m of text.matchAll(regex)) {
    target.append(document.createTextNode(text.slice(pos, m.index)));
    target.append(
      el(
        "span",
        m[1]
          ? m[0].endsWith(":")
            ? "json-key"
            : "json-string"
          : m[2]
            ? "json-number"
            : m[3] === "null"
              ? "json-null"
              : "json-bool",
        m[0],
      ),
    );
    pos = m.index + m[0].length;
  }
  target.append(document.createTextNode(text.slice(pos)));
}
$("#json-pretty").onclick = () => {
  jsonPretty = true;
  jsonVisible = true;
  paintJson();
  scheduleViewport();
};
$("#json-raw").onclick = () => {
  jsonPretty = false;
  jsonVisible = true;
  paintJson();
  scheduleViewport();
};
$("#json-copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(
      jsonPretty ? JSON.stringify(browserJson.value, null, 2) : browserJson.raw,
    );
    toast(tr("Cevap kopyalandı"));
  } catch (e) {
    error(e);
  }
};
$("#json-page").onclick = () => {
  jsonVisible = !jsonVisible;
  paintJson();
  scheduleViewport();
};
async function hideBrowser() {
  try {
    await api("browser", "hide");
  } catch {}
}
function browserViewportBounds() {
  const surface=$("#browser-surface").getBoundingClientRect();
  const panel=$("#panel-browser").getBoundingClientRect();
  const lower=$(".browser-lower").getBoundingClientRect();
  const x=Math.max(0,surface.left,panel.left,lower.left),y=Math.max(0,surface.top,panel.top,lower.top);
  const right=Math.min(innerWidth,surface.right,panel.right,lower.right),bottom=Math.min(innerHeight,surface.bottom,panel.bottom,lower.bottom);
  const width=right-x,height=bottom-y;
  return [x,y,width,height].every(Number.isFinite)&&width>=1&&height>=1?{x,y,width,height}:null;
}
let scheduledViewport = null;
function scheduleViewport() {
  clearTimeout(viewportTimer);
  if(!scheduledViewport) {
    const request={};
    request.promise=new Promise(resolve=>{request.resolve=resolve;});
    scheduledViewport=request;
  }
  const request=scheduledViewport;
  viewportTimer = setTimeout(async () => {
      scheduledViewport=null;
      try {
        paintJson();
        if (
          !browserPage ||
          panel !== "browser" ||
          $("dialog[open]") ||
          document.body.classList.contains("no-right") ||
          jsonVisible
        ) {
          await hideBrowser();
          return;
        }
        if (browserPage.mode === "chrome") {
          await hideBrowser();
          $("#browser-surface").replaceChildren(
            el(
              "div",
              "empty",
              tr("Sayfa bilgisayarındaki Chrome penceresinde açık. Öğe seçmek için “Öğe seç” düğmesine basıp Chrome’da öğeye tıkla."),
            ),
          );
          return;
        }
        const bounds=browserViewportBounds();
        if(!bounds){await hideBrowser();return;}
        await api("browser", "viewport", {
          sessionId: focusId,
          pageId: browserPage.id,
          ...bounds,
          visible: true,
        });
      } catch {
      } finally {
        request.resolve();
      }
    }, 50);
  return request.promise;
}

// xterm's default width table predates newer emoji. A one-cell difference
// shifts cursor-relative TUI redraws even with the exact same PTY byte stream.
let terminalUnicode;
function configureTerminalWidths(ranges) {
  const widths = new Uint8Array(0x110000).fill(1);
  for (const [first, end, width] of ranges) widths.fill(width, first, end);
  terminalUnicode = {
    version: "workflow-vt",
    wcwidth: cp => widths[cp] ?? 1,
    charProperties(cp, previous) {
      // xterm packs width in bits 1..2 and the combining flag in bit 0.
      const width = widths[cp] ?? 1, prior = (previous >>> 1) & 3;
      return width === 0 && prior ? (prior << 1) | 1 : width << 1;
    },
  };
}
function createWorkflowTerminal(options) {
  const term = new Terminal({ ...options, allowProposedApi: true });
  term.unicode.register(terminalUnicode);
  term.unicode.activeVersion = terminalUnicode.version;
  term.options.allowProposedApi = false;
  return term;
}

async function initialize() {
  try {
    const saved = JSON.parse(
      localStorage.getItem("agentloom-layout") || "null",
    );
    if (saved) {
      ({ projectId, focusId, mode, camera } = Object.assign(
        { camera },
        saved,
      ));
      Object.assign(projectFocus, saved.projectFocus);
      Object.assign(projectFolders, saved.projectFolders);
      Object.assign(folderLayout, saved.folderLayout);
      if (Array.isArray(saved.collapsedSessionFolders))
        for (const key of saved.collapsedSessionFolders)
          if (typeof key === "string") collapsedSessionFolders.add(key);
      folderId = typeof saved.folderId === "string" ? saved.folderId : null;
      if (Array.isArray(saved.expandedSessionFolders))
        for (const key of saved.expandedSessionFolders)
          if (typeof key === "string" && !collapsedSessionFolders.has(key)) expandedSessionFolders.add(key);
      if (projectId && !collapsedSessionFolders.has(folderLayoutKey())) expandedSessionFolders.add(folderLayoutKey());
      if (projectId && focusId) projectFocus[projectId] = focusId;
      const tabs = new Set(["browser", "files", "changes", "links", "summary"]);
      panel = tabs.has(saved.panel) ? saved.panel : "browser";
      for (const [id, tab] of Object.entries(saved.sessionPanels || {})) {
        if (tabs.has(tab)) sessionPanels.set(id, { panel: tab, changesPreference: "git", changesHistory: false });
      }
      document.body.classList.toggle("no-left", !!saved.noLeft);
      document.body.classList.toggle("no-right", !!saved.noRight);
      $("#providers-section").hidden = !saved.showProviders;
    }
    const widths = JSON.parse(
      localStorage.getItem("agentloom-widths") || "null",
    );
    for (const [side, panel] of Object.entries(sidePanels)) {
      const width = widths?.[side]?.trim?.();
      if (/^\d+(\.\d+)?px$/.test(width))
        document.documentElement.style.setProperty(panel.variable, width);
    }
    const sections = JSON.parse(
      localStorage.getItem("agentloom-sections") || "{}",
    );
    for (const [id, height] of Object.entries(sections))
      if ($("#" + id)) $("#" + id).style.height = height;
  } catch {}
  configureTerminalWidths(await api("terminal", "widths"));
  await listen("notification-session", ({ payload }) =>
    selectSession(payload, true),
  );
  await listen("terminal", ({ payload }) => terminalPacket(payload));
  await listen("workflow-update", ({ payload }) => paintUpdate(payload));
  api("updates", "status").then(state => paintUpdate(state)).catch(() => {});
  await listen("browser-trace", ({ payload }) => {
    if (traceDialog?.sid === payload.sessionId && $("#dialog").open)
      renderTrace(traceDialog).catch(error);
    if (panel === "summary" && !document.body.classList.contains("no-right") && focusId === payload.sessionId)
      loadSummaryTrace(focusId, panelGeneration);
  });
  await listen("preview", async ({ payload }) => {
    try {
      const id = payload.sessionId;
      const current = await api("preview", "status", { sessionId: id });
      if (current?.runId !== payload.runId) return;
      previews[id] = current;
      const view = views.get(id);
      if (view) paintPreview(id, view);
      if (current.state === "error") toast(tMessage(current.message), true);
      if (current.state === "ready" && current.pageId && id === focusId
        && panel === "browser" && !document.body.classList.contains("no-right"))
        await loadBrowser();
    } catch (e) {
      error(e);
    }
  });
  await listen("workspace", ({ payload }) => {
    const previous = session(focusId);
    if(!applyWorkspaceState(payload))return;
    ++workspaceStateRequest;
    if (panel === "summary") {
      const current = session(focusId);
      if (previous?.id !== current?.id || previous?.login !== current?.login)
        refreshPanel();
      else if (current && !current.login)
        renderSummaryHeader(current);
    }
  });
  await listen("browser", ({ payload }) => {
    if (payload.sessionId === focusId && panel === "browser" && !document.body.classList.contains("no-right")) {
      if (!browserPage || payload.id === browserPage.id) {
        browserPage = payload;
        paintPick();
      }
      if (!browserTabs.some((p) => p.id === payload.id))
        loadBrowser().catch(error);
    }
  });
  await sync();
  previews = await api("preview", "list").catch(() => ({}));
  const knownSessions = new Set(db.sessions.map(s => s.id));
  for (const id of sessionPanels.keys()) if (!knownSessions.has(id)) sessionPanels.delete(id);
  await initializeNotifications();
  for (const [id, view] of views) paintPreview(id, view);
  restartUsagePolling();
  await scanProviders();
  setMode(mode);
  await openPanel(sessionPanels.get(focusId)?.panel || panel, false);
  $("#show-providers").setAttribute("aria-expanded", String(!$("#providers-section").hidden));
  const connected = providers.some((p) => p.installed && p.accounts.some(isConnected));
  if (!connected && !db.sessions.length && !localStorage.getItem("workflow-setup-seen")) {
    await Promise.allSettled(providers.filter((p) => p.installed)
      .map((p) => refreshProviderUsage(p.id)));
    localStorage.setItem("workflow-setup-seen", "true");
    if (!providers.some((p) => p.installed && p.accounts.some(isConnected))) await openProviderSetup();
  }
  window.addEventListener("resize", () => {
    if (templateMenu.matches(":popover-open")) positionTemplateMenu();
    if (workspaceMenu.matches(":popover-open")) positionWorkspaceMenu();
    fitTerminals();
    scheduleViewport();
  });
  $("#project-sessions").addEventListener("scroll", () => {
    if (workspaceMenu.matches(":popover-open")) positionWorkspaceMenu();
  });
  new ResizeObserver(scheduleViewport).observe($("#browser-surface"));
  $("#panel-browser").addEventListener("scroll",scheduleViewport,true);
  new ResizeObserver(() => {
    fitTerminals();
    scheduleViewport();
  }).observe($("#layout"));
  setInterval(
    () =>
      pollBrowser().catch((e) => {
        $("#browser-notice").textContent = uiError(e);
      }),
    850,
  );
  window.addEventListener("beforeunload", remember);
  window.addEventListener("focus", () => refreshTerminalLocations(true).catch(() => {}));
  setInterval(() => {
    if (document.visibilityState === "visible" && !shownChatId)
      refreshTerminalLocations().catch(() => {});
  }, 5000);
  window.workflow = {
    api,
    state: () => db,
    views,
    selectSession,
    selectProject,
    openPanel,
    refresh: sync,
  };
  checkTeams();
}
initChatControls();
initVerificationControls();
initSessionUsage();
initSidebarTools();
initialize().catch(error);

window.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" &&
    panel === "browser" &&
    browserPage?.picking &&
    !e.target.closest?.(".terminal-host")
  ) {
    e.preventDefault();
    setPicker(true).catch(error);
    return;
  }
  if (e.key === "Escape" && connecting) {
    connecting = null;
    drawConnectionPreview();
  }
});
