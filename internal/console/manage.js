"use strict";

const manage = (() => {
  const states = {
    registered: ["已登记", "forget"], missing: ["目录不存在", "forget"],
    empty: ["尚未创建", "create"], moved: ["目录已移动", "locate"],
    unregistered: ["待登记", "register"], conflict: ["身份冲突", null]
  };
  const labels = {
    ...changes.labels,
    ...review.labels,
    ...transfers.labels,
    ...retention.labels,
    create: ["创建项目", "在这个目录下新建 .mnemic 并登记到本机。"],
    register: ["登记项目", "仅登记你信任的本地数据库。请核对目录和项目 ID。"],
    locate: ["更新位置", "用新位置替换原来的登记。需要重新设置捕获权限。"],
    forget: ["移除登记", "移除本机登记和捕获权限。目录和记忆数据库都会保留。"]
  };
  let session, ticket, timer, pendingAction, busy = false;

  function notice(message, error = false) {
    const box = $("#notice");
    box.hidden = !message;
    box.classList.toggle("error", error);
    box.textContent = message;
  }

  function clear() {
    serial++;
    $("#simulate").hidden = true;
    $("#simulate input").checked = false;
    scope = query = "";
    $('form input').value = "";
    $("section").replaceChildren();
    $("#workspace").replaceChildren();
    $("#transfers").replaceChildren();
    $("#transfers").hidden = true;
    $("#directory").textContent = $("#status").textContent = "";
    $("h1").textContent = "项目管理";
    for (const el of ["#workspace", "#directory", "nav", "form", "footer"]) $(el).hidden = true;
    notice("");
    dismiss();
  }

  function stop(message = "管理权限已失效。请从终端重新授权。") {
    session = null;
    key = "";
    clearInterval(timer);
    clear();
    $("#projects").replaceChildren();
    $("aside").hidden = $("#end-session").hidden = true;
    $("#layout").classList.remove("multiple");
    $("#access").textContent = "管理已结束";
    $("#status").textContent = message;
  }

  async function post(action, data) {
    const active = session;
    const res = await fetch("/api/manage/" + action, {
      method: "POST", redirect: "error",
      headers: {Authorization: "Bearer " + key, "Content-Type": "application/json",
        "X-Mnemic-CSRF": active.csrf, "X-Mnemic-Selection": active.selection},
      body: JSON.stringify(data)
    });
    if (session !== active) return;
    if (res.status === 403) {
      stop("管理已结束，或另一标签页已切换项目。请重新打开有效链接。");
      return;
    }
    if (!res.ok) throw new Error(String(res.status));
    if (action === "revoke" || action === "cancel") return;
    const body = await res.json();
    if (session === active) return body;
  }

  function lock(value) {
    busy = value;
    for (const el of document.querySelectorAll("#projects button, #workspace button, dialog button, .actions button")) el.disabled = value;
    for (const el of document.querySelectorAll("nav, form, footer, .policy-fields, #simulate")) el.inert = value;
  }

  async function select(slot) {
    if (busy || !session) return;
    lock(true);
    clear();
    try {
      const index = await post("select", {slot});
      if (index) show(index);
    } catch {
      if (session) stop("切换失败。请重新打开终端中的链接。");
    } finally { lock(false); }
  }

  function dismiss() {
    ticket = pendingAction = null;
    changes.clear();
    $("#confirmation").close();
    $("dialog dl").replaceChildren();
    $("#details").replaceChildren();
  }

  async function cancel() {
    if (busy || !ticket) return;
    const data = {ticket};
    dismiss();
    try { await post("cancel", data); } catch { /* No changes requested. */ }
  }

  function conflict(message) {
    notice(message, true);
    if (scope) add($("#notice"), "button", "重新加载").onclick = () => {
      notice("");
      load();
    };
  }

  async function preview(data) {
    if (busy || !session) return;
    lock(true);
    notice("");
    try {
      const info = await post("preview", data);
      if (!info) return;
      const [title, effect] = labels[info.action];
      ticket = info.ticket;
      pendingAction = {action: info.action, id: data.id};
      if (retention.handles(info.action)) retention.compare(info.details);
      else if (review.handles(info.action)) review.compare($("#details"), info.details);
      else if (transfers.handles(info.action)) transfers.describe(info);
      else if (info.details) changes.describe(info.details, info.action);
      $("#dialog-heading").textContent = "确认" + title;
      $("#impact").textContent = review.handles(info.action) ? review.impact(info.action, info.details) : effect;
      const p = info.project;
      const list = $("dialog dl");
      list.replaceChildren();
      for (const [label, value] of [["项目", p.name], ["原位置", p.previous_path],
        ["目录", p.path], ["项目 ID", p.id || "创建后生成"]]) {
        if (!value) continue;
        add(list, "dt", label);
        add(list, "dd", value);
      }
      $("#confirm").textContent = title;
      $("#confirm").classList.toggle("danger", ["forget", "delete", "reject"].includes(info.action));
      lock(false);
      $("#confirmation").showModal();
    } catch (e) {
      if (!session) return;
      if (retention.handles(data.action)) {
        if (e.message === "400") notice("请检查半衰期的范围和顺序。", true);
        else conflict("策略可能已变更，请重新加载核对。");
      } else if (transfers.handles(data.action)) {
        notice(transfers.failure(data.action, e.message), true);
      } else if (review.handles(data.action) && e.message === "409") {
        await reviewConflict();
      } else if (e.message === "400" && data.action === "edit") {
        notice("修改未通过校验。请检查内容、JSON 格式、长度和敏感信息。", true);
      } else {
        conflict("无法预览。项目或记忆可能已变动，请核实后再试。");
      }
    } finally { lock(false); }
  }

  async function reviewConflict() {
    notice("审核未完成。提案或当前记忆已有变化，或确认已过期。请核对最新列表。", true);
    await load();
  }

  async function confirm() {
    if (busy || !ticket) return;
    lock(true);
    const {action, id} = pendingAction;
    const data = {ticket};
    dismiss();
    try {
      const index = await post("confirm", data);
      if (index) {
        if (id || retention.handles(action)) {
          session = index.management;
          notice(labels[action][0] + "操作已保存。");
          await load(action === "edit" ? id : undefined);
        } else {
          show(index);
          notice(transfers.handles(action) ? transfers.receipt(index.transfer) : "项目登记已更新。");
        }
      }
    } catch (e) {
      if (session && review.handles(action) && e.message === "409") await reviewConflict();
      else if (session && retention.handles(action)) conflict("策略可能已变更或确认已过期，请重新加载核对。");
      else if (session && transfers.handles(action)) notice("未确认完成。请先核对目标目录或项目内容再重试。", true);
      else if (session) conflict(id ? "未确认保存。预览可能已过期或记忆已有变化，请重新加载核对。"
        : "操作未确认。预览可能已过期或项目已变动，请用 mnemic projects 核实后再试。");
    } finally { lock(false); }
  }

  function show(index) {
    clear();
    session = index.management;
    $("#projects").replaceChildren();
    for (const p of index.projects) {
      const button = add($("#projects"), "button", "");
      button.setAttribute("aria-current", String(p.slot === session.selected));
      add(button, "b", p.name);
      add(button, "span", "\u2066" + p.path + "\u2069");
      add(button, "small", states[p.status][0]);
      button.title = p.path;
      button.onclick = () => select(p.slot);
    }
    const p = index.projects.find(x => x.slot === session.selected);
    if (!p) {
      $("#status").textContent = index.projects.length ? "选择一个已授权目录。" : "本次授权范围内已无项目。";
      return;
    }
    $("h1").textContent = p.name;
    $("#directory").textContent = p.path;
    const box = $("#workspace");
    box.hidden = $("#directory").hidden = false;
    const [state, action] = states[p.status];
    const meta = add(box, "div", "");
    add(meta, "b", state);
    if (p.id) add(meta, "code", p.id);
    if (p.previous_path) add(meta, "p", "原位置 " + p.previous_path);
    if (!action) {
      add(meta, "p", "无法核实目录或数据库身份。请在终端检查同一 ID 的副本、文件权限和登记信息。");
      return;
    }
    if (action === "create") {
      const input = add(meta, "input", "");
      input.maxLength = 256;
      input.setAttribute("aria-label", "项目显示名称");
      input.placeholder = "项目显示名称";
      input.value = p.name;
    }
    const button = add(box, "button", labels[action][0]);
    if (action !== "forget") button.className = "primary";
    button.onclick = () => preview(action === "create" ? {action, name: $("#workspace input").value.trim()} : {action});
    if (p.status === "registered") {
      transfers.show(session);
      scope = "projects/" + encodeURIComponent(p.id) + "/";
      $("nav").hidden = false;
      $('nav button[data-view="active"]').click();
    }
  }

  function start(index) {
    $("#project").textContent = "项目管理";
    $("aside h2").textContent = "已授权目录";
    $("aside p").textContent = "仅限本次启动时指定的目录。";
    $("aside code").hidden = true;
    const end = $("#end-session");
    end.hidden = false;
    end.onclick = async () => {
      end.disabled = true;
      try {
        await post("revoke", {});
        if (session) stop("管理权限已撤销。可在终端按 Ctrl+C 关闭服务。");
      } catch { stop("未能确认撤销。请在终端按 Ctrl+C 停止服务。"); }
    };
    $("#cancel").onclick = cancel;
    $("#confirmation").oncancel = event => { event.preventDefault(); cancel(); };
    $("#confirm").onclick = confirm;
    const deadline = Date.now() + index.management.remaining_ms;
    function tick() {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      if (left <= 0) return stop();
      $("#access").textContent = "管理剩余 " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
    }
    show(index);
    timer = setInterval(tick, 1000);
    tick();
    if (!session) return;
    if (index.projects.length && session.selected === "-1") select(index.projects[0].slot);
    window.addEventListener("pagehide", () => stop());
  }
  return {start, stop, preview, selection: () => session?.selection};
})();
