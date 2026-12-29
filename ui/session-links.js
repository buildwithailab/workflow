"use strict";

// Group letters cover the connected component. A preview shows only actual
// edges of its anchor, including peers hidden by search or another folder.
function createSessionLinkPreview(list) {
  const preference = "workflow-show-session-links";
  let visible = true;
  try { visible = localStorage.getItem(preference) !== "false"; } catch {}
  let anchor, pinned = false, leaveTimer, snapshot, status;
  const marked = new Set();
  const pop = el("aside", "session-link-preview");
  pop.id = "session-link-preview";
  pop.setAttribute("popover", "manual");
  pop.setAttribute("role", "region");
  pop.setAttribute("aria-labelledby", "session-link-title");
  document.body.append(pop);

  function clearMarks() {
    for (const row of marked) delete row.dataset.linkDirection;
    marked.clear();
  }
  function close(restoreFocus = false) {
    if (!anchor) return;
    clearTimeout(leaveTimer);
    const previous = anchor;
    anchor = snapshot = status = null;
    pinned = false;
    previous.setAttribute("aria-expanded", "false");
    previous.setAttribute("aria-pressed", "false");
    clearMarks();
    pop.hidePopover();
    pop.replaceChildren();
    if (restoreFocus && previous.isConnected) previous.focus({preventScroll:true});
  }
  function position() {
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect(), area = list.getBoundingClientRect();
    if (!rect.width || rect.bottom <= area.top || rect.top >= area.bottom) return close();
    const box = pop.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(area.right + 6, innerWidth - box.width - 8)) + "px";
    pop.style.top = Math.max(8, Math.min((rect.top + rect.bottom - box.height) / 2, innerHeight - box.height - 8)) + "px";
  }
  function refresh(rebuilt = false) {
    if (!anchor || (!rebuilt && snapshot === db)) return;
    const id = anchor.dataset.linkSession;
    if (rebuilt) {
      if (!pinned) return close();
      const next = [...list.querySelectorAll("[data-link-session]")].find(b => b.dataset.linkSession === id);
      if (!next) return close();
      anchor = next;
    }
    const current = session(id);
    if (!current || current.archived || current.projectId !== projectId || !visible) return close();
    snapshot = db;
    const peers = new Map(), parts = [[], [], []];
    for (const link of db.links) {
      const outgoing = link.source === id;
      if (!outgoing && link.target !== id) continue;
      const peer = session(outgoing ? link.target : link.source);
      if (!peer || peer.id === id || peer.archived || peer.projectId !== current.projectId) continue;
      const permissions = [];
      if (link.read) permissions.push(tr("Konuşma okuma"));
      if (link.files) permissions.push(tr("Dosya okuma"));
      if (link.work) permissions.push(tr("İş isteme"));
      const allowed = permissions.length && !link.needsReapproval;
      const mask = (peers.get(peer.id) || 0) | (allowed ? (outgoing ? 1 : 2) : 0);
      peers.set(peer.id, mask);
      const line = el("div", "link-preview-peer");
      const info = el("div");
      info.append(el("strong", "", peer.name),
        el("small", allowed ? "" : "link-warning", link.needsReapproval
          ? tr("Yeniden onay gerekli") : permissions.join(" · ") || tr("İzin yok")));
      const icon = el("span", "provider-icon " + peer.provider, icons[peer.provider]);
      icon.setAttribute("aria-hidden", "true");
      line.append(icon, info);
      parts[allowed ? (outgoing ? 0 : 1) : 2].push(line);
    }
    if (!peers.size) return close();
    clearMarks();
    for (const b of list.sessionButtons) {
      const mask = peers.get(b.dataset.sessionId);
      if (!mask) continue;
      const row = b.parentElement;
      row.dataset.linkDirection = ["", "→", "←", "↔"][mask];
      marked.add(row);
    }
    const header = el("header");
    const title = el("strong", "", current.name);
    title.id = "session-link-title";
    title.title = current.name;
    const dismiss = button("×", () => close(true), "icon quiet", tr("Kapat"));
    dismiss.setAttribute("aria-label", tr("Kapat"));
    header.append(title, dismiss);
    const count = peers.size === 1 ? tr("1 doğrudan bağlantı") : tr("{count} doğrudan bağlantı", {count:peers.size});
    const scroll = el("div", "link-preview-list");
    const labels = ["→ " + tr("Bu oturumun erişebildikleri"), "← " + tr("Bu oturuma erişenler"), tr("Etkin izin yok")];
    for (const [i, items] of parts.entries()) {
      if (!items.length) continue;
      const section = el("section");
      section.dataset.direction = ["out", "in", "off"][i];
      section.append(el("h4", "", labels[i]), ...items);
      scroll.append(section);
    }
    const top = pop.querySelector(".link-preview-list")?.scrollTop || 0;
    status = el("footer");
    pop.replaceChildren(header, el("small", "", count), scroll, status);
    anchor.setAttribute("aria-expanded", "true");
    updatePin();
    if (!pop.matches(":popover-open")) pop.showPopover();
    scroll.scrollTop = top;
    position();
  }
  function updatePin() {
    anchor.setAttribute("aria-pressed", String(pinned));
    status.textContent = pinned ? tr("Sabitlendi") : tr("Sabitlemek için rozete tıkla");
  }
  function show(b, pin) {
    clearTimeout(leaveTimer);
    if (anchor === b) {
      if (!pin) return;
      if (pinned) return close();
      pinned = true;
      updatePin();
      position();
      return;
    }
    if (pinned && !pin) return;
    close();
    anchor = b;
    pinned = pin;
    refresh();
  }
  function badge(s, group) {
    const b = button(group.label, () => show(b, true), "session-link-group");
    b.dataset.tone = group.color;
    b.dataset.linkSession = s.id;
    b.setAttribute("aria-label", tr("{name} · Bağlantı grubu {group}", {name:s.name,group:group.label}));
    b.setAttribute("aria-controls", pop.id);
    b.setAttribute("aria-expanded", "false");
    b.setAttribute("aria-pressed", "false");
    b.onpointerenter = event => { if (event.pointerType === "mouse") show(b, false); };
    return b;
  }
  function track(event) {
    if (!anchor || pinned) return;
    clearTimeout(leaveTimer);
    if (!event.relatedTarget || (!anchor.parentElement.contains(event.relatedTarget) && !pop.contains(event.relatedTarget)))
      leaveTimer = setTimeout(() => close(), 240);
  }
  for (const node of [list, pop]) {
    node.addEventListener("pointerout", track);
    node.addEventListener("pointerover", e => {
      if (anchor && (pop.contains(e.target) || anchor.parentElement.contains(e.target))) clearTimeout(leaveTimer);
    });
  }
  document.addEventListener("pointerdown", e => {
    if (anchor && !anchor.contains(e.target) && !pop.contains(e.target)) close();
  }, true);
  document.addEventListener("keydown", e => {
    if (anchor && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(pop.contains(document.activeElement));
    }
  }, true);
  window.addEventListener("blur", () => close());
  list.addEventListener("scroll", position);
  window.addEventListener("resize", position);
  new ResizeObserver(position).observe(list);
  return {badge, refresh, close, get visible() { return visible; },
    setVisible(value) {
      visible = value;
      close();
      try { localStorage.setItem(preference, String(value)); return true; }
      catch { return false; }
    },
  };
}
