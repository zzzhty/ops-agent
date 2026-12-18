# 外部信号、调查与多主机运维

`watch` 继续负责采集、判定和通知。外部信号接收、发布、Pi Durable 调查、维护窗口、摘要和修复都由巡检配置按需启用。凭据文件和手册等相对路径以巡检配置文件所在的目录为基准。时间戳使用 Unix 毫秒。

## 接收外部信号

接收端用独立的 `profile` 和 `state_dir` 运行 `watch`。可以复制巡检样例，使用有效的 `collector` 和空的 `rules`，再加入以下配置。

```json
{
  "receiver": {
    "port": 9082,
    "sources": [
      {
        "id": "edge",
        "token_file": "edge.token",
        "hosts": ["edge"],
        "kinds": ["heartbeat", "report"],
        "heartbeat_timeout_seconds": 90,
        "report_timeout_seconds": 600
      },
      {
        "id": "alerts",
        "token_file": "alerts.token",
        "hosts": ["edge"],
        "kinds": ["alert", "result", "change"]
      }
    ]
  }
}
```

`bind` 默认是 `127.0.0.1`，也支持 `::1`。跨主机时，由接收端的反向代理在 HTTPS 上转发该路径。每个来源使用独立、高熵的令牌和单独的凭据文件。文件由运行账号拥有，权限可设为 `0600`。配置变更后重启对应的 `watch`。

发送 `POST /signals/SOURCE`，使用 `Authorization: Bearer TOKEN` 和 `Content-Type: application/json`。共同字段为 `id`、`kind`、`host`、`observed_at`。`id` 在同一来源内唯一，允许字母、数字、连字符和下划线，最长 96 字符。主机、检查项和对象使用标签。每个请求最多 64 KiB。

| `kind` | 其他字段和作用 |
| --- | --- |
| `alert` | `check`、`target`、`status`、`code`。`firing` 需要 `severity`，可取 `info`、`warning` 或 `critical`。`resolved` 省略 `severity`。`code` 使用简短标签。 |
| `heartbeat` | 按来源和主机记录心跳。超过 `heartbeat_timeout_seconds` 开启 `host.heartbeat` 事件。收到有效新心跳后关闭该事件。 |
| `report` | `findings` 数组。每条包含 `check`、`target`、`assessment` 和 `observation`。异常条目还包含 `severity`。本项目的发布端生成这类信号。 |
| `result` | `investigation_id`、`outcome`（`success`、`failure`、`unknown`）和 `reference`。仅推进匹配该主机及指定来源的有效等待。 |
| `change` | `service`、`change`（`deploy`、`rollback`、`config`）和 `reference`。用于服务关系和变更报告。 |

告警示例。恢复时使用新的 `id` 和新的观测时间，其余关联字段保持一致。

```json
{
  "id": "alert-8472",
  "kind": "alert",
  "host": "edge",
  "observed_at": 1796266800000,
  "check": "services",
  "target": "ssh",
  "status": "firing",
  "severity": "critical",
  "code": "unit_failed"
}
```

HTTP `202` 表示收到信号，`200` 表示重复，`409` 表示投递 ID 已对应另一份内容。凭据或授权范围不符返回 `401` 或 `403`。观测时间可比接收端时钟快 30 秒，历史信号受 `retention_days` 限制，超出范围返回 `422`。应保持源端时钟同步。旧观测可留作接收记录，只有较新的观测才推进同一主机、来源、检查项和对象的状态。外部投递的通知带有 `source`，`profile` 是发生事件的主机。

在被观测主机的巡检配置中启用发布，令牌与接收端对应来源相同。发布周期应短于心跳超时。发布端定时发送心跳及最近成功巡检的判定。主机恢复连通后，服务事件仍需收到各自的恢复观测。

```json
{
  "publisher": {
    "url": "https://ops-hub.example.org/signals/edge",
    "token_file": "publisher.token",
    "interval_seconds": 30
  }
}
```

`report_timeout_seconds` 是独立、可选的接收端配置（2–31536000 秒），仅用于允许 `report` 的来源；未配置时保持原行为。阈值应覆盖远端巡检周期、采集耗时、发布周期及可接受的传输延迟；例如 300 秒巡检、30 秒发布可从 600 秒开始。心跳只证明信号链路可用，不证明采集成功。

按主机和来源保存最近报告的观测、接收时间。首次期待报告后超过阈值仍无报告，或最近报告的观测和接收时间中较早者达到阈值，开启独立的 `host.report` 警告（`report_missing` 或 `report_overdue`）。重复、等时或迟到且已过期的报告不能恢复该事件；仅较新的未过期报告可恢复。过期只表示当前证据不足，不能确定是采集失败还是传输失败。报告可以包含失败、未知或空判定；恢复报告新鲜度不等于恢复服务健康。服务事件继续按各检查项观测时间推进，历史判定不能当作当前健康证明。失联和报告过期事件独立。

`status` 的 `hosts` 显示心跳观测及接收时间，`reports` 显示启用报告监督后持久化的 `expected_since`、`last_seen_at` 和 `last_received_at`。`events` 可查询失联、报告过期与各项检查事件，`workers` 保存接收端和发布端最近状态。升级时从仍保留的报告初始化监督状态，不重置已保存的报告时间；若无历史报告则从首次监督开始计时。

## 调查与补采

安装项目锁定的依赖后，在需要调查的 `watch` 配置中加入 `investigation`。这里只写调查策略：提供商、模型、触发和限额。提供商和模型从本机安装的 Pi 目录里选，并且该模型要接受 API key。

模型 key 不属于这份配置。`watch` 启动时读一次配置，调查 worker 只在自己启动时读 key，之后一直用这份副本。key 文件是 `${XDG_CONFIG_HOME:-$HOME/.config}/ops-agent/model.token`，权限与信号令牌相同：普通文件、属主是当前用户、`0600`、一行可见 ASCII。扫描和信号接收不读这个文件。换 key 或改调查策略后要重启 `watch` 进程。`run.sh` 会清掉调用者的凭据和代理变量，只留下 `HOME` 和 `XDG_CONFIG_HOME`，所以不能靠导出 `XAI_API_KEY` 把 key 送进进程。只有 key 不在账号配置目录时，才用可选的 `key_file` 指向别的文件；相对路径按巡检配置文件所在目录解析。

```json
{
  "investigation": {
    "provider": "anthropic",
    "model": "claude-haiku-4-5",
    "auto": ["opened", "escalated", "evidence_changed"],
    "cooldown_seconds": 300,
    "timeout_seconds": 60,
    "model_calls_per_request": 4,
    "model_calls_per_day": 32
  }
}
```

`auto` 可留空以接受人工请求，也可加入 `resolved`。有意义的状态、匹配条件或原因变化才会按配置安排追查。每个事件的自动调查受冷却时间限制。调查按队列执行，每次实际模型请求及重试计入限额，每日额度按 UTC 计算。配置的模型服务会收到事件证据、匹配的手册内容和操作者的问题。模型错误记在调查上，事件与原始通知继续处理。

```sh
./run.sh ops ask --config config/watch.local.json --event 17 --request impact-17 \
  --question '当前影响和证据是什么？' --refresh
./run.sh ops investigation --config config/watch.local.json --investigation 5
```

同一事件、同一请求 ID 和相同参数复用调查。恢复时使用原 Pi 会话及请求 ID。`--refresh` 为本机事件提交独立补采，远端事件等待原来源的下一次观测。报告保留各自的 `observed_at`。对结论的引用逐条校验，缺乏有效观测时可得出 `inconclusive`。

可在首次模型调用前用 `--wait observation|result|operator` 等待输入，默认等待 60 秒，用 `--wait-seconds` 调整。等待 `result` 时同时指定 `--source SOURCE`，发送方使用调查 ID 提交 `result`。调查进行中，Pi 的只读工具也可以在原会话内停驻，等待指定来源、补采或操作者答复。查询调查可查看等待的问题、来源和期限。首次有效输入推进等待，重复或逾期输入不会二次推进。

```sh
./run.sh ops answer --config config/watch.local.json --investigation 5 --text '已核实主机连通'
./run.sh ops cancel --config config/watch.local.json --investigation 5
```

Pi Durable 将会话、模型调用和只读工具检查点保存在 `state_dir/investigations/ID.sqlite`。`ops.sqlite` 保存事件、额度、输入和调查结论。升级验证时停止对应的 `watch` 后复制整个状态目录，使用指向副本的配置校验已结事件、等待和会话恢复。保留原目录用于回退。已关联调查或修复的事件、会话和审计目前保留，`retention_days` 仍用于普通巡检历史、外部接收记录、摘要及无相关任务的已结事件。

### 查看事件进度

在运行已更新 watcher 的主机上，用只读 CLI 逐页读取一个事件的进度。新库及升级后由 watcher 写入；不会把旧历史伪造成新活动。已有事件的当前状态仍在返回的 `event`，旧证据继续用 `ops report --event` 或 `status --event` 查阅。

```sh
./run.sh ops timeline --config config/watch.local.json --event 17 --after 0 --limit 50
```

每条记录有独立的 `cursor`，按实际写入顺序返回，不按来源时钟排序。客户端消费完一页再保存 `next_cursor`，重连时从这个值续读；尚未保存时可按游标去重。若 `has_more` 为真，立即读下一页；否则按需轮询。页大小为 1–100，默认 50。游标只用于同一状态库的同一事件；恢复旧备份后从 0 重新读取。事件保留期结束后，进度随原事件删除。

进度只包含事件转换、调查状态、证据补采和工具等待/收到输入等标记，不复制模型输出、操作员文本、凭据或原始证据。需要查看问题时用已有的 `ops investigation`，用 `ops answer` 和 `ops cancel` 处理输入。取消请求不等于取消完成。此入口不启动模型、不暴露 HTTP，也不改变修复授权或调查的串行调度。

## 通知、手册及复盘

可用 `maintenance` 为特定主机、检查项或对象静默通知。窗口内仍采集并更新事件，通知记录标为 `suppressed`。确认通知后停止对该通知的后续提醒，事件和投递回执保留原状态。`digest_seconds` 控制持久化摘要周期，摘要包含新近记录的变化、通知状态和未结事件数。

```json
{
  "digest_seconds": 3600,
  "maintenance": [
    { "scope": { "host": "edge", "check": "services" }, "starts_at": 1796266800000, "ends_at": 1796270400000 }
  ],
  "runbooks": [
    { "id": "ssh", "scope": { "host": "edge", "check": "services", "target": "ssh" }, "file": "ssh-runbook.md" }
  ],
  "topology": [
    { "id": "ssh", "scope": { "host": "edge", "check": "services", "target": "ssh" }, "depends_on": ["auth"] },
    { "id": "auth", "scope": { "host": "hub", "check": "services", "target": "auth" }, "depends_on": [] }
  ]
}
```

调查可读取匹配 `scope` 的手册，以及同主机、来源、检查项和对象的已结事件。复盘使用配置指定的服务关系和带来源引用的变更。为服务配置 `scope.host` 以关联该服务的变更记录。

```sh
./run.sh ops ack --config config/watch.local.json --delivery DELIVERY_ID
./run.sh ops digest --config config/watch.local.json
./run.sh ops report --config config/watch.local.json --event 17
./run.sh ops report --config config/watch.local.json
```

## 审批修复与独立复查

`actions` 为空时不执行修复。每个动作绑定本机的一条检测规则，以巡检账号运行绝对路径下的程序和固定参数。将示例服务和命令换成该账号已获授权的实际目标。

```json
{
  "actions": [
    {
      "id": "restart-worker",
      "check": "services",
      "target": "worker",
      "executable": "/usr/bin/systemctl",
      "args": ["--user", "restart", "example-worker.service"],
      "timeout_seconds": 20,
      "approval_seconds": 300
    }
  ]
}
```

先提出计划并检查输出中的主机、程序、参数、验证规则和截止时间，再用返回的修复 ID 审批。

```sh
./run.sh ops propose --config config/watch.local.json --event 17 --action restart-worker --request restart-17
./run.sh ops approve --config config/watch.local.json --repair 7
./run.sh ops repair --config config/watch.local.json --repair 7
```

启动前校验计划、事件当前证据和审批期限。变更或过期后用新的请求重新提交审批。相同请求 ID 可查询原修复记录。成功执行后，助手安排新的采集，用原检查规则核验结果，审计包含此次采集 ID 和证据时间。进程中断或命令结果不明确时，修复记录保留 `unknown`。用 `ops verify --repair 7 --config config/watch.local.json` 发起只读复查，根据观测决定是否另行提交和审批。调查工具和外部入口均沿用只读及类型化输入的接口。
