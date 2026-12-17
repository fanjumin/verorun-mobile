# AGENTS.md

> 本文件约束桌面 AI 编程工具在本移动端（PWA / Android WebView 壳）仓库中的行为。

## 文档落盘铁律（2026-12-17 制定，最高优先级）

- **默认不得在代码仓库内生成文档**。方案、计划、工单、报告、审计、复盘、测试记录、调研稿、交接单、旧版副本一律写到仓库外：
  - 默认落点：`D:\Sites\verorun-artifacts\<类型>-<YYYYMMDD>\`
  - 长期归档：`F:\Sites\VeroRun-docs\archive\`
  - 设计源文件：`F:\Sites\VeroRun-docs\design\`
- **仓库内只允许三类文档**：
  1. 面向用户的正式产品文档：`README.md`、`README_CN.md`、`brands/README.md`；
  2. 被代码、脚本、构建或运行时直接引用的资产；
  3. Agent / 协作必须读取的仓库级规则：`AGENTS.md`。
- **禁止在仓库内创建**：`docs/`、`plans/`、`reports/`、`specs/`、`workorders/`、`artifacts/` 及根目录方案、报告、工单、测试记录、审计、旧版副本等文件；被 `.gitignore` 忽略不等于允许留在仓库里。
- **判断标准**：删掉它是否影响产品发布、用户使用、构建或运行时功能？不会就写到仓库外；不确定就先问，不直接创建。
- **新增入库文档必须审批**：先说明绝对路径、必须入库理由和引用方，获得用户明确确认后再写，并同步更新 `.gitignore` 与文档索引（如适用）。

## 仓库约定

- 本仓库不含 `docs/` 产品文档目录；移动端用户文档入口是 `README.md` / `README_CN.md`。
- 前端只做 UI 渲染与调用后端接口，不实现业务逻辑、技术指标、估值、信号决策；后端缺失能力时明确报告。
- 改动 `src/app.js` 或 `src/app.css` 时，同步调整 `src/sw.js` 的 `CACHE` 版本号，并运行 `npm test`。
- 提交并推送后确认 `git status` 干净。