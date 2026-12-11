/*!
 * 意图镜 IntentLens · 浏览器埋点 SDK（零依赖，单文件）
 *
 *   <script src="/intent-beacon.js"></script>
 *   <script>
 *     IntentLens.init({ endpoint: 'http://127.0.0.1:18888', token: '<ingestToken>', app: 'shunshou' });
 *     IntentLens.page('账本');                       // 记录一次页面进入
 *     IntentLens.track('ui.click', { target: '记一笔' });
 *     IntentLens.track({ kind: 'ui.form.submit', domain: 'ledger', target: '新增支出', payload: { amountCents: 1850 } });
 *   </script>
 *
 * 队列存在 localStorage，最多 200 条；页面隐藏时用 keepalive fetch 兜底发送。
 * 只上报「发生了什么」，不抓输入框内容——需要记录字段时请调用方自己决定传什么。
 */
(function (global) {
  'use strict';

  var VERSION = '0.1.0';
  var QUEUE_KEY = 'intent-lens.queue.v1';
  var MAX_QUEUE = 200;
  var state = {
    endpoint: '',
    token: '',
    app: 'unknown',
    session: '',
    sampleRate: 1,
    debug: false,
    flushIntervalMs: 5000,
    autoPage: false,
    queue: [],
    timer: null,
    flushing: false,
    installed: false,
  };

  function nowIso() {
    return new Date().toISOString();
  }

  function randomId() {
    return 'evt_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function log() {
    if (!state.debug || typeof console === 'undefined') return;
    console.log.apply(console, ['[IntentLens]'].concat(Array.prototype.slice.call(arguments)));
  }

  function loadQueue() {
    try {
      var raw = global.localStorage.getItem(QUEUE_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      state.queue = Array.isArray(parsed) ? parsed.slice(-MAX_QUEUE) : [];
    } catch (error) {
      state.queue = [];
    }
  }

  function saveQueue() {
    try {
      global.localStorage.setItem(QUEUE_KEY, JSON.stringify(state.queue.slice(-MAX_QUEUE)));
    } catch (error) {
      /* 存储满了就只保留内存队列。 */
    }
  }

  function enqueue(event) {
    state.queue.push(event);
    if (state.queue.length > MAX_QUEUE) state.queue = state.queue.slice(-MAX_QUEUE);
    saveQueue();
    if (state.queue.length >= 10) flush(false);
  }

  function removeBatch(ids) {
    var set = {};
    for (var i = 0; i < ids.length; i += 1) set[ids[i]] = true;
    state.queue = state.queue.filter(function (event) { return !set[event.id]; });
    saveQueue();
  }

  function normalize(input, data) {
    if (typeof input === 'string') {
      var payload = data && typeof data === 'object' ? data.payload || {} : {};
      return {
        kind: input,
        domain: (data && data.domain) || null,
        target: (data && data.target) || '',
        payload: payload,
      };
    }
    if (!input || typeof input !== 'object') return null;
    return {
      kind: String(input.kind || ''),
      domain: input.domain || null,
      target: input.target ? String(input.target).slice(0, 200) : '',
      payload: input.payload && typeof input.payload === 'object' ? input.payload : {},
    };
  }

  function track(input, data) {
    var normalized = normalize(input, data);
    if (!normalized || !normalized.kind || normalized.kind.indexOf('.') < 0) {
      log('忽略非法事件', input);
      return null;
    }
    if (state.sampleRate < 1 && Math.random() > state.sampleRate) return null;
    var event = {
      id: randomId(),
      app: state.app,
      session: state.session,
      source: normalized.kind.split('.')[0],
      kind: normalized.kind,
      domain: normalized.domain,
      target: normalized.target,
      actor: 'user',
      occurredAt: nowIso(),
      payload: normalized.payload,
      schemaVersion: 1,
    };
    enqueue(event);
    return event.id;
  }

  function page(name, extra) {
    return track({
      kind: 'ui.route.enter',
      domain: (extra && extra.domain) || 'app',
      target: String(name || 'unknown').slice(0, 120),
      payload: extra && extra.payload ? extra.payload : {},
    });
  }

  function flush(useBeacon) {
    if (state.flushing || !state.endpoint || !state.token || !state.queue.length) return;
    var batch = state.queue.slice(0, 100);
    var ids = batch.map(function (event) { return event.id; });
    var url = state.endpoint.replace(/\/+$/, '') + '/api/events';
    var body = JSON.stringify({ app: state.app, events: batch });

    if (typeof global.fetch !== 'function') return;
    state.flushing = true;
    global.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + state.token },
      body: body,
      keepalive: Boolean(useBeacon),
    }).then(function (response) {
      if (response.ok) {
        removeBatch(ids);
        log('已发送', batch.length, '条');
      } else {
        log('上报被拒绝', response.status, '，保留队列等下一轮');
      }
    }).catch(function (error) {
      log('上报异常，保留队列', error && error.message);
    }).finally(function () {
      state.flushing = false;
    });
  }

  function installLifecycle() {
    if (state.installed) return;
    state.installed = true;
    if (typeof global.document !== 'undefined') {
      global.document.addEventListener('visibilitychange', function () {
        if (global.document.visibilityState === 'hidden') flush(true);
      });
      global.addEventListener('pagehide', function () { flush(true); });
    }
    state.timer = global.setInterval(function () {
      if (state.queue.length) flush(false);
    }, state.flushIntervalMs);
  }

  function patchHistory() {
    if (!state.autoPage || typeof global.history === 'undefined') return;
    var push = global.history.pushState;
    var replace = global.history.replaceState;
    function after() {
      if (typeof global.location !== 'undefined') page(global.location.pathname);
    }
    global.history.pushState = function () {
      var result = push.apply(global.history, arguments);
      after();
      return result;
    };
    global.history.replaceState = function () {
      var result = replace.apply(global.history, arguments);
      after();
      return result;
    };
    global.addEventListener('popstate', after);
  }

  function init(options) {
    options = options || {};
    state.endpoint = String(options.endpoint || '').replace(/\/+$/, '');
    state.token = String(options.token || '');
    state.app = String(options.app || 'unknown');
    state.session = String(options.session || (global.navigator ? 'web-' + (global.navigator.userAgent.length % 97) : 'web'));
    state.sampleRate = typeof options.sampleRate === 'number' ? Math.max(0, Math.min(1, options.sampleRate)) : 1;
    state.debug = Boolean(options.debug);
    state.flushIntervalMs = Number(options.flushIntervalMs) || 5000;
    state.autoPage = options.autoPage !== false;
    loadQueue();
    installLifecycle();
    patchHistory();
    track({ kind: 'ui.session.start', domain: 'app', target: state.app, payload: { sdk: VERSION } });
    log('已启动', { endpoint: state.endpoint, app: state.app, queued: state.queue.length });
  }

  var api = {
    version: VERSION,
    init: init,
    track: track,
    page: page,
    flush: flush,
    pending: function () { return state.queue.length; },
  };

  if (typeof module === 'object' && module.exports) module.exports = api;
  global.IntentLens = api;
})(typeof window !== 'undefined' ? window : globalThis);
