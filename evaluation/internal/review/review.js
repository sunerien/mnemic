"use strict";
const byID = id => document.getElementById(id);
const sheet = JSON.parse(byID("sheet").content.textContent);
const rows = sheet.rows;
let current = 0;
const done = r => r.aCorrect !== null && r.bCorrect !== null;
const nav = document.querySelector("nav");
const buttons = rows.map((row, i) => {
  const b = document.createElement("button");
  b.textContent = i + 1;
  b.onclick = () => show(i);
  nav.append(b);
  return b;
});
const votes = Array.from(document.querySelectorAll("article button"));
const key = i => i < 2 ? "aCorrect" : "bCorrect";
votes.forEach((b, i) => b.onclick = () => {
  rows[current][key(i)] = i % 2 === 0;
  show(current);
});
function show(i) {
  current = i;
  const n = rows.filter(done).length;
  byID("count").textContent = "已完成 " + n + " / " + rows.length + " 题";
  byID("status").textContent = "";
  buttons.forEach((b, j) => {
    b.classList.toggle("done", done(rows[j]));
    b.setAttribute("aria-current", String(j === i));
    b.setAttribute("aria-label", "第 " + (j + 1) + " 题" + (done(rows[j]) ? "，已完成" : "，未完成"));
  });
  for (const field of ["question","answer","a","b"]) {
    byID(field).textContent = rows[i][field] === "" ? "（空回答）" : String(rows[i][field]);
  }
  votes.forEach((b, j) => b.setAttribute("aria-pressed", String(rows[i][key(j)] === (j % 2 === 0))));
  byID("previous").disabled = i === 0;
  byID("next").disabled = i === rows.length - 1;
  byID("export").disabled = n !== rows.length;
  byID("incomplete").disabled = n === rows.length;
}
byID("previous").onclick = () => show(current - 1);
byID("next").onclick = () => show(current + 1);
byID("incomplete").onclick = () => show(rows.findIndex(r => !done(r)));
function save(name) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(sheet)], {type:"application/json"}));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
byID("save").onclick = () => save("progress.json");
byID("export").onclick = () => { if (rows.every(done)) save("completed.json"); };
byID("load").onclick = () => byID("file").click();
byID("file").onchange = async event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  try {
    if (file.size > 33554432) throw new Error();
    const data = JSON.parse(await file.text());
    if (data.batch !== sheet.batch || data.schemaVersion !== 1 || !Array.isArray(data.rows) ||
        data.rows.length !== rows.length) throw new Error();
    data.rows.forEach((r, i) => {
      for (const k of ["id","question","answer","a","b"]) {
        if (r[k] !== rows[i][k]) throw new Error();
      }
      for (const k of ["aCorrect","bCorrect"]) {
        if (r[k] !== null && typeof r[k] !== "boolean") throw new Error();
      }
    });
    if (rows.some(r => r.aCorrect !== null || r.bCorrect !== null) &&
        !confirm("用文件中的判断替换本页当前进度？")) return;
    data.rows.forEach((r, i) => {
      rows[i].aCorrect = r.aCorrect;
      rows[i].bCorrect = r.bCorrect;
    });
    show(Math.max(0, rows.findIndex(r => !done(r))));
    byID("status").textContent = "已导入进度。";
  } catch {
    byID("status").textContent = "文件内容无效或来自另一批题目。当前进度已保留。";
  }
};
show(0);
