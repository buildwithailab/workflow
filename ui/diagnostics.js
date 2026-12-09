"use strict";
// Deliberately omit messages, stacks, promise values, URLs and user inputs.
(function () {
  let windowStart = 0, count = 0;
  window.reportDiagnosticError = function (error, unhandled = false, location = {}) {
    try {
      const now = Date.now();
      if (now - windowStart >= 60000) { windowStart = now; count = 0; }
      if (++count > 20) return;
      const invoke = window.__TAURI__?.core?.invoke;
      if (!invoke) return;
      const kind = error instanceof Error || (typeof DOMException !== "undefined" && error instanceof DOMException) ? error.name : "Error";
      Promise.resolve(invoke("dispatch", { domain: "diagnostics", action: "client_error", args: {
        kind, unhandled: !!unhandled, asset: typeof location.asset === "string" ? location.asset.slice(-240) : "",
        line: Number.isInteger(location.line) ? location.line : null,
        column: Number.isInteger(location.column) ? location.column : null,
      }})).catch(() => {});
    } catch (_) { /* Diagnostics must never break the interface. */ }
  };
  window.addEventListener("error", event => window.reportDiagnosticError(event.error, true, {
    asset: event.filename, line: event.lineno, column: event.colno,
  }));
  window.addEventListener("unhandledrejection", event => window.reportDiagnosticError(event.reason, true));
})();

async function openDiagnosticsSettings(back = null) {
  const body = el("div", "diagnostics-settings");
  modal(tr("Hata günlükleri"), body, null, null, back);
  $("#dialog-footer button").textContent = tr("Kapat");
  let active = true;
  onDialogLeave(() => { active = false; });
  const current = () => active && body.isConnected;
  const refresh = async () => {
    if (!current()) return;
    try { render(await api("diagnostics", "status")); }
    catch (e) { if (current()) body.replaceChildren(el("p", "dialog-error", uiError(e))); }
  };
  const render = status => {
    if (!current()) return;
    const enabled = document.createElement("input");
    enabled.type = "checkbox"; enabled.id = "diagnostics-enabled"; enabled.checked = status.enabled;
    enabled.disabled = !status.ready || status.configuring;
    const label = el("label", "check"); label.append(enabled, document.createTextNode(tr("Yerel hata günlüklerini tut")));
    const directory = el("code", "diagnostics-path", status.directory); directory.id = "diagnostics-path";
    const open = button(tr("Klasörü aç"), () => {}); open.id = "diagnostics-open-folder";
    const warning = el("p", "dialog-error"); warning.id = "diagnostics-warning";
    if (status.configuring) { warning.className = "help"; warning.textContent = tr("İşlem sürüyor…"); }
    else if (!status.available) warning.textContent = tr("Hata günlüklerine erişilemedi. Klasör izinlerini ve boş alanı kontrol et.");
    enabled.onchange = async () => {
      enabled.disabled = true;
      try { render(await api("diagnostics", "enabled", { enabled: enabled.checked })); }
      catch (e) {
        await refresh();
        const updated = current() && body.querySelector("#diagnostics-warning");
        if (updated) updated.textContent = uiError(e);
      }
    };
    open.onclick = busy(open, async () => { await api("diagnostics", "open_folder"); });
    body.replaceChildren(label,
      el("p", "help", tr("En fazla 5 gün saklanır. Dosya başına 1 MiB, toplam 20 MiB.")),
      el("p", "help", tr("Uygulama açılırken ve çalışırken eski kayıtlar temizlenir.")),
      el("p", "help", tr("Mesajlar, tokenlar, bağlantı dizeleri ve dosya içerikleri kaydedilmez.")),
      field(tr("Günlük klasörü"), directory), open,
      el("p", "help", tr("{count} dosya · {size}", { count: status.files, size: formatStorageSize(status.bytes) })), warning);
    if (!status.ready || status.configuring) setTimeout(refresh, 300);
  };
  await refresh();
}
