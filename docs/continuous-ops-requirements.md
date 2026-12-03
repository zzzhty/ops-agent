# 持续运维助手候选需求清单

首期面向小型 Linux 主机，以非 root 身份持续巡检。助手应能主动发现异常、记录事件、按策略通知操作者，并在重启后继续处理。`collect` 提供含 `observations` 的 JSON 报告，可直接作为巡检输入。 [现有采集契约][collector]

单次观测或外部告警是一条**信号**。与同一故障有关的信号归到一个**运维事件**。事件记录从发现到恢复的过程，关联调查结果和通知回执。

## 参考实现与需求来源

| 实现 | 可参考的项目做法 | 对应需求 |
| --- | --- | --- |
| Akmatori | 将不同来源的告警标准化并关联到现有事件。Pi worker 接收调查任务和工具白名单，结果写回事件和聊天线程。 | 05、10–13、17、20–21。[架构][akmatori] · [Pi worker][akmatori-worker] |
| Domovoi | 宿主定时采集，hub 持久化事件和通知状态。调查失败时仍可发出原始告警。支持维护窗口、摘要、宿主心跳和审批。 | 01–02、04–09、17–19、21。[架构][domovoi] |
| HolmesGPT Operator | 支持定时、单次和部署触发的检查并保留执行结果。默认只记录，显式开启后才向配置目标通知。每次定时检查至少调用一次模型。Operator 处于 Alpha。 | 02、06–07、09、12。[Operator][holmes] · [检查模式][holmes-checks] |
| OneUptime | 新告警触发只读调查，结论带证据引用并写回事件时间线。没有成功取得证据的调查会记为无定论。 | 12–13、20–21。[AI SRE 文档][oneuptime] |
| AWS DevOps Agent | 告警或工单触发调查，利用服务拓扑关联指标、日志和部署记录，并从历史事件查找反复出现的问题。 | 11、20、22。[生产运维文档][aws] |
| Proactive DPI | 确定性规则识别异常，创建事件并用固定请求 ID 发起独立调查。演示了调查中途和等待审批时的重启恢复。 | 04–05、13–15。[演示与恢复场景][dpi] |
| Pi Durable SRE Agent | 单事件演示覆盖重复触发、持久化审批、重启、模拟金丝雀部署和验证。 | 13–15、21。[演示与测试说明][sre-demo] |
| Pi Durable 与 Cloudflare PiHarness | Pi Durable 持久化调查和任务检查点，宿主负责唤醒。Cloudflare 用 SQLite 和 alarm 托管这套生命周期。 | 13–16。[Pi Durable 接口][pi-durable] · [PiHarness][cloudflare] |

## P0 常驻巡检、事件与通知

首期的最小流程是定时取证、判定异常、更新事件并按配置通知。勾选表示实现和本机功能验收通过。启动和通知配置见 [常驻巡检使用说明](../README.md#常驻巡检)。

- [x] **01 常驻与恢复启动。** 助手以普通账号运行，进程或主机重启后能加载已保存的状态，并继续安排巡检。验收时重启助手，既有未结事件仍可查询，后续巡检能自动执行。 [现有运行边界][collector] · [Domovoi 运行架构][domovoi]
- [x] **02 定时巡检与手动补采。** 按主机配置安排巡检，操作者可以触发一次补采。为停机期间错过的周期定义补跑或跳过策略。验收时重复触发同一个调度周期，得到一条对应的巡检记录，手动补采有自己的记录。 [HolmesGPT 定时检查][holmes-schedule]
- [x] **03 保留证据语义。** 读取 `observations`，区分观测成功、对象故障、传输失败、HTTP 异常和证据缺失，并记录观测时间。验收时，`status: ok` 与 `active: failed` 同时出现会判定为服务故障。用户总线不可访问显示证据缺失，默认关闭的网络探测显示未启用。 [采集实现][observations]
- [x] **04 确定性判定。** 操作者为已启用的检查配置异常条件、严重程度和恢复条件。验收时，合成的正常、降级和证据缺失样本可以在没有模型的环境中得出可重复的结果。 [Proactive DPI 异常判定][dpi] · [ops-agent 测试][collector-tests]
- [x] **05 事件归并与恢复。** 按主机、检查项和对象标签关联后续信号，保存首次与最近一次观测。验收时，持续异常只更新一个未结事件，证据中断时标记证据不足，取得有效的恢复观测后才自动关闭。关闭后再次出现同类故障可开启新事件。 [Akmatori 事件关联][akmatori] · [Domovoi 事件模型][domovoi]
- [x] **06 持久化记录。** 按事件查询证据、状态变更、调查和通知结果，按配置保留历史。验收时重启后能从事件定位到当时的观测和变更原因，清理历史时保留未结事件及待确认的通知记录。 [HolmesGPT 执行历史][holmes] · [Domovoi 事件模型][domovoi]
- [x] **07 通知策略。** 支持只记录和发送通知两种模式。通知目标、触发状态和提醒规则由操作者配置。通知包含事件标识、状态变化和证据时间。验收时，在无模型的环境里，可配置只在首次异常、升级或恢复时通知，连续重复信号只更新事件记录。 [HolmesGPT 检查模式][holmes-checks] · [Domovoi 通知行为][domovoi]
- [x] **08 投递状态与故障。** 为每次应发送的通知保存可追踪的投递记录，区分待发送、已确认、失败和结果未知。验收时，发送前重启能继续处理待发送记录。发出后、保存回执前中断时，能按渠道能力用同一投递标识重试或查询结果。无法核实时明确显示未知，留待重试确认或人工处置。 [Domovoi 通知状态][domovoi] · [Pi Durable 外部操作幂等示例][pi-tools]
- [x] **09 执行预算与运行状态。** 限制超时和并发，提供最近成功巡检、当前积压和失败原因的查询入口。验收时，一个检查超时后，其余检查及后续周期仍能运行。用实际目标主机测空闲占用和单次巡检峰值，并与约定预算对照。 [HolmesGPT 检查超时][holmes-checks] · [现有验收口径][collector]
- [x] **10 权限与数据边界。** 采集工具只使用操作者配置的主机、服务和探测目标，默认关闭主动网络探测。持久化证据和通知沿用采集字段白名单。验收时，事件载荷或模型输出无法追加命令、文件路径、服务名或探测 URL。报告和诊断工具结果只含获准字段。 [现有权限边界][collector] · [Akmatori 调查工具白名单][akmatori]

### 本机验收

- Node 22.19.0 和 24.22.3 各通过 20 项测试。回归覆盖并行初始化、事件状态、历史保留，以及在接收方收到请求、助手尚未保存回执时强制退出的恢复路径。 [常驻巡检测试](../test/watch.test.mjs)
- 非 root Linux、无 Pi SDK、BWH 样例配置、关闭主动网络与投递时，空闲 RSS 采样最高 56,996 KiB，巡检进程树 RSS 合计采样最高 117,000 KiB，三次巡检分别耗时 26、25、26 毫秒。目标机部署资源验收仍按实际配置和预算对照。

## P1 外部告警与可恢复调查

外部信号进入同一事件流程。Pi Durable 保存模型与工具检查点。助手保存事件、等待输入、调用预算和通知状态。P1、P2 的启用方式见 [持续运维配置与命令](continuous-ops.md)。

- [x] **11 外部告警接入。** 校验来源身份和主机范围，将告警及恢复信号标准化后关联到运维事件。验收时，同一来源的同一个投递 ID 只入账一次，后续恢复信号仍能更新原事件。未授权的请求在进入事件流程前被拒绝。 [Akmatori 告警接入][akmatori] · [AWS 调查触发][aws]
- [x] **12 调查触发与限额。** 按异常、证据变化或人工请求触发模型调查，限制频率、时间和模型调用预算。验收时，正常巡检直接记录，重复告警仅更新现有事件。模型失败时在原事件记录原因，已有证据仍按通知策略报告。 [OneUptime 调查规则][oneuptime] · [HolmesGPT 检查成本][holmes] · [Proactive DPI 触发][dpi]
- [x] **13 有证据的调查与去重。** 在同一事件下提交调查并保存证据引用、结论和调查状态。重试同一次调查时复用同一会话和 `requestId`。验收时，重复提交只创建一次调查，操作者可从结论追到有效观测，证据不足时记录为无定论。 [OneUptime 证据引用][oneuptime] · [Pi Durable 提交与恢复][pi-resume]
- [x] **14 进程中断与工具重放。** 用持久化存储托管 Pi Durable，进程启动后恢复未完成调查。为确实可重复执行的工具声明重放策略。验收时，在模型调用中和工具执行中分别终止进程。已提交证据保留，安全重跑产生的观测带自己的时间，无法重放的调用留下可追踪的中断结果。 [Pi Durable 工具与恢复][pi-tools] · [Proactive DPI 恢复演练][dpi]
- [x] **15 持久化等待。** 调查可以等待下一次观测、外部结果或操作者答复，支持超时和取消。验收时，等待期间退出并重启，仍可通过原信号或到期时间推进同一任务，重复或过期信号不会多推进一次。 [Pi Durable 信号][pi-signals] · [PiHarness 唤醒][cloudflare] · [SRE Agent 审批恢复][sre-demo]
- [x] **16 升级与状态兼容。** 记录验收采用的 Node、Pi Durable 和相关 SDK 版本。升级前用包含已完成事件和等待中调查的数据库副本验证兼容性，失败时保留可用于恢复的原状态。Pi Durable 的 API 仍处于实验阶段。 [Pi Durable 接口][pi-durable] · [PiHarness 版本约束][cloudflare]
- [x] **17 围绕事件追问。** 操作者可以针对已有事件询问当前影响、依据和调查进展，必要时请求补采。验收时，从事件入口追问能引用同一事件的证据，并区分既有观测和新取证结果。 [Akmatori 事件线程][akmatori] · [Domovoi 对话接口][domovoi]

## P2 多主机、知识复用与批准后执行

- [x] **18 静默、确认与摘要。** 提供维护窗口、通知确认和按周期汇总。验收时，维护窗口内照常保存信号并更新事件，摘要能列出需要关注的变化，确认通知只改变通知状态。 [Domovoi 通知与摘要][domovoi]
- [x] **19 跨主机巡检与失联。** 独立运行的接收方可根据心跳或最后一次成功采集判定主机失联。验收时，关闭被观测主机后仍能从接收方看到失联事件，恢复连接后能区分网络恢复和各检查项恢复。 [Domovoi hub 与 agent][domovoi]
- [x] **20 运行手册、历史与补充调查。** 调查可以读取适用的操作手册、历史事件和新增证据，引用其来源并遵循访问范围。验收时，新信号只更新相关的调查或事件，历史处置作为可追溯参考。 [Akmatori 手册和事件记忆][akmatori] · [OneUptime 后续调查][oneuptime]
- [x] **21 经批准的修复与验证。** 若开放写操作，先保存待审计划，由人审批具体目标、动作和参数，再执行并用独立观测核验结果。验收时，目标或参数变更、审批过期都需要重新审批。重复提交同一请求复用原执行记录，结果未知时先核实目标状态再决定是否重试。审计可追到执行和复查的结果。 [Domovoi 审批约束][domovoi] · [SRE Agent 模拟发布流程][sre-demo]
- [x] **22 跨服务关联和复盘。** 在具备关系数据时，用服务依赖和部署变更记录解释影响范围，并从已结事件中识别反复出现的问题。验收时，报告能指向对应的依赖、变更和历史事件证据。 [AWS 拓扑与历史调查][aws]

### P1、P2 本机验收

- Node 24.22.3 上的 `npm test` 通过 26 项。使用 Pi Durable、Chord、Pi AI、Pi Schema 和 Pi Agent Core 1.7.0。 [依赖锁文件](../package-lock.json)
- 以两个非 root Linux 进程验证外部鉴权、归并去重、迟到恢复、多主机失联和重连。通过离线模型强制中断模型调用和只读工具，验证原会话、调用限额、证据引用、等待和服务端错误。 [P1、P2 集成测试](../test/continuous-ops.test.mjs)
- 从 P0 形态的 SQLite 保留原事件和投递，复制含等待记录及 Pi 会话的状态目录后继续调查。审批测试使用临时命令，覆盖参数变更、过期、中断后不重发及独立采集。 [迁移与审批测试](../test/continuous-ops.test.mjs)
- 本机使用回环网络、离线模型和临时命令。目标环境的 TLS 转发、真实模型效果和实际修复权限按部署环境验收。

[collector]: ../README.md
[observations]: ../diag.mjs
[collector-tests]: ../test/cli.test.mjs
[akmatori]: https://akmatori.com/docs/architecture
[akmatori-worker]: https://github.com/akmatori/akmatori/blob/v0.5.0/agent-worker/src/agent-runner.ts#L831
[domovoi]: https://github.com/RoastSlav/domovoi/blob/v0.0.11/ARCHITECTURE.md
[holmes]: https://holmesgpt.dev/0.48.0/operator/
[holmes-checks]: https://holmesgpt.dev/0.48.0/operator/health-checks/
[holmes-schedule]: https://holmesgpt.dev/0.48.0/operator/scheduled-health-checks/
[oneuptime]: https://oneuptime.com/docs/en/ai/ai-sre/
[aws]: https://docs.aws.amazon.com/devopsagent/latest/userguide/working-with-devops-agent-production-operations-index.html
[dpi]: https://github.com/elev8tion/durable-pi/blob/main/apps/proactive-dpi-demo/README.md
[sre-demo]: https://github.com/GIFO14/Pi-Durable-SRE-Agent
[pi-durable]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md
[pi-resume]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#persist-and-resume
[pi-tools]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#tools-that-park
[pi-signals]: https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md#signals
[cloudflare]: https://developers.cloudflare.com/agents/harnesses/pi/
