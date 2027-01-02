/* 账号登录：GitHub + LittleSkin，均走 OAuth 授权代码流（Authorization Code Flow）。
   - 点登录 -> 跳转平台授权页 -> 用户授权 -> 平台回调带回 code
   - 前端把 code 交给 Railway 后端（CONFIG.workerUrl），后端注入 client_secret 兑换 token
   - 用户信息接口（api.github.com/user、littleskin.cn/api/user）支持跨域，前端直连；
   - client_secret 只存在于后端，本模块不接触任何密钥；
   - 登录态只保存「身份展示信息」（平台/uid/昵称/头像），不保存 access_token。 */
(function () {
  'use strict';

  /* ======================= 配置（部署前必填） ======================= */
  var CONFIG = {
    github: {
      clientId: 'Ov23liThsFrPYcSYTYPB',   // GitHub OAuth App 的 Client ID
      scope: 'read:user',                 // 读取公开资料（login / name / avatar_url）
      authorize: 'https://github.com/login/oauth/authorize'
    },
    littleskin: {
      clientId: '1853',                   // LittleSkin OAuth2 应用的「客户端 ID」
      scope: 'User.Read',                 // 读取用户基本信息
      authorize: 'https://littleskin.cn/oauth/authorize'
    },
    // 回调地址：授权后平台会跳回这个地址（必须与 OAuth App 里配置的回调 URL 完全一致）
    redirectUri: 'https://yanyue76.github.io/htmls/',
    workerUrl: 'https://roaster-production-bf6f6496.up.railway.app'   // Railway 后端地址（末尾不要斜杠）
  };

  var LS_KEY = 'roadster-auth';              // 登录态（身份展示信息）
  var PENDING_KEY = 'roadster-auth-pending'; // 待完成的登录 {provider, state, ts}

  /* ======================= 纯函数（无 DOM / fetch，可单测） ======================= */

  function generateState() {
    var arr = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      crypto.getRandomValues(arr);
    } else {
      for (var i = 0; i < 16; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    var s = '';
    for (var j = 0; j < arr.length; j++) {
      s += ('0' + arr[j].toString(16)).slice(-2);
    }
    return s;
  }

  // 构建平台授权页跳转 URL
  function buildAuthorizeUrl(provider, state) {
    var c = provider === 'github' ? CONFIG.github : CONFIG.littleskin;
    var base = c.authorize + '?client_id=' + encodeURIComponent(c.clientId) +
      '&redirect_uri=' + encodeURIComponent(CONFIG.redirectUri) +
      '&scope=' + encodeURIComponent(c.scope);
    if (provider === 'github') {
      return base + '&state=' + encodeURIComponent(state);
    }
    // LittleSkin 需显式 response_type=code，且不支持 state
    return base + '&response_type=code';
  }

  // 各平台在后端上的兑换路径
  function exchangePath(provider) {
    return provider === 'github' ? '/gh/exchange' : '/ls/exchange';
  }

  // 兑换 token 的表单体（client_secret 由后端注入）
  function buildExchangeBody(provider, code) {
    var c = provider === 'github' ? CONFIG.github : CONFIG.littleskin;
    return 'client_id=' + encodeURIComponent(c.clientId) +
      '&code=' + encodeURIComponent(code) +
      '&redirect_uri=' + encodeURIComponent(CONFIG.redirectUri);
  }

  // 解析兑换结果：{done, token} | {error}
  function interpretExchange(data) {
    data = data || {};
    if (data.access_token) return { done: true, token: data.access_token };
    var err = data.error;
    if (err === 'bad_verification_code' || err === 'invalid_grant') return { error: '授权码无效或已过期' };
    if (err === 'secret_not_configured') return { error: '后端尚未配置登录密钥，请到 Railway 设置环境变量' };
    if (err === 'incorrect_client_credentials' || err === 'invalid_client') return { error: '客户端凭据错误（后端 secret 未配置或错误）' };
    if (err === 'access_denied') return { error: '你取消了授权' };
    return { error: err || 'unknown' };
  }

  // 把两个平台的原始用户信息统一成同一结构
  function normalizeUser(provider, raw) {
    raw = raw || {};
    if (provider === 'github') {
      return {
        provider: 'github',
        uid: String(raw.id == null ? '' : raw.id),
        nickname: raw.login || raw.name || 'GitHub 用户',
        avatar: raw.avatar_url || '',
        profileUrl: raw.html_url || ('https://github.com/' + (raw.login || ''))
      };
    }
    var uid = raw.uid == null ? '' : String(raw.uid);
    return {
      provider: 'littleskin',
      uid: uid,
      nickname: raw.nickname || 'LittleSkin 用户',
      avatar: uid ? ('https://littleskin.cn/avatar/' + uid + '?size=96') : '',
      profileUrl: uid ? ('https://littleskin.cn/user/' + uid) : ''
    };
  }

  /* ======================= 网络调用 ======================= */

  function parseJson(res) {
    return res.json().catch(function () { return {}; });
  }

  function postForm(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
      body: body
    });
  }

  function exchangeCode(provider, code) {
    return postForm(CONFIG.workerUrl + exchangePath(provider), buildExchangeBody(provider, code)).then(parseJson);
  }

  /* ---------- GitHub 设备流（主用路径） ----------
     为什么不用授权确认页：GitHub 的 /login/oauth/authorize 页面里，
     「Authorize」按钮在初始 HTML 中就是 disabled，靠页面 JS 解锁。
     移动端浏览器一旦拦截了 GitHub 的脚本资源（广告拦截、隐私插件、
     网络策略），按钮就会永远灰着，用户根本无法完成授权。
     设备流走 github.com/login/device 表单页，可用性高得多，
     且 ?user_code= 会预填验证码，用户无需手输。
     device_code 全程留在后端，前端只拿到会话 id 与展示用验证码。 */

  function deviceStart(provider) {
    var c = CONFIG[provider];
    return postForm(CONFIG.workerUrl + '/gh/device/start',
      'client_id=' + encodeURIComponent(c.clientId) +
      '&scope=' + encodeURIComponent(c.scope)).then(parseJson);
  }

  function devicePoll(id) {
    return postForm(CONFIG.workerUrl + '/gh/device/poll', 'id=' + encodeURIComponent(id)).then(parseJson);
  }

  function fetchUserInfo(provider, token) {
    var url = provider === 'github'
      ? 'https://api.github.com/user'
      : 'https://littleskin.cn/api/user';
    return fetch(url, {
      headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' }
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error('用户信息请求失败');
        return normalizeUser(provider, data);
      });
    });
  }

  /* ======================= 登录态（不存 token） ======================= */

  function getSession() {
    try {
      var s = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
      if (s && s.provider && s.nickname) return s;
    } catch (e) {}
    return null;
  }

  function saveSession(session) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(session)); } catch (e) {}
    try { window.dispatchEvent(new CustomEvent('roadster-auth-change', { detail: session })); } catch (e) {}
  }

  function clearSession() {
    try { localStorage.removeItem(LS_KEY); } catch (e) {}
    try { window.dispatchEvent(new CustomEvent('roadster-auth-change', { detail: null })); } catch (e) {}
  }

  function clearPending() {
    try { sessionStorage.removeItem(PENDING_KEY); } catch (e) {}
  }

  /* ======================= UI ======================= */

  var els = {};

  function grab() {
    var ids = [
      'auth-status', 'auth-github', 'auth-littleskin', 'auth-logout',
      'auth-dialog', 'auth-dialog-title', 'auth-state', 'auth-close'
    ];
    ids.forEach(function (id) { els[id] = document.getElementById(id); });
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function renderAccount() {
    if (!els['auth-status']) return;
    var s = getSession();
    var box = els['auth-status'];

    if (!s) {
      box.innerHTML =
        '<p class="auth-tip">登录后可显示身份，提交建议时自动附带。当前未登录。</p>';
      showBtn('auth-github', true);
      showBtn('auth-littleskin', true);
      showBtn('auth-logout', false);
      return;
    }

    var avatarHtml = s.avatar
      ? '<img class="auth-avatar" src="' + esc(s.avatar) + '" alt="" referrerpolicy="no-referrer" onerror="this.style.display=\'none\'">'
      : '<span class="auth-avatar auth-avatar-fallback">' + esc((s.nickname || '?').charAt(0).toUpperCase()) + '</span>';
    box.innerHTML =
      '<div class="auth-row">' + avatarHtml +
      '<div class="auth-meta"><span class="auth-name">' + esc(s.nickname) + '</span>' +
      '<span class="auth-provider">' + (s.provider === 'github' ? 'GitHub' : 'LittleSkin') + '</span></div>' +
      '</div>';
    showBtn('auth-github', false);
    showBtn('auth-littleskin', false);
    showBtn('auth-logout', true);
  }

  function showBtn(id, show) {
    if (els[id]) els[id].style.display = show ? '' : 'none';
  }

  function setDialogState(text, isError) {
    if (els['auth-state']) {
      els['auth-state'].textContent = text || '';
      els['auth-state'].setAttribute('data-error', isError ? 'true' : 'false');
    }
  }

  function openDialog(title, text, isError) {
    if (!els['auth-dialog']) return;
    if (els['auth-dialog-title']) els['auth-dialog-title'].textContent = title;
    setDialogState(text, isError);
    if (!els['auth-dialog'].open) els['auth-dialog'].showModal();
  }

  function closeDialog() {
    if (els['auth-dialog'] && els['auth-dialog'].open) els['auth-dialog'].close();
  }

  // 关闭所有可能打开的登录弹层（设置面板的 + 主页的）
  function closeAllDialogs() {
    closeDialog();
    var home = document.getElementById('home-auth');
    if (home && home.open) home.close();
  }

  /* ======================= 登录流程 ======================= */

  /* ---------- GitHub 设备流 ---------- */

  var deviceState = null;   // {id, interval, expiresAt, timer, stopped}

  function deviceEls() {
    return {
      panel: document.getElementById('auth-device'),
      code: document.getElementById('ad-code'),
      open: document.getElementById('ad-open'),
      status: document.getElementById('ad-status'),
      cancel: document.getElementById('ad-cancel')
    };
  }

  function setDeviceStatus(text, isError) {
    var e = deviceEls();
    if (!e.status) return;
    e.status.textContent = text || '';
    e.status.setAttribute('data-error', isError ? 'true' : 'false');
  }

  function stopDeviceFlow(reason) {
    if (deviceState && deviceState.timer) clearTimeout(deviceState.timer);
    deviceState = null;
    var e = deviceEls();
    if (e.panel) e.panel.hidden = true;
    if (reason) setDeviceStatus(reason, true);
  }

  function showDevicePanel(userCode, verifyUrl) {
    var e = deviceEls();
    if (!e.panel) return;
    if (e.code) e.code.textContent = userCode || '';
    if (e.open) {
      e.open.href = verifyUrl;
      e.open.target = '_blank';
      e.open.rel = 'noopener noreferrer';
    }
    e.panel.hidden = false;
  }

  // 拿到 token 后统一收尾（换用户信息 -> 存登录态 -> 刷新界面）
  function completeLogin(provider, token) {
    return fetchUserInfo(provider, token).then(function (user) {
      saveSession(user);
      return user;
    }).catch(function () {
      // token 有效但用户信息接口失败：仍以最小身份登录
      var fallback = {
        provider: provider,
        uid: '',
        nickname: provider === 'github' ? 'GitHub 用户' : 'LittleSkin 用户',
        avatar: ''
      };
      saveSession(fallback);
      return fallback;
    }).then(function (user) {
      closeAllDialogs();
      renderAccount();
      return user;
    });
  }

  function pollDevice(provider, session) {
    var e = deviceEls();
    devicePoll(session.id).then(function (r) {
      if (!r) return schedulePoll(provider, session);
      if (r.status === 'done') {
        if (deviceState && deviceState.timer) clearTimeout(deviceState.timer);
        deviceState = null;
        setDeviceStatus('授权成功，正在获取账号信息…', false);
        completeLogin(provider, r.access_token).then(function () {
          var el = deviceEls();
          if (el.panel) el.panel.hidden = true;
        });
        return;
      }
      if (r.status === 'pending') {
        setDeviceStatus('等待你在 GitHub 上确认授权…（新标签页）', false);
        return schedulePoll(provider, session);
      }
      if (r.status === 'slow_down') {
        session.interval = Math.min(15, (session.interval || 5) + 5);
        return schedulePoll(provider, session);
      }
      if (r.status === 'denied') {
        stopDeviceFlow();
        setDeviceStatus('你取消了授权。', true);
        return;
      }
      if (r.status === 'expired') {
        stopDeviceFlow();
        setDeviceStatus('授权码已过期，请重新登录。', true);
        return;
      }
      stopDeviceFlow();
      setDeviceStatus('授权失败：' + (r.detail || '未知错误'), true);
    }).catch(function () {
      schedulePoll(provider, session);
    });
  }

  function schedulePoll(provider, session) {
    if (!deviceState || deviceState.id !== session.id) return;
    if (Date.now() > session.expiresAt) {
      stopDeviceFlow();
      setDeviceStatus('授权等待超时，请重新登录。', true);
      return;
    }
    deviceState.timer = setTimeout(function () { pollDevice(provider, session); },
      Math.max(3, session.interval || 5) * 1000);
  }

  function startDeviceLogin(provider) {
    var c = CONFIG[provider];
    if (!c || !c.clientId || !CONFIG.workerUrl) {
      openDialog('登录', (provider === 'github' ? 'GitHub' : 'LittleSkin') + ' 登录尚未配置，请先填入 Client ID 与后端地址。', true);
      return;
    }
    stopDeviceFlow();
    setDeviceStatus('正在申请授权码…', false);
    var e = deviceEls();
    if (e.panel) e.panel.hidden = false;

    deviceStart(provider).then(function (data) {
      if (!data || !data.id) {
        stopDeviceFlow();
        setDeviceStatus('获取授权码失败：' + ((data && data.error) || '未知错误'), true);
        return;
      }
      var verifyUrl = (data.verification_uri || 'https://github.com/login/device') +
        '?user_code=' + encodeURIComponent(data.user_code || '');
      showDevicePanel(data.user_code, verifyUrl);
      setDeviceStatus('已在新标签页打开 GitHub 授权页，完成后本页会自动登录。', false);

      deviceState = {
        id: data.id,
        interval: data.interval || 5,
        expiresAt: Date.now() + (data.expires_in || 900) * 1000,
        timer: null
      };

      // 打开授权页；被拦截时浮层里仍有「打开 GitHub 授权页」按钮可点
      try {
        var w = window.open(verifyUrl, '_blank');
        if (!w) setDeviceStatus('浏览器拦截了新标签页，请点击下方按钮打开授权页。', false);
      } catch (err) {
        setDeviceStatus('请点击下方按钮打开 GitHub 授权页。', false);
      }

      schedulePoll(provider, deviceState);
    }).catch(function () {
      stopDeviceFlow();
      setDeviceStatus('网络错误，无法连接登录服务，请重试。', true);
    });
  }

  /* ---------- 授权代码流（LittleSkin 走这条；GitHub 备用） ---------- */

  function startLogin(provider) {
    var c = CONFIG[provider];
    if (!c || !c.clientId || !CONFIG.workerUrl) {
      openDialog('登录', (provider === 'github' ? 'GitHub' : 'LittleSkin') + ' 登录尚未配置，请先填入 Client ID 与后端地址。', true);
      return;
    }
    var state = generateState();
    try {
      sessionStorage.setItem(PENDING_KEY, JSON.stringify({ provider: provider, state: state, ts: Date.now() }));
    } catch (e) {}
    window.location.href = buildAuthorizeUrl(provider, state);
  }

  // 页面加载时检测 OAuth 回调（URL 里的 ?code=... / ?error=...）
  function handleCallback() {
    var q;
    try { q = new URLSearchParams(window.location.search); } catch (e) { return; }

    var code = q.get('code');
    var state = q.get('state');
    var error = q.get('error');
    var errorDesc = q.get('error_description');

    // 读取待完成的登录（provider + state）
    var pending = null;
    try { pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null'); } catch (e) {}
    if (pending && Date.now() - pending.ts > 600000) { pending = null; clearPending(); }

    // 尽早清理 URL，避免刷新重复触发
    if (code || state || error) {
      try { history.replaceState(null, '', location.pathname + location.hash); } catch (e) {}
    }

    if (error) {
      clearPending();
      openDialog('登录', error === 'access_denied' ? '你取消了授权。' : ('登录失败：' + (errorDesc || error)), true);
      return;
    }

    if (!code) return; // 不是回调，正常加载

    var provider = pending ? pending.provider : null;
    if (!provider) {
      clearPending();
      openDialog('登录', '登录状态丢失，请重新登录。', true);
      return;
    }

    // state 校验（仅 GitHub 支持 state）
    if (provider === 'github' && pending.state && state && state !== pending.state) {
      clearPending();
      openDialog('登录', '登录校验失败（state 不匹配），请重试。', true);
      return;
    }

    clearPending();
    openDialog('登录', '正在验证授权并获取账号信息…', false);

    exchangeCode(provider, code).then(function (data) {
      var r = interpretExchange(data);
      if (!r.done) {
        openDialog('登录', '登录失败：' + r.error, true);
        return;
      }
      return fetchUserInfo(provider, r.token).then(function (user) {
        saveSession(user);
        closeDialog();
        renderAccount();
      }).catch(function () {
        // token 有效但用户信息接口失败：仍以最小身份登录
        saveSession({ provider: provider, uid: '', nickname: provider === 'github' ? 'GitHub 用户' : 'LittleSkin 用户', avatar: '' });
        closeDialog();
        renderAccount();
      });
    }).catch(function () {
      openDialog('登录', '网络错误，登录失败，请重试。', true);
    });
  }

  /* ======================= 对外身份接口 ======================= */

  window.__AUTH__ = {
    isLoggedIn: function () { return !!getSession(); },
    // GitHub 走设备流（避开授权页按钮灰掉的问题），LittleSkin 走授权代码流
    login: function (provider) {
      return provider === 'github' ? startDeviceLogin(provider) : startLogin(provider);
    },
    // 备用：强制走授权代码流
    loginWithRedirect: startLogin,
    getIdentity: function () {
      var s = getSession();
      return s ? { provider: s.provider, uid: s.uid, nickname: s.nickname } : null;
    },
    getSession: getSession,
    logout: function () {
      clearSession();
      renderAccount();
    }
  };

  /* ======================= 初始化 ======================= */

  function init() {
    grab();
    if (!els['auth-status']) return;

    if (els['auth-github']) els['auth-github'].addEventListener('click', function () { window.__AUTH__.login('github'); });
    if (els['auth-littleskin']) els['auth-littleskin'].addEventListener('click', function () { window.__AUTH__.login('littleskin'); });
    if (els['auth-logout']) els['auth-logout'].addEventListener('click', function () { window.__AUTH__.logout(); });
    if (els['auth-close']) els['auth-close'].addEventListener('click', closeDialog);
    if (els['auth-dialog']) {
      els['auth-dialog'].addEventListener('close', closeDialog);
      els['auth-dialog'].addEventListener('cancel', function (e) { e.preventDefault(); closeDialog(); });
    }

    // 设备流浮层：取消按钮 / 备用授权页入口
    var de = deviceEls();
    if (de.cancel) de.cancel.addEventListener('click', function () { stopDeviceFlow(); });
    var alt = document.getElementById('ad-redirect');
    if (alt) alt.addEventListener('click', function () {
      stopDeviceFlow();
      if (window.__AUTH__ && window.__AUTH__.loginWithRedirect) window.__AUTH__.loginWithRedirect('github');
    });

    renderAccount();
    handleCallback();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  /* ======================= 导出纯函数（node 单测用） ======================= */
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      _config: CONFIG,
      generateState: generateState,
      buildAuthorizeUrl: buildAuthorizeUrl,
      exchangePath: exchangePath,
      buildExchangeBody: buildExchangeBody,
      interpretExchange: interpretExchange,
      normalizeUser: normalizeUser
    };
  }
})();
