// panel.js — боковая панель расширения.
// В окне видно ТОЛЬКО ответ нейросети; что запрос в работе — показывает тонкая
// строка состояния, которая гаснет, когда запроса нет.

const $ = (id) => document.getElementById(id);

const answerEl = $("answer");
const inputEl = $("input");
const askWrap = $("askWrap");
const statusEl = $("status");
const statusText = $("statusText");
const statusTime = $("statusTime");
const diagEl = $("diagOut");
const composeBtn = $("compose");

let lastQuestion = "";
let currentReq = null;
let busy = false;
let fadeTimer = null;
let tickTimer = null;
let startedAt = 0;

/* ---------------- текст: вырезаем эхо запроса ---------------- */

const stripEcho = (text) =>
  window.__aiCatcherStripEcho ? window.__aiCatcherStripEcho(text, lastQuestion) : String(text || "");

const words = (s) => {
  const t = String(s || "").trim();
  if (!t) return "";
  const n = t.split(/\s+/).length;
  return `${n} сл.`;
};

/* ---------------- строка состояния ---------------- */

function startTimer() {
  startedAt = Date.now();
  clearInterval(tickTimer);
  statusTime.textContent = "0 с";
  tickTimer = setInterval(() => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    statusTime.textContent = `${s} с`;
  }, 500);
}

function stopTimer() {
  clearInterval(tickTimer);
  tickTimer = null;
}

/** mode: "work" | "ok" | "err" */
function statusOn(text, mode = "work") {
  clearTimeout(fadeTimer);
  statusEl.classList.remove("gone", "work", "err");
  if (mode !== "ok") statusEl.classList.add(mode);
  statusText.textContent = text;
  document.body.classList.toggle("working", mode === "work");
  if (mode === "work") startTimer();
  else {
    statusTime.textContent = "";
    stopTimer();
  }
}

/** гаснет через delay мс (0 — сразу, но плавно) */
function statusOff(delay = 0) {
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(() => {
    if (busy) return;
    statusEl.classList.add("gone");
    document.body.classList.remove("working");
    statusTime.textContent = "";
    stopTimer();
  }, delay);
}

/* ---------------- ответ ---------------- */

function showAnswer(text, { err = false, waiting = false } = {}) {
  const clean = stripEcho(text);
  const atBottom =
    answerEl.parentElement.scrollTop + answerEl.parentElement.clientHeight >=
    answerEl.parentElement.scrollHeight - 40;

  answerEl.textContent = clean;
  answerEl.classList.toggle("err", !!err);
  answerEl.classList.toggle("empty", !clean && !waiting);
  answerEl.classList.toggle("waiting", !!waiting && !!clean);

  if (atBottom) answerEl.parentElement.scrollTop = answerEl.parentElement.scrollHeight;
}

function clearAnswer(placeholder = "") {
  answerEl.textContent = placeholder;
  answerEl.classList.remove("err", "waiting");
  answerEl.classList.toggle("empty", !!placeholder);
  diagEl.hidden = true;
}

/* ---------------- поле ввода ---------------- */

function setCompose(open) {
  askWrap.classList.toggle("gone", !open);
  composeBtn.textContent = open ? "−" : "+";
  composeBtn.title = open ? "Свернуть поле" : "Написать запрос";
  if (open) setTimeout(() => inputEl.focus(), 120);
}

composeBtn.addEventListener("click", () => setCompose(askWrap.classList.contains("gone")));

$("send").addEventListener("click", () => ask(inputEl.value));

$("clear").addEventListener("click", () => {
  inputEl.value = "";
  clearAnswer("Пока пусто.");
  statusEl.classList.add("gone");
  document.body.classList.remove("working");
  busy = false;
  currentReq = null;
  stopTimer();
  statusTime.textContent = "";
});

$("copy").addEventListener("click", () => {
  const text = answerEl.textContent || "";
  if (!text.trim()) {
    statusOn("нечего копировать", "err");
    statusOff(1200);
    return;
  }
  navigator.clipboard.writeText(text).then(
    () => {
      statusOn("скопировано", "ok");
      statusOff(1400);
    },
    () => {
      statusOn("браузер не дал доступ к буферу", "err");
      statusOff(2000);
    }
  );
});

inputEl.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    ask(inputEl.value);
  }
  if (e.key === "Escape") setCompose(false);
});

/* ---------------- отправка ---------------- */

function ask(raw) {
  const text = String(raw || "").trim();

  if (!text) {
    // запрос пустой — строка состояния коротко сообщает об этом и гаснет
    statusOn("в запросе ничего нет", "err");
    statusOff(1400);
    inputEl.focus();
    return;
  }

  lastQuestion = text;
  busy = true;
  currentReq = null;

  clearAnswer("");
  statusOn("отправляю запрос", "work");
  setCompose(false);

  chrome.runtime.sendMessage({ type: "ASK", text }, (resp) => {
    if (chrome.runtime.lastError) {
      busy = false;
      statusOn("фон не отвечает", "err");
      statusOff(5000);
      showAnswer("Фоновый скрипт не отвечает: " + chrome.runtime.lastError.message, { err: true });
      return;
    }
    if (!resp) {
      busy = false;
      statusOn("пустой ответ", "err");
      statusOff(5000);
      showAnswer("Расширение не ответило. Перезагрузите его на странице chrome://extensions.", {
        err: true
      });
      return;
    }
    if (resp.error) {
      busy = false;
      statusOn("ошибка запроса", "err");
      statusOff(6000);
      showAnswer(resp.error, { err: true });
      return;
    }
    currentReq = resp.reqId;
    statusOn("ожидание ответа", "work");
  });
}

/* ---------------- поток ответа ---------------- */

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "ANSWER_STATUS") {
    if (msg.reqId && currentReq && msg.reqId !== currentReq) return;
    statusOn(msg.text || "работаю", "work");
    return;
  }
  if (msg.type === "ANSWER_CHUNK") {
    if (msg.reqId && currentReq && msg.reqId !== currentReq) return;
    busy = true;
    statusOn(`печатает · ${words(msg.text)}`, "work");
    showAnswer(msg.text, { waiting: true });
    return;
  }
  if (msg.type === "ANSWER_DONE") {
    if (msg.reqId && currentReq && msg.reqId !== currentReq) return;
    busy = false;
    showAnswer(msg.text);
    const has = (answerEl.textContent || "").trim().length > 0;
    statusOn(has ? `готово · ${words(msg.text)}` : "готово, ответ пустой", has ? "ok" : "err");
    statusOff(has ? 1300 : 4000);
    return;
  }
  if (msg.type === "ANSWER_ERROR") {
    if (msg.reqId && currentReq && msg.reqId !== currentReq) return;
    busy = false;
    showAnswer(msg.text, { err: true });
    statusOn("ошибка", "err");
    statusOff(6000);
    return;
  }
  if (msg.type === "SELECTION_ASKED") {
    lastQuestion = msg.text || "";
    inputEl.value = lastQuestion;
    busy = true;
    clearAnswer("");
    statusOn("запрос со страницы", "work");
    setCompose(false);
  }
});

/* ---------------- прочее ---------------- */

$("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());

$("openChat").addEventListener("click", () => {
  chrome.storage.sync.get({ providerUrl: "https://syntx.ai/ru/agent" }, (cfg) => {
    chrome.tabs.create({ url: cfg.providerUrl, active: true });
  });
});

$("diag").addEventListener("click", () => {
  diagEl.hidden = false;
  diagEl.textContent = "Собираю…";
  statusOn("диагностика", "work");

  chrome.runtime.sendMessage({ type: "DIAG" }, (r) => {
    if (chrome.runtime.lastError || !r) {
      diagEl.textContent = "Фоновый скрипт не отвечает.";
      busy = false;
      statusOn("диагностика не удалась", "err");
      statusOff(4000);
      return;
    }
    if (r.error) {
      diagEl.textContent = r.error + (r.hint ? "\n\n" + r.hint : "");
      busy = false;
      statusOn("диагностика: ошибка", "err");
      statusOff(4000);
      return;
    }

    const lines = [`провайдер: ${r.provider}`, `вкладка: ${r.tab}`, ""];
    for (const f of r.frames || []) {
      lines.push(`— кадр ${f.frameId}: ${f.href}`);
      if (!f.bridge) {
        lines.push("  мост НЕ внедрён (matches в manifest.json)");
        continue;
      }
      const d = f.diag || {};
      lines.push(
        `  документов: ${d.docs}, iframe: ${(d.iframes || []).length}, shadowRoot: ${d.shadowRoots}`
      );
      if (!(d.inputs || []).length) {
        lines.push("  поле ввода НЕ найдено по селекторам");
      } else {
        for (const i of d.inputs) {
          lines.push(`  поле: <${i.tag}> editable=${i.editable} aria="${i.aria}" ph="${i.placeholder}"`);
        }
      }
      const btns = (d.buttons || []).map((b) => `${b.label}${b.ariaDisabled === "true" ? "(dis)" : ""}`);
      if (btns.length) lines.push("  кнопки: " + btns.join(" | "));
    }
    if (r.hint) lines.push("", r.hint);
    diagEl.textContent = lines.join("\n");
    busy = false;
    statusOn("диагностика готова", "ok");
    statusOff(1500);
  });
});

// стартовое состояние: поле открыто для первого запроса,
// после отправки оно свернётся само — останется только ответ
setCompose(true);
statusEl.classList.add("gone");
