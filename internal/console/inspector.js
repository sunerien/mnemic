"use strict";

const diagnostics = (() => {
  function form(active) {
    const input = $("form input");
    const prompt = active ? "输入任务或关键词，检查本地召回" : "搜索主题或正文";
    input.placeholder = prompt;
    input.setAttribute("aria-label", active ? "调试查询" : "搜索记忆");
    $("form button").textContent = active ? "分析" : "搜索";
  }

  function overview(info) {
    const box = add($("section"), "article", "");
    box.className = "inspector";
    const numbers = add(box, "dl", "");
    numbers.className = "indicators";
    const size = info.bytes < 1048576 ? (info.bytes / 1024).toFixed(0) + " KiB"
      : (info.bytes / 1048576).toFixed(1) + " MiB";
    for (const [label, n] of [["生效", info.active], ["已删除", info.deleted], ["待审核", info.pending],
      ["其中冲突", info.conflicts], ["主库空间", size]]) {
      const item = add(numbers, "div", "");
      add(item, "dt", label);
      add(item, "dd", String(n));
    }
    const s = info.sample;
    if (s) {
      add(box, "p", `最近记录的 ${s.requests} 次召回中，${s.matched} 次有结果 · ${percent(s.matched / s.requests)}`);
      add(box, "small", date(s.first) + " 至 " + date(s.last) + " · 仅统计已保存的轨迹，最多 100 次。");
    } else {
      add(box, "p", "召回频率暂无可用数据。仅统计主动保存的有效轨迹。");
    }
    const details = add(box, "details", "");
    add(details, "summary", "统计范围与排序规则");
    add(details, "small", "数量为当前项目状态。冲突按已有生效记忆的待审核提案数计算。主库空间含空闲页，不含日志和备份。");
    add(details, "small", "只检索当前生效版本。旧版本可从决策轨迹核对。未审核、已删除或撤回的内容不参与排名。");
    add(details, "small", "关键词取前 128 条，实体或主题取前 200 条。每路贡献为 1 ÷ (60 + 名次)，相加后按需试算衰减，取前 5 条。同分按记忆 ID 排序。");
  }

  function match(m, score, number, sample) {
    const el = add($("section"), "article", "");
    el.className = "ranked";
    add(el, "b", (score.retention ? "衰减后 " : "RRF ") + score.score.toFixed(6)).className = "match-score";
    add(el, "h2", number + " · " + (m.key || "未分类"));
    add(el, "p", m.current_value);
    const signals = add(el, "div", "");
    signals.className = "breakdown";
    for (const [route, label] of [["keyword", "关键词"], ["entity", "实体或主题"]]) {
      const component = score.components.find(c => c.route === route);
      add(signals, "span", component ? `${label} #${component.rank} · +${component.contribution.toFixed(6)}`
        : label + " 未入选");
    }
    if (score.retention) {
      const d = score.retention;
      const rule = d.pinned ? "置顶免衰减" : d.half_life_days ? "半衰期 " + d.half_life_days + " 天" : "不按时间衰减";
      add(el, "small", `${retention.kind(d.kind)} · ${rule} · 已过 ${d.age_days.toFixed(1)} 天 · 原分 ${d.score_before_decay.toFixed(6)}`);
    }
    add(el, "small", sample ? `本条证据出现在 ${sample.hits[m.evidence_id]} / ${sample.requests} 次已记录召回中`
      : "本条证据的召回频率未知");
    add(el, "code", "证据 " + m.evidence_id);
    timeline(el, m.id);
  }

  function render(info, preview) {
    $("#status").textContent = "只读分析 · 不保存查询，不强化记忆。向量和精排未启用。" + (preview ? "本次试算衰减。" : "衰减未启用。");
    overview(info);
    const r = info.result;
    if (!r) return;
    const reasons = {
      no_terms: "未找到可检索的词或实体，请补充关键词。",
      empty_project: "本项目没有生效中的记忆。",
      no_match: "当前版本没有命中关键词、实体或主题。历史版本和待审核提案不参与召回。",
      top_five: `仅展示前 5 条，另有 ${info.candidates - r.memories.length} 条排名靠后。`
    };
    const summary = r.abstained ? "未召回" : `候选 ${info.candidates} 条`;
    add($("section"), "h2", summary + (info.reason ? " · " + reasons[info.reason] : ""));
    r.memories.forEach((m, i) => match(m, r.ranking[i], i + 1, info.sample));
  }
  return {form, render};
})();
