const DEFAULTS = {
  providerUrl: "https://syntx.ai/ru/agent",
  template: "{text}",
  overlayUrl: "",
  autoAsk: true,
  minSel: 3,
  autoDelay: 250
};

const $ = (id) => document.getElementById(id);

function warn(text) {
  const w = $("warn");
  w.textContent = text;
  w.classList.toggle("on", !!text);
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

(async () => {
  const cfg = await chrome.storage.sync.get(DEFAULTS);
  // страховка от значений из старых версий: только строки, у которых есть host
  $("providerUrl").value = hostOf(cfg.providerUrl) ? cfg.providerUrl : DEFAULTS.providerUrl;
  $("template").value = cfg.template || "{text}";
  $("overlayUrl").value = cfg.overlayUrl || "";
  $("autoAsk").checked = cfg.autoAsk !== false;
  $("minSel").value = Number(cfg.minSel) || DEFAULTS.minSel;
  $("autoDelay").value = Number(cfg.autoDelay) || DEFAULTS.autoDelay;
})();

$("grab").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:/.test(tab.url)) {
    warn("В активной вкладке не веб-страница.");
    return;
  }
  $("providerUrl").value = tab.url;
  warn("");
  await chrome.storage.sync.set({ providerUrl: tab.url });
  const s = $("saved");
  s.classList.add("on");
  setTimeout(() => s.classList.remove("on"), 1500);
});

$("save").addEventListener("click", async () => {
  const url = $("providerUrl").value.trim();

  if (!/^https?:\/\//i.test(url)) {
    warn('Нужен полный адрес с https:// — например https://syntx.ai/ru/agent');
    return;
  }
  if (!hostOf(url)) {
    warn("Не удалось разобрать адрес.");
    return;
  }

  const clamp = (v, lo, hi, def) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(hi, Math.max(lo, Math.round(n)));
  };

  await chrome.storage.sync.set({
    providerUrl: url,
    template: $("template").value.trim() || "{text}",
    overlayUrl: $("overlayUrl").value.trim(),
    autoAsk: $("autoAsk").checked,
    minSel: clamp($("minSel").value, 1, 2000, DEFAULTS.minSel),
    autoDelay: clamp($("autoDelay").value, 100, 3000, DEFAULTS.autoDelay)
  });

  warn("");
  const s = $("saved");
  s.classList.add("on");
  setTimeout(() => s.classList.remove("on"), 1500);
});
