#!/usr/bin/env node
// 测试替身：不做真实 API 调用，只回显 shim 注入的凭证，供断言使用。
const appId = process.env.LARKSUITE_CLI_APP_ID ?? '';
const uat = process.env.LARKSUITE_CLI_USER_ACCESS_TOKEN ?? '';
process.stdout.write(JSON.stringify({
  ok: true,
  identity: appId ? 'user' : 'unknown',
  data: { appId, hasUat: uat.length > 0, uat },
}) + '\n');
process.exit(0);
