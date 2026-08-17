# Agent Note: 通过 Web UI 永久删除会话

Status: implemented

[English](2026-08-17-session-delete.md) | 中文

## 问题

会话只能归档，不能删除。归档会把会话从所有分组界面隐藏，但日志、工作区记账槽位与搜索索引行永远保留，用户因此无法彻底丢弃不需要的历史——包括含机密或大量工具输出的转录。Web 侧边栏会话行的菜单止步于「归档会话」，宿主也没有任何能把会话拆毁的 RPC。

删除与既有的拆除路径不是同一个操作。agent-loop owner 的拆除只销毁 agent 而保留持久化日志；工作区删除明确保留所有会话日志；归档两者都保留。删除必须停止实时 agent（或证明它不存在）、移除持久化工件、并把会话从每个工作区账户中解绑——同时对从未被任何 agent 恢复过的冷会话保持安全。

## 决策

### 宿主：`session.delete` RPC

sessions API 新增一个 unary `session.delete`（schema、`RpcMethodMap` 行、`UNARY_ROUTES` 行、`IApiClient` 面与 `ApiProxy.sessions` 表），按 id 解析会话——已附加会话或持久化检查——然后依次：

1. 用既有的 `agent-busy` 围栏拒绝子代理路由拥有的身份。
2. 在拆除**之前**先通过 store 的 `flush` 屏障冲刷实时会话的缓冲事件：否则持久化协调器的 write-behind 可能在我们的 unlink 之后才物化工件，让会话在下一次列表时复活。
3. 拆除实时 agent。拆除能力来自两个来源：`createApiRemoteAgentResolver` 现在返回 `{ agentFor, disposeAgent }`，并跟踪它铸造的每个精确 resume handle；代理自己记录的 `create`/`fork`/`ensureSession` 调用铸造的 handle 也由它记录。停止 agent 失败时 RPC 以 `internal` 失败；任何内容都不会在实时会话之下被删除。
4. 把会话从每个记账它的工作区实体解绑。
5. unlink 后端工件（`sessionPersistence.locate` + `fs/promises.unlink`），并尽力删除现已为空的会话目录。`ENOENT` 是幂等的成功；非空目录保留。
6. 冷会话删除时广播 `host/session-removed`（实时拆除已通过 `session/disposed` 发出该帧），使客户端无需等待重拉即可丢掉该行。

归档集合原样保留：被删会话永远不会再出现在列表中，残留的归档 id 没有可见效果，而注册表也没有可复用的公开取消归档原语。

### 客户端运行时：`deleteSession`

`SessionManager.deleteSession` 调用新 RPC，本地应用列表移除变更（与帧回显幂等），当被删会话是当前会话时把选择移到第一个剩余会话——没有则清空——把常驻实例标记为已移除，再重拉 baseline，使冷删除也从列表消失。`SessionRuntime.delete` 通过 `ISessions` 面暴露它；测试替身的 fake API client 增加 `session.delete`。

### Web UI：带确认的菜单项

会话行菜单在「归档会话」之下新增一个破坏性的「删除会话」条目。因为删除是永久的，它通过浏览器自有的对话框确认（标题、永久性描述、进行中状态、错误重试），镜像工作区删除对话框；宿主 promise resolve 时对话框关闭，因为运行时已经先丢掉了该行。

端点命名遵循工作区域的先例（`workspace.delete`），以及[域 KV 存储 note](../../proposed/architecture/2026-07-24-domain-kv-storage-and-workspace.md)为会话删除能力预留的端点名。

## 边界说明

- 没有持久化监听器（无持久化后端）时 `ctx.sessions.flush` 返回 `false`；删除继续，unlink 是唯一的持久化变更。
- 删除正在运行的会话会拆除 agent：循环先停止并在工件 unlink 前等待其退出。
- web-bg 部署插件与本功能相互独立：桌面包装器使用的补丁 shim 会把本改动重新应用到已发布工件，绝不能与安装器编辑冲突。

## 备选方案

- **`SessionPersistence.delete` 后端原语。**[域 KV 存储 note](../../proposed/architecture/2026-07-24-domain-kv-storage-and-workspace.md)预留了持久化层的删除原语与 deleted 事件。本改动刻意不携带它：JSONL 后端的每会话工件可通过既有 `locate` 缝直接寻址，因此 unlink 即可覆盖已发布的部署，无需新增后端契约；而 `locate` 返回 `undefined` 的后端（SQLite）退化为仅元数据删除，仍会停止 agent 并解绑工作区账户。持久化原语留给未来拥有自己工件的后端。
- **会话运行中拒绝删除。** 通过持有的 handle 停止循环（`dispose()`）与 ACP 桥和 agent-preset 切换的做法一致，保持一个用户手势有意义，并省去提案 note 草拟的运行中检查状态机。唯一以 `internal` 浮出的失败是拆除自身拒绝。
- **复用归档语义。** 归档按设计保留每个字节与槽位；仅归档的删除会让用户无法回收存储或抹除机密。两个动词在 UI 中保持区分（归档非破坏性、删除破坏性并需确认）。
- **`session.remove` 命名。** 初版实现使用 `remove`；提交前重命名为 `delete`，与 `workspace.delete` 及提案 note 预留的端点名保持一致。

## 后果

- 桌面包装器的补丁 shim（`dsh-client`）会把这条 wire 改动重新应用到已发布工件；shim 与本上游改动现在共享同一行为，本改动发布后即可退役 shim。
- 搜索索引（`dsh-session-query-sqlite`）按持久化列表对账，因此被删会话的行会在下一次对账时消失，无需 deleted 事件。
- 被删会话的投影缓存行是惰性的：缓存读取会对照已不存在的日志做身份检查。
- 删除按设计是破坏性的；确认对话框与对子代理身份的 `agent-busy` 围栏就是护栏。
