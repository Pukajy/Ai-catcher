// skills.js — менеджер скиллов. Тот же принцип, что и в палитре: только текст,
// волосяные линии, никаких «карточек» и скруглений.

const $ = (id) => document.getElementById(id);
const send = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, (r) => resolve(r || {})));

const OPS = [
  "trim",
  "noPreamble",
  "stripFences",
  "extractCode",
  "stripMarkdown",
  "oneline",
  "tighten",
  "noTitle",
  "plainList",
  "limit"
];

const SAMPLE = "Rust не даёт двум потокам менять одну переменную без мьютекса.\n\n\u00abЭто безопасно\u00bb, \u2014 сказал он.";

let skills = [];
let current = null;   // редактируемый скилл
let editingId = null;

const note = (text, bad) => {
  const el = $("note");
  el.textContent = text || "";
  el.classList.toggle("bad", !!bad);
};

/* ---------------- список ---------------- */

async function load(keepId) {
  const r = await send({ type: "SKILLS_LIST" });
  if (r.error) {
    note(r.error, true);
    return;
  }
  skills = r.skills || [];
  $("count").textContent = String(skills.length);
  renderList(keepId);
}

function renderList(keepId) {
  const list = $("list");
  list.innerHTML = "";

  skills.forEach((s, i) => {
    const b = document.createElement("button");
    b.className = "item" + (s.id === (keepId || editingId) ? " on" : "");
    b.dataset.id = s.id;

    const n = document.createElement("span");
    n.className = "n";
    n.textContent = String(i + 1).padStart(2, "0");

    const nm = document.createElement("span");
    nm.className = "nm";
    nm.textContent = s.name;

    const ht = document.createElement("span");
    ht.className = "ht";
    ht.textContent = s.hint || s.id;

    const o = document.createElement("span");
    o.className = "o";
    o.textContent = s.origin === "builtin" ? "" : s.origin === "generated" ? "сген" : "свой";

    b.append(n, nm, ht, o);
    b.addEventListener("click", () => select(s.id));
    list.appendChild(b);
  });
}

/* ---------------- редактор ---------------- */

function blank() {
  return { id: "", name: "", hint: "", template: "", ops: ["noPreamble", "tighten"], args: [] };
}

function renderOps() {
  const box = $("ops");
  box.innerHTML = "";
  for (const op of OPS) {
    const l = document.createElement("label");
    const c = document.createElement("input");
    c.type = "checkbox";
    c.checked = (current.ops || []).includes(op);
    c.addEventListener("change", () => {
      const set = new Set(current.ops || []);
      if (c.checked) set.add(op);
      else set.delete(op);
      current.ops = OPS.filter((o) => set.has(o));
      preview();
    });
    l.append(c, document.createTextNode(op));
    box.appendChild(l);
  }
}

function renderArgsBox() {
  // аргументы живут в шаблоне как {{key}}; отдельный редактор для них избыточен,
  // поэтому показываем только то, что уже есть, и не плодим форму
  const keys = [...new Set([...String(current.template || "").matchAll(/\{\{\s*([a-z0-9_-]+)\s*\}\}/gi)].map((m) => m[1]))];
  const extra = keys.filter((k) => k !== "text");
  return extra;
}

function preview() {
  const tpl = String(current.template || "");
  const missing = /\{\{\s*text\s*\}\}/.test(tpl);

  let out = tpl.replace(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (all, key) => {
    if (key === "text") return SAMPLE;
    const arg = (current.args || []).find((a) => a.key === key);
    return arg ? arg.value || `<${key}>` : `<${key}>`;
  });

  $("prev").textContent = out || "—";

  // грубая проверка постобработки: те же операции, что в фоне
  let res = "Конечно! Вот результат:\n```\nГотовый ответ модели.\n```";
  const ops = current.ops || [];
  if (ops.includes("noPreamble")) res = res.replace(/^\s*(конечно|разумеется|вот)[^\n]{0,90}\n+/i, "");
  if (ops.includes("stripFences")) res = res.replace(/^[ \t]*```[a-zA-Z0-9+#._-]*[ \t]*$/gm, "");
  if (ops.includes("trim")) res = res.trim();
  $("prevOut").textContent = res;

  $("save").disabled = !missing || !tpl.trim();
  note(missing ? "" : "в шаблоне нет {{text}} — скилл не узнает, что обрабатывать", !missing);
}

function select(id) {
  const s = skills.find((x) => x.id === id);
  if (!s) return;

  editingId = id;
  current = {
    id: s.id,
    name: s.name,
    hint: s.hint || "",
    template: s.template || "",
    ops: s.ops || [],
    args: s.args || []
  };

  $("mode").textContent = s.origin === "builtin" ? `правка встроенного · ${s.id}` : `скилл · ${s.id}`;
  $("name").value = current.name;
  $("hint").value = current.hint;
  $("template").value = current.template;
  $("del").textContent = s.origin === "builtin" ? "вернуть встроенный" : "удалить";
  $("del").disabled = s.origin === "builtin";

  renderOps();
  preview();
  renderList(id);
  note("");
}

function reset() {
  editingId = null;
  current = blank();
  $("mode").textContent = "новый скилл";
  $("name").value = "";
  $("hint").value = "";
  $("template").value = "";
  $("del").disabled = true;
  renderOps();
  preview();
  renderList(null);
  note("");
}

/* ---------------- действия ---------------- */

$("newBtn").addEventListener("click", reset);

$("name").addEventListener("input", () => {
  current.name = $("name").value;
});
$("hint").addEventListener("input", () => {
  current.hint = $("hint").value;
});
$("template").addEventListener("input", () => {
  current.template = $("template").value;
  preview();
});

$("save").addEventListener("click", async () => {
  const r = await send({
    type: "SKILL_SAVE",
    skill: {
      id: current.id || current.name,
      name: $("name").value.trim(),
      hint: $("hint").value.trim(),
      template: $("template").value,
      ops: current.ops,
      args: current.args
    }
  });

  if (r.error) {
    note(r.error, true);
    return;
  }
  note(`сохранено · ${r.skill.id}`);
  await load(r.skill.id);
  select(r.skill.id);
});

$("del").addEventListener("click", async () => {
  if (!editingId) return;
  const r = await send({ type: "SKILL_DELETE", id: editingId });
  if (r.error) {
    note(r.error, true);
    return;
  }
  note("удалено");
  editingId = null;
  await load();
  reset();
});

$("exp").addEventListener("click", async () => {
  const r = await send({ type: "SKILLS_EXPORT" });
  $("io").value = r.json || r.error || "";
});

$("imp").addEventListener("click", async () => {
  const json = $("io").value.trim();
  if (!json) {
    note("вставь JSON в поле слева", true);
    return;
  }
  const r = await send({ type: "SKILLS_IMPORT", json });
  if (r.error) {
    note(r.error, true);
    return;
  }
  note(`добавлено: ${r.added}`);
  await load();
});

/* ---------------- генерация моделью ---------------- */

let genReq = null;

$("gen").addEventListener("click", async () => {
  const description = $("desc").value.trim();
  if (description.length < 6) {
    $("genNote").textContent = "опиши подробнее";
    return;
  }

  $("genNote").textContent = "отправляю модель…";
  $("gen").disabled = true;

  const r = await send({ type: "SKILL_GENERATE", description });
  if (r.error) {
    $("genNote").textContent = r.error;
    $("gen").disabled = false;
    return;
  }

  genReq = r.reqId;
  $("genNote").textContent = "модель думает…";
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !genReq || msg.reqId !== genReq) return;

  if (msg.type === "ANSWER_CHUNK") {
    $("genNote").textContent = "собираю…";
    return;
  }
  if (msg.type === "ANSWER_ERROR") {
    $("genNote").textContent = msg.text || "не вышло";
    $("gen").disabled = false;
    genReq = null;
    return;
  }
  if (msg.type === "ANSWER_DONE") {
    genReq = null;
    $("gen").disabled = false;
    const ok = /создан/i.test(msg.text || "");
    $("genNote").textContent = ok ? "готово" : "не разобрал ответ";
    if (!ok) note(String(msg.text || "").slice(0, 300), true);
    $("desc").value = "";
    load();
  }
});

reset();
load();
