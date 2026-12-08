# Ops Agent

适合轻量 Linux 主机的按需诊断和常驻巡检。采集器返回含有 `observations` 的 JSON。
常驻巡检用确定性规则维护事件和通知，可接收外部告警和远端主机的观测。可选的 Pi Durable 调查保存会话和证据，
支持等待、追问和补采。诊断和巡检在无 Pi 的环境也可运行。

## 与 HOME 的边界

从 [HOME 的网络观测契约](https://github.com/zzzhty/home-stack/blob/e393842f3c5e915e395485caab1500eecdb4d229/netdiag.sh#L55-L98)
提取 `ok`、`transport_error`、`http_error`、`missing_data` 的区分；从
[传感器桥](https://github.com/zzzhty/home-stack/blob/e393842f3c5e915e395485caab1500eecdb4d229/copilot/labor/sensors-bridge.py#L420-L444)
保留“白名单字段、缺证据不报健康”的原则。HOME 的宿主诊断以独立进程运行，
常驻巡检管理自己的事件、证据和通知。 [HOME 运维手册](https://github.com/zzzhty/home-stack/blob/77527045c45b1bb8475b6f1c4a58a937a4c153fb/docs/operations.md#宿主诊断与晨报退役)

## 使用

Node 与 Pi SDK 的版本范围是配置项，写在 config/versions.json，不在代码或 CI 里钉死补丁号。
默认 Node 为 `>=22.19.0`。Pi Agent Core、Pi AI 和 Pi Schema 为 `^1.7.0`，Pi Durable 和 Chord 为 `~1.7.0`。
只改本机时写 versions.local.json，例如 `{ "node": ">=24.0.0" }`。
合成测试可以在 Linux/macOS 跑；真实采集只支持非 root Linux。
命令和路径按 Debian 系布局预设，不依赖 Docker。以下两份配置都只含通用单元名和示例域名。

```sh
./run.sh                               # 合成数据，不装 SDK 也能跑
npm ci --ignore-scripts --no-audit --no-fund
npm test
./run.sh pi-mock --config config/home.example.json --network --degraded # 完全离线
```

改 `config/versions.json` 后执行 `node versions.mjs --apply` 同步 `package.json`。范围超出 lockfile 时再 `npm install --ignore-scripts`。

在 BWH 上先用普通账号复制配置，按实际单元和**无凭据**探测目标调整；不是在生产确认前自动执行：

```sh
cp config/bwh.example.json bwh.local.json
./run.sh collect --config bwh.local.json
./run.sh pi-live-mock --config bwh.local.json
```

`--network` 是额外授权开关，只在真实模式下访问配置里的 DNS/HTTPS 目标；默认关闭。
探测是直连 HTTPS HEAD，不读取用户 curl 配置、不跟随重定向，也不接受 URL 凭据、查询参数或认证头。
不支持只接受 GET 的目标；预期响应码须按运营者配置。成功读取一个单元的 `active: failed`
表示观测成功、服务失败，而不是服务健康。用户级单元只查当前 UID 的 systemd 用户总线；
Magpie 不属于这个账号、总线不可访问或没有对应单元时视为缺证据，不切换身份，不读取 OAuth。
`routing` 只统计默认路由，不证明可达，也不判断 Tailscale 直连/DERP。

模型工具不接受命令、路径、URL 或服务名。工具依据操作者审阅的配置运行、限制超时和输出，
不读取原始日志或凭据，不导出 IP/URL/原始输出；启动器不继承凭据/代理环境。
配置标签会出现在结果里，勿填敏感值。这不是操作系统沙箱；只从可信安装运行，
不要用 root、不要给它 Docker socket，也不要赋予额外 sudo 权限。不会创建服务、监听端口或自动修复。
程序成功退出只表示拿到了报告，不代表所有检查健康；自动监控应读取 JSON 逐项判断。

## 常驻巡检

`watch` 使用 Node 自带的 SQLite，按普通账号在 Linux 上运行。先复制样例，确认配置中的采集文件、
主机标签和规则，再启动。样例默认记录本地事件，主动 DNS、HTTPS 和 webhook 通知均关闭。

```sh
cp config/watch.example.json config/watch.local.json
./run.sh watch --config config/watch.local.json
```

在另一个终端查询状态或提交补采。`check` 返回排队的 `scan_id`，由 `watch` 执行。
`status` 显示最近成功和失败的巡检、积压和事件摘要。可用 `--scan` 查原始观测和判定，
或用 `--event` 查证据、状态变更和投递记录。以下 ID 用查询得到的实际值替换。

```sh
./run.sh status --config config/watch.local.json
./run.sh check --config config/watch.local.json
./run.sh status --config config/watch.local.json --scan 3
./run.sh status --config config/watch.local.json --event 1
```

- `collector` 和 `state_dir` 相对巡检配置文件解析。每个 `profile` 使用独立的私有状态目录，
  自动创建的目录权限为 `0700`。同一状态目录只允许运行一个 `watch`，查询和提交补采可以并行。
- `interval_seconds` 是巡检周期。`missed_runs` 为 `latest` 时，启动时补采当前周期。
  `skip` 时从下一周期开始。已登记但尚未完成的巡检会重新入队，同一周期共用一条记录。
  `retention_days` 控制历史保留期，未结事件和投递尚待处理的事件保留。
- `rules` 用 `check` 和 `target` 指定采集对象，例子包括 `resources.root`、`routing.ipv4`
  和配置中的服务或网络标签。任一 `failures` 条件成立时，以最高匹配严重程度记录故障。
  全部 `recovery` 条件成立且观测有效时才关闭事件。字符串字段用 `in`，数值字段用
  `below`、`at_most`、`above` 或 `at_least`。重复信号更新既有事件，缺证据时仍保留未结事件。
  事件升级后保留该严重程度，直到取得有效的恢复观测。
- `network` 由巡检配置显式开启，目标来自采集文件。编辑监控对象或规则后应重启 `watch`
  重新校验。记录时间使用 Unix 毫秒。巡检和投递各最多处理一个任务，单次采集子进程上限为 50 秒。

通知默认用 `{"mode":"monitor"}`。启用时设置 `mode: "alert"`、`url` 和 `on`。可选触发项为
`opened`、`escalated`、`resolved`、`reminder`。使用 `reminder` 时设 `reminder_seconds`，
助手在后续观测仍失败且间隔已到时安排提醒。接收地址用 HTTPS，本机转发可用环回 HTTP。
配置地址无需 URL 凭据或查询参数。助手发送 JSON，带稳定的 `Idempotency-Key`，只包含
投递和事件 ID、主机与对象标签、状态变化、严重程度及观测时间。

HTTP 2xx 确认投递。HTTP 408、服务端错误、传输失败或进程在回执保存前中断时，结果记录为
`unknown`。只有接收方保证同一个 `Idempotency-Key` 不重复处理，才把 `idempotent` 设为 `true`，
使助手能在该地址用同一标识重试。HTTP 429 可限次重试。默认 `max_attempts` 为 3，
`retry_seconds` 为 30，`timeout_seconds` 为 5。变更接收地址后，旧投递仍绑定原地址。

需要随宿主启动时，可由操作者把下列 unit 保存为 `~/.config/systemd/user/ops-agent-watch.service`，
替换绝对路径，再用 `systemctl --user daemon-reload` 和 `systemctl --user enable --now ops-agent-watch.service`。
由宿主的用户服务管理器启动和重启进程，开机启动取决于该账号的 user manager 配置。

`run.sh` 先用调用时的 `PATH` 找到 `node`，再清空环境。用户服务管理器不读 shell 配置，
单元里的 `PATH` 必须能找到实际的 Node。仓库里的单元文件是 `systemd/ops-agent-watch.service`。

```ini
[Unit]
Description=Ops Agent host watch

[Service]
Environment=PATH=%h/.local/share/fnm/aliases/default/bin:%h/.local/bin:/usr/bin:/bin
ExecStart=%h/Projects/ops-agent/run.sh watch --config %h/Projects/ops-agent/config/watch.local.json
Restart=on-failure
RestartSec=2s

[Install]
WantedBy=default.target
```

外部告警、跨主机巡检、调查、维护窗口和审批执行由操作者按需配置。
[持续运维配置与命令](docs/continuous-ops.md) · [需求与验收记录](docs/continuous-ops-requirements.md)。

## 验收

- HOME 和 BWH 使用同一采集器，只换配置。正常与降级的合成观察，经 Pi SDK 两轮工具调用后应与直接采集逐项一致。
- Ubuntu CI 以非 root 用户跑真实系统的无网络采集和 SDK mock；macOS 跑合成模式。
- `npm test` 另外覆盖常驻巡检、历史保留和状态迁移。常驻能力的 Linux 测试覆盖本地回环 webhook、Pi Durable
  中断恢复、多主机失联和修复审批。
- CI 从 config/versions.json 取 Node 范围，同一次作业内用解析到的同一版本量五次不含网络的合成采集与 Pi 路径，不能当作 BWH 实测。
  BWH 验收需以实际账号用 `/usr/bin/time -f '%e s %M KiB'` 比较两条真实采集命令。
- 调查验收使用离线模拟模型。目标主机部署与真实模型效果按环境验收。
