"use strict";

const retention = (() => {
  const labels = {
    retention: ["保存策略", "按新半衰期计算后续启用衰减的检索。历史版本和已保存的轨迹保持原样。"],
    "retention-reset": ["恢复默认", "将四类半衰期恢复为默认天数。置顶和历史证据保持原样。"]
  };
  const types = {constraint: "工程约束", decision: "决策与经验", preference: "个人偏好", progress: "任务进度"};
  const kind = name => name === "experience" ? "经验" : types[name] || "普通事实";
  const handles = action => Object.hasOwn(labels, action);

  function compare({before, after}) {
    const list = add($("#details"), "dl", "");
    for (const [key, label] of Object.entries(types)) {
      add(list, "dt", label);
      add(list, "dd", `${before[key]} → ${after[key]} 天`);
    }
  }

  function render(state) {
    const editable = !!manage.selection();
    $("#status").textContent = editable ? "此设置只影响启用衰减的检索。保存前请核对项目和天数。"
      : "只读视图。请在终端或本地管理会话中更改策略。";
    const box = add($("section"), "article", "");
    add(box, "h2", "记忆半衰期 · 天");
    add(box, "p", "经过一个半衰期，记忆的显著性降为原来的一半。数值越大，影响保留越久。");
    const grid = add(box, "div", "");
    grid.className = "policy-fields";
    const inputs = [];
    for (const [key, name] of Object.entries(types)) {
      const item = add(grid, "label", name);
      if (editable) {
        const field = add(item, "input", "");
        field.type = "number";
        field.min = 1;
        field.max = 36500;
        field.required = true;
        field.value = state.effective[key];
        field.setAttribute("aria-label", name + "半衰期");
        inputs.push(field);
      } else {
        add(item, "b", state.effective[key] + " 天");
      }
      add(item, "small", "默认 " + state.defaults[key] + " 天");
    }
    if (editable) {
      add(box, "small", "请输入 1 至 36500 的整数。工程约束 ≥ 决策与经验 > 个人偏好 > 任务进度。");
      const bar = add(box, "div", "");
      bar.className = "actions policy-buttons";
      const revision = String(state.revision);
      const save = add(bar, "button", "核对修改");
      save.className = "primary";
      save.onclick = () => {
        for (const el of inputs) if (!el.reportValidity()) return;
        manage.preview({action:"retention", revision, days:inputs.map(e => String(e.valueAsNumber)).join(",")});
      };
      add(bar, "button", "恢复默认").onclick = () => manage.preview({action:"retention-reset", revision});
    }
    const notes = add($("section"), "article", "");
    add(notes, "h2", "哪些记忆会受影响");
    add(notes, "p", "普通事实和旧版未分类记录不按时间衰减。置顶到画像的记忆免于衰减，但仍要匹配查询。已删除、已撤回的记录不会出现。");
    add(notes, "p", "在「召回分析」中勾选试算即可对比排序。终端和 MCP 启动时使用以下选项才会启用衰减。");
    add(notes, "code", "--hybrid --decay");
  }
  return {labels, handles, compare, render, kind};
})();
