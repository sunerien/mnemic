"use strict";

const review = (() => {
  const labels = {accept: ["采纳提案"], reject: ["拒绝提案"]};
  const handles = action => Object.hasOwn(labels, action);

  function impact(action, item) {
    if (action === "reject") return "仅拒绝这条提案。不会改动生效记忆。";
    return item.first ? "以用户修正的身份创建记忆，后续可以召回。" :
      "将提案作为用户修正发布为新版本。保留原有证据，后续召回使用新值。";
  }

  function compare(parent, item) {
    const pair = add(parent, "div", "");
    pair.className = "review-pair";
    const current = add(pair, "div", "");
    const existing = item.existing;
    add(current, "h3", existing ? "当前值 · v" + item.current_revision : "当前值");
    if (existing) {
      add(current, "p", item.current_value);
      add(current, "small", sources[existing.source] + " · 当前置信度 " + percent(existing.confidence));
      add(current, "small", "生效 " + date(existing.valid_at));
      add(current, "small", "记录 " + date(existing.recorded_at));
      add(current, "code", "证据 " + existing.id);
    } else {
      add(current, "p", item.stale ? "这个主题已有记录，当前内容不可用。" : "尚无生效记录");
    }
    const proposal = add(pair, "div", "");
    const meta = item.proposal;
    add(proposal, "h3", item.first ? "首次提案" : "建议值 · 基于 v" + item.base_revision);
    add(proposal, "p", item.candidate);
    add(proposal, "small", meta ? sources[meta.source] + " · 提案置信度 " + percent(meta.score.confidence) : "用户直接提交 · 未评分");
    if (meta) add(proposal, "small", "生效 " + date(meta.valid_at));
    add(proposal, "small", "收到 " + date(item.received_at));
    if (item.entities?.length) add(proposal, "small", "实体 " + item.entities.join("、"));
    add(proposal, "code", "提案 " + item.id);
  }

  function render(el, item, generation) {
    if (item.stale) add(el, "p", item.first ? "主题已有记录，无法按首次提案采纳。" : "版本已变更，不能覆盖当前值。").className = "stale";
    if (item.expired) add(el, "p", "提案已超过七天，等待清理。").className = "stale";
    compare(el, item);
    if (!manage.selection()) return;
    const row = add(el, "div", "");
    row.className = "actions review-actions";
    for (const action of ["reject", "accept"]) {
      if (action === "accept" && (item.stale || item.expired)) continue;
      const button = add(row, "button", labels[action][0]);
      if (action === "accept") button.className = "primary";
      button.onclick = () => {
        if (generation === serial && manage.selection()) manage.preview({action, id: item.id, version: item.version});
      };
    }
  }

  return {handles, labels, compare, impact, render};
})();
