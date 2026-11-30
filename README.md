<p align="center">
  <picture>
    <img src="docs/banner.svg" alt="zcode-auto-resume" width="100%">
  </picture>
</p>

<h2 align="center">zcode-auto-resume</h2>

<p align="center">
  <em>ZCode 插件 —— 仅在 Stop 钩子实际运行时，识别临时错误文本、截断或空回复，并尝试自动继续。</em>
</p>

<p align="center">
  <a href="README.md">中文</a> · <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-65a30d" alt="license MIT"></a>
  <img src="https://img.shields.io/badge/ZCode-%E2%89%A50.16-2b6cb0" alt="ZCode >=0.16">
  <img src="https://img.shields.io/badge/hooks-Stop%20%C2%B7%20UserPromptSubmit-d97706" alt="hooks">
  <img src="https://img.shields.io/badge/commands-%2Fauto--continue-7c3aed" alt="commands">
  <img src="https://img.shields.io/badge/node-%E2%89%A518-339933?logo=nodedotjs&logoColor=fff" alt="node >=18">
  <img src="https://img.shields.io/badge/dependencies-zero-0891b2" alt="zero dependencies">
  <a href="https://github.com/cv-superding/zcode-auto-resume/releases"><img src="https://img.shields.io/github/v/release/cv-superding/zcode-auto-resume?color=eab308" alt="release"></a>
  <img src="https://img.shields.io/badge/status-unofficial%20%C2%B7%20use%20at%20your%20own%20risk-d64545" alt="status unofficial">
  <a href="https://github.com/cv-superding/zcode-auto-resume/pulls"><img src="https://img.shields.io/badge/PRs-welcome-23a582" alt="PRs welcome"></a>
</p>

---

针对「**当前系统繁忙，请切换模型、升级账户，或稍后再试。**」等错误文本，插件仅在 Stop 钩子实际运行并取得匹配内容时，经退避与守卫尝试注入继续指令。**模型请求直接进入 `turn.failed` 时不运行 Stop，插件无法接管**；可选客户端补丁的适用范围见下文，不保证恢复或完成任务。思路来自 [dsh-auto-continue](https://github.com/HsiangNianian/dsh-auto-continue)，并结合 [dustinmoon78/zcode-auto-continue](https://github.com/dustinmoon78/zcode-auto-continue) 与 [chr431/zcode-plugin-auto-continue](https://github.com/chr431/zcode-plugin-auto-continue) 的实测经验在 ZCode Hooks 契约上重新实现。

<p align="center">
  <img src="docs/demo.png" alt="示意 UI / 演示图与日志摘录，非原生客户端截图" width="100%">
</p>

`docs/demo.png` 是包含日志摘录的 UI 示意 / 演示图，**不是原生客户端截图，也不是端到端故障恢复证据**。

## 它做什么

以下行为仅适用于 **Stop 实际运行并收到可识别内容**的情况，不覆盖模型 `turn.failed`：

| 情况 | 行为 |
| --- | --- |
| 系统繁忙 / 限流 429 / 5xx / 过载文本 | ⏳ 自适应退避后**尝试继续** |
| 超时 / 网络错误 / 连接中断文本 | ⏳ 尝试继续 |
| 回复被截断（未闭合代码块、尾部省略号） | ✂️ 用「继续输出，不要重复」指令尝试续写 |
| 空响应 | 🔁 用「请给出正常回复」指令尝试重试 |
| 认证失败 / 余额不足 / 模型不存在 / 上下文超限 | 🛑 放弃（重试也没用） |
| 正常完成 / 用户主动停止 | ✅ 不干预，重试计数清零 |

**Stop 路径内的恢复机制：** 永久性错误识别· 自适应退避（10s→20s→40s…上限 60s）· 重试上限与循环守卫 · 误报双重防护（长消息只认错误横幅结尾 + 关键词覆盖率门槛 + 用户讨论检测）· 字段双兼容（ZCode 驼峰 / Claude Code 下划线）· 日志与 debug 转储。

### 恢复流程

<p align="center">
  <img src="docs/recovery-flow.png" alt="zcode-auto-resume 恢复流程图" width="100%">
</p>

Stop 钩子仅在实际运行时采集内容并分类：匹配的临时错误文本、截断或空回复经退避与守卫后尝试注入继续指令；永久性错误与达到上限的情况放行。该图说明 Stop 路径，不代表模型 `turn.failed` 的恢复流程或实测结果。图由 [archify](https://github.com/tt-a1i/archify) 生成并通过 showcase 级校验，可交互版本见 [docs/recovery-flow.html](docs/recovery-flow.html)，创作规范见 [docs/recovery-flow.workflow.json](docs/recovery-flow.workflow.json)。

## 安装

要求：本机 `node` ≥ 18 在 PATH 中。

> [!TIP]
> **最简安装（推荐小白）**：把下面这句话直接发给 ZCode，剩下的事让它自己办：
>
> ```text
> 帮我安装这个插件：https://github.com/cv-superding/zcode-auto-resume
> ```

手动安装步骤：

1. ZCode → **Settings → Plugin Management → Discover**，点 **+** 添加 marketplace，来源选 **GitHub 仓库**，填 `cv-superding/zcode-auto-resume`（或下载后选**本地目录**）。
2. 安装并启用 `zcode-auto-resume`，重启会话生效。
3. 输入 `/auto-continue status`，看到「运行中」只确认状态命令与控制路径可用，不代表已验证故障端到端恢复。

## /auto-continue 命令

经 UserPromptSubmit 钩子直连拦截，**不经过模型、零 token**：

| 命令 | 作用 |
| --- | --- |
| `/auto-continue status` | 运行状态、会话计数、自定义消息 |
| `/auto-continue on` / `off [时长]` | 开关；带时长到期自动恢复（`45s / 30m / 2h / 1d`，纯数字按分钟） |
| `/auto-continue msg <文本>` | 自定义继续指令，支持 `{count}` `{remaining}` `{message}` 占位符；`msg clear` 恢复默认 |

## 已知边界与客户端补丁

模型请求进入 `turn.failed` 时不运行插件的 Stop 钩子，插件无法在该路径注入继续指令。可选的 [`scripts/patch-retry-table.mjs`](scripts/patch-retry-table.mjs) 修改客户端内部重试逻辑，支持范围严格区分如下：

- **`0.16.x`、`0.17.x`**：仅修改 Start Plan 重试表。
- **精确版本 `0.18.0`**：除 Start Plan 重试表外，还调整 `classifyModelFailure` 与 `classifyProviderBusinessFailure` 的末尾 terminal 回退。不代表支持其他 `0.18.x` 版本。
- **未知版本或签名匹配存在歧义时拒绝写入**，不强行套用补丁。

**Start Plan 重试表**含 31 档退避（7 档爬升 + 24 档 60s），等待总计 **1548 秒（约 25.8 分钟）**，不含每次请求耗时。它只用于特定 provider 的准入繁忙（admission-busy）路径，不覆盖所有失败，也不保证排上、恢复或完成任务。

**`0.18.0` 分类器回退**保留已有永久错误、取消、手动停止处理和前序原生判定的优先级，只把狭义的上游 temporary-unavailable 文案纳入原生恢复候选；同时，仅带精确 `magpie` 品牌标识、类型为 `ProviderBusinessError`、`code` 为 `PROVIDER_BUSINESS_ERROR`，且 `providerMessage ?? message` 去除首尾空白后与 `openai_error` 完全相等（忽略大小写）的匹配错误可成为有界恢复候选。**这不证明该错误确属临时故障**；普通 `openai_error` 或其他 provider 不在这一匹配范围。分类器候选仍使用**原有原生重试预算，不使用约 26 分钟的 Start Plan 重试表**。

流式边界、取消、已提交工具（committed tools）与锚定恢复（anchored-recovery）预算均保持不变。**零输出但受边界保护的失败仍可能终止**；没有在任意失败后自动发送「继续」的外部 watchdog。

脚本支持 `apply/status/revert`；`--json` 仅使 `status` 输出 JSON，`apply/revert` 虽接受该参数，仍输出人类可读文本。可在仓库根目录运行：

```bash
node scripts/patch-retry-table.mjs status   # 检查状态；可附加 --json
node scripts/patch-retry-table.mjs apply    # 应用补丁
node scripts/patch-retry-table.mjs revert   # 还原
```

应用前先完全退出 ZCode（**包括托盘进程**）；**apply 后必须重新启动客户端**，磁盘改动不会热加载，旧的失败回合也不会复活。脚本使用版本与哈希特定的备份、manifest 和锁，并拒绝过期或不匹配的还原。锁只协调本补丁工具，**不协调官方更新器，客户端升级期间不要 apply**。

本地插件的 SVG/PNG 图标默认被设置界面拒显（守卫只认 `https://`），[`scripts/patch-icon-src.mjs`](scripts/patch-icon-src.mjs) 等长原位放行 `data:image/` 图标：

```bash
node scripts/patch-icon-src.mjs apply       # 需先完全退出 ZCode
```

两个补丁都会被 ZCode 升级覆盖。升级后先检查版本与 `status`；重试补丁仅在受支持版本上重新 `apply`，不支持的版本需等待适配；`revert` 用于还原。脚本自动探测常见安装位置，找不到时用环境变量 `ZCODE_CJS_PATH` / `ZCODE_ASAR_PATH` 指定，或新建 `scripts/.local-paths.json`（已 gitignore）写入本机路径。

**当前验证范围**：单元 / CLI 测试与真实客户端 bundle 的语法 dry-run；**真实模型故障的端到端重试验证尚未执行**，测试通过不等于真实故障已恢复。可在仓库根目录运行无依赖本地测试：

```bash
node --test tests/*.test.mjs
```

### 附赠：ZCode 插件开发技能

本插件的开发全过程沉淀成了一个可复用技能 [skills/zcode-plugin-dev](skills/zcode-plugin-dev/)：六阶段工作流、钩子契约实测版（七事件 / 双字段名 / 3 次续跑上限 / turn.failed 盲区）、三种安装注册方式、踩坑排错表与脚手架脚本。复制到 `~/.zcode/skills/` 后，对 ZCode 说「帮我写个插件」即可触发。

### 配合原生目标模式 `/goal`

ZCode 内置目标循环：`/goal <目标>` 设定后，**仅在会话生命周期继续推进时**检查目标是否完成，并在未完成时请求继续（`/goal pause|resume|clear` 管理，你主动停止会话时目标自动挂起）。`/goal` 处理「目标没做完」，本插件只处理可到达 Stop 的匹配内容，两者都不是任意失败后的外部 watchdog。目标保持 active 不等于会自动定时重试；失败回合仍可能需要手动发一句「继续」，或视目标状态使用 `/goal resume`。

## 配置与排错

> [!IMPORTANT]
> **看到红色「Model request failed.」横幅 ≠ 插件失效，也不代表补丁必能恢复。** 模型 `turn.failed` 不运行 Stop，插件无从介入。横幅本身不足以定位原因，应结合具体错误、客户端版本与所走路径判断，不默认归因于本机网络 / 代理。补丁只覆盖上述限定路径；原生预算耗尽或边界保护后仍可能失败，届时可能需要手动发一句「继续」。
>
> **区分运行状态与恢复验证**：输入框旁的锚点图标显示绿色钩子时长，只说明钩子执行；`/auto-continue status` 显示「运行中」，只说明控制路径可用。两者都不证明客户端补丁已加载或真实模型故障已端到端恢复。

数据目录（`$ZCODE_PLUGIN_DATA`）下的 `config.json` 可覆盖全部默认项（退避、上限、恢复文本、正则模式表、`debug` 原始输入转储等），详见注释完整的 [hooks/auto-continue.mjs](hooks/auto-continue.mjs)。运行日志在同目录 `auto-continue.log`。

| 症状 | 处理 |
| --- | --- |
| 钩子没触发 | 插件详情页确认两条钩子 runnable；查 Zcode 日志钩子执行记录 |
| 想看钩子收到了什么 | `config.json` 设 `"debug": true`，看数据目录 `last-input.json` |
| 误自动继续 / 漏继续 | 调整 `permanentPatterns` / `transientPatterns` / `minErrorCoverage` |

## 致谢与许可

- [dsh-auto-continue](https://github.com/HsiangNianian/dsh-auto-continue)（MIT）— 错误分类与退避思路
- [dustinmoon78/zcode-auto-continue](https://github.com/dustinmoon78/zcode-auto-continue) — 截断/空响应恢复、stdin 字段实测
- [chr431/zcode-plugin-auto-continue](https://github.com/chr431/zcode-plugin-auto-continue) — 直连命令与时长制开关

本仓库代码以 [MIT](LICENSE) 发布。非官方插件，与 Z.ai 无关，使用风险自担。

<p align="center">
  <sub>在支持的路径内有界重试，失败时仍可手动继续。</sub>
</p>
