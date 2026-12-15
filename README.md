<p align="center">
  <picture><img src="docs/banner.svg" alt="zcode-auto-resume" width="100%"></picture>
</p>

<h2 align="center">zcode-auto-resume</h2>

<p align="center"><em>上游抖动不再直接停机：客户端请求级重试（最多 10 次）+ Stop / 子智能体双兜底，可精确回退。</em></p>

<p align="center"><a href="README.md">中文</a> · <a href="README.en.md">English</a></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-65a30d" alt="MIT"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A518-339933?logo=nodedotjs&logoColor=fff" alt="Node >=18">
  <img src="https://img.shields.io/badge/dependencies-zero-0891b2" alt="零第三方运行依赖">
  <img src="https://img.shields.io/badge/hooks-5%20events-d97706" alt="5 个钩子事件">
  <a href="https://github.com/cv-superding/zcode-auto-resume/pulls"><img src="https://img.shields.io/badge/PRs-welcome-23a582" alt="欢迎 PR"></a>
</p>

针对「系统繁忙」「限流」「请求超时」等中断，本插件在 **ZCode 实际执行支持的钩子**时尝试恢复工作，并为子智能体可见失败增加独立重试预算。

**先看三层区别：**

- **请求层（最关键）**：`scripts/patch-always-retry.mjs` 在客户端模型请求重试点加一条「强制再试」分支。上游抖动（`loop detected`、`request looped back`、`Upstream request failed`、未知 4xx 业务码、协议异常等）即使被判成不可重试，也会继续重试 **最多 10 次**，等待 **5 / 10 / 15 / … / 50 秒**，始终沿用同一 provider、模型和账号。主代理和子代理走同一条请求路径，因此两层都受益。补丁前后镜像备份，`revert` 可逐字节还原。
- **回合层（流已经吐过内容）**：`scripts/patch-empty-response-retry.mjs` 负责流建起来之后才失败的情况（空响应、流中途断掉、`Upstream request failed`）。这类不能重发请求，只能丢弃这一轮的半截消息、等 5–50 秒、把整轮重跑，同样最多 10 次。
- **Stop 路径**：识别回合结束时收到的临时错误文本、截断或空回复，退避后请求一次继续（默认上限 10 次）。
- **子任务路径**：识别 Agent / Task / SendMessage 暴露给工具钩子的失败，默认实际等待 **5 / 10 / 15 / … / 50 秒，最多 10 次重试，不含初次调用**，随后注入上下文，请父模型继续同一子任务。**插件完成等待、发出提示，不等于已执行原生重发。**

请求层补丁需要显式执行 `apply`，插件安装本身只注册钩子；只装插件、不打补丁时，行为退化为下面的钩子兜底。

## 目录

- [功能与边界](#功能与边界)
- [安装与更新](#安装与更新)
- [控制命令](#控制命令)
- [子智能体重试机制](#子智能体重试机制)
- [配置](#配置)
- [状态、隐私与并发](#状态隐私与并发)
- [排错](#排错)
- [开发与验证](#开发与验证)
- [请求层补丁与历史脚本](#请求层补丁与历史脚本)

## 功能与边界

### Stop：回合结束内容恢复

仅适用于 **Stop 实际运行并收到可识别内容**的情况：

| 情况 | 行为 |
| --- | --- |
| 系统繁忙、429、5xx、过载文本 | 自适应退避后请求继续 |
| 超时、网络错误、连接中断文本 | 匹配临时错误后请求继续 |
| 回复截断，例如未闭合代码块、悬空结尾 | 注入「接着输出，不要重复」指令 |
| 空回复 | 注入恢复正常回复的指令 |
| 认证、余额、模型不存在、上下文超限等匹配的永久错误 | 不继续 |
| 正常内容 | 不干预；已有连续计数可清零 |

默认 Stop 退避为 10 → 20 → 40 → 60 秒，上限 60 秒；插件计数上限默认 8，另有重复错误守卫、长文本覆盖率和讨论误报防护。**客户端自身还有连续 Stop block 上限；插件配置的次数不是客户端一定会执行的回合数。**

<p align="center"><img src="docs/demo.png" alt="带日志摘录的 UI 示意，非原生客户端截图" width="100%"></p>

`docs/demo.png` 是演示示意，不是原生客户端截图，也不是端到端故障恢复证据。

<p align="center"><img src="docs/recovery-flow.png" alt="Stop 恢复流程示意" width="100%"></p>

现有[交互流程图](docs/recovery-flow.html)及其[创作规格](docs/recovery-flow.workflow.json)描述 **Stop 路径**，不代表新子任务路径或 `turn.failed` 恢复实测。

### 子任务：可见失败的重试提示

| 事件或结果 | 插件处理 |
| --- | --- |
| Agent / Task / SendMessage 可见失败，有稳定调用 ID | 独立计数，实际等待，再提示父模型重试 |
| 未知 provider、配额或认证类工具失败 | 不套用 Stop 永久错误分类；仍受子任务预算及明确取消守卫约束 |
| `accepted` / `queued` / `running` / `started`；Agent / Task 的 `async_launched`；SendMessage 的 `status: "success"` | 启动或投递已接受，不当作子任务完成，不重置预算 |
| 明确 `completed` / `succeeded` | 结束失败链，撤销未发提示、清零预算 |
| 只有 `success: true` 或工具调用成功 | 不凭此认定子任务成功 |
| 人工取消、明确权限拒绝、明确忙碌信号 | 否决该链，不发重试提示 |
| 重复事件、缺少稳定 ID、身份不明确 | 去重或保守不处理 |
| 父模型收到后台 FAILED，但没有工具钩子事件 | 0.18.3 的通知可唤醒或引导父模型，但跳过 `UserPromptSubmit`；恢复原代理的 `SendMessage` 仍由父模型发起，插件不自动为通知计时或记账 |
| 原生终态失败完全绕过钩子 | 插件没有直接接管接口 |

## 安装与更新

要求本机 `node` ≥ 18 可从 PATH 调用。子任务钩子输出曾针对 ZCode **0.18.3** 核对；旧版 Stop 契约参考基于 0.16.x，其他版本应先检查插件详情页和实际钩子记录，不能据此承诺所有版本兼容。

### 在 ZCode 插件管理中安装

1. 打开 **Settings → Plugin Management → Discover**。
2. 添加 GitHub marketplace，仓库填写 **`cv-superding/zcode-auto-resume`**。
3. 安装并启用 `zcode-auto-resume`；也可以下载仓库后选择本地目录安装。
4. 按客户端提示重新加载插件或新建/恢复会话，确保新注册被读取；插件不会自行退出或重启 ZCode。
5. 运行 `/auto-continue status` 和 `/auto-continue child-status`，核对开关、策略和状态。

也可以直接给 ZCode 发送：

```text
帮我安装这个插件：https://github.com/cv-superding/zcode-auto-resume
装完再执行 node scripts/patch-always-retry.mjs apply，让上游抖动在请求层就重试 10 次。
```

### 请求层补丁（推荐，可回退）

```bash
node scripts/patch-always-retry.mjs status   # 只读检查
node scripts/patch-always-retry.mjs apply    # 备份 + 打补丁 + 语法校验
node scripts/patch-always-retry.mjs revert   # 用备份精确还原
```

- 只支持已核对的 ZCode **0.18.4** `resources/glm/zcode.cjs`；版本不符或锚点不唯一会拒绝修改。
- 路径取自 `scripts/.local-paths.json` 的 `zcodeCjs`，可用 `ZCODE_CJS_PATH` 覆盖。
- 打补丁前用 `vm.Script` 整包编译校验，失败不落盘；备份与 manifest 记录了原始/补丁哈希。
- **完全退出 ZCode（含托盘）后重新打开才生效**；正在运行的会话不受影响，补丁不会重放已执行的工具。
- 明确不重试：用户取消/中止、上下文超限、鉴权失败、余额/配额/计费、模型不存在。这些重试也不会成功。
- 锚点只看**代码形状**，不看压缩后的符号名：客户端同版本重新打包会整体重命名（0.18.4 的 12/8 与 12/14 构建就是两套名字），按名字找必然失效。
- 打完后还会校验包装函数体形状唯一，避免脚本更新了、bundle 里还是旧补丁的假 `patched`。

更新时先刷新 marketplace 并按客户端支持的方式更新或重新安装。**源码更新、插件缓存更新、运行进程重新加载、真实失败恢复是不同层级的验证。** `status` 显示运行中或出现绿色钩子耗时，只证明控制/钩子路径执行，不证明模型已经重发。

客户端会**原地替换** `zcode.cjs`（版本号可能仍是 0.18.4），补丁随之静默消失。插件装了 `hooks/heal-patch.mjs`：SessionStart 时探测，补丁在就静默，被冲掉就用同一套脚本自动重打并提示「完全退出 ZCode 再打开」；结构认不出来只提示、不改文件。`ZCODE_AUTO_RESUME_NO_PATCH_HEAL=1` 可关闭自愈。

本地复制必须保留 `.zcode-plugin/`、`commands/`、`hooks/` 和 `lib/child-retry.mjs`、`lib/child-hook.mjs` 的相对位置。仅复制一个 hook 文件会因缺少模块而失效。不要覆盖插件数据目录中的配置与状态。

## 控制命令

`UserPromptSubmit` 直连拦截以下命令；直连成功时不调用模型。普通输入的策略注入仍可能增加后续模型上下文，不应把整个插件描述为零 token。

| 命令 | 作用 |
| --- | --- |
| `/auto-continue status` | 子任务策略及记录、独立 Stop 计数、自定义消息、历史 terminal 兼容信息 |
| `/auto-continue on` / `resume` | 开启全局运行开关并解除暂停；不会复活旧等待 |
| `/auto-continue off` | 关闭全局开关，撤销 child 等待 |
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

### 十次重试，不包含初次调用

| 第几次重试 | 默认等待 | 累计等待（不含请求耗时） |
| --- | --- | --- |
| 1 | 5 秒 | 5 秒 |
| 2 | 10 秒 | 15 秒 |
| 3 | 15 秒 | 30 秒 |
| 4 | 20 秒 | 50 秒 |
| 5 | 25 秒 | 75 秒 |
| 6 | 30 秒 | 105 秒 |
| 7 | 35 秒 | 140 秒 |
| 8 | 40 秒 | 180 秒 |
| 9 | 45 秒 | 225 秒 |
| 10 | 50 秒 | 275 秒 |

成功会提前结束，不会强制重试满十次；耗尽后停止提示。计数表示插件为重试排程所消耗的预算，不证明父模型已执行对应次数的工具调用。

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

实际等待不持有文件锁，按短周期重新核对配置、控制和票据，发提示前再次检查取消与链龄。工具钩子时限配置为 660 秒，以容纳允许的最大基础步长下第十次 600 秒等待。插件未收到的停止/关闭信号不在可观测范围内。

后台 FAILED 只有在父模型实际收到并能关联同一链时才可按协议处理；这部分由模型执行，不具备可见工具事件同等的插件确定性计时与持久化保证。

## 配置

ZCode 为插件进程设置 `$ZCODE_PLUGIN_DATA`。直接 CLI 未设置该变量时使用 `~/.zcode/auto-resume`。配置文件为该目录下的 `config.json`，不存在时使用默认值。

示例（标准 JSON，不带注释）：

```json
{
  "enabled": true,
  "childRetryEnabled": true,
  "childRetryDelaySec": 5,
  "childRetryMaxAttempts": 10,
  "childRetryMaxAgeSec": 0,
  "maxRetries": 10,
  "cooldownBaseSec": 10,
  "cooldownFactor": 2,
  "cooldownMaxSec": 60,
  "loopGuardRepeats": 10,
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
| `childRetryMaxAttempts` | `10` | 最多 0–10 次重试；0 不重试，不含初次调用 |
| `childRetryMaxAgeSec` | `0` | 0 不按链龄过期；正值限制整条失败链，可能提前耗尽 |
| `maxRetries` | `10` | Stop 插件计数上限，不覆盖客户端原生上限 |
| `cooldownBaseSec` / `cooldownFactor` / `cooldownMaxSec` | `10 / 2 / 60` | Stop 自适应退避，和 child 线性退避无关 |
| `loopGuardRepeats` | 未设置时等于 `maxRetries`（默认 `10`） | Stop 相同错误重复守卫；显式设置较小值可提前停止相同错误 |
| `truncationGuard` / `emptyResponseRetry` | `true` | Stop 截断、空回复恢复 |
| `debug` | `false` | 非工具事件原始输入转储；可能含私有内容，默认关闭 |

Stop 还支持恢复模板、错误正则及误报阈值，详见 [hook 默认配置注释](hooks/auto-continue.mjs)。child 不套用 Stop 永久错误正则。child 路径遇到读取失败、JSON 损坏或非对象根节点时 **fail closed**；不要把这一行为扩展理解为所有旧 Stop 解析逻辑也采用相同策略。

## 状态、隐私与并发

- `state.json`：全局开关、暂停、自定义消息、Stop 会话计数和共享取消信号。
- `stop-pending/`：每会话一个短期 Stop lease，以 PID 和随机令牌去重并验证等待后续跑；人工新输入、off/pause/reset 会撤销 lease，死亡进程的过期 lease 可清理。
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
| 红色 Model request failed 横幅 | 结合具体错误与钩子记录判断；`turn.failed` 可绕过钩子，不能仅凭横幅归因于网络/代理 |

维护数据前先备份，不在仍有 hook 等待时删除锁或状态。插件不会自动关闭客户端、删除历史预算或重启其他会话。

## 开发与验证

运行文件：`.zcode-plugin/plugin.json`、`commands/auto-continue.md`、`hooks/hooks.json`、`hooks/auto-continue.mjs`、`lib/child-retry.mjs`、`lib/child-hook.mjs`。无第三方运行依赖。

```bash
node --test tests/*.test.mjs
node --test tests/e2e/patched-artifact.test.mjs
node tests/e2e/run-e2e.mjs --retries 2   # 假上游：期望 3 次请求、5s/10s 退避
node --check hooks/auto-continue.mjs
node --check lib/child-retry.mjs
node --check lib/child-hook.mjs
git diff --check
```

测试覆盖纯 reducer、10 次线性预算、接受/完成区分、实际 Node hook 输出格式、并发去重、等待取消、会话隔离、迟到事件、不同代理不合链、损坏存储 fail closed、控制失败与工具正文不落盘。测试使用临时目录和缩短的等待，不修改实际客户端。

**验证层级**：`tests/*.test.mjs` 是单元/子进程层；`tests/e2e/` 用本地假上游 + 隔离数据目录真跑 `zcode` CLI，能证明“请求被重发了几次、间隔多少、上游恢复后能否跑完”。2026-12-11 实测：`loop detected` 触发 11 次请求（首次 + 10 次重试，5→50 秒线性），`flaky` 模式重试后回合正常完成，401 与上下文超限只请求 1 次；空响应模式在补丁前 2 次即失败，补丁后续跑 22 次请求、331 秒才最终报错。真实 provider 的自然抖动仍建议看日志复核。

## 请求层补丁与历史脚本

本次版本的核心是请求层补丁 [patch-always-retry.mjs](scripts/patch-always-retry.mjs)：它把原生重试判定包一层「强制再试」，并把退避改成线性 5/10/15/…/50 秒，尝试上限沿用原生 `maxAttempts`（默认 11 = 首次 + 10 次重试）。插件缓存装好后再执行 `apply`，重启客户端生效；`revert` 用哈希校验过的备份精确还原。

第二处是 [patch-empty-response-retry.mjs](scripts/patch-empty-response-retry.mjs)：处理所有「请求已经发出去、流也建起来了之后才失败」的情况，把它们接进客户端自带的 `streamRecoveryRetryCount` 通道——丢弃这一轮的 assistant 消息、等 5/10/…/50 秒、整轮重跑，最多 10 次。

- 空响应：上游「正常结束但零内容」（`finishReason=other`、文本/工具/token 全为 0），这条校验在流结束后才跑，落在请求重试循环之外。
- 流中途中断：已经吐了一部分正文或思考，然后 `Upstream request failed` / socket 断掉。这种**不能**重发请求（会把半截内容重复一遍，原生也正因此把它标成不可重试），只能重开整轮。
- 判定见 `lib/stream-recovery-policy.mjs`：沿 cause 链排除取消、鉴权、余额/配额、上下文超限、模型不存在，其余一律重开；次数由延迟表长度封顶。

`status` / `apply` / `revert` 都会先做版本与锚点校验：只对 **0.18.4**、且锚点唯一的 bundle 动手；任何不一致（版本变了、已被别的补丁改过、marker 残缺）都直接拒绝，不写盘。helper 比对按统一换行处理，仓库在 CRLF/LF 之间切换不会误判。锚点是结构正则而不是符号名，`s2a`/`Mle` 这类重建后的新名字同样能命中。

[hooks/heal-patch.mjs](hooks/heal-patch.mjs) 负责把上面两处补丁在会话开始时自动补回来：读取当前 bundle → 探测 → 缺失就 `apply` → 输出一句「已自动重打，重启生效」。它复用脚本导出的 `probeBundle` / `applyPatch` / `withLock`，失败静默退出，不会阻塞会话。

仓库另外保留若干独立补丁脚本，都需要显式执行，不属于插件安装步骤：

| 脚本 | 作用 | 适用 |
| --- | --- | --- |
| `patch-always-retry.mjs` | 模型请求失败强制重试，线性 5–50 秒，最多 10 次 | 0.18.4 |
| `patch-empty-response-retry.mjs` | 上游返回 200 但零内容时续跑，最多 10 次，线性 5–50 秒 | 0.18.4 |
| `patch-cron-terminal-retry.mjs` | 定时自动化 run 终态失败时，在同一 task 下新建 run 续跑，最多 10 次；仅在证明确实没执行过工具时重试 | 4.2.0 desktop + 0.18.4 |
| `patch-retry-table.mjs` | Start Plan 重试表扩到 31 档等待（累计约 25.8 分钟） | 0.16.x / 0.17.x |
| `patch-pending-admission-retry.mjs` / `patch-start-plan-admission-retry.mjs` | admission 拥塞重试 | 0.18.x |

每个脚本都自带 `status | apply | revert`，并保留 `<file>.<patch>.json` manifest 与 `<file>.<patch>-<version>-<hash>.bak` 备份。客户端升级会覆盖这些文件，升级后重新 `status` 并按需 `apply`。

原生 `/goal` 推进未完成目标，Stop 处理可到达的结束内容，child 协议处理可见子任务失败；它们都不是任意终态故障的外部 watchdog。目标 active 不等于自动定时重试保证。

附带 [zcode-plugin-dev 技能](skills/zcode-plugin-dev/)及旧版钩子契约参考，适合查阅插件结构与历史排错；具体版本能力应以当前运行时核验为准。

## 致谢与许可

- [dsh-auto-continue](https://github.com/HsiangNianian/dsh-auto-continue)（MIT）：错误分类与退避思路。
- [dustinmoon78/zcode-auto-continue](https://github.com/dustinmoon78/zcode-auto-continue)：截断/空回复恢复与字段实测。
- [chr431/zcode-plugin-auto-continue](https://github.com/chr431/zcode-plugin-auto-continue)：直连命令与时长制开关。
- [archify](https://github.com/tt-a1i/archify)：现有 Stop 流程图。

代码以 [MIT](LICENSE) 发布。非官方插件，与 Z.ai 无关。
