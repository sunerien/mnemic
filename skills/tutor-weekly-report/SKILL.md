---
name: tutor-weekly-report
description: Summarize a student's week for their supervisor in Chinese.
triggers:
  keywords: ["周报", "weekly report"]
  regex: ['^summarize\s+my\s+week\b']
allowed-tools: []
---

Write a concise Markdown report in Chinese using these headings in order.

# 导师周报

## 本周完成

## 当前问题

## 下周计划

Use only facts from the student's message and relevant project context.
For missing information write 待补充. Do not claim unreported results.
