---
name: readme
description: Draft a project README with verified setup and test steps.
triggers:
  keywords: ["生成 README", "生成README"]
  regex: ['\b(write|draft|generate)\s+(a\s+)?readme\b']
allowed-tools: read_file list_dir
---

Draft a Markdown README. Start with the project name as the level-one heading.
Use these sections in order.

## Overview

## Getting started

## Tests

Use only verified project details. Mark missing steps as TODO. Do not invent
commands, claim to have run tests, or write the file.
