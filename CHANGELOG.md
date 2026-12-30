# Release notes

## SDK 0.3.2 — 2026-12-30

- 托管 Skill 的下载和归档读取上限从 10 MiB 提高到 30 MiB。解压后或从本地目录加载时，单个 Skill 的文件总大小上限从 10 MiB 提高到 50 MiB。

## SDK 0.3.1 — 2026-12-17

- v1 协作上下文新增 `taskScope`，兼容原有带 `teamId` 的任务请求。ESM 和 CommonJS 入口共享同一请求的协作上下文。
- 旧协作包在 Workspace 任务中无法读取团队信息或访问团队文件。自定义工具需显式声明支持 Workspace 任务才能读取这类上下文。

## Collaboration 0.1.7 — 2026-12-17

- Worker 可使用任务工具及 `task-execution` Skill 处理 Team 和 Workspace Direct 任务，支持开始任务、报告进度、上传文件和提交结果。原有 Team 子任务调用方式保持不变。
- Workspace Direct 仅开放当前房间中分配给自己的任务，需搭配基础 SDK `0.3.1` 或更高版本，并由平台开通相应授权和 Matrix 转发。

## SDK 0.3.0 — 2026-12-16

- 托管 MCP 保留服务端返回的协议类型和源站协议版本。对于代码包部署的 MCP，优先使用探测成功后确认的协议类型。
- 控制面依赖 `@alicloud/agentcore20260804` 升级至 `3.13.0`。
- 同时使用协作功能时，请将协作包升级至 `0.1.6`。

## Collaboration 0.1.6 — 2026-12-16

- 新增对基础 SDK 0.3.x 的支持，继续兼容 `^0.1.6` 和 `^0.2.0`。

## SDK 0.2.0 — 2026-12-03

- MCP 支持现代协议，Streamable HTTP 与 stdio 默认自动协商，并兼容 legacy 服务端；SSE 保留 legacy 握手。可通过 `versionNegotiation` 显式选择 legacy 或锁定协议版本。
- MCP 底层依赖升级到 `@modelcontextprotocol/client` 2.x。升级注意：若应用捕获旧版 `McpError`，需改用 `alibabacloud-agentcore-sdk/mcp` 导出的 `ProtocolError`、`SdkError` 或 `SdkHttpError`，分别处理协议、SDK 和 HTTP 错误。
- 工具列表每次主动刷新，避免身份或 Header 变化后复用旧列表；保护 `Mcp-Param-*` 等传输协议 Header，防止自定义 Header 覆盖。
- 新增原生知识库检索入口 `core.knowledgeBase(knowledgeBaseId)`。
- 完善本地调试和 MCP 协议选择文档。

## Collaboration 0.1.5 — 2026-12-03

- 基础 SDK 兼容范围扩展为 `^0.1.6 || ^0.2.0`，支持与 SDK 0.2.0 一起安装，保留对 0.1.x 的支持。

## SDK 0.1.12 — 2026-11-19

- 高代码本地调试支持省略 `matrixUrl` 的调试 Token。模型和 MCP 可继续使用平台网关，已有携带 Matrix 地址的纳管 Token 仍可使用。

## SDK 0.1.11 — 2026-11-19

- 绑定凭据使用的 Workload Access Token（WAT）在到期前 30 秒按需刷新。刷新遇到临时故障时，可继续使用仍有效且未被拒绝的旧票。
- AgentIdentityData 拒绝 WAT 时，清除缓存并换票重试一次。第二次也被拒绝时，清除该票并返回错误。
- 在凭据请求日志中保留首次和重试请求的 AgentIdentityData 错误码和 Request ID。
- 移除此前未发布的独立 Memory Plugin 源码和构建配置。

## SDK 0.1.10 — 2026-11-17

- LangChain、LangGraph、Google ADK 和 Mastra 的 Memory 适配器支持直接使用 Context Memory 客户端检索记忆和写入本轮对话事件，保留原有 MemoryStore 用法。
- 检查逐事件写入回执，并按接口上限分批提交；Google ADK 导入保留原始事件时间戳。
- 修复旧 Memory 接口的部分成功结果与多个任务 ID 处理，避免丢失已返回的结果。
- 更新框架用法示例并补充回归测试。

## SDK 0.1.9

- Add native ContextMemoryClient with CreateEvents, ListEvents and rich SearchMemories, context-purpose credentials and four-dimensional scope.
- Add native Memory plugin construction, environment gates and source receipt correlation while retaining the gateway constructor.
- Preserve unknown write outcomes and expose per-call timeout and cancellation metadata without automatic retries.

## SDK 0.1.8 — 2026-11-03

- 支持通过环境变量选择默认模型和 AgentSpec，以及批量加载多个 MCP 和带独立版本的 Skill。
- 显式资源参数保持优先，默认模型和版本不跨资源继承；新增使用示例和配置解析、公共入口回归测试。

## SDK 0.1.7 — 2026-10-30

- 平台 MCP 调用从当前请求上下文透传 WAT，按请求隔离身份；直接连接第三方 MCP 时不自动附加平台身份。
- 支持每次 MCP 工具调用传入业务 Header，并在同一请求内复用 MCP 会话。
- 请求结束时清理请求级会话，确保单个清理任务失败不阻止其余资源释放。

## Collaboration 0.1.4 — 2026-10-22

- 新增房间附件下载与发送工具，按当前房间中的 Matrix Event ID 下载附件到工作区，并将本地文件或图片作为原生 Matrix 消息回复。
- 内置 `room-files` Skill；文件解析和图片理解继续使用应用已有的工具，无需加入 Team 即可处理房间文件。
- 支持请求取消时终止附件传输并清理下载中的临时文件；发送结果不确定时保留事务信息，避免盲目重传导致重复消息。
- 基础 SDK 依赖最低版本提升至 `0.1.6`，以使用请求级取消信号。

## SDK 0.1.6 — 2026-10-22

- `RequestContext` 新增可选的 `AbortSignal`，`AgentCoreServer` 将请求取消信号传递到上下文，供协作附件传输使用。
- 自建 Server 可在绑定请求上下文时提供取消信号；现有调用方式保持兼容。

## 0.1.5 — 2026-10-19

- 新增 Agent 模版读取入口 `core.templates.get()`，按指定版本或 `latest` 标签加载 Workspace 中的模版。
- 通过 `template.instruction` 获取主 Agent 的 Prompt，通过 `loadSkills()` 按需加载随包静态 Skill 和引用的云端 Skill；模型仍由应用独立选择。
- Skill 加载支持并发复用和成功结果缓存，返回现有 Skill 对象，可直接接入框架工具适配器。
- 补充 LangChain 使用示例和签名 HTTP 协议回归测试。

## 0.1.4 — 2026-10-18

- Memory 写入默认改为异步提取，`addMemories()` 返回 `{ taskId }`。原先依赖返回值 `memoryIds` 的调用需显式传入 `sync: true`。
- 新增 `getMemoryTask(taskId)`，用于查询提取进度、记忆 ID 和任务错误。
- LangChain、LangGraph、Google ADK 和 Mastra 的记忆回写改为等待任务受理，不等待提取完成。回写开关、消息范围和错误处理方式保持不变。
- 修复 Node 24.21+ 下提前退出 LangChain 自定义 Provider 流时，预读阻塞取消、HTTP 连接不能及时关闭的问题。
