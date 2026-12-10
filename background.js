importScripts("core/skills.js", "core/registry.js");

// background.js — сервис-воркер: принимает выделенный текст, находит вкладку с LLM,
// передаёт туда вопрос и возвращает ответ обратно в исходную вкладку + в оверлей.

const DEFAULTS = {
  providerUrl: "https://syntx.ai/ru/agent", // ЛЮБАЯ страница вашего чата; хост берётся отсюда же
  template: "{text}",
  overlayUrl: ""
};

/* ---------------- живые запросы ----------------
 * Сервис-воркер MV3 засыпает через ~30 с без событий. Пока модель думает и не прислала
 * ни одного куска — событий нет, воркер умирает, и Map в памяти теряется: ответ приходил
 * в пустоту, запросы «переставали отправляться». Поэтому таблица дублируется в
 * chrome.storage.session и поднимается обратно при первом же сообщении.
 */

const PEN_KEY = "pendingReqs";
/** reqId -> { originTabId, originFrameId, overlayUrl } */
const pending = new Map();

async function persistPending() {
  try {
    await chrome.storage.session.set({ [PEN_KEY]: Object.fromEntries(pending) });
  } catch {
    /* сессионное хранилище недоступно — работаем только в памяти */
  }
}

async function rememberPending(reqId, value) {
  pending.set(reqId, value);
  await persistPending();
}

async function forgetPending(reqId) {
  pending.delete(reqId);
  await persistPending();
}

async function lookupPending(reqId) {
  if (pending.has(reqId)) return pending.get(reqId);
  try {
    const store = await chrome.storage.session.get(PEN_KEY);
    const all = store[PEN_KEY] || {};
    if (all[reqId]) {
      pending.set(reqId, all[reqId]);
      return all[reqId];
    }
  } catch {
    /* ignore */
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "www.syntx.ai" и "syntx.ai" — один сайт
const normHost = (h) => String(h || "").toLowerCase().replace(/^www\./, "");

function hostOfUrl(url) {
  try {
    return normHost(new URL(url).hostname);
  } catch {
    return "";
  }
}

const sameSite = (a, b) => {
  const x = normHost(a);
  const y = normHost(b);
  return !!x && !!y && (x === y || x.endsWith("." + y));
};

/* ---------------- миграция со старых версий ---------------- */

const MIGRATED_KEY = "migrated_130";

async function migrate() {
  const data = await chrome.storage.sync.get(null);
  if (data[MIGRATED_KEY]) return;

  const patch = { [MIGRATED_KEY]: true };

  // в 1.0–1.2 хранился только домен; если он указывает на чужую LLM — переводим на syntx
  const old = data.providerHost;
  if (!data.providerUrl) {
    patch.providerUrl =
      old && /syntx\.ai$/i.test(normHost(old)) ? DEFAULTS.providerUrl : DEFAULTS.providerUrl;
  }
  delete data.providerHost;

  await chrome.storage.sync.set(patch);
  if (data.providerHost !== undefined) await chrome.storage.sync.remove("providerHost");
}

chrome.runtime.onInstalled.addListener(() => {
  // removeAll обязателен: при перезагрузке распакованного расширения
  // create с тем же id падает с "Cannot create item with duplicate id".
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create(
      {
        id: "ask-ai",
        title: "Спросить ИИ: «%s»",
        contexts: ["selection"]
      },
      () => void chrome.runtime.lastError
    );
  });
  migrate().catch(() => {});
  injectSelectionIntoOpenTabs().catch(() => {});
});

// После установки/обновления в уже открытых вкладках контент-скрипта нет —
// без этого выделение «не работает» до F5. Внедряем принудительно.
async function injectSelectionIntoOpenTabs() {
  const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
  for (const t of tabs) {
    if (!t.id || !t.url) continue;
    const host = hostOfUrl(t.url);
    if (sameSite(host, "syntx.ai")) continue; // там живёт мост, а не панель
    try {
      await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true },
        files: ["content/echo.js", "content/selection.js"]
      });
    } catch {
      // страница защищена (chrome://, Web Store, PDF-вьюер) — пропускаем
    }
  }
}

/* ---------------- горячая клавиша ---------------- */
// Работает даже если контент-скрипт не внедрён или страница ест keydown.
chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd === "open-palette") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: false },
        files: ["content/echo.js", "content/selection.js", "content/palette.js"]
      });
      await sleep(120);
      chrome.tabs.sendMessage(tab.id, { type: "PALETTE_OPEN" }, () => void chrome.runtime.lastError);
    } catch {
      /* страница защищена */
    }
    return;
  }

  if (cmd !== "ask-selection") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        const ae = document.activeElement;
        if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA")) {
          try {
            const s = ae.selectionStart;
            const e = ae.selectionEnd;
            if (s != null && e != null && e > s) return ae.value.slice(s, e).trim();
          } catch {
            /* ignore */
          }
        }
        return String(window.getSelection?.() || "").trim();
      }
    });
    const text = results.map((r) => r.result || "").find((s) => s.length > 0);
    if (!text) return;
    await startAsk(text, tab.id);
  } catch {
    /* нет доступа к странице — молча выходим */
  }
});

// клик по иконке открывает боковую панель, а не пустой попап
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onStartup.addListener(() => migrate().catch(() => {}));

/* ---------------- сообщения ---------------- */

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "ask-ai" && info.selectionText && tab?.id) {
    startAsk(info.selectionText, tab.id).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "ASK") {
    // frameId важен: selection.js живёт и в iframe. Ответ нужно вернуть
    // в тот кадр, откуда пришёл запрос, иначе панель в iframe останется пустой.
    startAsk(msg.text, sender.tab?.id ?? msg.tabId, sender.frameId ?? 0)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }

  if (msg.type === "SKILLS_LIST") {
    AIC.registry
      .all()
      .then((list) =>
        sendResponse({
          skills: list.map((s) => ({
            id: s.id,
            name: s.name,
            hint: s.hint,
            args: s.args || [],
            origin: s.origin,
            ops: s.ops || []
          }))
        })
      )
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }

  if (msg.type === "SKILL_RUN") {
    startSkills(msg.ids || [msg.id], msg.text, msg.args || {}, sender.tab?.id ?? msg.tabId, sender.frameId ?? 0)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }

  if (msg.type === "SKILL_GENERATE") {
    startGeneration(msg.description, sender.tab?.id ?? msg.tabId, sender.frameId ?? 0)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }

  if (msg.type === "SKILL_SAVE") {
    AIC.registry
      .save(msg.skill)
      .then((saved) => sendResponse({ skill: saved }))
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }

  if (msg.type === "SKILL_DELETE") {
    AIC.registry
      .remove(msg.id)
      .then((ok) => sendResponse({ ok }))
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }

  if (msg.type === "SKILLS_EXPORT") {
    AIC.registry
      .exportAll()
      .then((json) => sendResponse({ json }))
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }

  if (msg.type === "SKILLS_IMPORT") {
    AIC.registry
      .importAll(msg.json)
      .then((n) => sendResponse({ added: n }))
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }

  if (msg.type === "DIAG") {
    runDiag()
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }

  if (msg.type === "LLM_CHUNK" || msg.type === "LLM_DONE" || msg.type === "LLM_ERROR") {
    const reqId = msg.reqId;
    const isStep = String(reqId || "").includes(":");

    lookupPending(reqId)
      .then(async (p) => {
        if (!p) return; // запрос уже отработал

        /* --- внутренний шаг цепочки: отдаём результат ожидающему --- */
        if (p.parent) {
          if (msg.type === "LLM_CHUNK") {
            if (!p.silent) {
              const parent = await lookupPending(p.parent);
              deliver(parent, { type: "ANSWER_CHUNK", reqId: p.parent, text: msg.text, via: msg.via || "" });
            }
            return;
          }

          const waiter = stepWaiters.get(reqId);
          if (msg.type === "LLM_DONE") {
            if (waiter) waiter.resolve(msg.text);
            // финальный шаг уже показан кусками — ничего не дублируем
          } else if (waiter) {
            waiter.reject(new Error(msg.text || "Ошибка модели"));
          }
          await forgetPending(reqId);
          return;
        }

        /* --- создание скилла: ответ модели разбираем как JSON --- */
        if (p.kind === "generate") {
          if (msg.type === "LLM_CHUNK") {
            deliver(p, { type: "ANSWER_CHUNK", reqId, text: "Собираю скилл из ответа модели…" });
            return;
          }
          if (msg.type === "LLM_ERROR") {
            deliver(p, { type: "ANSWER_ERROR", reqId, text: msg.text || "Модель не ответила" });
          } else {
            await finishGeneration(reqId, p, msg.text);
          }
          await forgetPending(reqId);
          return;
        }

        /* --- обычный запрос / финальный шаг цепочки --- */
        const outType =
          msg.type === "LLM_CHUNK" ? "ANSWER_CHUNK" : msg.type === "LLM_DONE" ? "ANSWER_DONE" : "ANSWER_ERROR";

        deliver(p, { type: outType, text: msg.text, reqId, via: msg.via || "" });

        if (msg.type !== "LLM_CHUNK") {
          await forgetPending(reqId);
          if (msg.type === "LLM_DONE" && p.overlayUrl) pushOverlay(p.overlayUrl, msg.text);
        }
      })
      .catch(() => {});

    return true; // ответ асинхронный
  }
});

/* ---------------- основной сценарий ---------------- */

async function providerContext() {
  const cfg = await chrome.storage.sync.get(DEFAULTS);
  const providerUrl = String(cfg.providerUrl || DEFAULTS.providerUrl).trim();
  const providerHost = hostOfUrl(providerUrl);
  if (!providerHost) {
    throw new Error(
      `Некорректный адрес чата в настройках: "${providerUrl}". Укажи полный URL, например ${DEFAULTS.providerUrl}`
    );
  }
  return { cfg, providerUrl, providerHost };
}

// Вкладка с чатом: ищем открытую, иначе открываем ту, что в настройках.
async function ensureProviderTab(ctx) {
  let tab = await findProviderTab(ctx.providerHost);
  if (tab) return tab;

  const created = await chrome.tabs.create({ url: ctx.providerUrl, active: false });
  await waitTabComplete(created.id, 20000);
  await sleep(2500); // SPA дорисовывается не мгновенно
  return chrome.tabs.get(created.id);
}

// Один оборот «отправили запрос — ждём ответ». Только отправка, без ожидания.
async function bridgeAsk(ctx, reqId, text) {
  const tab = await ensureProviderTab(ctx);
  return sendToBridge(tab.id, { type: "ASK_LLM", reqId, text });
}

async function startAsk(rawText, originTabId, originFrameId = 0) {
  const ctx = await providerContext();
  const text = String(ctx.cfg.template || "{text}").replace(/\{text\}/g, rawText);
  const reqId = crypto.randomUUID();

  await rememberPending(reqId, { originTabId, originFrameId, overlayUrl: ctx.cfg.overlayUrl, kind: "ask" });

  try {
    const tab = await ensureProviderTab(ctx);
    await sendToBridge(tab.id, { type: "ASK_LLM", reqId, text });
    return { reqId, provider: ctx.providerHost, tabId: tab.id, url: tab.url };
  } catch (e) {
    await forgetPending(reqId);
    throw new Error(
      `Не смог достучаться до вкладки ${ctx.providerHost}. Открой ${ctx.providerUrl}, обнови страницу (F5) и повтори. Детали: ` +
        e.message
    );
  }
}

/* ---------------- скиллы: запуск и цепочки ---------------- */

/** Ожидание ответа по внутреннему шагу цепочки. */
const stepWaiters = new Map();

function waitStep(stepId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stepWaiters.delete(stepId);
      reject(new Error(`Модель не ответила за ${Math.round(timeoutMs / 1000)} с`));
    }, timeoutMs);

    stepWaiters.set(stepId, {
      resolve(v) {
        clearTimeout(timer);
        stepWaiters.delete(stepId);
        resolve(v);
      },
      reject(e) {
        clearTimeout(timer);
        stepWaiters.delete(stepId);
        reject(e);
      }
    });
  });
}

function deliver(pendingItem, payload) {
  if (!pendingItem) return;
  if (pendingItem.originTabId != null) {
    chrome.tabs.sendMessage(
      pendingItem.originTabId,
      payload,
      { frameId: pendingItem.originFrameId ?? 0 },
      () => void chrome.runtime.lastError
    );
  }
  // боковая панель и другие страницы расширения
  chrome.runtime.sendMessage(payload, () => void chrome.runtime.lastError);
}

async function runChain(reqId, steps, text, args) {
  let current = text;
  try {
    for (let i = 0; i < steps.length; i++) {
      const parent = await lookupPending(reqId);
      if (!parent) return; // запрос отменили

      const silent = i < steps.length - 1;
      const stepId = `${reqId}:${i}`;

      await rememberPending(stepId, {
        originTabId: parent.originTabId,
        originFrameId: parent.originFrameId,
        overlayUrl: "",
        parent: reqId,
        silent,
        index: i,
        total: steps.length,
        name: steps[i].name
      });

      deliver(parent, {
        type: "ANSWER_STATUS",
        reqId,
        text: steps.length > 1 ? `шаг ${i + 1}/${steps.length} · ${steps[i].name}` : steps[i].name
      });

      const ctx = await providerContext();
      const prompt = AIC.render(steps[i], current, args || {});

      const answer = waitStep(stepId, 210000);
      answer.catch(() => {}); // отказ заберём ниже по await
      await bridgeAsk(ctx, stepId, prompt);

      current = AIC.applyOps(await answer, steps[i].ops);
    }

    const parent = await lookupPending(reqId);
    if (!parent) return;
    deliver(parent, { type: "ANSWER_DONE", reqId, text: current, via: "skill" });
    if (parent.overlayUrl) pushOverlay(parent.overlayUrl, current);
  } catch (e) {
    const parent = await lookupPending(reqId);
    deliver(parent, { type: "ANSWER_ERROR", reqId, text: String((e && e.message) || e) });
  } finally {
    for (let i = 0; i < steps.length; i++) await forgetPending(`${reqId}:${i}`);
    await forgetPending(reqId);
  }
}

async function startSkills(ids, rawText, args, originTabId, originFrameId = 0) {
  const all = await AIC.registry.all();
  const byId = new Map(all.map((s) => [s.id, s]));

  const steps = [];
  for (const id of ids || []) {
    const s = byId.get(id);
    if (s) steps.push(s);
  }
  if (!steps.length) throw new Error("Скилл не найден — возможно, его удалили");
  if (steps.length > 4) throw new Error("В цепочке максимум 4 шага");

  const ctx = await providerContext();
  const reqId = crypto.randomUUID();

  await rememberPending(reqId, {
    originTabId,
    originFrameId,
    overlayUrl: ctx.cfg.overlayUrl,
    kind: "chain",
    chain: steps.map((s) => ({ id: s.id, name: s.name }))
  });

  runChain(reqId, steps, rawText, args).catch(() => {});

  return {
    reqId,
    provider: ctx.providerHost,
    chain: steps.map((s) => s.name),
    title: steps.map((s) => s.name).join(" → ")
  };
}

/* ---------------- генерация скилла моделью ---------------- */

async function startGeneration(description, originTabId, originFrameId = 0) {
  const d = String(description || "").trim();
  if (d.length < 6) throw new Error("Опиши скилл подробнее");

  const ctx = await providerContext();
  const reqId = crypto.randomUUID();

  await rememberPending(reqId, {
    originTabId,
    originFrameId,
    overlayUrl: "",
    kind: "generate",
    request: d
  });

  try {
    await bridgeAsk(ctx, reqId, AIC.generatorPrompt(d));
  } catch (e) {
    await forgetPending(reqId);
    throw e;
  }
  return { reqId, provider: ctx.providerHost };
}

async function finishGeneration(reqId, pendingItem, rawText) {
  try {
    const draft = AIC.parseDraft(rawText);
    const saved = await AIC.registry.save(draft);

    deliver(pendingItem, {
      type: "ANSWER_DONE",
      reqId,
      via: "skill",
      text: `Скилл «${saved.name}» создан.\n\nЗапрос, который он отправляет:\n${saved.template.replace(
        /\{\{\s*text\s*\}\}/g,
        "〈выделенный текст〉"
      )}`
    });

    if (pendingItem.originTabId != null) {
      chrome.tabs.sendMessage(
        pendingItem.originTabId,
        { type: "SKILL_CREATED", skill: saved },
        { frameId: pendingItem.originFrameId ?? 0 },
        () => void chrome.runtime.lastError
      );
    }
  } catch (e) {
    deliver(pendingItem, {
      type: "ANSWER_DONE",
      reqId,
      via: "skill",
      text: `Скилл не создан: ${e.message}\n\nВот что вернула модель:\n${String(rawText || "").slice(0, 1500)}`
    });
  }
}

async function findProviderTab(host) {
  const tabs = await chrome.tabs.query({});
  const matches = tabs.filter((t) => {
    try {
      return sameSite(new URL(t.url).hostname, host);
    } catch {
      return false;
    }
  });
  if (!matches.length) return null;
  return matches.find((t) => t.active) || matches[matches.length - 1];
}

/* ---------------- кадр с чатом ----------------
 * Чат может жить не в главном кадре: SPA часто держит его в iframe или в shadow DOM
 * отдельного документа. Раньше запрос всегда уходил в frameId 0 — если чат был в
 * другом кадре, ответ терялся (ощущалось как «отвечает через раз»). Теперь кадр
 * выбирается по факту: где есть поле ввода и больше всего текста чата.
 */

/** tabId -> { frameId, at } */
const frameCache = new Map();

async function probeFrames(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        try {
          if (typeof window.__aiCatcherDiag !== "function") return { bridge: false };
          const d = window.__aiCatcherDiag();
          return {
            bridge: true,
            inputs: (d.inputs || []).length,
            answers: d.answers || 0,
            scopeLength: d.scopeLength || 0
          };
        } catch (e) {
          return { bridge: false, error: String((e && e.message) || e) };
        }
      }
    });
    return (res || []).filter((r) => r && r.result && r.result.bridge);
  } catch {
    return [];
  }
}

async function injectBridge(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content/echo.js", "content/bridge.js"]
    });
  } catch {
    /* страница защищена — работать не сможем, вернём ошибку выше */
  }
  await sleep(300);
}

async function findBridgeFrame(tabId, { force = false } = {}) {
  const cached = frameCache.get(tabId);
  if (!force && cached && Date.now() - cached.at < 20000) return cached.frameId;

  let frames = await probeFrames(tabId);
  if (!frames.length || !frames.some((f) => (f.result.inputs || 0) > 0)) {
    await injectBridge(tabId);
    frames = await probeFrames(tabId);
  }
  if (!frames.length) return null;

  const best = frames
    .map((f) => {
      const frameId = f.frameId == null ? 0 : f.frameId;
      const r = f.result || {};
      const score =
        (r.inputs > 0 ? 1000 : 0) +
        (r.answers > 0 ? 500 : 0) +
        Math.min(400, Math.round((r.scopeLength || 0) / 100)) +
        (frameId === 0 ? 10 : 0);
      return { frameId, score };
    })
    .sort((a, b) => b.score - a.score)[0];

  frameCache.set(tabId, { frameId: best.frameId, at: Date.now() });
  return best.frameId;
}

async function sendToBridge(tabId, payload) {
  let frameId = await findBridgeFrame(tabId);
  if (frameId == null) throw new Error("мост не внедрён ни в один кадр вкладки");

  try {
    return await chrome.tabs.sendMessage(tabId, payload, { frameId });
  } catch (e) {
    frameCache.delete(tabId);
    frameId = await findBridgeFrame(tabId, { force: true });
    if (frameId == null) throw e;
    return chrome.tabs.sendMessage(tabId, payload, { frameId });
  }
}

chrome.tabs.onRemoved.addListener((tabId) => frameCache.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "loading") frameCache.delete(tabId);
});

async function ensureBridge(tabId) {
  const frames = await probeFrames(tabId);
  if (frames.some((f) => (f.result.inputs || 0) > 0)) return true;
  await injectBridge(tabId);
  const again = await probeFrames(tabId);
  return again.some((f) => (f.result.inputs || 0) > 0);
}

/* ---------------- диагностика ---------------- */

async function runDiag() {
  const cfg = await chrome.storage.sync.get(DEFAULTS);
  const providerUrl = String(cfg.providerUrl || DEFAULTS.providerUrl).trim();
  const providerHost = hostOfUrl(providerUrl);

  const tab = await findProviderTab(providerHost);
  if (!tab) {
    const all = await chrome.tabs.query({});
    return {
      error: `Нет открытой вкладки с доменом ${providerHost}.`,
      hint:
        `Настройки указывают на ${providerUrl}. ` +
        `Открытые вкладки: ${all.map((t) => hostOfUrl(t.url)).filter(Boolean).slice(0, 8).join(", ")}`
    };
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      files: ["content/echo.js", "content/bridge.js"]
    });
  } catch (e) {
    return { error: "Не удалось внедрить скрипт: " + e.message, url: tab.url };
  }
  await sleep(300);

  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        const bridge = typeof window.__aiCatcherDiag === "function";
        return { href: location.href, bridge, diag: bridge ? window.__aiCatcherDiag() : null };
      }
    });
  } catch (e) {
    return { error: "Не удалось прочитать страницу: " + e.message, url: tab.url };
  }

  return {
    provider: providerHost,
    tab: tab.url,
    frames: results.map((r) => ({ frameId: r.frameId, ...r.result })),
    hint:
      "Если в кадре bridge: false — скрипт не внедрился (проверьте matches в manifest.json). " +
      "Если inputs пуст — поле ввода не найдено по селекторам."
  };
}

function waitTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(finish, timeoutMs);
  });
}

async function pushOverlay(url, text) {
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, ts: Date.now() })
    });
  } catch {
    // оверлей не запущен
  }
}
