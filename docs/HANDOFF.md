# 交接说明：ZCode 不再因上游抖动自动暂停（always-retry / 0.18.4）

> 交接目标：换一轮模型或换一个 agent 接手时，无需重新翻阅 3000+ 行代码，就能继续把这个仓库做完、装到本机、并解释清楚为什么这么改。

## 1. 用户原始诉求（不要丢）

> “就是 Zcode 遇到问题老是自动暂停，不会重试（自带的重试不好用），碰到一些类似图片中的问题（上游抖动，或者不稳定等情况），就直接暂停不跑了！恶心坏了！！！我想要的是**不管什么情况都得自己重试 10 次**，而不是立马停下来！！！帮我把当前文件夹下面的项目做好吧！（貌似只做了一半，你可以上网搜参考别的项目完善我的项目）我最终是要 **zcode 的插件形式**（或者你有更好的方法实现）！图 2 是子 agent 遇到模型波动也不会继续重试。”

两张截图对应的真实报错：

1. 主任务：`星驰 Xingchi: loop detected: request looped back from upstream ext-channel-local.ext-channel...`，回合直接结束，只剩「继续」按钮。
2. 子代理 trace：`Upstream request failed, please try again later`，父代理没有重试。

关键结论：**根因不在“次数不够”，而在“分类器判成不可重试”**。ZCode 原生 `retry.maxAttempts` 默认就是 **11**（首次 + 10 次重试），退避 2/4/8/16/32/60…；但 `loop detected` 这类带 4xx 语义的业务错误被标成 `retryable: false`，第 1 次失败就抛错停机。所以只调次数、调等待时间都没用。

## 2. 已完成（本轮）

### 2.1 请求层补丁（核心，真正解决“立刻暂停”）

- `lib/model-retry-policy.mjs`：纯函数策略。`alwaysRetryFailure()` 对失败对象判定“是否值得再试”；`shouldForceRetry()` 额外看 `emittedRetryBoundaryEvent` 与 `attempt < maxAttempts`；`linearRetryDelayMs()` 给 5n 秒、上限 60 秒。
- `scripts/patch-always-retry.mjs`：把 `zcode.cjs` 里的重试判定函数改名为 `__zcodeAutoResumeNativeRetryDecision`，外面套一层
  `function <原函数名>(e){return __zcodeAutoResumeNativeRetryDecision(e)||__zcodeAutoResumeForcedRetry(e)}`；
  同时把退避函数替换成线性 5…50 秒（仍尊重 provider 返回的 `retry-after`）。
- 不改 provider / model / 账号，不重放工具调用，不动流边界、工具执行和权限逻辑。
- 明确不重试：用户取消、上下文超限、鉴权失败、余额/配额/计费、模型不存在。
- 安全措施：仅 0.18.4；锚点必须唯一；`vm.Script` 整包编译通过才落盘；`<file>.bak` + manifest 哈希；`status | apply | revert`。
- 本机已执行 `apply`，当前状态：

```text
ZCode 0.18.4: F:\AdobeAll\ZCode\resources\glm\zcode.cjs
always-retry: patched（上游抖动强制重试，线性 5/10/15/…/50 秒，最多 10 次）
```

> 补丁要**完全退出 ZCode（含托盘）再打开**才生效；桌面端 4.2.0 的 `app.asar` 未改动，模型请求发生在 `glm/zcode.cjs` 这一侧。

### 2.2 插件侧统一到 10 次

- `hooks/auto-continue.mjs`：`childRetryMaxAttempts`、`terminalRetryMaxAttempts`、`maxRetries`、`loopGuardRepeats` 全部 5/8 → **10**；`permanentPatterns` 里的 `\b40[123]\b` 收窄为 `\b40[13]\b`（400 常见于网关 loop detected，按临时故障处理）；`transientPatterns` / `STRICT_PATTERNS` 增加 `loop detected`、`looped back`、`request loop`、`ext-channel`、`upstream request failed`、`proxy error` 等。
- `lib/child-retry.mjs`：`DEFAULT_MAX_ATTEMPTS = 10`。
- `lib/child-hook.mjs`：状态校验里 `tickets.length <= 5`、`integer(ticket.attempt, 5)`、`integer(retry.attempts, 5)` 全部放宽到 **10**（此前 attempts 超过 5 会被判为损坏状态 → 钩子直接返回空，这就是“第 6 次静默消失”的原因）。
- `lib/terminal-retry.mjs`：默认 `terminalRetryMaxAttempts` 5 → **10**。
- `hooks/hooks.json`：`PostToolUse` / `PostToolUseFailure` 超时 330s → **660s**，容纳基础步长 60s 时第 10 次 600s 等待。

### 2.3 定时自动化（截图 1 属于 automation）

- `lib/cron-terminal-retry.mjs`：run 终态失败后，同一 task 新建 `runId` 续跑，`attempt >= 10` 才停；退避 5s×n。
- 修复 `proveCronRunToolFree()`：此前“只有 error 记录、没有任何 response 记录”也会返回 true（相当于在无法证明未执行工具时重试，有重复副作用风险）；现在要求至少一条完整 `toolCallsComplete === true` 的响应，且唯一的 error 记录必须在末尾。
- `scripts/patch-cron-terminal-retry.mjs`：修复 `retryContextSource()` 里 `\\\"` 双重转义（导致注入代码出现 `\"`，`functionBodyEnd` 报“分类器函数体未闭合”）；`inspectCronHost` 现在按 `original / patched` 两种状态分别校验锚点，补丁可幂等重复应用。

### 2.4 测试

单元 / 集成：

```text
node --test tests/*.test.mjs   →  299 tests, 299 pass, 0 fail
node --test tests/e2e/patched-artifact.test.mjs → 5 pass
```

端到端（2026-12-11 实测：真实 `zcode.cjs` + 本地假上游，隔离 `ZCODE_DATA_BASE_DIR`，不碰真实会话）：

| 场景 | 结果 |
| --- | --- |
| `loop`：400 `loop detected: request looped back from upstream ext-channel…` | **11 次请求**（首次 + 10 次重试），间隔 5.07 / 10.03 / 15.05 / 20.04 / 25.06 / 30.07 / 35.06 / 40.03 / 45.04 / 50.04 秒，累计 275.5s 后才报错 |
| `flaky`：第 1 次 400，第 2 次正常返回 | 间隔 5.08s 后重试，回合 `exit 0` 正常完成 |
| `auth`：401 invalid api key | 只请求 1 次即停 |
| `context`：400 context length exceeded | 只请求 1 次即停 |
| `empty`：200 但零内容（finishReason=other） | 补丁前 2 次请求即失败；补丁后 22 次请求、331 秒才最终报错 |

复现命令见 §5；`tests/e2e/patched-artifact.test.mjs` 还会直接从已打补丁的 `zcode.cjs` 切出判定/退避函数在 `vm` 里回归（防止“补丁在、行为变”）。

### 2.5 空响应续跑（2026-12-11 新增，第二个口子）

线上真实故障：子代理第 4 轮，`provider=magpie model=group/xingchi-gpt6 reason=empty_model_response`，界面只显示「模型未返回任何内容」。

日志证据（`C:\Users\29436\.zcode\cli\log\zcode-2026-12-11.jsonl`）：

```text
10:20:53 model.sdk.stream.suspicious_empty → model.request.failed → model.retry.scheduled（5s，请求层补丁生效）
10:20:58 第二次尝试
10:21:04 model.request.completed → model.runtime.stream.suspicious_empty → turn.failed
```

即：第一次空响应被请求层重试了；第二次空响应是在流“成功完成”之后才校验出来的，检查点在重试循环之外，所以没有第二次机会。

修法：`lib/empty-response-retry.mjs` + `scripts/patch-empty-response-retry.mjs`（marker `empty-response-retry:0.18.4:v2`）。

- 把 `empty_model_response` 接入客户端自带的 `streamRecoveryRetryCount` 续跑通道（`$pi`），空响应不再受 `turnNumber > 0` 限制（首轮也能续跑）。
- 把延迟表 `jpi` 从 5 档扩到 10 档：5/10/15/20/25/30/35/40/45/50 秒。
- 每次续跑会丢弃上一轮的 assistant 占位消息，不会把空回合写进上下文。
- 实测：假上游一直返回空流时，22 次请求 / 331 秒后失败（10 次回合级续跑，每轮内部还有一次请求层重试），不是死循环。

### 2.6 补丁脚本的换行健壮性

`git checkout` 把工作区在 CRLF/LF 之间切换后，`Function.prototype.toString()` 会带上 `\r\n`，导致 helper 比对误报“补丁内容与标记不一致”。两个补丁脚本现在都在比对前统一 `\r\n → \n`。

新增 `tests/always-retry-patch.test.mjs`（7 个用例）：补丁幂等、loop detected/upstream failed/协议异常强制重试、取消/上下文/鉴权/配额/模型不存在不重试、attempt 上限、线性退避与 retry-after、版本与残缺 marker 拒绝。

## 3. 当前状态 / 未做

| 项 | 状态 |
| --- | --- |
| 请求层 always-retry | 已 apply；已用真实 CLI + 假上游端到端验证 10 次重试 |
| 空响应 empty-response | 已 apply（v2）；假上游实测 22 次请求 / 331 秒才最终失败 |
| 插件缓存 | 已升到 `0.2.0`（`plugins install zcode-auto-resume@zcode-auto-resume-local`），hooks=5、skills=1、commands=1 |
| cron 补丁（app.asar） | 代码与测试已通过，**未对本机 app.asar 执行 apply**；风险高于收益，留作可选 |
| 真实上游故障 | 假上游已证明路径成立；真实 `empty_model_response` 已自然复现一次，重启后观察是否还会立刻失败 |
| GitHub push | `main` + `v0.2.0` 已推送；空响应补丁见后续提交 |

## 4. 决策记录（血泪教训，别回退）

1. **不要靠“调大重试次数”解决停机**：原生本来就是 11 次尝试，问题在 `retryable: false`。必须改判定，不是改预算。
2. **不要把退避改成指数**：用户两次明确要求线性 5/10/15/…；指数在 10 次时累计 6 分钟且前几次太慢。
3. **不要重放已产生输出的流**：`emittedRetryBoundaryEvent` 为真时不再强制重试，否则 UI 会出现重复正文/重复工具调用。
4. **不要放宽 `attempt >= maxAttempts`**：外层 `for` 循环到 11 就退出，强行返回 true 会让循环“异常结束”，`claim`/`retryBudgetAttempt` 记账全部错位。
5. **插件目录安装会整目录复制**：`plugins install/update` 会把 `.git`、`tests`、zip 一起抄进 cache；安装后要清掉，否则每次更新都复制几百 MB。
6. **`plugins update` 用相对路径 `.` 时会按 cwd 解析**：在 `resources/glm` 里执行会把 `zcode.cjs` 抄进插件缓存（已踩过一次，已清理）。必须在仓库根目录执行，或直接用 `plugins install <name>@<marketplace>`。
7. **子代理失败不是 Stop 钩子能兜住的**：Stop 只在回合结束时触发；子代理失败是工具结果，必须靠请求层补丁或 PostToolUseFailure 提示协议。截图 2 就是后者没生效（旧缓存版本）。

## 5. 本机操作速查

```powershell
cd F:\Code\Github-Self\Zcode-project\zcode-auto-continue
$env:ELECTRON_RUN_AS_NODE="1"

node scripts/patch-always-retry.mjs status     # original | patched
node scripts/patch-always-retry.mjs apply      # 备份 + 打补丁（本机已执行）
node scripts/patch-always-retry.mjs revert     # 精确还原

node scripts/patch-empty-response-retry.mjs status   # 空响应续跑（本机已执行）
node scripts/patch-empty-response-retry.mjs apply
node scripts/patch-empty-response-retry.mjs revert

node --test tests/*.test.mjs                   # 299 通过
node --test tests/e2e/patched-artifact.test.mjs # 对已打补丁的客户端做逻辑回归

# 端到端（会启动本地假上游和一个隔离的 CLI 进程；约 4.6 分钟 / 默认 10 次重试）
node tests/e2e/run-e2e.mjs                    # loop detected：期望 11 次请求、线性退避
node tests/e2e/run-e2e.mjs --retries 1        # 冒烟：期望 2 次请求
node tests/e2e/run-e2e.mjs --mode flaky       # 第 1 次失败、第 2 次成功，期望 exit 0
node tests/e2e/run-e2e.mjs --mode auth        # 鉴权失败：期望只请求 1 次
node tests/e2e/run-e2e.mjs --mode empty       # 空响应：期望 >= 11 次请求后才失败（约 5.5 分钟）
node tests/e2e/run-e2e.mjs --mode context     # 上下文超限：期望只请求 1 次

# 插件更新（必须在仓库根目录执行）
node "F:\AdobeAll\ZCode\resources\glm\zcode.cjs" plugins install "zcode-auto-resume@zcode-auto-resume-local"
```

客户端升级后：`zcode.cjs` 被覆盖 → `status` 回到 `original` → 重新 `apply`；插件缓存的版本目录也会变，重装一次插件即可。

## 6. 提交与发布

- 分支：`fix/upstream-retry-018`
- 远端：`https://github.com/cv-superding/zcode-auto-resume.git`
- 本轮提交内容：always-retry 补丁 + 策略模块 + 测试；插件预算统一 10；cron 校验与转义修复；README 中英文同步；本文件。
- 未纳入提交：`pelican-bike.html`（与本项目无关）、`.zcode/`（本地运行态，已加入 `.gitignore`）。

## 7. 后续可做（按优先级）

1. 重启 ZCode 让补丁进入内存；之后再遇到 `loop detected` 时，日志里应出现连续 retry 记录而不是立刻 `turn.failed`（假上游已证明代码路径，真实上游只差一次自然复现）。
2. 给请求层补丁加一个开关（`ZCODE_ALWAYS_RETRY_DISABLED=1`），避免少数确定性 4xx 也要等 4.6 分钟。
3. 若确认桌面端 `app.asar` 里也存在独立的请求重试循环，再补一个 ASAR 版 always-retry（当前证据显示模型请求只在 `glm/zcode.cjs`）。
4. 把 cron 补丁做成插件可调用的安装命令（现在是独立脚本），降低用户心智负担。
