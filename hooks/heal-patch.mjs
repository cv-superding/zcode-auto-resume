#!/usr/bin/env node
/**
 * SessionStart 自愈：客户端每次原地更新都会把 zcode.cjs 整个换掉，
 * 同版本号、不同构建，之前打的补丁就静默消失（12/14 就是这样失效的）。
 *
 * 这里在每次会话开始做一次只读探测：补丁还在 → 什么都不做；
 * 被冲掉且代码形状仍可识别 → 用同一个脚本重新打上，并提示重启客户端。
 *
 * 失败一律静默退出 0：自愈不能把会话搞崩。
 * ZCODE_AUTO_RESUME_NO_PATCH_HEAL=1 可关闭。
 */
import fs from 'node:fs';

const BUNDLE_REASON_HINT = '可在项目目录运行 node scripts/patch-always-retry.mjs apply 后重启客户端';

function emit(message) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: message } }));
}

async function main() {
  if (process.env.ZCODE_AUTO_RESUME_NO_PATCH_HEAL === '1') return;
  const [{ locateBundle, probeBundle, readVersion, applyPatch },
    empty] = await Promise.all([
    import('../scripts/patch-always-retry.mjs'),
    import('../scripts/patch-empty-response-retry.mjs'),
  ]);
  const file = locateBundle();
  if (!fs.existsSync(file)) return;
  const version = readVersion(file);
  const applied = [];
  const blocked = [];

  const steps = [
    { label: 'always-retry', probe: probeBundle, apply: applyPatch },
    { label: 'empty-response', probe: empty.probeBundle, apply: empty.applyPatch },
  ];
  for (const step of steps) {
    const status = step.probe(fs.readFileSync(file, 'utf8'), version);
    if (status.state === 'patched') continue;
    if (status.state !== 'original' && status.state !== 'stale') { blocked.push(`${step.label}: ${status.reason || status.state}`); continue; }
    try {
      if (step.apply({ file, quiet: true }) === 'applied') applied.push(step.label);
    } catch (error) { blocked.push(`${step.label}: ${error.message}`); }
  }

  if (applied.length > 0 || blocked.length > 0) {
    const parts = ['zcode-auto-resume 检测到客户端更新冲掉了补丁（' + version + '）'];
    if (applied.length > 0) parts.push(`已自动重打：${applied.join('、')}，完全退出 ZCode（含托盘）再打开后生效`);
    if (blocked.length > 0) parts.push(`仍无法自动重打：${blocked.join('；')}。${BUNDLE_REASON_HINT}`);
    emit(parts.join('；') + '。');
  }
}

main().then(() => process.exit(0)).catch(() => process.exit(0));