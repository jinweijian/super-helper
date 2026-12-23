# 运营答复首版验收

## 实现与验证

- 正式 Runtime 将运营草稿和独立复核接入既有 Review 出口。校验冻住所需主答、事实来源、版本边界、待办的实际影响和实际交付的查询分组。网页从消息中的可选字段读取正文及查询。
- 定向回归覆盖确认前提、额外事实、只读误标、SQL 与个人信息、同一会话改写复用、旧会话兼容及独立复制。测试数据使用合成值。
- `pnpm test` 运行了 714 个用例，706 通过，8 个旧知识路径用例失败。用原提交 `6a6d967` 的干净快照复跑，707 个用例、699 通过，失败的是同样的 8 个用例。TypeScript、构建和文档检查通过。
- `pnpm test:web` 64 项通过。Chromium 本地生产构建验证 7 条历史回放正文的实际剪贴板，以及学员排查样本的 7 组 SQL。该样本复制出 9 条只读查询，13 个姓名及 13 个手机号以替换项呈现。
- `openspec validate prepare-forwardable-operations-replies --strict` 与 `git diff --check` 通过。

## 真实回放范围

回放使用已阅读的 22 个线上会话、65 轮已生成答复中具有代表性的 10 轮。只提取已留存的必要判断，使用本地临时会话和本地生产构建核验。7 条由人工整理候选文案、独立模型复核后进入客用视图。其余 3 条展示回退。回放对照作为本次单独交付材料提供。

首版验收时本地配置的 MiniMax 返回 HTTP 401。备用通道的自动试跑出现多轮超时或复核失败，也发现缺少实际 SQL 时可能被模型误判为已提供。当时尚未完成全批自动回放。

## 自动回放后的复审修复

- 同一批 10 轮使用 GLM-5.3-Flash 自动生成，5 轮展示复制入口。复审发现复制入口仍可能放行遗漏适用范围或抬高结论确定度的文字，SQL 回退也可能复述旧的交付说法。
- 6 项新增回归在复审修复前均失败，修复后 13 项运营答复用例通过。正式网页使用受控复核夹具复现历史草稿，确认判读归到原查询、11 组 SQL 字节一致且能单独复制。模拟起草超时时，网页显示未附可执行 SQL。
- 在提交候选的独立快照中执行 `pnpm test`，文档、TypeScript 和构建通过。后端 720 项中 712 项通过。原提交 `6a6d967` 的全部 8 项知识库失败与候选一致。`pnpm test:web` 63 项通过，Chromium 端到端 8 项通过。
- 修复后用 GLM-5.3-Flash 重放 4 条脱敏样本。课程和教学计划上限的自动正文保留了 PHP 版范围和初步判断。另外 3 条因起草超时回退，其中 2 条 SQL 回合均显示“本轮未附可执行 SQL”。11 组查询的放行与复制通过受控复核验证，该真实样本仍等待可用的模型通道完成起草和复核。

### 与基线一致的 8 项失败

- `11.1 direct FAQ success yields high score and no blockers`
- `11.2 direct runbook success yields high score and no blockers`
- `11.3 direct whitepaper success yields high score and no blockers`
- `runtime keeps unreviewed knowledge evidence non-final when no coverage model is available`
- `runtime retrieves broader whitepaper sources but does not expose facts without coverage review`
- `runtime does not infer scheduled-statistics obligations with business keyword patterns`
- `runtime skips legacy coverage agent when rag answerability has no model provider`
- `runtime does not curate a solved case from a non-final legacy knowledge answer`

## 第三轮审核修复

- 修复三个门禁缺口。SQL 回退同时检查当前问题和已接受材料中的交付声明，清洗后保留独立业务事实；用户要求完整查询时按必需查询 ID 校验覆盖，缺项拒绝复制正文并保持 `partial`；版本与产品范围按段落及其来源校验。
- 独立复核输入增加实际 SQL，查询覆盖、交付状态与必需分组同时受确定性校验约束。
- 新增 8 项回归，运营答复用例共 21 项通过。概念性 SQL 问题仍可形成结论，只有用户索要完整查询且附件不全时才保持 `partial`。`pnpm test` 后端 726 项中 713 项通过，13 项失败均与干净基线 `6a6d967` 一致。前端 64 项、Chromium 端到端 8 项通过。
