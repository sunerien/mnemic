"use strict";

const transfers = (() => {
  const labels = {
    backup: ["创建备份", "从确认时的数据库生成完整 SQLite 副本并校验，包含已删除的记忆和待审核提案。请保护明文文件。"],
    import: ["导入旧版记忆", "仅导入已核对的旧版 JSONL 项目。目标必须为空。此操作不能用于恢复 SQLite 备份。"]
  };
  const handles = action => Object.hasOwn(labels, action);

  function show(session) {
    const box = $("#transfers");
    for (const [action, text] of [["backup", "备份项目"], ["import", "预览旧版导入"]]) {
      if (session[action]) add(box, "button", text).onclick = () => manage.preview({action});
    }
    box.hidden = !box.childElementCount;
  }

  function describe(info) {
    const {destination, file, report: r} = info.details;
    const list = add($("#details"), "dl", "");
    const fields = r ? [["旧版文件", file], ["来源项目", r.source_project_id], ["导出 ID", r.export_id],
      ["导入目标", "已确认项目为空"], ["记忆", `生效 ${r.active} · 已删除 ${r.deleted} · 已归档 ${r.archived}`],
      ["版本", `${r.versions} 个版本 · ${r.late_branches} 条迟到分支`], ["排除的观察", r.excluded_observations]]
      : [["备份目录", destination], ["数据库文件", file], ["校验", "项目身份、版本、数据库完整性和外键"]];
    for (const [key, value] of fields) {
      add(list, "dt", key);
      add(list, "dd", String(value));
    }
  }

  function failure(action, status) {
    if (action === "backup") return "无法预览备份。请检查项目和备份目录的权限，目标目录必须尚不存在。";
    if (status === "422") return "文件校验失败。请核对来源项目、JSONL v1 格式、内容和校验和。";
    return "导入冲突。请核对项目和来源文件，目标必须为空，文件不能变更，主题不能重复。";
  }
  function receipt(result) {
    const s = result?.snapshot, r = result?.import;
    if (s && result.verified) return `备份已校验 · ${result.file} · ${s.bytes.toLocaleString("zh-CN")} 字节 · 结构版本 ${s.schema_version} · 备份 ID ${s.snapshot_id} · 项目 ID ${s.project_id}`;
    if (r?.committed) return `已导入 ${r.versions} 个版本 · 生效 ${r.active} · 已删除 ${r.deleted} · 已归档 ${r.archived}`;
    return "未收到操作回执，请先在本机核实。";
  }
  return {labels, handles, show, describe, failure, receipt};
})();
