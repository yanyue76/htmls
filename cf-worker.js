/* Cloudflare Worker：OAuth 设备流中继（绕过浏览器 CORS 限制）

   用途：GitHub 与 LittleSkin 的 OAuth 令牌端点都不返回 CORS 头，浏览器里的
   JavaScript 无法直接调用。本 Worker 仅做「转发」，把请求原样中继到上游，
   再补上 CORS 头返回给前端。获取用户信息的接口（api.github.com/user、
   littleskin.cn/api/user）本身支持 CORS，由前端直连，不经过本 Worker。

   安全说明：
   - 设备流（Device Flow）不需要 client_secret，本 Worker 不保存任何密钥；
   - 仅转发请求体，不记录日志、不缓存令牌；
   - 可把 ALLOWED_ORIGIN 改成你的站点域名，收紧跨域来源（默认放开）。

   中继路由：
     POST /gh/device/code     -> github.com/login/device/code
     POST /gh/access_token    -> github.com/login/oauth/access_token
     POST /ls/device_code     -> open.littleskin.cn/oauth/device_code
     POST /ls/token           -> open.littleskin.cn/oauth/token

   部署：
   1. 登录 Cloudflare Dashboard → Workers & Pages → Create → Create Worker；
   2. 把本文件内容粘贴进去 → Deploy；
   3. 得到形如 https://<你的子域>.workers.dev 的地址，填到 ui/auth.js 的
      CONFIG.workerUrl 即可。
*/

var UPSTREAMS = {
  '/gh/device/code': 'https://github.com/login/device/code',
  '/gh/access_token': 'https://github.com/login/oauth/access_token',
  '/ls/device_code': 'https://open.littleskin.cn/oauth/device_code',
  '/ls/token': 'https://open.littleskin.cn/oauth/token'
};

var ALLOWED_ORIGIN = '*'; // 建议改成 'https://yanyue76.github.io'

var CORS = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
  'Access-Control-Max-Age': '86400'
};

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status,
    headers: Object.assign({ 'Content-Type': 'application/json' }, CORS)
  });
}

addEventListener('fetch', function (event) {
  event.respondWith(handle(event.request));
});

async function handle(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  var url = new URL(request.url);
  var upstream = UPSTREAMS[url.pathname];

  if (!upstream) {
    return json({ error: 'not_found' }, 404);
  }
  if (request.method !== 'POST') {
    return json({ error: 'method_not_allowed' }, 405);
  }

  try {
    var body = await request.text();
    var resp = await fetch(upstream, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'User-Agent': 'roadster-sandbox-auth'
      },
      body: body
    });
    var text = await resp.text();
    return new Response(text, {
      status: resp.status,
      headers: Object.assign({ 'Content-Type': 'application/json' }, CORS)
    });
  } catch (err) {
    return json({ error: 'upstream_failed' }, 502);
  }
}
