# natmapt（定制包组）

上游 [muink/openwrt-natmapt](https://github.com/muink/openwrt-natmapt) `ea551ff`（2026-12-09，含 `define_nic` 的 `head -1` 修复；在 `7ee3bcb` 之后）
+ [muink/luci-app-natmapt](https://github.com/muink/luci-app-natmapt) `1b023f9`（2026-11-05）
的定制版，放在 `wolvth/build` 仓库 `new/luci-app-natmapt/`，供 OpenWrt 直接编译安装。
设备端实际部署以 `/root/other/natmap` 部署源为准（操作文档见该目录 `README.md`），两边定制文件需同步。

**基准是 natmapt 体系**，不是 OpenWrt 源里的原始 `natmap` / `luci-app-natmap`：
包名、UCI 配置（`/etc/config/natmap`）、LuCI URL 全部沿用 natmapt。
二进制来自 [heiher/natmap](https://github.com/heiher/natmap) `20261109`。

## 目录

```text
new/luci-app-natmapt/
          ├── README.md             # 本文件
          ├── SHA256SUMS.custom     # 11 个定制文件校验值，在此目录跑 sha256sum -c
          ├── natmapt/              # 核心包：package.mk + files/
          └── luci-app-natmapt/      # 界面包：luci.mk + htdocs/ root/ po/zh_Hans/
```

外层是包组，两个子目录各有一个 Makefile、独立编译。
界面子目录名必须与 PKG_NAME 一致（luci.mk 默认取目录名为 LUCI_NAME；若写成 luci-app-natmap，Kconfig 会注册错误符号，包无法选中/编译）。

## 为什么定制

上游功能完整，这套设备环境的痛点与后续加固：

1. 日志混在 syslog，无法单独排查 → 独立日志文件 + Log 页面（FIFO/awk 时间戳 + `logger` shim）。
2. 涉及 network 的任何变动都会重启全部实例、重跑所有回调 → 收窄触发器 + `wan_refresh` 逐设备指纹 + 增量 reload。
3. 单实例重启波及同接口所有实例（上游都绑 `br-lan`）→ 删 `br-lan`，只绑 `bind_ifname`。
4. 开机 WAN 拨号慢，实例先崩 → 等接口就绪 + 一次性 booted 标记 + 空指纹自愈。
5. procd 5 次/小时就放弃重启 → `respawn 3600 5 0`，永不放弃。
6. 网络异常/通知：多 WAN 部分断线指纹修复、firewall 配置触发 `fw_refresh`（先 `firewall reload` 刷新 `fw4.state` 再重提交定义；配置哈希 + 实例条目守卫）、通知/DDNS/custom 按映射去重（仅回调成功后才写状态，实例重启杀后台重试不会丢）、后台重试代际令牌（映射 key + 调用 `$$`）、RWFW 数据收敛后置（procd 仅 data 变化不重启实例）+ 收敛保护（收敛后清计数）、校验错误入专用日志（写失败不影响校验计数）、24 小时心跳；日志写入/轮转共用 flock，`log_stdout`/`log_stderr` 生效，启动时清理残留 FIFO；`PUBPORT` 函数内 `local`；单 section 重启不覆盖 `.wan_fp`。

保留单实例刷新等手动语义，但改用显式命令（`resync`/`restart_all`/`restart_instance`/`fw_refresh`），不再依赖 `reload` 的空串/无参魔法分派。

## 两个子包

| 子包 | 产物 | 当前 Makefile 依赖 |
| --- | --- | --- |
| `natmapt/` | `natmapt 20261109-r4`（target）+ 4 个可选脚本包 | `+curl +jsonfilter +bash +jq` |
| `luci-app-natmapt/` | `luci-app-natmapt` + `luci-i18n-natmapt-zh-cn` | `+luci-base +coreutils-timeout +natmapt` |

界面包 include 官方 `luci.mk`，po 只放 `zh_Hans/natmap.po`，中文翻译包自动生成。
Telegram 加固通知脚本随核心包安装（上游拆成独立包，这里提升进核心，避免漏装后通知静默失败）。

> 打包注意项：核心内置 `Telegram` 与上游 feed 的 `natmapt-notify-script-telegram` 文件归属重叠（不要同时选中）。核心已声明 `+jq`，并通过 `postinst`（及 uci-defaults）创建 `/usr/bin/natmap-curl`，`common.sh` 在软链缺失时回退 `curl`；界面包已声明 `+natmapt` 与 `+coreutils-timeout`。

## 定制文件（13 个，相对上游）

| 文件（相对本目录） | 改动 |
| --- | --- |
| `natmapt/files/natmap.init` | 独立日志 + FIFO/`awk` 时间戳 + `logger` shim、`natmap_err` 校验错误入专用日志且恒返回 0、开机等 WAN（按 family 选 v4/v6，booted 标记在 `.wan_fp` 播种后置位 + 空指纹自愈）、`wan_refresh` 逐设备指纹（多 WAN 部分断线修复）、触发器（`config.change` / `firewall`→`fw_refresh` 先 reload 再重提交 / `interface.*`）、显式命令 `resync`/`restart_all`/`restart_instance`（服务已停走全量 start）/`fw_refresh`、`respawn 3600 5 0`、状态文件按 procd PID 回收（失败回退 `comm`）、`log_guard` 2MB/1000 行轮转（持日志锁）+ 24 小时心跳、DNAT 与 input rule 跳过无 zone 设备、`PUBPORT` local（带初值 `${PUBPORT:-}` 继承 update.sh 导出值，并做 1–65535 数值校验，不跨 section 泄漏）、仅全量 start 写 `.wan_fp`、`.wan_fp` 仅在 `reload` 成功后更新、日志 flock 与残留 FIFO 清理（`.log.[0-9]*` 只匹配数字后缀，不误删 `.log.lock`；`STATUS_PATH` 参数化）、IPv6 指纹仅对 IPv6 绑定设备采集（排除 temporary/deprecated 地址）、`log_stdout`/`log_stderr` 生效、可选脚本降级、`stop_service` 清理 `.gen/.notified/.ddns/.custom/.rwfw`（手动 restart/restart_all 强制重发通知并重跑 DDNS/custom；procd 自动重启不经过它、保留去重）、`wait_for_interfaces` 移到 global enable 检查之后（禁用/全新安装不再阻塞开机最长 60s；禁用分支不置 `/tmp/.natmap_booted`，`wan_refresh` 保持静默，首次启用仍执行开机等待）、auto 家族判定 `NEED_V6 -ge 1`（≥2 个 IPv6-only section 也正确等待 v6） |
| `natmapt/files/natmap.config` | 三个示例 section 全部改 `enable '0'`（不随包自启）、删 librespeed 段重复的 `ddns_enable`、示例 port `114514`→`6881`（原值超 65535，被 datatype 校验拒绝） |
| `luci-app-natmapt/root/usr/libexec/natmap/natcheck.sh` | NAT 测试结果文件 `mktemp` 私有临时文件 + rename 原子写（防 /tmp 预创建/符号链接跟随与并发半写；写失败返回非 0） |
| `natmapt/files/natmap-update.sh` | 状态文件原子写（`.tmp.$$` 防并发撞名）+ 同 sid 死 PID 回收、REFRESH/通知/DDNS/custom 先于 RWFW 数据收敛（后台化）、REFRESH 3 次/10s 有界重试且每次前校验代际、失败写日志、按映射 key 去重（`.notified/.ddns/.custom` 仅成功后写）、代际令牌 `.gen = 映射key\|调用$$`（REFRESH/custom 也校验）、通知模板 awk 单遍渲染、DDNS 用 `printf` 且空 `https_svcparams` 不塞参数、`_retry` 仅通知把 rc=2 当永久失败、RWFW 60s 内最多立即重提交 2 次 + 超限后 60s 冷却一次性延迟收敛（`NATMAP_RWFW_DEFER_SECS` 可调，仅最新代际执行；防御性逻辑，procd 对 data-only 变化不重启实例）+ `_cur` 空值守卫、`ulog` 显式优先 shim 绝对路径 |
| `natmapt/files/common.sh` | `CURL` 优先取 `natmap-curl`，不存在或悬空软链时回退 `curl`（防 `apk upgrade` 后重启前软链缺失） |
| `natmapt/files/lib/natmap/bin/logger` | 回调输出写 `/var/log/natmap.log` 而非 syslog（新增）；`-t`/`-p`/`-n`/`-P` 缺参不死循环或吞正文、支持 `--` 与 `-tTAG`；写入走日志 flock |
| `natmapt/files/notify/Telegram` | HTTP 状态码校验、4xx rc=2 不重试、HTML 转义、jq 构造 payload（先检查 jq 存在与 payload 非空）、429 `retry_after` 退避（上限 300s）、日志绝对路径 shim + 锁定回退、按 `bind_ifname` 标注运营商（可用 `notify_tokens` 的 `IFNAME_LABEL_*` 覆盖） |
| `natmapt/files/client/qBittorrent` | curl 静默 + 超时/重试、Cookie 兼容 `SID`/`QBT_SID_<port>`、改端口 `-o /dev/null`、logout 由 `-I` 改 `-X POST`、空 cookie 返回 1 |
| `luci-app-natmapt/htdocs/.../view/natmap.js` | 全局 Reload → `resync`；行内 ↻ → `restart_instance` 并刷新 |
| `luci-app-natmapt/htdocs/.../view/natmap/log.js` | 日志查看/过滤/暂停/清空（`textContent` 渲染防 HTML 注入、`stat` 比对 `size:mtime:ctime:inode`、空文件提示、清空重置签名、rpc 抖动不清屏）（新增）；界面词条已入 `po/zh_Hans/natmap.po` |
| `luci-app-natmapt/htdocs/.../status/include/72_natmap.js` | 状态页加转发模式/目标/目标端口三列；动态值 `%h` 转义；`forward_port=0` 显示当前公网端口；`uci.load` 失败不拖垮整块 |
| `luci-app-natmapt/root/.../menu.d/luci-app-natmap.json` | firstchild + config/log 两个标签 |
| `luci-app-natmapt/root/.../rpcd/acl.d/luci-app-natmap.json` | 显式命令逐条放行（含无参 `resync`/`restart_all` 精确条目）+ 日志文件 `/var/log` 与 `/tmp/log` 双路径 `list/read/write` + `cgi-io download` |

其余文件（Cloudflare、ntfy、Pushbullet、Pushover、Transmission、Deluge、
ucode 后端）与上游 `ea551ff` / `1b023f9` 完全一致；`po/zh_Hans/natmap.po` 为上游 `1b023f9` 基础上追加定制界面词条。
校验值统一放在本目录 `SHA256SUMS.custom`。

设备部署源（op `/root/other/natmap`）另随附由本目录 `po/zh_Hans/natmap.po` 编译的 `natmap.zh-cn.lmo`，并把 `ucode/luci.natmap` 覆盖为上游 `1b023f9` 版本（与仓库一致，去掉 feed 新版的 `get_log`）；部署源操作见其 `README.md`。natmap.config 与 natcheck.sh 属包源定制，设备端不单独覆盖（随下次包编译生效）。

## 上游与许可

- 核心：[muink/openwrt-natmapt](https://github.com/muink/openwrt-natmapt) `ea551ff`（MIT；基于 `7ee3bcb`）
- 界面：[muink/luci-app-natmapt](https://github.com/muink/luci-app-natmapt) `1b023f9`（Apache-2.0）
- 二进制：[heiher/natmap](https://github.com/heiher/natmap) `20261109`（MIT）

> 上游 luci `c251ac9`（2026-12-19）新增的 log view 基于 `logread` 按实例读 syslog，与本定制的独立文件日志（`/var/log/natmap.log`）数据源冲突，**明确不采用**；本仓库上游锚点保持 `1b023f9`，后续只关注 `config.js`（上游已重命名为 `natmap/config.js`）的变更。
