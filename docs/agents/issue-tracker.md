# 本地任务记录

每个功能使用一个目录 `.scratch/<功能名>/`。整理需求时，把规格写入该目录的 `spec.md`。

进入实施阶段后，每项任务单独写入 `issues/<编号>-<任务名>.md`。编号在功能目录内从 `01` 开始。文件顶部用 `Status:` 记录[分类标签](triage-labels.md)，后续讨论按时间追加到文末的 `## Comments`。

技能要求发布规格或任务时，创建或更新对应的本地文件。读取任务时，使用给定路径，或在对应功能目录内按编号查找。

## 使用 wayfinder 梳理开放问题

在功能目录的 `map.md` 汇总笔记、已作决定和待解问题。每个问题在 `issues/` 中单独编号，正文写明问题，`Type:` 标明 research、prototype、grilling 或 task。有依赖时，用 `Blocked by:` 列出前置问题的编号。

从尚未认领且前置问题均已解决的条目中，选编号最小的一个。开始前写入 `Status: claimed`。解决后把答案追加到 `## Answer`，更新为 `Status: resolved`，并将结论和条目链接写回 `map.md`。
