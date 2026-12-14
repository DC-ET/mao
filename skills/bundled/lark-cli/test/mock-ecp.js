// 极简 mock ECP：验证 shim 的取票 / 缓存 / 失效逻辑（按路径后缀匹配，兼容 /api/v1 前缀）
// 契约对齐真实 ECP：POST /public/protocols/oauth2/apps/token?appCode=..&ecpUserToken=..
import { createServer } from 'node:http';

let count = 0;
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;

  if (p.endsWith('/public/protocols/oauth2/apps/token')) {
    const ecpToken = url.searchParams.get('ecpUserToken') || '';
    if (ecpToken !== 'ok-ecp-token') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'invalid ecp session' }));
      return;
    }
    count += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      access_token: `u-mock-uat-${count}`,
      issued_token_type: 'urn:ecp:token-type:feishu-user-access-token',
      token_type: 'Bearer',
      expires_in: 7200,
    }));
    return;
  }

  if (p === '/__count') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ count }));
    return;
  }

  if (p === '/__reset') {
    count = 0;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ count }));
    return;
  }

  res.writeHead(404); res.end();
});
server.listen(18099, '127.0.0.1', () => console.log('mock-ecp listening on 18099'));
