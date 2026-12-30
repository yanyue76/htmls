/* 玩家建议反馈：提交到 FormSubmit AJAX 端点，无需后端与登录。
   ENDPOINT 使用 FormSubmit 提供的随机字符串，避免在页面源码中暴露真实邮箱。 */
(function () {
  'use strict';
  var CONFIG = {
    endpoint: 'https://formsubmit.co/ajax/97497818290638613b707c600c711ffe',
    subject: '特斯拉游玩沙盒 · 玩家建议',
    maxLength: 500,
    cooldownMs: 60000,
    cooldownMax: 2
  };

  var dialog = document.getElementById('feedback-dialog');
  var openBtn = document.getElementById('feedback-open');
  var closeBtn = document.getElementById('feedback-close');
  var cancelBtn = document.getElementById('feedback-cancel');
  var form = document.getElementById('feedback-form');
  var nickEl = document.getElementById('feedback-nickname');
  var msgEl = document.getElementById('feedback-message');
  var honeyEl = document.getElementById('feedback-honey');
  var countEl = document.getElementById('feedback-count');
  var statusEl = document.getElementById('feedback-status');
  var submitBtn = document.getElementById('feedback-submit');
  if (!dialog || !openBtn || !form || !msgEl || !submitBtn) return;

  var pending = false;
  var timer = null;

  function setStatus(text, isError) {
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.setAttribute('data-error', isError ? 'true' : 'false');
  }

  function updateCount() {
    if (countEl) countEl.textContent = msgEl.value.length + ' / ' + CONFIG.maxLength;
  }

  function recentSubmits() {
    try {
      var arr = JSON.parse(localStorage.getItem('roadster-feedback-times') || '[]');
      var now = Date.now();
      return (Array.isArray(arr) ? arr : []).filter(function (t) {
        return typeof t === 'number' && now - t < CONFIG.cooldownMs;
      });
    } catch (e) {
      return [];
    }
  }

  function recordSubmit() {
    try {
      var list = recentSubmits();
      list.push(Date.now());
      localStorage.setItem('roadster-feedback-times', JSON.stringify(list));
    } catch (e) {}
  }

  function open() {
    msgEl.value = '';
    setStatus('');
    updateCount();
    if (!dialog.open) dialog.showModal();
    setTimeout(function () {
      try { msgEl.focus({ preventScroll: true }); } catch (e) { msgEl.focus(); }
    }, 0);
  }

  function close() {
    if (dialog.open) dialog.close();
  }

  openBtn.addEventListener('click', open);
  if (closeBtn) closeBtn.addEventListener('click', close);
  if (cancelBtn) cancelBtn.addEventListener('click', close);
  msgEl.addEventListener('input', updateCount);

  /* 事件在 dialog 内冒泡时被截断，避免误传至 main.js 的全局驾驶键盘监听。
     不使用捕获阶段 stopPropagation，否则输入框本身也收不到按键。 */
  ['keydown', 'keyup', 'keypress'].forEach(function (type) {
    dialog.addEventListener(type, function (e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      e.stopPropagation();
    });
  });
  ['pointerdown', 'pointerup', 'touchstart', 'wheel'].forEach(function (type) {
    dialog.addEventListener(type, function (e) { e.stopPropagation(); });
  });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (pending) return;
    var text = String(msgEl.value || '').trim();
    var nickname = String(nickEl ? nickEl.value || '' : '').trim().slice(0, 20);
    if (text.length < 2) {
      setStatus('建议内容至少需要 2 个字。', true);
      msgEl.focus();
      return;
    }
    if (text.length > CONFIG.maxLength) {
      setStatus('建议内容请控制在 ' + CONFIG.maxLength + ' 字以内。', true);
      return;
    }
    if (honeyEl && honeyEl.value) {
      setStatus('已收到，谢谢你的建议！');
      form.reset();
      updateCount();
      return;
    }
    if (recentSubmits().length >= CONFIG.cooldownMax) {
      setStatus('提交太频繁，请稍后再试。', true);
      return;
    }

    pending = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '发送中…';
    setStatus('');

    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timeout = setTimeout(function () { if (controller) controller.abort(); }, 12000);
    var identity = (window.__AUTH__ && window.__AUTH__.getIdentity()) || null;
    var payload = {
      _subject: CONFIG.subject,
      _template: 'table',
      _captcha: false,
      _url: location.href,
      nickname: nickname || '匿名玩家',
      account: identity ? ((identity.provider === 'github' ? 'GitHub' : 'LittleSkin') + ' · ' + identity.nickname) : '未登录',
      message: text
    };

    fetch(CONFIG.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error((data && data.message) || '发送失败');
        /* FormSubmit 首次提交会返回 success:"false" 并附带激活邮件提示，视作提交成功 */
        var msg = String((data && data.message) || '');
        var activated = /activat/i.test(msg);
        var ok = data && (data.success === 'true' || data.success === true || activated);
        if (!ok) throw new Error(msg || '发送失败');
        return data;
      });
    }).then(function () {
      recordSubmit();
      form.reset();
      updateCount();
      setStatus('已收到，谢谢你的建议！', false);
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { close(); }, 1200);
    }).catch(function (err) {
      setStatus(err && err.name === 'AbortError' ? '发送超时，请稍后再试。' : '发送失败，请检查网络后重试。', true);
    }).finally(function () {
      clearTimeout(timeout);
      pending = false;
      submitBtn.disabled = false;
      submitBtn.textContent = '发送建议';
    });
  });
})();
