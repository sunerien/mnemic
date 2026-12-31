"use strict";
const $ = (selector) => document.querySelector(selector);
let key = location.hash.slice(1);
history.replaceState(null, "", "/");
let scope = "";
let view = "active", offset = 0, query = "", serial = 0;

function add(parent, tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  parent.append(el);
  return el;
}

async function read(path, inspectionQuery) {
  const selection = manage.selection();
  const res = await fetch("/api/" + scope + path, {redirect: "error", headers: {
    ...inspectionQuery && {"X-Mnemic-Query": encodeURIComponent(inspectionQuery)},
    Authorization: "Bearer " + key, ...selection && {"X-Mnemic-Selection": selection}
  }});
  if (res.status === 403 && selection && selection === manage.selection()) manage.stop();
  if (!res.ok) throw new Error();
  return res.json();
}

const sources = {
  USER_EXPLICIT: "用户陈述", USER_CORRECTION: "用户修正", PROJECT_FILE: "项目文件",
  TOOL_OBSERVATION: "工具观察", DOCUMENT: "文档", WEB_CONTENT: "网页", AGENT_INFERENCE: "模型推断"
};
const actions = {
  create: "新建", extend: "补充内容", supersede: "替换旧值", strengthen: "再次佐证",
  weaken: "降低置信度", retract: "撤回", ignore: "未采纳"
};
const reasons = {
  equivalent: "内容相同", contained: "补充细节", authority: "来源优先级",
  late_evidence: "迟到证据", temporal: "按生效时间", legacy: "旧版导入"
};
const sections = {stack: "技术栈", progress: "进展", issues: "待解决问题", other: "其他"};
const date = (v) => new Date(v).toLocaleString("zh-CN", {hour12:false});
const percent = (v) => v == null ? "未知" : Math.round(v * 100) + "%";

function decision(list, event) {
  const li = add(list, "li", "");
  const label = [actions[event.action] || event.action, reasons[event.reason]];
  if (event.revision) label.push("v" + event.revision);
  add(li, "h3", label.filter(Boolean).join(" · "));
  const source = sources[event.source] || event.source;
  const meta = [source];
  if (event.reviewed) meta.push("已人工审核");
  if (event.proposal && event.proposal.source !== event.source) {
    meta.push("原始来源 " + sources[event.proposal.source]);
  }
  if (event.origin) meta.push("旧版导入");
  meta.push("置信度 " + percent(event.confidence_before) + " → " + percent(event.confidence_after));
  add(li, "small", meta.join(" · "));
  add(li, "p", event.value);
  const times = add(li, "div", "");
  times.className = "times";
  for (const [label, start] of [["生效", event.valid_at], ["记录", event.recorded_at]]) {
    add(times, "time", label + " " + date(start)).dateTime = start;
  }
  add(li, "code", "证据 " + event.evidence_id);
}

function timeline(el, id) {
  const generation = serial;
  const details = add(el, "details", "");
  add(details, "summary", "决策轨迹");
  const list = add(details, "ol", "");
  const state = add(details, "small", "");
  state.setAttribute("role", "status");
  const more = add(details, "button", "加载更早记录");
  more.hidden = true;
  async function earlier() {
    if (generation !== serial) return;
    more.disabled = true;
    state.textContent = "正在读取…";
    try {
      const rows = await read("timeline?" + new URLSearchParams({id, offset: list.childElementCount}));
      for (const row of rows.slice(0, 20)) decision(list, row);
      state.textContent = "";
      more.hidden = rows.length <= 20;
    } catch {
      list.replaceChildren();
      state.textContent = "轨迹已不可用，请重新查询这条记忆。";
      more.hidden = true;
    } finally { more.disabled = false; }
  }
  details.addEventListener("toggle", () => {
    if (details.open && !list.childElementCount && !more.disabled) earlier();
  });
  more.onclick = earlier;
}

function profile(snapshot) {
  const status = $("#status");
  if (!snapshot) {
    status.textContent = "尚未发布项目画像。可在终端用 profile-set 选择记忆，再用 consolidate 发布。";
    return;
  }
  status.textContent = "画像 v" + snapshot.revision + " · " + date(snapshot.compiled_at)
    + " · 可见 " + snapshot.items.length + " 条"
    + (snapshot.unavailable ? "，另有 " + snapshot.unavailable + " 条已变更或不可用" : "");
  for (const [section, title] of Object.entries(sections)) {
    const items = snapshot.items.filter((item) => item.section === section);
    if (!items.length) continue;
    const group = add($("section"), "article", "");
    add(group, "h2", title);
    for (const item of items) {
      add(group, "h3", item.key || "未分类");
      add(group, "p", item.value);
      add(group, "code", "证据 " + item.evidence_id);
    }
  }
}

function card(item, reveal) {
  const generation = serial;
  const el = add($("section"), "article", "");
  const pending = view === "pending";
  add(el, "h2", item.key || "未分类");
  if (pending) return review.render(el, item, generation);
  add(el, "p", item.current_value);
  add(el, "code", item.id);
  if (item.version && manage.selection()) changes.controls(el, item, generation);
  if (view === "active") {
    timeline(el, item.id);
    if (item.id === reveal) el.querySelector("details").open = true;
  }
  const details = add(el, "details", "");
  add(details, "summary", "版本记录 · v" + item.revision + " · " + item.evidence_count + " 条证据");
  details.addEventListener("toggle", async () => {
    if (generation !== serial || !details.open || details.querySelector("div")) return;
    const box = add(details, "div", "正在读取…");
    box.className = "versions";
    try {
      const rows = await read("history?id=" + encodeURIComponent(item.id));
      box.replaceChildren();
      for (const row of rows) {
        add(box, "small", "v" + row.revision + " · " + date(row.recorded_at));
        add(box, "p", row.value);
        add(box, "code", "证据 " + row.evidence_id);
      }
    } catch { box.textContent = "无法加载版本记录"; }
  });
}

async function load(reveal) {
  const request = ++serial;
  $("section").replaceChildren();
  $("footer").hidden = true;
  diagnostics.form(view === "inspect");
  $("form").hidden = view === "pending" || view === "profile" || view === "retention";
  $("#simulate").hidden = view !== "inspect";
  const status = $("#status");
  status.textContent = "正在读取…";
  const params = new URLSearchParams({offset});
  if (query) params.set("q", query);
  try {
    if (view === "inspect") {
      const preview = $("#simulate input").checked;
      const info = await read(preview ? "inspect-decay" : "inspect", query);
      if (request === serial) diagnostics.render(info, preview);
      return;
    }
    if (view === "retention") {
      const state = await read(view);
      if (request === serial) retention.render(state);
      return;
    }
    const rows = await read(view === "profile" ? view : view + "?" + params);
    if (request !== serial) return;
    if (view === "profile") return profile(rows);
    status.textContent = rows.length ? (view === "pending" && !manage.selection() ? "当前链接只读。请在管理会话中或使用终端 review 命令处理。" : "") : (view === "pending" ? "暂无待审核提案" : "暂无匹配的记忆");
    rows.slice(0, 20).forEach(item => card(item, reveal));
    $("footer").hidden = !offset && rows.length <= 20;
    $("footer span").textContent = "第 " + (offset / 20 + 1) + " 页";
    $("#prev").disabled = !offset;
    $("#next").disabled = rows.length <= 20;
  } catch {
    if (request === serial) status.textContent = scope ? "此项目暂不可用，请检查目录和本机登记信息。" : "读取失败，请重新打开终端中打印的完整链接。";
  }
}
$("#simulate input").onchange = () => load();
$("form").onsubmit = (event) => {
  event.preventDefault();
  query = $('form input').value.trim();
  offset = 0;
  load();
};
for (const button of document.querySelectorAll("nav button")) {
  button.onclick = () => {
    $('[aria-pressed="true"]').setAttribute("aria-pressed", "false");
    button.setAttribute("aria-pressed", "true");
    view = button.dataset.view;
    $("#simulate input").checked = false;
    query = $('form input').value = "";
    offset = 0;
    load();
  };
}
$("#prev").onclick = () => { offset -= 20; load(); };
$("#next").onclick = () => { offset += 20; load(); };

async function start() {
  $("nav").hidden = $("form").hidden = true;
  const index = await read("projects");
  if (index.single) {
    $("#project").textContent = index.single;
    $("nav").hidden = false;
    return load();
  }
  $("#layout").classList.add("multiple");
  $("aside").hidden = false;
  $("#project").textContent = "项目工作区";
  if (index.management) return manage.start(index);
  if (!index.projects.length) {
    $("#status").textContent = "还没有登记项目。请在终端中初始化项目，然后重新打开完整链接。";
    return;
  }
  for (const project of index.projects) {
    const button = add($("#projects"), "button", "");
    add(button, "b", project.name);
    add(button, "span", "\u2066" + project.path + "\u2069");
    button.title = project.path;
    button.onclick = () => {
      for (const item of $("#projects").children) {
        item.setAttribute("aria-current", String(item === button));
      }
      scope = "projects/" + encodeURIComponent(project.id) + "/";
      $("h1").textContent = project.name;
      $("#directory").textContent = project.path;
      $("#directory").hidden = $("nav").hidden = false;
      $('nav button[data-view="active"]').click();
    };
  }
  $("#projects button").click();
}

start().catch(() => {
  $("#status").textContent = "无法读取项目信息，请重新打开终端中打印的完整链接。";
});
