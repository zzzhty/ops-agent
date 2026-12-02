# Ops Agent

适合轻量 Linux 主机的按需、只读诊断。采集器直接返回结构化 JSON，不依赖 Pi 或模型；
Pi 模式使用原生 Agent Core 调用相同的五个工具。当前只提供离线模拟模型。

## 与 HOME 的边界

从 [HOME 的网络观测契约](https://github.com/zzzhty/home-stack/blob/e393842f3c5e915e395485caab1500eecdb4d229/netdiag.sh#L55-L98)
提取 `ok`、`transport_error`、`http_error`、`missing_data` 的区分；从
[传感器桥](https://github.com/zzzhty/home-stack/blob/e393842f3c5e915e395485caab1500eecdb4d229/copilot/labor/sensors-bridge.py#L420-L444)
保留“白名单字段、缺证据不报健康”的原则。不复制旧系统的存储或服务：Jarvis、晨报调度、容器、NMD、
数据源投影、历史记录和通知仍由 HOME 管理。这个版本不替换它们，也不承诺晨报输出兼容。

## 使用

Node 与 Pi SDK 的版本范围是配置项，写在 config/versions.json，不在代码或 CI 里钉死补丁号。
默认 Node 为 `>=22.19.0`，三个 SDK 包为 `^1.7.0`；只改本机时写 versions.local.json，例如 `{ "node": ">=24.0.0" }`。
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

## 验收

- HOME 和 BWH 使用同一采集器，只换配置。正常与降级的合成观察，经 Pi SDK 两轮工具调用后应与直接采集逐项一致。
- Ubuntu CI 以非 root 用户跑真实系统的无网络采集和 SDK mock；macOS 跑合成模式。
- CI 从 config/versions.json 取 Node 范围，同一次作业内用解析到的同一版本量五次不含网络的合成采集与 Pi 路径，不能当作 BWH 实测。
  BWH 验收需以实际账号用 `/usr/bin/time -f '%e s %M KiB'` 比较两条真实采集命令。
- 这个阶段只验证采集契约、SDK 和部署边界，不验证真实模型诊断质量，也不切换 HOME 或上线 BWH。
