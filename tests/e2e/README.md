# 端到端测试：假上游 + 真客户端

用来回答一个问题：**打了补丁的 ZCode 遇到上游抖动，到底会不会自己重试？**

## 前置

1. 客户端已打补丁：`node scripts/patch-always-retry.mjs status` 显示 `patched`。
2. 有可用的 `provider_config.json`（默认读 `~/.zcode/v2/provider_config.json`），脚本会复制它并加一个只指向本地假上游的 provider。
3. 有内置 provider 配置（默认按 `zcode.cjs` 的同级 `../config/provider/zcode-builtin.json` 查找）。

## 隔离性

- 每次运行都会新建临时 `ZCODE_DATA_BASE_DIR`，会话、登录态、插件都不共享。
- 假上游只监听 `127.0.0.1` 的随机端口（35000–35899）。
- 不会修改你真实使用的 `provider_config.json`，也不会向真实上游发请求。

## 命令

```powershell
$env:ELECTRON_RUN_AS_NODE="1"
node tests/e2e/run-e2e.mjs                     # 默认 loop，10 次重试（约 4.6 分钟）
node tests/e2e/run-e2e.mjs --retries 2         # 快速冒烟，期望 3 次请求
node tests/e2e/run-e2e.mjs --mode flaky        # 第 1 次失败后恢复，期望 exit 0
node tests/e2e/run-e2e.mjs --mode auth         # 401，期望只请求 1 次
node tests/e2e/run-e2e.mjs --mode context      # 上下文超限，期望只请求 1 次
node tests/e2e/run-e2e.mjs --mode empty        # 200 但零内容，期望 >= 11 次请求（约 5.5 分钟）
```

`--port`、`--cjs`、`--builtin`、`--ok-after` 可覆盖默认值。

## 判定标准

- `loop`：请求次数 = 重试次数 + 1；相邻请求间隔应接近 5/10/15/…/50 秒（容差 ±2.5s）。
- `flaky`：请求次数 = `ok-after + 1`，进程退出码 0。
- `auth` / `context`：只请求 1 次；确定性失败不值得等 4.6 分钟。
- `empty`：至少 11 次请求；最终报错应包含 `no text`。每次回合级续跑内部还可能有一次请求层重试，所以实际请求数会高于 11（实测 22 次 / 331 秒）。

## 额外的逻辑回归

`patched-artifact.test.mjs` 不启动进程，而是直接从**已打补丁的 `zcode.cjs`** 里切出判定函数与退避函数，在 `vm` 里跑：强制重试、attempt 上限、确定性失败白名单、`emittedRetryBoundaryEvent`、线性退避。防止“补丁标记还在，但行为被后续修改带偏”。
