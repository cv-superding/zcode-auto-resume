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

### 2.7 客户端原地更新会冲掉补丁（2026-12-14/15，第二次“还是直接报错”的真因）

现象：用户报 `loop detected ... (HTTP 400, request_loop_detected)`、`reason=unknown retryable=false` 依旧立刻停机，补丁“好像没生效”。

真因：12/14 客户端原地更新，**版本号仍是 0.18.4，但 `zcode.cjs` 被整体替换**（16198741 字节，12/14 15:13），压缩后的所有符号名重命名：

| 角色 | 12/8 构建 | 12/14 构建 |
| --- | --- | --- |
| 重试判定 | `OOa` | `s2a` |
| 退避 | `_le` | `Mle` |
| retry-after 校验 | `zPa` | `hMa` |
| 空响应续跑判定 | `$pi` | `lhi` |
| 续跑延迟表 | `jpi=[5e3…25e3]`（5 档） | `ihi=[1e3,2e3]`（2 档，被缩了） |

按名字找锚点的旧脚本 `status` 直接报 0 处匹配，用户看到的就是“同版本却又不重试”。

修复（两层）：

1. **锚点改成代码形状**，与符号名无关：
   - 判定：`function X(e){let Y=<classify>(e.error).providerErrorCode;return e.emittedRetryBoundaryEvent||!`
   - 退避：`function X(e,t,n){let o=e.baseDelayMs*e.backoffFactor**Math.max(0,t-1)`
   - 续跑：`function X(e){if(!(e.turnNumber<=0)&&<...>)return <table>[e.state.streamRecoveryRetryCount]}`
   - 延迟表名从续跑判定里**动态捕获**，不写死。
   - marker 升到 `always-retry:v2` / `empty-response-retry:v3`；打完后还要校验「包装函数体形状」唯一，防止脚本改了但 bundle 还是旧补丁的假 `patched`。
2. **自愈钩子 `hooks/heal-patch.mjs`**：SessionStart 时探测，`patched` 静默；`original` 自动重打并提示「完全退出 ZCode 再打开」；结构不认识则只提示、不写文件；任何异常静默 `exit 0`。`ZCODE_AUTO_RESUME_NO_PATCH_HEAL=1` 关闭。它 import 插件缓存里的 `../scripts/*.mjs`，所以改完仓库要在**仓库根目录**重跑 `plugins install` 刷新缓存。

验证（新 bundle，真实 CLI + 假上游）：

| 场景 | 结果 |
| --- | --- |
| `--mode loop --retries 10` | 11 次请求，间隔 5.1/10.0/15.0/20.0/25.0/30.0/35.0/40.0/45.0/50.0 秒，总 286.3s，最后一次才 `turn.failed` |
| 空响应模式 | 见 §2.5，22 次请求 / 331 秒 |
| 单测 | 302 通过（新增结构锚点改名用例、heal 两个用例） |

### 2.8 流中途断掉（2026-12-15 下午，第三次“依旧没重试”的真因）

现象：用户新截图「Upstream request failed」，已工作 6 分 30 秒后停下，仍然只有「继续」。

日志证据（`zcode-2026-12-15.jsonl`，turn_ba042578）：

| attempt | 时长 | retryable | 后续 |
| --- | --- | --- | --- |
| 1 | 74.1s | true | 5s 后重试（补丁生效） |
| 2 | 47.1s | true | 10s 后重试（补丁生效） |
| 3 | 110.8s | **false** | `canRetry:false` → `turn.failed` |

attempt 3 的 `model.sdk.stream.failed` 上下文写得很清楚：

```
chunkCounts: {start:1, "start-step":1, "reasoning-start":1, "reasoning-delta":3, "reasoning-end":1}
emittedRetryBoundaryEvent: true   errorChunkCount: 0   textDeltaChars: 0   toolCallCount: 0
error: ProviderBusinessError "Upstream request failed" (PROVIDER_BUSINESS_ERROR)
```

也就是说：**请求层补丁是好的**（前两次都是它按 5s/10s 重试的），但第三次是在流已经吐了 3 段 reasoning 之后断的，`emittedRetryBoundaryEvent=true`，原生「已经给用户看过内容就不能重发」的规则把它判成不可重试——这是有意设计，重发会把半截内容重复一遍。

正确机制是客户端自带的 **streamRecovery**（丢弃这一轮的 assistant 消息、等一下、把整轮重跑），但原生只对「Start Plan 忙」类供应商开放（`wEc.has(providerId) && cVe(error)`）。

修复：把 `patch-empty-response-retry.mjs` 升到 v4，续跑判定改成

```js
function lhi(e){if(__zcodeAutoResumeShouldRecoverTurnFailure(e.error)   // 新增：非确定性失败一律重开
  ||__zcodeAutoResumeIsEmptyResponse(e.error)
  ||(!(e.turnNumber<=0)&&wEc.has(e.providerId)&&cVe(e.error)))        // 原生：Start Plan 忙
  return ihi[e.state.streamRecoveryRetryCount]}
```

- 新策略 `lib/stream-recovery-policy.mjs`：沿 cause 链走，遇到取消 / 鉴权 / 余额 / 配额 / 上下文 / 模型不存在就拒绝，其余一律允许重开（用户要求“不管什么情况都试 10 次”，上限由 `ihi` 的 10 档表封顶）。
- 调用点在主回合循环里：命中后会 `persistAssistantMessage(..., finish:"start_plan_admission_retry_discarded")`、`abandon("model_failed")`、`await sleep(ihi[count])`、`return "continue"`——即丢弃半截消息、等 5/10/…/50 秒、整轮重跑。
- 旧 v3 补丁可**原地升级**：`probeBundle` 返回 `stale`，`applyPatch` 只替换注入块与判定函数、沿用原备份，不需要先 revert。

验证：`tests/e2e/patched-artifact.test.mjs` 直接从真实 bundle 切出 `lhi` 在 vm 里跑——`ProviderBusinessError("Upstream request failed")` 在 count 0 返回 5000、count 9 返回 50000、count 10 返回 undefined（停），`cancelled` 与 `invalid api key` 返回 undefined。单测 305 通过。

## 3. 当前状态 / 未做

| 项 | 状态 |
| --- | --- |
| 请求层 always-retry | 已 apply（v2 结构锚点）；真实 CLI + 假上游 11 次请求 / 286 秒验证通过 |
| 回合级续跑 empty-response v4 | 已 apply：空响应 + 流中途中断都会重开整轮，最多 10 次；真实 bundle 切函数回归通过 |
| 空响应 empty-response | 已 apply（v3 结构锚点）；假上游实测 22 次请求 / 331 秒才最终失败 |
| 自愈钩子 heal-patch | 已接入 SessionStart；补丁被冲掉/旧版本时自动重打或升级，并提示重启 |
| 插件缓存 | 已升到 `0.2.2`（`plugins install zcode-auto-resume@zcode-auto-resume-local`） |
| cron 补丁（app.asar） | 代码与测试已通过，**未对本机 app.asar 执行 apply**；风险高于收益，留作可选 |
| 真实上游故障 | 12/14 客户端原地更新把两个补丁静默冲掉，表现为“还是直接报错”；新锚点 + 自愈已修复 |
| GitHub push | `main` + `v0.2.0` 已推送；结构锚点 / 自愈 / 空响应见后续提交与 `v0.2.1` |

## 4. 决策记录（血泪教训，别回退）

1. **不要靠“调大重试次数”解决停机**：原生本来就是 11 次尝试，问题在 `retryable: false`。必须改判定，不是改预算。
2. **不要把退避改成指数**：用户两次明确要求线性 5/10/15/…；指数在 10 次时累计 6 分钟且前几次太慢。
3. **不要重放已产生输出的流**：`emittedRetryBoundaryEvent` 为真时不再强制重试，否则 UI 会出现重复正文/重复工具调用。
4. **不要放宽 `attempt >= maxAttempts`**：外层 `for` 循环到 11 就退出，强行返回 true 会让循环“异常结束”，`claim`/`retryBudgetAttempt` 记账全部错位。
5. **插件目录安装会整目录复制**：`plugins install/update` 会把 `.git`、`tests`、zip 一起抄进 cache；安装后要清掉，否则每次更新都复制几百 MB。
6. **`plugins update` 用相对路径 `.` 时会按 cwd 解析**：在 `resources/glm` 里执行会把 `zcode.cjs` 抄进插件缓存（已踩过一次，已清理）。必须在仓库根目录执行，或直接用 `plugins install <name>@<marketplace>`。
7. **子代理失败不是 Stop 钩子能兜住的**：Stop 只在回合结束时触发；子代理失败是工具结果，必须靠请求层补丁或 PostToolUseFailure 提示协议。截图 2 就是后者没生效（旧缓存版本）。
8. **不要在补丁里依赖压缩符号名**：0.18.4 这一个版本号下已经出现过至少两次不同构建（12/8、12/14），符号全换。锚点只能是代码形状 + 动态捕获 helper 名，改完必须用真实 bundle 跑 `status` 与 e2e。
9. **客户端更新是静默的**：它不会提示“补丁失效”，只会表现为“又立刻报错了”。所以必须有 SessionStart 自愈，否则每次更新都要人工重打。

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

node --test tests/*.test.mjs                   # 302 通过
node --test tests/e2e/patched-artifact.test.mjs # 对已打补丁的客户端做逻辑回归
node hooks/heal-patch.mjs                      # 手动触发自愈（补丁齐了会静默无输出）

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

客户端升级后：`zcode.cjs` 被覆盖 → `status` 回到 `original` → SessionStart 自愈会自动重打（也可以手工 `apply`）；插件缓存的版本目录也会变，重装一次插件即可。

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
