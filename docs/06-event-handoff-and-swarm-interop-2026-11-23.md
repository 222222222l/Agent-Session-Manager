# Agent Session Manager：事件式会话交接兼容计划

2026-11-23 · 交接设计及当前本地接口。关联 [开发计划](03-development-plan.md) 与 [集成契约](04-integration-contract.md)。

## 为什么更新

Swarm 的事件黑板提示了 **交接信封和 Agent 的完整会话记录应分离**：大量重复转述浪费上下文，但直接跨 CLI 复制对话、私有 checkpoint 或模型隐藏状态也会破坏可恢复性。当前 ASM 已有只读归档、原生续接计划、loss report；应在此之上增加可验证的任务交接索引，而非重造 OrgOS 运行时。

## 实施卡

| 卡 | 优先级 | 变更 | 原因和验收 |
|---|---|---|---|
| ASM-SW0 | P0 | 冻结原版原文哈希、转换 loss、备份恢复与跨来源命名空间测试 | 守住原记录完整性；旧测试全部通过 |
| ASM-SW1 | P1 | 添加 `HandoffEnvelope v1` 只读导出（session/sourceId、projectRef、taskId、lastReviewedEvidenceRef、artifactRefs、originRevision、capabilities、unknowns、expiry） | 让跨平台协作只传必要证据；不能把摘要当原始记录 |
| ASM-SW2 | P1 | 从 OrgOS 事件引用进入 ASM 会话浏览，权限检查后返回本地会话片段/续接计划；不在共享板发布原始消息和凭据 | 保持隐私和会话来源所有权；不同 profile 互不泄漏 |
| ASM-SW3 | P1 | 交接和恢复失败审计：源会话被删除、旧 checkpoint、失效工具/模型、重复交接 | 明确“能读历史”“可生成交接包”“能够原生续接”三种不同结果；错误有证据 |
| ASM-SW4 | P2 | 试验“收到定向新任务→生成续接提案”，**默认需要用户许可**；只输出命令数组，不自动执行 | 避免意外恢复敏感会话；权限拒绝时零进程启动 |

**协议约束**：ASM 不持有 OrgOS Task DAG、消费者游标或租约；OrgOS 不持有 ASM 的原始会话及私人配置。原格式丢失的字段必须列入 loss report。新增 schema 版本化、引用 TTL 和幂等键，发布时提供旧备份恢复回归。当前优先级低于 OrgOS SW1–SW3，不为 Swarm 单独实现复杂桌面管理器。

## 已有接口

`handoff` 输出 `HandoffEnvelope` v1，`idempotencyKey` 是规范化信封正文的 SHA-256 衍生键。OrgOS 的事件可以携带此键作为交接引用。接收方单独取得信封文件，并从信任的事件记录取得期望键。键用于核对正文完整性，其权限来自事件来源和本机授权。

```bash
npm run asm -- handoff-check --envelope /absolute/handoff.json --store /absolute/store --source laptop-claude --expected-key EVENT_KEY --evidence CURRENT_EVIDENCE_REF --project project1 --task task1
```

库目录、来源 profile、授权范围和最新审核证据引用由接收方本机指定。`--project` 与 `--task` 必须成对使用，省略二者即使用整个指定来源的授权。`--expected-key` 与 `--evidence` 应来自接收方已经信任的事件记录和审核记录。接收文件须为 16 KiB 以内的本地 UTF-8 JSON 常规文件。接收端拒绝重复键、额外字段、异常能力或未知项、路径式引用和常见凭据形式。调用方负责为引用分配无敏感内容的 ID。程序接口为 `readHandoffFile(path)` 加 `SessionManager.checkHandoff(input, scope)`，后者核对当前管理库，`scope` 见公开的 `HandoffScope` 类型。

| 本地输出 | 退出码 | 含义 |
|---|---|---|
| `status: "accepted", historyAvailable: true` | 0 | 当前归档证据可读。若 `resume.suggested` 为 `false`，`resume.reason` 区分适配器缺失、版本变更、无续接能力或原生来源缺失/变更。 |
| `status: "duplicate", reason: "already-seen"` | 0 | 已授权事件的键由调用方提供为已处理。CLI 用可重复的 `--seen-key` 参数传入。 |
| `status: "rejected", reason: "..."` | 2 | 原因码区分版本、字段、校验和、事件键、范围、证据、过期、库或会话缺失、归档修订变化及归档证据损坏。 |

状态输出不包含消息、文件路径、原生会话 ID 或启动参数。需要查看原文的获授权用户可以在本机运行现有 `show`，需要原生续接建议可以单独运行现有 `resume` 生成参数计划。接收核验只读取显式选定的归档及其来源，CLI 使用只读 SQLite 连接，SQLite 可能生成 WAL 协调文件。ASM 不记录收据、发布结果、调用外部服务或启动原生 Agent。建议状态只表明归档、捕获版本及原生来源字节符合检查条件。工具、模型、工作目录、原生运行环境、产物可达性与审核记录授权由本地调用方确认。SW4 的定向新任务入口仍在计划中。
