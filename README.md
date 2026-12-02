<p align="center">
  <picture><img src="docs/banner.svg" alt="zcode-auto-resume" width="100%"></picture>
</p>

<h2 align="center">zcode-auto-resume</h2>

<p align="center"><em>纯 ZCode 插件：Stop 内容恢复 + 子智能体可见失败的有界重试协议，不修改客户端。</em></p>

<p align="center"><a href="README.md">中文</a> · <a href="README.en.md">English</a></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-65a30d" alt="MIT"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A518-339933?logo=nodedotjs&logoColor=fff" alt="Node >=18">
  <img src="https://img.shields.io/badge/dependencies-zero-0891b2" alt="零第三方运行依赖">
  <img src="https://img.shields.io/badge/hooks-5%20events-d97706" alt="5 个钩子事件">
  <a href="https://github.com/cv-superding/zcode-auto-resume/pulls"><img src="https://img.shields.io/badge/PRs-welcome-23a582" alt="欢迎 PR"></a>
</p>

针对「系统繁忙」「限流」「请求超时」等中断，本插件在 **ZCode 实际执行支持的钩子**时尝试恢复工作，并为子智能体可见失败增加独立重试预算。

**先看两个区别：**

- **Stop 路径**：识别回合结束时收到的临时错误文本、截断或空回复，退避后请求一次继续。
- **子任务路径**：识别 Agent / Task / SendMessage 暴露给工具钩子的失败，默认实际等待 **5 / 10 / 15 / 20 / 25 秒，最多 5 次重试，不含初次调用**，随后注入上下文，请父模型继续同一子任务。**插件完成等待、发出提示，不等于已执行原生重发。**

安装本插件不会写入 `zcode.cjs` / `app.asar`，不安装代理，不修改端点、网络设置或原生工具参数。不绕过平台限制，不轮换账号或身份。未暴露给钩子的 `turn.failed` 无法接管；先核对完整错误，只有可恢复故障才考虑手动继续。

## 目录

- [功能与边界](#功能与边界)
- [安装与更新](#安装与更新)
- [控制命令](#控制命令)
- [子智能体重试机制](#子智能体重试机制)
- [配置](#配置)
- [状态、隐私与并发](#状态隐私与并发)
- [排错](#排错)
- [开发与验证](#开发与验证)
- [历史补丁与原生目标模式](#历史补丁与原生目标模式)

## 功能与边界

### Stop：回合结束内容恢复

仅适用于 **Stop 实际运行并收到可识别内容**的情况：

| 情况 | 行为 |
| --- | --- |
| 系统繁忙、429、5xx、过载文本 | 自适应退避后请求继续 |
| 超时、网络错误、连接中断文本 | 匹配临时错误后请求继续 |
| 回复截断，例如未闭合代码块、悬空结尾 | 注入「接着输出，不要重复」指令 |
| 空回复 | 注入恢复正常回复的指令 |
| unusual activity、账号受限/封禁 | 优先停止自动重试，记录原因；自定义临时错误规则不能覆盖 |
| 认证、余额、模型不存在、上下文超限等匹配的永久错误 | 不继续 |
| 正常内容 | 不干预；已有连续计数可清零 |

默认 Stop 退避为 10 → 20 → 40 → 60 秒，上限 60 秒；插件计数上限默认 8，另有重复错误守卫、长文本覆盖率和讨论误报防护。**客户端自身还有连续 Stop block 上限；插件配置的次数不是客户端一定会执行的回合数。**

若八次都能执行，仅退避累计为 370 秒（6 分 10 秒），不含请求耗时；相同错误指纹默认只允许前三次，第 4 次停止，或由客户端更早结束。每次排程即占用一次预算，被取消也不退回。Stop 超时为 120 秒，自定义单次冷却必须留出读写与处理余量，不能达到该时限。此窗口与 child 的 75 秒累计等待、历史脚本的约 26 分钟不是同一层重试。

<p align="center"><img src="docs/demo.png" alt="带日志摘录的 UI 示意，非原生客户端截图" width="100%"></p>

`docs/demo.png` 是演示示意，不是原生客户端截图，也不是端到端故障恢复证据。

<p align="center"><img src="docs/recovery-flow.png" alt="Stop 恢复流程示意" width="100%"></p>

现有[交互流程图](docs/recovery-flow.html)及其[创作规格](docs/recovery-flow.workflow.json)描述 **Stop 路径**，不代表新子任务路径或 `turn.failed` 恢复实测。

### 子任务：可见失败的重试提示

| 事件或结果 | 插件处理 |
| --- | --- |
| Agent / Task / SendMessage 可见失败，有稳定调用 ID | 独立计数，实际等待，再提示父模型重试 |
| 未知 provider、配额或认证类工具失败 | 不套用 Stop 永久错误分类；仍受子任务预算及明确取消守卫约束 |
| 明确的平台异常活动、账号封禁/限制 | 优先否决并取消该链的等待；`child on` 不复活，状态给出 restricted 原因 |
| `accepted` / `queued` / `running` / `started` | 不当作子任务完成，不重置预算 |
| 明确 `completed` / `succeeded` | 结束失败链，撤销未发提示、清零预算 |
| 只有 `success: true` 或工具调用成功 | 不凭此认定子任务成功 |
| 人工取消、明确权限拒绝、明确忙碌信号 | 否决该链，不发重试提示 |
| 重复事件、缺少稳定 ID、身份不明确 | 去重或保守不处理 |
| 父模型收到后台 FAILED，但没有工具钩子事件 | 依赖父模型遵循已注入协议；插件不自动为通知计时或记账 |
| 原生终态失败完全绕过钩子 | 插件没有直接接管接口 |

## 安装与更新

要求本机 `node` ≥ 18 可从 PATH 调用。已有仓库资料记录子任务钩子输出针对 ZCode **0.18.3** 的核对，旧版 Stop 契约参考基于 0.16.x；这不是本次在真实客户端上的复验。2026-12-02 本次离线验证环境为 Windows、Node **v24.13.0**，未运行 Node 18、macOS/Linux 或真实 ZCode 安装矩阵，不能承诺所有版本兼容。

### 在 ZCode 插件管理中安装

1. 打开 **Settings → Plugin Management → Discover**。
2. 添加 GitHub marketplace，仓库填写 **`cv-superding/zcode-auto-resume`**。
3. 安装并启用 `zcode-auto-resume`；也可以下载仓库后选择本地目录安装。
4. 按客户端提示重新加载插件；若注册/路径未刷新，完全退出 ZCode（含托盘进程）后重开，再新建会话。插件不会替你关闭或重启客户端。
5. 运行 `/auto-continue status` 和 `/auto-continue child-status`，核对开关、策略和状态。

也可以直接给 ZCode 发送：

```text
帮我安装这个纯插件：https://github.com/cv-superding/zcode-auto-resume
只安装插件，不执行 scripts/ 中的客户端补丁 apply 命令。
```

更新时先刷新 marketplace 并按客户端支持的方式更新或重新安装。**源码更新、插件缓存更新、运行进程重新加载、真实失败恢复是不同层级的验证。** `status` 显示运行中或出现绿色钩子耗时，只证明控制/钩子路径执行，不证明模型已经重发。

本地选择的目录根部应包含 `.zcode-plugin/plugin.json`、`marketplace.json`、`commands/auto-continue.md`、`hooks/hooks.json`、`hooks/auto-continue.mjs` 和完整 `lib/`（含 `restrictions.mjs`）。保留相对路径，不要选 ZIP 外层包装目录，也不要只复制一个 hook。不要覆盖插件数据目录中的配置与状态。清单版本仍为仓库原有 `0.1.0`，不能仅凭这个版本号判断缓存是否更新，应核对所选分支/提交及文件。

### 最短使用与升级检查

1. 安装、重载后先发 `/auto-continue status`：确认实际开关、配置/日志路径，再检查五个事件的可运行记录。
2. 仅需 Stop 时可执行 `/auto-continue child off`；需要子任务协议时执行 `child on`。正常下达任务即可，不用人为制造账号错误。
3. 需要停止时发 `/auto-continue off`，临时暂停用 `off 30m`；确认故障已处理后才用 `on`。不要对平台限制反复发送继续。
4. 升级前先 `off` 并备份插件数据，等待旧 hook 退出，再更新完整目录、重载并核对两个 status。旧 child 格式若 fail closed，先停用并备份再人工处理，不在有等待进程时删锁/状态。

从 GitHub 安装默认取客户端所选的分支；维护分支未合入默认分支时，刷新默认分支不会自动获得其修改。需要指定提交时，下载对应分支/提交并选择本地完整目录；不要覆盖另一个正在开发的工作区。

## 控制命令

`UserPromptSubmit` 直连拦截以下命令；直连成功时不调用模型。普通输入的策略注入仍可能增加后续模型上下文，不应把整个插件描述为零 token。

| 命令 | 作用 |
| --- | --- |
| `/auto-continue status` | 子任务策略及记录、独立 Stop 计数、自定义消息、历史 terminal 兼容信息 |
| `/auto-continue on` / `resume` | 开启全局运行开关并解除暂停；不会复活旧等待 |
| `/auto-continue off` | 关闭全局开关，使 Stop 排队失效并撤销 child 等待 |
| `/auto-continue off 30m` / `pause 30m` | 暂停指定时长，到期恢复；旧等待不复活 |
| `/auto-continue pause` | 无时长时关闭，需手动恢复 |
| `/auto-continue reset` | 重置 Stop 与 child 预算，发出取消信号；不改变当前开关 |
| `/auto-continue child-status` | 只查看 child 策略、预算、等待与提示状态 |
| `/auto-continue child-reset` | 只重置 child 预算并撤销等待，保留 Stop 计数；不删除链注册 |
| `/auto-continue child on` / `child off` | 独立切换 child 协议；不自动补充预算或复活等待 |
| `/auto-continue msg <文本>` | 设置 Stop 继续指令；支持 `{count}`、`{maxRetries}`、`{remaining}`、`{message}` |
| `/auto-continue msg clear` | 恢复默认 Stop 继续指令 |
| `/auto-continue help` | 查看命令用法 |

时长支持 `45s / 30m / 2h / 1d`；纯数字按分钟解释。配置文件中的显式关闭仍会限制运行，不会因为执行 `on` 自动修改配置文件。

`start` 是 `on` 的别名，`stop` 是 `off` 的别名，`message` 是 `msg` 的别名；无子命令时等同 `status`。时长上限 30 天。运行时状态/控制文字目前为中文，英文 README 不表示插件有独立英文界面。

### Stop 等待与限制记录

- 每次排程保存唯一票据。`off`/暂停、普通用户输入、`reset`、后来的 Stop 排程会使旧票据失效；即使紧接着 `on` 或暂停到期也不会恢复旧票据。
- Stop 在冷却结束时重读总开关、暂停、票据和最新预算，再取最新继续模板。它不是持续轮询：不会立刻终止休眠，也不保证发现两次读取之间短暂修改又恢复的配置；已输出的继续无法撤回。child 的短周期取消检查是另一条路径。
- 明确限制优先于长度阈值、截断、稍后再试和用户自定义临时规则；最后一条 assistant transcript 的限制/永久错误也优先于被截断的预览。Stop 放行仍是 **stdout 为空、exit 0**，原因写日志与 `status`，不添加不兼容协议字段。
- Stop 的限制记录不会被 `on` 或合成 terminal 继续清除；普通人工新输入/显式 reset 可清旧记录，但不解除服务限制，新限制仍停止。记录按原有最近 24 小时/最多 50 会话策略保留，不是平台级永久封锁器。
- child 通过独立链记录停止；显式 reset 可重置预算/取消标记，不等于服务已解除限制。后台 FAILED 的安全停止依赖父模型遵守策略。两条路径不构成账号级全局熔断，未暴露/无法关联的事件不可保证识别；请停用插件并按服务提示处理限制。

CLI 共用同一控制逻辑；在插件根目录执行，并让 `ZCODE_PLUGIN_DATA` 指向该安装的实际数据目录，否则会使用独立默认目录：

```bash
node hooks/auto-continue.mjs status
node hooks/auto-continue.mjs child-status
node hooks/auto-continue.mjs child off
node hooks/auto-continue.mjs child on
node hooks/auto-continue.mjs child-reset
```

存储失败会明确报告：直连命令仍被拦截，不交给模型误执行；child-only CLI 控制失败返回非零退出码。全局 off/pause/reset 先保存共享信号，child 存储故障不应阻止共享控制落盘。

## 子智能体重试机制

### 五次重试，不包含初次调用

| 第几次重试 | 默认等待 | 累计等待（不含请求耗时） |
| --- | --- | --- |
| 1 | 5 秒 | 5 秒 |
| 2 | 10 秒 | 15 秒 |
| 3 | 15 秒 | 30 秒 |
| 4 | 20 秒 | 50 秒 |
| 5 | 25 秒 | 75 秒 |

成功会提前结束，不会强制重试满五次；耗尽后停止提示。计数表示插件为重试排程所消耗的预算，不证明父模型已执行对应次数的工具调用。

### 五个支持的事件

- `SessionStart`：注入策略。
- `UserPromptSubmit`：拦截控制命令；普通新输入撤销对应父会话旧 child 等待，并重置 Stop 计数、注入策略。
- `PostToolUse`：跟踪可识别的接受/失败/完成结果。
- `PostToolUseFailure`：对子任务可见失败进行记账、守卫与等待。
- `Stop`：保留独立的结束内容恢复逻辑。

工具 matcher 精确匹配 Agent、Task、SendMessage 及可选 `functions.` 前缀，不处理 Bash/Edit 等无关工具。支持驼峰及下划线输入字段。不会注册不存在的 `Notification` / `SubagentStop`，不重写原生工具输入。

### 身份、去重与取消

已知子代理优先使用相同 ID 的 `SendMessage`，保持同一模型；没有有效 ID 时不猜测或创建身份。Agent/Task 启动指纹可与返回 ID 关联；相同输入返回不同 ID 时拒绝合链，避免 B 的成功清零 A 的预算。

共享控制代、父会话代和重置代用于撤销旧等待；已登记旧调用的迟到失败不会直接变成新代重试。去重、已完成调用与调用代际记忆均有 **最新 64 个 ID 的保留窗口**，并非无限历史记忆。新用户输入只影响对应父会话；全局关闭、暂停和重置影响全部 child 等待。

实际等待不持有文件锁，按短周期重新核对配置、控制和票据，发提示前再次检查取消与链龄。工具钩子时限配置为 330 秒，以容纳允许的最大基础步长下第五次 300 秒等待。插件未收到的停止/关闭信号不在可观测范围内。

后台 FAILED 只有在父模型实际收到并能关联同一链时才可按协议处理；这部分由模型执行，不具备可见工具事件同等的插件确定性计时与持久化保证。

## 配置

ZCode 为插件进程设置 `$ZCODE_PLUGIN_DATA`。直接 CLI 未设置该变量时使用 `~/.zcode/auto-resume`。配置文件为该目录下的 `config.json`，不存在时使用默认值。

示例（标准 JSON，不带注释）：

可复制完整的 [config.example.json](docs/config.example.json)，其 27 个默认项与源码由离线测试核对。下面是常用子集；只需写入要覆盖的键，勿把说明文字或注释写进 JSON。

```json
{
  "enabled": true,
  "childRetryEnabled": true,
  "childRetryDelaySec": 5,
  "childRetryMaxAttempts": 5,
  "childRetryMaxAgeSec": 0,
  "maxRetries": 8,
  "cooldownBaseSec": 10,
  "cooldownFactor": 2,
  "cooldownMaxSec": 60,
  "loopGuardRepeats": 3,
  "truncationGuard": true,
  "emptyResponseRetry": true,
  "scanTranscript": true,
  "debug": false
}
```

| 配置 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 配置级总开关；运行时状态可进一步关闭/暂停 |
| `childRetryEnabled` | `true` | child 协议开关，独立于 Stop |
| `childRetryDelaySec` | `5` | 基础秒数，第 n 次等待 n 倍；归一化范围 0.1–60，0 使用默认 |
| `childRetryMaxAttempts` | `5` | 最多 0–5 次重试；0 不重试，不含初次调用 |
| `childRetryMaxAgeSec` | `0` | 0 不按链龄过期；正值限制整条失败链，可能提前耗尽 |
| `maxRetries` | `8` | Stop 插件计数上限，不覆盖客户端原生上限 |
| `cooldownBaseSec` / `cooldownFactor` / `cooldownMaxSec` | `10 / 2 / 60` | Stop 自适应退避，和 child 线性退避无关 |
| `loopGuardRepeats` | `3` | 同指纹 Stop 最多允许 3 次，第 4 次停止 |
| `truncationGuard` / `emptyResponseRetry` | `true` | Stop 截断、空回复恢复 |
| `scanTranscript` | `true` | 检查最后一条 assistant；不回溯旧错误 |
| `maxErrorLength` / `bannerMaxLength` | `500 / 80` | 临时错误完整匹配上限/短横幅阈值；不限制平台限制和永久错误检测 |
| `minErrorCoverage` | `0.2` | 中等长度临时错误消息的最小关键词覆盖率 |
| `minTruncationLength` | `300` | 截断检测所需最小文本长度 |
| `continueText` / `truncationContinueText` / `emptyContinueText` | [完整默认中文文本](docs/config.example.json) | 临时错误/截断/空回复模板；运行时 msg 只覆盖临时错误模板 |
| `permanentPatterns` / `transientPatterns` | [完整默认正则数组](docs/config.example.json) | 覆盖整个数组而非追加；无效正则跳过；固定平台限制守卫不受这些配置影响 |
| `terminalRetryEnabled` | `true` | 历史兼容显示，不在本插件内安装/启用 terminal 客户端补丁 |
| `terminalRetryDelaySec` / `terminalRetryMaxAttempts` / `terminalRetryMaxAgeSec` | `5 / 5 / 0` | 历史 terminal 兼容默认值，不是 child 或 Stop 预算 |
| `debug` | `false` | 非工具事件原始输入转储；可能含私有内容，默认关闭 |

模板支持 `{count}`、`{maxRetries}`、`{remaining}`、`{message}`；message 仅取错误文本前 200 个字符。child 不套用 Stop 永久错误正则，但固定平台限制守卫同时适用于两条路径。child 路径遇到读取失败、JSON 损坏或非对象根节点时 **fail closed**；旧 Stop 配置解析失败则回退默认值，非对象/类型错误不具备完整验证。更改配置后先用 status 核对，不要靠破坏 JSON 来关闭插件；总开关请用 `off` 加有效的 `enabled: false`。配置值使用示例类型，Stop 数值没有 child 同等的归一化保护。

## 状态、隐私与并发

- `state.json`：全局开关、暂停、自定义消息、Stop 会话计数和共享取消信号。
- `child/`：独立 child 注册、哈希关联、调用代际、预算与待发提示票据；不保存原始 prompt、toolInput 或 error。
- `auto-continue.log`：hook 诊断日志；**旧 Stop 路径可能记录错误文本片段，自定义命令也可能出现在日志中**，不应公开整个数据目录。
- `last-input.json`：仅 debug 开启时转储非工具事件，可能包含用户输入；child 工具事件不转储。

child 使用短持有跨进程锁、唯一临时文件与原子替换，多文件提交有事务标记。锁不可用、损坏状态或半完成事务均保守停止提示，不猜测修复。容量最多 64 个父会话、每会话 64 条链、总计 256 条链；满额时不自动驱逐预算。`child-reset` 不释放注册容量。

`child-status` 中 `attempts` 是排程预算，`排程` / `pending=true` 表示等待中，`已发提示` 表示提示票据已被认领；这些都不是原生工具重发或任务成功证据。`status` 的历史 terminal 设置/记录只用于兼容显示，不表示安装了客户端补丁。

## 排错

| 症状 | 检查方式 |
| --- | --- |
| 命令没有被直连拦截 | 确认 UserPromptSubmit runnable；CLI 使用正确插件根目录和数据目录 |
| 子任务没有策略注入 | 确认五个注册事件可用、插件已加载、child 与全局配置启用 |
| 有提示但没有重发 | 提示由父模型遵循，不是原生重提 API；确认父模型仍可运行及前次操作状态 |
| 子任务启动成功但预算没清零 | `accepted` 不等于 `completed`，这是预期行为 |
| 取消后旧事件没继续 | 已登记旧调用的迟到事件被代际检查否决，这是预期行为 |
| child 状态禁用/不可读 | 检查 JSON 根节点、目录权限、锁与事务；旧格式缺少代际字段也可能 fail closed，不自动迁移 |
| child 达到容量上限 | reset 不删除注册；先停用插件、备份 `child/` 并确认无活动 hook，再人工维护 |
| Stop 误判或漏判 | 调整 `permanentPatterns`、`transientPatterns`、覆盖率与讨论守卫配置 |
| unusual activity / 账号受限 / restricted | 停止重试，查看 status/日志并按服务提示处理或联系官方支持；不要改成 `.*`、切换身份或延长重试绕过 |
| `node` 找不到 / `ERR_MODULE_NOT_FOUND` | 确认客户端进程可从 PATH 找到 Node，且缓存有完整 hooks/ 与 lib/；终端能运行不等于客户端已继承 PATH |
| `on` 后仍显示配置关闭 | 到 status 所列目录修正有效的 config.json；`on` 不覆盖配置总开关 |
| 安装失败 | 保留完整客户端版本、GitHub/本地来源、完整错误，核对根目录清单；安装故障未在真实客户端复现 |
| 红色 Model request failed 横幅 | 结合具体错误与钩子记录判断；`turn.failed` 可绕过钩子，不能仅凭横幅归因于网络/代理 |

维护数据前先备份，不在仍有 hook 等待时删除锁或状态。插件不会自动关闭客户端、删除历史预算或重启其他会话。

## 开发与验证

运行文件：`.zcode-plugin/plugin.json`、`commands/auto-continue.md`、`hooks/hooks.json`、`hooks/auto-continue.mjs`、完整 `lib/`；marketplace 安装还需 `marketplace.json`。无第三方运行依赖，无 package.json，不需要 npm install。

```bash
node --test tests/*.test.mjs
node --check hooks/auto-continue.mjs
node --check lib/child-retry.mjs
node --check lib/child-hook.mjs
node --check lib/restrictions.mjs
git diff --check
```

测试覆盖纯 reducer、5 次线性预算、接受/完成区分、实际 Node hook 输出格式、并发去重、等待取消、会话隔离、迟到事件、不同代理不合链、损坏存储 fail closed、控制失败与工具正文不落盘。测试使用临时目录和缩短的等待，不修改实际客户端。

**验证层级**：单元/子进程测试通过 ≠ 插件已被当前进程加载 ≠ 真实 provider 或后台任务故障已经恢复。真实模型故障的端到端自动重发验证未执行，不应把测试通过写成恢复保证。

## 历史补丁与原生目标模式

仓库保留旧 [Start Plan 补丁脚本](scripts/patch-retry-table.mjs) 与[图标补丁脚本](scripts/patch-icon-src.mjs)。它们是需要显式执行的独立工具，不是纯插件安装步骤。不要把历史 terminal 兼容设置当作本分支已提供对应客户端补丁或原生新回合恢复的证据。

仓库历史重试脚本覆盖 0.16.x/0.17.x Start Plan 重试表和精确 0.18.0 的限定上游错误分类；31 档等待累计 1548 秒（约 25.8 分钟），只适用于特定 admission-busy 路径，不适用于全部模型失败。新增兜底分类也拒绝明确平台限制，但不取代客户端先行分类或全局禁止原生重试。纯插件安装不需要执行任何 `apply`，on/off 也不控制独立客户端修改。本次没有对真实安装执行这些脚本。

原生 `/goal` 推进未完成目标，Stop 处理可到达的结束内容，child 协议处理可见子任务失败；它们都不是任意终态故障的外部 watchdog。目标 active 不等于自动定时重试保证。

附带 [zcode-plugin-dev 技能](skills/zcode-plugin-dev/)及旧版钩子契约参考，适合查阅插件结构与历史排错；具体版本能力应以当前运行时核验为准。

## 致谢与许可

- [dsh-auto-continue](https://github.com/HsiangNianian/dsh-auto-continue)（MIT）：错误分类与退避思路。
- [dustinmoon78/zcode-auto-continue](https://github.com/dustinmoon78/zcode-auto-continue)：截断/空回复恢复与字段实测。
- [chr431/zcode-plugin-auto-continue](https://github.com/chr431/zcode-plugin-auto-continue)：直连命令与时长制开关。
- [archify](https://github.com/tt-a1i/archify)：现有 Stop 流程图。

代码以 [MIT](LICENSE) 发布。非官方插件，与 Z.ai 无关。
