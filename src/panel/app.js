(() => {
  'use strict';

  const TOKEN_KEY = 'intent-lens.token';
  const KIND_LABELS = {
    'ui.session.start': '打开应用', 'ui.session.end': '离开应用', 'ui.route.enter': '进入页面',
    'ui.click': '点击', 'ui.input': '输入', 'ui.form.submit': '提交表单', 'ui.form.abandon': '放弃填写',
    'ui.search': '搜索', 'ui.error': '遇到报错',
    'data.create': '新增数据', 'data.update': '修改数据', 'data.delete': '删除数据',
    'system.payment': '付款通知', 'system.notification': '系统通知', 'system.calendar': '日历同步', 'system.usage': '使用记录',
    'system.app': '应用切换', 'agent.call': '助手调用', 'engine.baseline': '建立基线', 'engine.warning': '引擎告警',
  };
  const DOMAIN_LABELS = {
    ledger: '账本', schedule: '日程', focus: '专注', trip: '旅记', countdown: '倒计时',
    course: '课程', workplace: '兼职单位', service: '校园服务', assistant: '助手', system: '系统', app: '应用',
    social: '社交', video: '视频', work: '工作', device: '电脑',
  };
  const TRIGGER_LABELS = {
    burst: '突发操作', sequence: '重复序列', residue: '未完成操作', quiet: '静默梳理',
    daily: '每日复盘', morning: '早间梳理', manual: '手动分析',
  };
  const STATUS_LABELS = { new: '新', accepted: '已采纳', dismissed: '已忽略' };

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    config: null,
    stats: null,
    events: [],
    windows: [],
    candidates: [],
    tab: 'events',
    filter: '',
    source: '',
    expanded: new Set(),
    eventDetail: null,
    timer: null,
    settingsFilled: false,
    busy: false,
  };

  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const num = (value) => new Intl.NumberFormat('zh-CN').format(Number(value) || 0);

  function timeText(stamp, withDate = false) {
    if (!stamp) return '—';
    const date = new Date(stamp);
    const options = { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' };
    if (withDate) Object.assign(options, { month: '2-digit', day: '2-digit' });
    return new Intl.DateTimeFormat('zh-CN', options).format(date);
  }

  function kindLabel(kind) { return KIND_LABELS[kind] || kind; }
  function domainLabel(domain) { return DOMAIN_LABELS[domain] || domain || '通用'; }

  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}), Authorization: `Bearer ${state.token}` };
    const init = { ...options, headers };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    const response = await fetch(path, init);
    if (response.status === 401) {
      signOut('token 不正确或已失效，请重新输入。');
      throw new Error('unauthorized');
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok !== true) {
      throw new Error(data?.message || data?.error || `请求失败：${response.status}`);
    }
    return data;
  }

  function signOut(message) {
    localStorage.removeItem(TOKEN_KEY);
    state.token = '';
    stopPolling();
    $('app').hidden = true;
    $('gate').hidden = false;
    $('gate-error').hidden = false;
    $('gate-error').textContent = message || '';
    $('gate-token').value = '';
    $('gate-token').focus();
  }

  async function boot() {
    $('gate').hidden = true;
    $('app').hidden = false;
    try {
      await refreshAll();
      startPolling();
    } catch (error) {
      if (error.message !== 'unauthorized') {
        $('gate').hidden = false;
        $('app').hidden = true;
        $('gate-error').hidden = false;
        $('gate-error').textContent = `加载失败：${error.message}`;
      }
    }
  }

  async function refreshAll() {
    const [config, stats, events, windows, candidates] = await Promise.all([
      api('/api/config'),
      api('/api/stats?hours=24'),
      api('/api/events?limit=150'),
      api('/api/windows?limit=40'),
      api('/api/candidates?status=all&limit=60'),
    ]);
    state.config = config.config;
    state.stats = stats;
    state.events = events.events;
    state.windows = windows.windows;
    state.candidates = candidates.candidates;
    render();
    if (!state.settingsFilled) {
      fillSettings();
      state.settingsFilled = true;
    }
  }

  async function refreshLists() {
    const [config, stats, events, windows, candidates] = await Promise.all([
      api('/api/config'),
      api('/api/stats?hours=24'),
      api('/api/events?limit=150'),
      api('/api/windows?limit=40'),
      api('/api/candidates?status=all&limit=60'),
    ]);
    state.config = config.config;
    state.stats = stats;
    state.events = events.events;
    state.windows = windows.windows;
    state.candidates = candidates.candidates;
    render();
  }

  function startPolling() {
    stopPolling();
    state.timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (!$('event-live').checked) return;
      refreshLists().catch((error) => {
        if (error.message !== 'unauthorized') console.warn('刷新失败', error);
      });
    }, 6000);
  }

  function stopPolling() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  /* ---------- 渲染 ---------- */

  function render() {
    renderPills();
    renderStats();
    renderEvents();
    renderWindows();
    renderCandidates();
    renderRuntime();
  }

  function renderPills() {
    const config = state.config;
    if (!config) return;
    const modelOk = config.model.enabled && config.model.model;
    const shunshou = config.adapters?.shunshouFiles;
    const adapterStatus = (config.runtime?.adapters || []).find((item) => item.name === 'shunshou');
    const adapterClass = !shunshou?.enabled ? '' : !adapterStatus ? '' : adapterStatus.exists ? 'ok' : 'warn';
    const adapterText = !shunshou?.enabled ? '未启用' : !adapterStatus ? '未启动' : adapterStatus.exists ? '在线' : '目录缺失';
    const scheduler = config.runtime?.scheduler;
    const pills = [
      `<span class="pill ${modelOk ? 'ok' : 'warn'}"><i></i>模型 ${modelOk ? esc(config.model.model) : '未配置'}</span>`,
      `<span class="pill ${adapterClass}"><i></i>顺手采集 ${adapterText}</span>`,
      `<span class="pill ${scheduler?.running ? 'ok' : ''}"><i></i>调度 ${scheduler?.running ? '运行中' : '已停止'}</span>`,
      `<span class="pill"><i></i>${num(state.stats?.events24h)} 条 / 24h</span>`,
    ];
    $('pills').innerHTML = pills.join('');
  }

  function renderStats() {
    const stats = state.stats || {};
    const cost = Number(stats.estimatedCost24h || 0);
    const items = [
      ['24h 事件', num(stats.events24h), 'accent'],
      ['24h 分析', num(stats.analyses24h), ''],
      ['失败', num(stats.failures24h), stats.failures24h ? 'warn' : ''],
      ['24h 候选', num(stats.candidates24h), ''],
      ['预估 token', num(stats.estimatedTokens24h), ''],
      ['预估费用', cost > 0 ? `¥${cost.toFixed(4)}` : '未配置单价', ''],
    ];
    $('stats').innerHTML = items.map(([label, value, cls]) => (
      `<div class="stat ${cls}"><b>${esc(value)}</b><span>${esc(label)}</span></div>`
    )).join('');
  }

  function matchesFilter(event) {
    if (state.source && event.source !== state.source) return false;
    if (!state.filter) return true;
    const needle = state.filter.toLowerCase();
    return [event.kind, event.domain, event.target, event.payload && JSON.stringify(event.payload)]
      .filter(Boolean).some((field) => String(field).toLowerCase().includes(needle));
  }

  function renderEvents() {
    const list = $('event-list');
    const rows = state.events.filter(matchesFilter);
    $('event-count').textContent = `显示 ${rows.length} / ${state.events.length} 条`;
    if (!rows.length) {
      list.innerHTML = '<div class="empty">还没有事件。启动顺手或向 /api/events 推几条，就会出现在这里。</div>';
      return;
    }
    const html = [];
    for (const event of rows) {
      const expanded = state.expanded.has(event.id);
      html.push(`<div class="event-row" data-event="${esc(event.id)}">
        <span class="time">${esc(timeText(event.occurredAt))}</span>
        <span class="kind"><span class="badge ${esc(event.source)}">${esc(kindLabel(event.kind))}</span></span>
        <span class="target">${esc(event.target || event.kind)}<em>${esc(domainLabel(event.domain))} · ${esc(event.app)}</em></span>
        <span class="id">${esc(event.id)}</span>
      </div>`);
      if (expanded) {
        html.push(`<div class="event-detail"><pre>${esc(JSON.stringify({
          id: event.id, kind: event.kind, source: event.source, domain: event.domain,
          target: event.target, session: event.session, actor: event.actor,
          occurredAt: new Date(event.occurredAt).toISOString(), payload: event.payload,
        }, null, 2))}</pre></div>`);
      }
    }
    list.innerHTML = html.join('');
  }

  function renderWindows() {
    const list = $('window-list');
    if (!state.windows.length) {
      list.innerHTML = '<div class="empty">还没有窗口。规则命中（突发事件、重复序列、表单放弃、到点复盘）后才会建窗，避免无谓调用模型。</div>';
      return;
    }
    list.innerHTML = state.windows.map((window) => {
      const badgeClass = window.status === 'analyzed' ? 'data' : window.status === 'failed' ? 'system' : 'engine';
      return `<div class="window-row">
        <div>
          <div class="trigger">${esc(TRIGGER_LABELS[window.trigger] || window.trigger)} <span class="badge ${badgeClass}">${esc(window.status)}</span></div>
          <div class="when">${esc(timeText(window.fromAt, true))} → ${esc(timeText(window.toAt, true))}</div>
        </div>
        <div class="meta">${num(window.eventCount)} 条事件</div>
        <button class="ghost" data-analyze="${esc(window.id)}">再分析一次</button>
      </div>`;
    }).join('');
  }

  function renderCandidates() {
    const list = $('candidate-list');
    const showAll = $('candidate-all').checked;
    const rows = state.candidates.filter((item) => showAll || item.status === 'new');
    $('candidate-count').textContent = `共 ${state.candidates.length} 条候选`;
    if (!rows.length) {
      list.innerHTML = '<div class="empty">还没有候选意图。等一次分析跑完，或者去窗口页手动分析一个。</div>';
      return;
    }
    list.innerHTML = rows.map((item) => {
      const percent = Math.round((item.confidence || 0) * 100);
      const action = item.suggestedAction || {};
      const evidence = (item.evidence || []).map((id) => `<button class="chip" data-evidence="${esc(id)}">${esc(id)}</button>`).join('');
      const detail = state.eventDetail && item.evidence?.includes(state.eventDetail.id)
        ? `<div class="event-detail" style="border-radius:8px;border:1px solid var(--line)"><pre>${esc(JSON.stringify(state.eventDetail, null, 2))}</pre></div>`
        : '';
      return `<article class="candidate ${esc(item.status)}">
        <div class="candidate-head">
          <b>${esc(item.label || item.intent)}</b>
          <code>${esc(item.intent)}</code>
          <span class="confidence">${percent}%</span>
        </div>
        <div class="bar"><i style="width:${Math.max(2, percent)}%"></i></div>
        <div class="rationale">${esc(item.rationale || '没有给出理由')}</div>
        ${action.label ? `<div class="suggested">建议：<b>${esc(action.label)}</b>${action.target ? ` · ${esc(action.target)}` : ''}</div>` : ''}
        <div class="evidence">${evidence || '<span class="suggested">无证据</span>'}</div>
        ${detail}
        <div class="candidate-actions">
          <button class="ghost" data-feedback="useful" data-id="${esc(item.id)}">有用</button>
          <button class="ghost" data-feedback="not" data-id="${esc(item.id)}">没用</button>
          <button class="ghost" data-feedback="dismiss" data-id="${esc(item.id)}">忽略</button>
          <span class="suggested">${esc(STATUS_LABELS[item.status] || item.status)}</span>
        </div>
      </article>`;
    }).join('');
  }

  function renderRuntime() {
    const config = state.config;
    if (!config) return;
    const runtime = config.runtime || {};
    const scheduler = runtime.scheduler || {};
    const adapters = runtime.adapters || [];
    const rows = [
      ['版本', runtime.version || config.version],
      ['运行时长', `${num(runtime.uptimeSeconds)} 秒`],
      ['调度', scheduler.running ? '运行中' : '已停止'],
      ['上次分析', scheduler.state?.lastAnalysisAt ? timeText(scheduler.state.lastAnalysisAt, true) : '—'],
      ['正在分析', num(runtime.analyzerInFlight)],
      ['数据目录', config.dataDir],
    ];
    const adapterHtml = adapters.map((adapter) => {
      const detail = adapter.name === 'shunshou'
        ? `${adapter.exists ? '目录在线' : '目录缺失'} · 已发 ${num(adapter.emitted)} 条`
        : `${adapter.sources?.length ?? 0} 个文件`;
      const error = adapter.lastError ? `<div><span>最近错误</span><b style="color:var(--rose)">${esc(adapter.lastError)}</b></div>` : '';
      return `<div><span>适配器 ${esc(adapter.name)}</span><b>${esc(detail)}</b></div>${error}`;
    }).join('');
    $('runtime').innerHTML = rows.map(([label, value]) => `<div><span>${esc(label)}</span><b>${esc(value)}</b></div>`).join('') +
      adapterHtml +
      `<div><span>模型地址</span><b>${esc(config.model.baseUrl || '—')}</b></div>`;
  }

  function fillSettings() {
    const config = state.config;
    if (!config) return;
    $('model-enabled').checked = Boolean(config.model.enabled);
    $('model-base').value = config.model.baseUrl || '';
    $('model-name').value = config.model.model || '';
    $('model-key').value = '';
    $('model-temperature').value = config.model.temperature;
    $('model-maxtokens').value = config.model.maxTokens;
    $('model-timeout').value = config.model.timeoutMs;
    $('rule-burst').value = config.rules.burstMinEvents;
    $('rule-burst-window').value = config.rules.burstWindowMinutes;
    $('rule-gap').value = config.rules.minGapMinutes;
    $('rule-max-hour').value = config.rules.maxPerHour;
    $('rule-max-events').value = config.rules.maxEventsPerPrompt;
    $('rule-quiet').value = config.rules.quietMaxMinutes;
    $('rule-daily').value = config.rules.dailyAt;
    $('rule-morning').value = config.rules.morningAt;
    $('retention-days').value = config.retentionDays;
    $('privacy-redact').checked = Boolean(config.privacy.redactBeforeModel);
    $('adapter-shunshou').checked = Boolean(config.adapters?.shunshouFiles?.enabled);
    $('adapter-dir').value = config.adapters?.shunshouFiles?.dir || '';
    $('adapter-poll').value = config.adapters?.shunshouFiles?.pollMs || 15000;
    $('adapter-app').value = config.adapters?.shunshouFiles?.app || 'shunshou';
    $('taxonomy').value = JSON.stringify(config.taxonomy || [], null, 2);
  }

  /* ---------- 交互 ---------- */

  function switchTab(tab) {
    state.tab = tab;
    for (const button of document.querySelectorAll('#tabs button')) {
      button.classList.toggle('active', button.dataset.tab === tab);
    }
    for (const name of ['events', 'windows', 'candidates', 'settings']) {
      $(`panel-${name}`).hidden = name !== tab;
    }
    if (tab === 'settings') {
      fillSettings();
    }
  }

  async function analyzeWindow(id) {
    try {
      const result = await api('/api/analyze', { method: 'POST', body: { windowId: id } });
      await refreshLists();
      const count = (result.candidates?.length ?? 0) + (result.merged?.length ?? 0);
      $('event-count').textContent = `分析完成：${count} 条候选（耗时 ${result.latencyMs ?? '—'}ms）`;
    } catch (error) {
      if (error.message !== 'unauthorized') alert(`分析失败：${error.message}`);
    }
  }

  async function sendFeedback(id, verdict) {
    try {
      await api(`/api/candidates/${encodeURIComponent(id)}/feedback`, { method: 'POST', body: { verdict } });
      await refreshLists();
    } catch (error) {
      if (error.message !== 'unauthorized') alert(`操作失败：${error.message}`);
    }
  }

  async function showEvidence(id) {
    try {
      const result = await api(`/api/events/${encodeURIComponent(id)}`);
      state.eventDetail = result.event;
      renderCandidates();
    } catch (error) {
      if (error.message !== 'unauthorized') alert(`取事件失败：${error.message}`);
    }
  }

  function collectSettings() {
    let taxonomy;
    try {
      taxonomy = JSON.parse($('taxonomy').value);
    } catch (error) {
      throw new Error(`意图表不是合法 JSON：${error.message}`);
    }
    if (!Array.isArray(taxonomy) || taxonomy.length === 0) throw new Error('意图表至少要有 1 项。');
    return {
      model: {
        enabled: $('model-enabled').checked,
        baseUrl: $('model-base').value.trim(),
        model: $('model-name').value.trim(),
        apiKey: $('model-key').value,
        temperature: Number($('model-temperature').value),
        maxTokens: Number($('model-maxtokens').value),
        timeoutMs: Number($('model-timeout').value),
      },
      rules: {
        burstMinEvents: Number($('rule-burst').value),
        burstWindowMinutes: Number($('rule-burst-window').value),
        minGapMinutes: Number($('rule-gap').value),
        maxPerHour: Number($('rule-max-hour').value),
        maxEventsPerPrompt: Number($('rule-max-events').value),
        quietMaxMinutes: Number($('rule-quiet').value),
        dailyAt: $('rule-daily').value.trim(),
        morningAt: $('rule-morning').value.trim(),
      },
      privacy: { redactBeforeModel: $('privacy-redact').checked },
      adapters: {
        shunshouFiles: {
          enabled: $('adapter-shunshou').checked,
          dir: $('adapter-dir').value.trim(),
          pollMs: Number($('adapter-poll').value),
          app: $('adapter-app').value.trim(),
        },
      },
      retentionDays: Number($('retention-days').value),
      taxonomy,
    };
  }

  async function saveSettings(event) {
    event.preventDefault();
    const status = $('settings-status');
    status.textContent = '正在保存…';
    status.classList.remove('error');
    try {
      const patch = collectSettings();
      const result = await api('/api/config', { method: 'PUT', body: patch });
      state.config = result.config;
      fillSettings();
      render();
      status.textContent = '已保存，新配置立即生效。';
    } catch (error) {
      status.textContent = error.message;
      status.classList.add('error');
    }
  }

  async function testModel() {
    const status = $('model-status');
    status.textContent = '正在测试…';
    status.classList.remove('error');
    try {
      const result = await api('/api/model/test', { method: 'POST' });
      status.textContent = `模型在线 · ${result.latencyMs}ms · ${result.reply || ''}`;
    } catch (error) {
      status.textContent = `测试失败：${error.message}`;
      status.classList.add('error');
    }
  }

  async function clearData() {
    if (!confirm('确定清空全部事件、窗口、候选与采集基线？这一步不可恢复。')) return;
    const status = $('clear-status');
    status.textContent = '正在清空…';
    try {
      await api('/api/data', { method: 'DELETE', body: { scope: 'all' } });
      status.textContent = '已清空，采集会重新建立基线。';
      await refreshLists();
    } catch (error) {
      status.textContent = error.message;
    }
  }

  function bind() {
    $('gate-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const token = $('gate-token').value.trim();
      if (!token) return;
      localStorage.setItem(TOKEN_KEY, token);
      state.token = token;
      $('gate-error').hidden = true;
      boot();
    });
    $('signout').addEventListener('click', () => signOut('已退出，token 已从本机清除。'));
    $('refresh').addEventListener('click', () => {
      refreshLists().catch((error) => {
        if (error.message !== 'unauthorized') alert(`刷新失败：${error.message}`);
      });
    });
    for (const button of document.querySelectorAll('#tabs button')) {
      button.addEventListener('click', () => switchTab(button.dataset.tab));
    }
    $('event-filter').addEventListener('input', (event) => {
      state.filter = event.target.value.trim();
      renderEvents();
    });
    $('event-source').addEventListener('change', (event) => {
      state.source = event.target.value;
      renderEvents();
    });
    $('event-live').addEventListener('change', () => {
      if ($('event-live').checked) startPolling();
      else stopPolling();
    });
    $('event-list').addEventListener('click', (event) => {
      const row = event.target.closest('[data-event]');
      if (!row) return;
      const id = row.dataset.event;
      if (state.expanded.has(id)) state.expanded.delete(id);
      else state.expanded.add(id);
      renderEvents();
    });
    $('window-list').addEventListener('click', (event) => {
      const button = event.target.closest('[data-analyze]');
      if (button) analyzeWindow(button.dataset.analyze);
    });
    $('candidate-list').addEventListener('click', (event) => {
      const feedback = event.target.closest('[data-feedback]');
      if (feedback) {
        sendFeedback(feedback.dataset.id, feedback.dataset.feedback);
        return;
      }
      const evidence = event.target.closest('[data-evidence]');
      if (evidence) showEvidence(evidence.dataset.evidence);
    });
    $('candidate-all').addEventListener('change', renderCandidates);
    $('settings-form').addEventListener('submit', saveSettings);
    $('model-test').addEventListener('click', testModel);
    $('clear-data').addEventListener('click', clearData);
  }

  bind();
  if (state.token) boot();
  else {
    $('gate').hidden = false;
    $('gate-token').focus();
  }
})();
