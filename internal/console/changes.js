"use strict";

const changes = (() => {
  const labels = {
    edit: ["修正", "新增用户修正版本。原值和证据保留，相关的旧提案可能失效。"],
    pin: ["置顶到画像", "加入项目画像成员。下次在终端执行 consolidate --confirm 后发布。启用衰减时，已置顶记忆免于衰减。"],
    unpin: ["取消置顶", "移出画像并立即隐藏已发布的引用。记忆仍可正常召回。"],
    delete: ["删除记忆", "停止召回并拒绝这条记忆的待审提案。记忆内容和历史记录保留。"],
    restore: ["恢复记忆", "重新参与召回。不会恢复旧提案或重新生成向量。"]
  };

  function clear() {
    $("#editor").close();
    $("#proposed").value = $("#edit-target").textContent = "";
    $("#compare").onclick = null;
  }

  function edit(item, submit) {
    const input = $("#proposed");
    $("#edit-target").textContent = item.key || "未分类";
    input.value = item.current_value;
    input.oninput = () => {
      $("#compare").disabled = !input.value.trim() || input.value.trim() === item.current_value;
    };
    input.oninput();
    $("#compare").onclick = () => {
      const value = input.value;
      clear();
      submit("edit", value);
    };
    $("#edit-cancel").onclick = clear;
    $("#editor").oncancel = event => { event.preventDefault(); clear(); };
    $("#editor").showModal();
    input.focus();
  }

  function controls(card, item, generation) {
    if (item.archived) {
      add(card, "small", "旧版归档 · 仅可查看");
      return;
    }
    const row = add(card, "div", "");
    row.className = "actions";
    const submit = (action, value) => {
      if (generation === serial && manage.selection()) {
        manage.preview({action, id: item.id, version: item.version, value});
      }
    };
    const actions = item.status === "active" ? ["edit", item.pinned ? "unpin" : "pin", "delete"] : ["restore"];
    if (item.pinned) add(card.querySelector("h2"), "small", "画像已选");
    for (const action of actions) {
      const button = add(row, "button", labels[action][0]);
      if (action === "delete") button.className = "remove";
      button.onclick = () => action === "edit" ? edit(item, submit) : submit(action);
    }
  }

  function describe({current, proposed, affected}, action) {
    const box = $("#details");
    add(box, "h3", (current.key || "未分类") + " · v" + current.revision);
    add(box, "code", current.id);
    add(box, "small", "当前内容");
    add(box, "p", current.current_value);
    if (action === "edit") {
      add(box, "small", "修改后");
      add(box, "p", proposed).className = "replacement";
    }
    if (action === "delete" && affected) add(box, "p", "同时拒绝 " + affected + " 条待审提案。");
    if (current.pinned && action === "delete") add(box, "small", "已置顶，删除后在画像中隐藏。");
    if (current.pinned && action === "restore") add(box, "small", "保留原画像成员资格，已发布的对应引用可能重新可见。");
  }
  return {labels, clear, controls, describe};
})();
