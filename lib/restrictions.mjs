const RESTRICTION_PATTERNS = [
  /unusual[\s_-]+activity/i,
  /(?:account|access)[\s_-]+(?:(?:has[\s_-]+been|is|was)[\s_-]+)?(?:suspended|disabled|blocked|restricted|banned)\b/i,
  /(?:账号|帐号|账户).{0,8}(?:封禁|封锁|受限|停用|禁用|被限制|已限制)/,
  /(?:异常活动|可疑活动)/,
];

export function isPlatformRestricted(text) {
  return typeof text === 'string' && RESTRICTION_PATTERNS.some((pattern) => pattern.test(text));
}
