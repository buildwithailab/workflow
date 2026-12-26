"use strict";

// Decode each bounded disk window in a disposable terminal. No responses,
// focus events, input or escape sequences are ever forwarded to the provider.
function historyRows(term) {
  const b = term.buffer.active, rows = [];
  for (let i = 0; i < b.length; i++) rows.push(b.getLine(i)?.translateToString(true) || "");
  while (rows.length && rows.at(-1) === "") rows.pop();
  return rows;
}

async function decodeHistoryWindow(packet, cols, rows) {
  const replay = createWorkflowTerminal({ cols: packet.cols || cols, rows: packet.rows || rows,
    scrollback: 2000, disableStdin: true, cursorBlink: false });
  try {
    if (!packet.data) return [];
    await new Promise(done => replay.write(decode(packet.data), done));
    return historyRows(replay);
  } finally { replay.dispose(); }
}

// Seek to the same lines on the first transition out of live scrollback.
// Never discard a page on a weak match (repeated prompts, blank rows, etc.).
function historyAnchor(rows, anchor) {
  if (anchor.length < 3 || new Set(anchor.filter(Boolean)).size < 2) return -1;
  return rows.findLastIndex((line, index) => line === anchor[0]
    && anchor.every((value, i) => value === rows[index+i]));
}

function bindTerminalHistory(v, id) {
  const { host, term } = v;
  let reader, exhausted;
  const current = r => reader === r && views.get(id) === v && v.runId === r.run
    && v.attachGeneration === r.generation && !v.chatOnly && host.isConnected;
  const close = (toEnd = false, focus = false) => {
    if (!reader) return;
    const r = reader;
    const restore = focus && current(r) && focusId === id && r.box.contains(document.activeElement);
    reader = null;
    r.box.remove();
    v.holder.inert = false;
    if (toEnd) term.scrollToBottom();
    if (restore) term.focus();
  };
  v.closeHistory = close;
  host.addEventListener("paste", e => {
    if (reader) { e.preventDefault(); e.stopImmediatePropagation(); }
  },true);
  host.addEventListener("contextmenu", e => {
    if (reader) e.stopImmediatePropagation();
  },true);
  function block(lines) {
    const node = el("pre", "", lines.join("\n") || " ");
    node.dir = "ltr";
    return node;
  }
  async function load(r, older) {
    if (!current(r) || r.busy) return;
    const index = older ? r.first + 1 : r.last - 1;
    if (index < 0 || index >= r.ends.length) return;
    r.busy = true;
    r.box.setAttribute("aria-busy","true");
    try {
      const before = r.ends[index];
      const page = await api("terminal", r.run ? "output_page" : "attach", r.run
        ? {id,runId:r.run,before} : {id,earlier:true,before});
      if (!current(r) || (page.runId || null) !== r.run) {
        if (reader === r) close();
        return;
      }
      if (before != null && page.end !== before) {
        close();
        return;
      }
      const rows = await decodeHistoryWindow(page,r.cols,r.rows);
      if (!current(r)) { if (reader === r) close(); return; }
      if (before == null) r.ends[index] = page.end;
      if (page.offset > 0 && page.offset < page.end) r.ends[index+1] = page.offset;
      const list = r.list, item = block(rows);
      const initial = !r.mounted;
      let top = list.scrollTop;
      if (older) {
        list.prepend(item);
        top += item.offsetHeight;
        r.first = index;
        if (list.childElementCount > 3) {
          list.lastElementChild.remove();
          r.last++;
        }
      } else {
        list.append(item);
        r.last = index;
        if (list.childElementCount > 3) {
          top -= list.firstElementChild.offsetHeight;
          list.firstElementChild.remove();
          r.first--;
        }
      }
      if (initial) {
        const match = r.run ? historyAnchor(rows,r.anchor) : -1;
        // A short live buffer may already contain all saved output.
        if (r.run && !page.offset && (!rows.length || (match === 0 && rows.length === r.live.length
            && rows.every((value, i) => r.live[i] === value)))) {
          exhausted = {generation:r.generation,seq:v.seq};
          close();
          return;
        }
        // The disk window may be shorter than xterm's 2,000-line buffer.
        // Look back only through windows that overlap this frozen live view.
        if (r.run && match < 0 && page.offset > 0 && index < 4 && historyAnchor(r.live,rows.slice(0,5)) >= 0) {
          r.busy = false;
          return await load(r,true);
        }
        if (match >= 0) top = match * r.line;
        else if (!r.run) {
          const seam = block(r.live.slice(0,term.rows));
          list.append(seam);
          r.last = -1;
        }
        else top = item.offsetHeight - list.clientHeight;
        r.live = null;
        top = Math.max(0,top - r.line * 4);
        r.mounted = true;
        r.box.style.visibility = "";
        // A wheel over a different card must never redirect keyboard input.
        // The user may have moved to a new field while disk I/O was pending.
        const takeFocus = r.selected && focusId === id && document.activeElement === r.owner
          && (r.owner === document.body || v.card.contains(r.owner)
            || !r.owner?.matches('input,textarea,select,[contenteditable=true]'));
        v.holder.inert = true;
        if (takeFocus) list.focus({preventScroll:true});
      }
      list.scrollTop = Math.max(0,top);
      r.y = list.scrollTop;
      r.label.textContent = tr(r.first + 1 < r.ends.length ? "Önceki çıktı" : "Geçmişin başı");
    } catch (e) {
      if (current(r)) { close(); error(e); }
    } finally {
      r.box.setAttribute("aria-busy","false");
      r.busy = false;
    }
  }
  function begin() {
    if (reader || !v.ready || v.chatOnly || v.replaying || v.earlier.hidden
        || !v.recent.hidden || starting.has(id) || views.get(id) !== v
        || (exhausted?.generation === v.attachGeneration && v.seq === exhausted.seq) || term.hasSelection()) return;
    const box = el("div","terminal-reader"), list = el("div","terminal-reader-pages");
    const bar = el("div","row"), label = el("small","grow",tr("Önceki çıktı"));
    const live = button(tr("Son çıktı"), () => close(true,true), "card-summary");
    list.tabIndex = 0;
    list.setAttribute("aria-label",tr("Önceki çıktı"));
    box.style.visibility = "hidden";
    const line = Math.ceil(term.options.fontSize * term.options.lineHeight);
    list.style.font = term.options.fontSize + "px/" + line + "px " + term.options.fontFamily;
    bar.append(label,live);
    box.append(bar,list);
    host.append(box);
    const r = reader = {box,list,label,line,run:v.runId,generation:v.attachGeneration,
      selected:focusId === id,owner:document.activeElement,
      live:historyRows(term),cols:term.cols,rows:term.rows,ends:[v.runId ? null : v.historyOffset],first:-1,last:0,
      anchor:Array.from({length:5},(_,i)=>term.buffer.active.getLine(i)?.translateToString(true))};
    box.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); close(false,true); }
      if (e.key === "End" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); close(true,true); }
    });
    for (const type of ["click","mousedown","pointerdown","paste"]) box.addEventListener(type, e => e.stopPropagation());
    list.addEventListener("scroll", () => {
      const y = list.scrollTop, dy = y-r.y;
      r.y = y;
      if (dy < 0 && y < 160) load(r,true);
      if (dy > 0 && list.scrollHeight-y-list.clientHeight < 160) load(r,false);
    });
    list.addEventListener("wheel", e => {
      const shifted = e.shiftKey && mode !== "focus" && !e.altKey && !e.ctrlKey && !e.metaKey;
      const delta = e.deltaY || (shifted ? e.deltaX : 0);
      if (shifted) e.preventDefault();
      if (r.busy) return;
      if (delta < 0 && list.scrollTop <= 1) load(r,true);
      else if (delta > 0 && list.scrollTop+list.clientHeight >= list.scrollHeight-1) {
        if (r.last > 0) load(r,false);
        else close(false,true);
      } else if (shifted) {
        list.scrollTop += delta * (e.deltaMode === 1 ? r.line : e.deltaMode === 2 ? list.clientHeight : 1);
      }
    },{passive:false});
    load(r,true);
  }
  let partialLines = 0;
  host.addEventListener("wheel", e => {
    if (reader || e.ctrlKey || e.metaKey || e.altKey) return;
    // xterm ignores Shift+wheel in mouse-reporting mode. Scroll locally so a
    // history gesture never becomes input for the provider under the pointer.
    if (e.shiftKey && mode !== "focus") {
      const delta = e.deltaY || e.deltaX;
      if (!delta) return;
      e.preventDefault();
      e.stopPropagation();
      if (delta < 0 && term.buffer.active.viewportY === 0) {
        partialLines = 0;
        begin();
        return;
      }
      const line = Math.ceil(term.options.fontSize * term.options.lineHeight);
      partialLines += delta * (e.deltaMode === 1 ? 1 : e.deltaMode === 2 ? term.rows : 1 / line);
      const lines = Math.trunc(partialLines);
      partialLines -= lines;
      if (lines) term.scrollLines(lines);
      return;
    }
    if (e.deltaY >= 0 || term.buffer.active.viewportY > 0) return;
    if (!e.shiftKey && (term.buffer.active.type === "alternate" || term.modes.mouseTrackingMode !== "none")) return;
    begin();
    if (reader) { e.preventDefault(); e.stopPropagation(); }
  },{capture:true,passive:false});
  host.addEventListener("keydown", e => {
    if (!reader && e.shiftKey && e.key === "PageUp" && !term.buffer.active.viewportY) {
      begin();
      if (reader) { e.preventDefault(); e.stopPropagation(); }
    }
  },true);
}
