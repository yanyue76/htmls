/* 账号登录：GitHub + LittleSkin，均走 OAuth 设备代码流（Device Flow）。
   - 令牌端点不支持浏览器跨域，统一经 Railway 后端（CONFIG.workerUrl）中继；
   - 用户信息接口（api.github.com/user、littleskin.cn/api/user）支持跨域，前端直连；
   - 设备流不需要 client_secret，本模块与后端均不接触任何密钥；
   - 登录态只保存「身份展示信息」（平台/uid/昵称/头像），不保存 access_token。 */
(function () {
  'use strict';

  /* ======================= 配置（部署前必填） ======================= */
  var CONFIG = {
    github: {
      clientId: 'Ov23liThsFrPYcSYTYPB',   // GitHub OAuth App 的 Client ID
      scope: 'read:user'   // 读取公开资料（login / name / avatar_url）
    },
    littleskin: {
      clientId: 'aJ8bKmvzUdAxNPDlOb6yQhmqF4vab5bbUJbw0M0M',   // LittleSkin OAuth2 应用的「客户端 ID」
      scope: 'User.Read'   // 读取用户基本信息
    },
    workerUrl: 'https://roaster-production-bf6f6496.up.railway.app'   // Railway 后端中继地址（末尾不要斜杠）
  };

  var LS_KEY = 'roadster-auth';
  var GRANT_DEVICE = 'urn:ietf:params:oauth:grant-type:device_code';

  /* ======================= 纯函数（无 DOM / fetch，可单测） ======================= */

  // 各平台在后端上的中继路径
  function workerPath(provider, kind) {
    if (provider === 'github') {
      return kind === 'device' ? '/gh/device/code' : '/gh/access_token';
    }
    return kind === 'device' ? '/ls/device_code' : '/ls/token';
  }

  // 请求设备码对的表单体
  function buildDeviceBody(provider) {
    var c = provider === 'github' ? CONFIG.github : CONFIG.littleskin;
    return 'client_id=' + encodeURIComponent(c.clientId) +
      '&scope=' + encodeURIComponent(c.scope);
  }

  // 轮询访问令牌的表单体
  function buildPollBody(provider, deviceCode) {
    var c = provider === 'github' ? CONFIG.github : CONFIG.littleskin;
    return 'client_id=' + encodeURIComponent(c.clientId) +
      '&device_code=' + encodeURIComponent(deviceCode) +
      '&grant_type=' + encodeURIComponent(GRANT_DEVICE);
  }

  // 解析轮询结果：返回 {done, token} | {wait, slowDown} | {error}
  function interpretPoll(data) {
    data = data || {};
    if (data.access_token) {
      return { done: true, token: data.access_token };
    }
    var err = data.error;
    if (err === 'authorization_pending') return { wait: true };
    if (err === 'slow_down') return { wait: true, slowDown: true };
    if (err === 'expired_token' || err === 'token_expired') return { error: 'expired' };
    if (err === 'access_denied') return { error: 'denied' };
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

  function requestDeviceCode(provider) {
    var url = CONFIG.workerUrl + workerPath(provider, 'device');
    return postForm(url, buildDeviceBody(provider)).then(parseJson);
  }

  function pollAccessToken(provider, deviceCode) {
    var url = CONFIG.workerUrl + workerPath(provider, 'poll');
    return postForm(url, buildPollBody(provider, deviceCode)).then(parseJson);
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
  }

  function clearSession() {
    try { localStorage.removeItem(LS_KEY); } catch (e) {}
  }

  /* ======================= UI ======================= */

  var els = {};
  var active = null; // 当前进行中的设备流 {provider, deviceCode, interval, expiresAt, closed}

  function grab() {
    var ids = [
      'auth-status', 'auth-github', 'auth-littleskin', 'auth-logout',
      'auth-dialog', 'auth-dialog-title', 'auth-code', 'auth-copy',
      'auth-open', 'auth-state', 'auth-close'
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

  function setDialogCode(code) {
    if (els['auth-code']) els['auth-code'].textContent = code || '';
  }

  function openDialog(provider) {
    if (!els['auth-dialog']) return;
    var label = provider === 'github' ? 'GitHub' : 'LittleSkin';
    if (els['auth-dialog-title']) els['auth-dialog-title'].textContent = label + ' 登录';
    if (els['auth-open']) els['auth-open'].style.display = '';
    setDialogCode('');
    setDialogState('正在请求授权码…');
    if (!els['auth-dialog'].open) els['auth-dialog'].showModal();

    requestDeviceCode(provider).then(function (data) {
      if (!data || !data.device_code || !data.user_code) {
        setDialogState('请求授权码失败：' + ((data && data.error) || '未知错误'), true);
        return;
      }
      var interval = (typeof data.interval === 'number' && data.interval > 0) ? data.interval : 5;
      var expiresAt = Date.now() + ((typeof data.expires_in === 'number' && data.expires_in > 0) ? data.expires_in * 1000 : 300000);
      setDialogCode(data.user_code);
      setDialogState('请在授权页面输入上面的验证码，然后等待自动登录。');
      active = {
        provider: provider,
        deviceCode: data.device_code,
        verificationUri: data.verification_uri,
        interval: interval,
        expiresAt: expiresAt,
        closed: false
      };
      startPolling();
    }).catch(function () {
      setDialogState('网络错误，无法请求授权码，请重试。', true);
    });
  }

  function startPolling() {
    var flow = active;
    if (!flow) return;

    flow.interval = Math.min(flow.interval, 30);
    setTimeout(function tick() {
      if (!active || active !== flow || flow.closed) return;
      if (Date.now() > flow.expiresAt) {
        setDialogState('验证码已过期，请关闭后重新登录。', true);
        return;
      }
      pollAccessToken(flow.provider, flow.deviceCode).then(function (data) {
        if (flow.closed) return;
        var r = interpretPoll(data);
        if (r.done) {
          setDialogState('已授权，正在获取账号信息…');
          fetchUserInfo(flow.provider, r.token).then(function (user) {
            saveSession(user);
            flow.closed = true;
            active = null;
            closeDialog();
            renderAccount();
          }).catch(function () {
            // token 有效但用户信息接口失败：仍以最小身份登录
            saveSession({ provider: flow.provider, uid: '', nickname: flow.provider === 'github' ? 'GitHub 用户' : 'LittleSkin 用户', avatar: '' });
            flow.closed = true;
            active = null;
            closeDialog();
            renderAccount();
          });
        } else if (r.wait) {
          if (r.slowDown) flow.interval = flow.interval + 5;
          setTimeout(tick, flow.interval * 1000);
        } else if (r.error === 'expired') {
          setDialogState('验证码已过期，请关闭后重新登录。', true);
        } else if (r.error === 'denied') {
          setDialogState('你已取消授权。', true);
        } else {
          setDialogState('登录失败：' + r.error, true);
        }
      }).catch(function () {
        if (flow.closed) return;
        setDialogState('网络错误，轮询中断，请重试。', true);
      });
    }, flow.interval * 1000);
  }

  function closeDialog() {
    if (active) active.closed = true;
    active = null;
    if (els['auth-dialog'] && els['auth-dialog'].open) els['auth-dialog'].close();
  }

  function copyCode() {
    var code = els['auth-code'] ? els['auth-code'].textContent : '';
    if (!code) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).catch(function () {});
    }
    setDialogState('验证码已复制，请在授权页面粘贴。');
  }

  /* ======================= 对外身份接口 ======================= */

  window.__AUTH__ = {
    isLoggedIn: function () { return !!getSession(); },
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

    if (els['auth-github']) els['auth-github'].addEventListener('click', function () {
      if (!CONFIG.github.clientId || !CONFIG.workerUrl) {
        setDialogState('GitHub 登录尚未配置，请先填入 Client ID 与 Worker 地址。', true);
        if (!els['auth-dialog'].open) els['auth-dialog'].showModal();
        return;
      }
      openDialog('github');
    });
    if (els['auth-littleskin']) els['auth-littleskin'].addEventListener('click', function () {
      if (!CONFIG.littleskin.clientId || !CONFIG.workerUrl) {
        setDialogState('LittleSkin 登录尚未配置，请先填入客户端 ID 与 Worker 地址。', true);
        if (!els['auth-dialog'].open) els['auth-dialog'].showModal();
        return;
      }
      openDialog('littleskin');
    });
    if (els['auth-logout']) els['auth-logout'].addEventListener('click', function () {
      window.__AUTH__.logout();
    });
    if (els['auth-open']) els['auth-open'].addEventListener('click', function () {
      if (active && active.verificationUri) {
        window.open(active.verificationUri, '_blank', 'noopener');
      }
    });
    if (els['auth-copy']) els['auth-copy'].addEventListener('click', copyCode);
    if (els['auth-close']) els['auth-close'].addEventListener('click', closeDialog);
    if (els['auth-dialog']) {
      els['auth-dialog'].addEventListener('close', function () { closeDialog(); });
      els['auth-dialog'].addEventListener('cancel', function (e) { e.preventDefault(); closeDialog(); });
    }

    renderAccount();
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
      workerPath: workerPath,
      buildDeviceBody: buildDeviceBody,
      buildPollBody: buildPollBody,
      interpretPoll: interpretPoll,
      normalizeUser: normalizeUser
    };
  }
})();
