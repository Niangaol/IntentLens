(() => {
  'use strict';

  const TOKEN_KEY = 'intent-lens.token';
  const DEMO_TOKEN_KEY = 'intent-lens.demo.token';
  const BLOCKED_LABELS = {
    no_events: '尚无待分析事件',
    no_trigger: '未命中规则闸门',
    hourly_limit: '已达每小时调用上限',
    cooldown: '冷却中',
  };

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    meta: {
      kindLabels: {
        'ui.session.start': '打开应用', 'ui.session.end': '离开应用', 'ui.route.enter': '进入页面',
        'ui.click': '点击', 'ui.input': '输入', 'ui.form.submit': '提交表单', 'ui.form.abandon': '放弃填写',
        'ui.search': '搜索', 'ui.error': '遇到报错',
        'data.create': '新增数据', 'data.update': '修改数据', 'data.delete': '删除数据',
        'system.payment': '付款通知', 'system.notification': '系统通知', 'system.calendar': '日历同步',
        'system.usage': '使用记录', 'system.app': '应用切换', 'agent.call': '助手调用',
        'engine.baseline': '建立基线', 'engine.warning': '引擎告警',
      },
      domainLabels: {
        ledger: '账本', schedule: '日程', focus: '专注', trip: '旅记', countdown: '倒计时',
        course: '课程', workplace: '兼职单位', service: '校园服务', assistant: '助手',
        system: '系统', app: '应用', social: '社交', video: '视频', work: '工作', device: '电脑',
      },
      triggerLabels: {
        burst: '突发操作', sequence: '重复序列', residue: '未完成操作', quiet: '静默梳理',
        daily: '每日复盘', morning: '早间梳理', manual: '手动分析',
      },
      statusLabels: { new: '新', accepted: '已采纳', dismissed: '已忽略' },
      defaultTaxonomy: [],
    },
    config: null,
    stats: null,
    gate: null,
    events: [],
    windows: [],
    candidates: [],
    insights: null,
    insightDays: 7,
    evalRuns: [],
    activeEvalReport: null,
    deliveries: [],
    tab: 'events',
    filter: '',
    source: '',
    appFilter: '',
    domainFilter: '',
    candidateStatus: 'all',
    expanded: new Set(),
    expandedWindows: new Set(),
    redactedCache: new Map(),
    eventDetail: null,
    timer: null,
    sseController: null,
    sseConnected: false,
    sseRetryMs: 2000,
    sseTimer: null,
    refreshDebounce: null,
    settingsFilled: false,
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

  function kindLabel(kind) { return state.meta.kindLabels[kind] || kind; }
  function domainLabel(domain) { return state.meta.domainLabels[domain] || domain || '通用'; }
  function triggerLabel(trigger) { return state.meta.triggerLabels[trigger] || trigger; }
  function statusLabel(status) { return state.meta.statusLabels[status] || status; }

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
    stopLive();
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
      const metaRes = await api('/api/meta').catch(() => null);
      if (metaRes) state.meta = metaRes;
      await refreshAll();
      startLive();
    } catch (error) {
      if (error.message !== 'unauthorized') {
        $('gate').hidden = false;
        $('app').hidden = true;
        $('gate-error').hidden = false;
        $('gate-error').textContent = `加载失败：${error.message}`;
      }
    }
  }

  async function fetchCoreData() {
    const [config, stats, events, windows, candidates, gate, insights, evalRuns, deliveries] = await Promise.all([
      api('/api/config'),
      api('/api/stats?hours=24'),
      api('/api/events?limit=200'),
      api('/api/windows?limit=40'),
      api('/api/candidates?status=all&limit=80'),
      api('/api/rules/status'),
      api(`/api/insights?days=${state.insightDays}`),
      api('/api/eval/runs?limit=12'),
      api('/api/deliveries?limit=15'),
    ]);
    state.config = config.config;
    state.stats = stats;
    state.events = events.events;
    state.windows = windows.windows;
    state.candidates = candidates.candidates;
    state.gate = gate.gate;
    state.insights = insights.insights;
    state.evalRuns = evalRuns.runs || [];
    state.deliveries = deliveries.deliveries || [];
    if (!state.activeEvalReport && state.evalRuns.length) {
      state.activeEvalReport = state.evalRuns[0].report;
    }
  }

  async function refreshAll() {
    await fetchCoreData();
    render();
    if (!state.settingsFilled) {
      fillSettings();
      state.settingsFilled = true;
    }
  }

  async function refreshLists() {
    await fetchCoreData();
    render();
  }

  function scheduleRefresh() {
    if (state.refreshDebounce) return;
    state.refreshDebounce = setTimeout(() => {
      state.refreshDebounce = null;
      if (document.visibilityState === 'visible' && $('event-live').checked) {
        refreshLists().catch((error) => {
          if (error.message !== 'unauthorized') console.warn('刷新失败', error);
        });
      }
    }, 300);
  }

  async function connectSSE() {
    if (!state.token || !$('event-live').checked) return;
    disconnectSSE();
    const controller = new AbortController();
    state.sseController = controller;
    try {
      const response = await fetch('/api/stream', {
        headers: { Authorization: `Bearer ${state.token}` },
        signal: controller.signal,
      });
      if (response.status === 401) {
        signOut('token 不正确或已失效，请重新输入。');
        return;
      }
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      state.sseConnected = true;
      state.sseRetryMs = 2000;
      renderPills();

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          if (!frame.trim() || frame.startsWith(':')) continue;
          const eventLine = frame.split('\n').find((line) => line.startsWith('event:'));
          const eventName = eventLine ? eventLine.slice(6).trim() : '';
          if (eventName && eventName !== 'connected') scheduleRefresh();
        }
      }
    } catch (error) {
      if (error.name === 'AbortError') return;
    } finally {
      if (state.sseController === controller) {
        state.sseController = null;
        state.sseConnected = false;
        renderPills();
        if (state.token && $('event-live').checked) {
          clearTimeout(state.sseTimer);
          state.sseTimer = setTimeout(() => { connectSSE(); }, state.sseRetryMs);
          state.sseRetryMs = Math.min(10000, state.sseRetryMs * 1.5);
        }
      }
    }
  }

  function disconnectSSE() {
    clearTimeout(state.sseTimer);
    state.sseTimer = null;
    if (state.sseController) {
      state.sseController.abort();
      state.sseController = null;
    }
    state.sseConnected = false;
  }

  function startLive() {
    stopLive();
    connectSSE();
    state.timer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !$('event-live').checked) return;
      if (state.sseConnected) return;
      refreshLists().catch((error) => {
        if (error.message !== 'unauthorized') console.warn('轮询刷新失败', error);
      });
    }, 15000);
  }

  function stopLive() {
    disconnectSSE();
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    clearTimeout(state.refreshDebounce);
    state.refreshDebounce = null;
  }

  /* ---------- 渲染 ---------- */

  function render() {
    renderPills();
    renderStats();
    renderEventFilters();
    renderEvents();
    renderGate();
    renderWindows();
    renderCandidates();
    renderInsights();
    renderEval();
    renderRuntime();
  }

  function adapterPill(adapter) {
    if (adapter.name === 'shunshou') {
      return `<span class="pill ${adapter.exists ? 'ok' : 'warn'}"><i></i>顺手 ${adapter.exists ? '在线' : '目录缺失'}</span>`;
    }
    if (adapter.name === 'vibetrace') {
      return `<span class="pill ${adapter.exists ? 'ok' : 'warn'}"><i></i>VibeTrace ${adapter.exists ? '在线' : '目录缺失'}</span>`;
    }
    if (adapter.name === 'jsonl') {
      return `<span class="pill ok"><i></i>JSONL ${adapter.sources?.length ?? 0} 源</span>`;
    }
    return `<span class="pill"><i></i>${esc(adapter.name)}</span>`;
  }

  function renderPills() {
    const config = state.config;
    if (!config) return;
    const modelOk = config.model.enabled && config.model.model;
    const activeAdapters = config.runtime?.adapters || [];
    const scheduler = config.runtime?.scheduler;
    const liveLabel = $('event-live')?.checked ? (state.sseConnected ? 'SSE 实时' : '轮询中') : '已暂停';
    const pills = [
      `<span class="pill ${state.sseConnected ? 'ok' : ''}"><i></i>${liveLabel}</span>`,
      `<span class="pill ${modelOk ? 'ok' : 'warn'}"><i></i>模型 ${modelOk ? esc(config.model.model) : '未配置'}</span>`,
      ...activeAdapters.map(adapterPill),
      `<span class="pill ${scheduler?.running ? 'ok' : ''}"><i></i>调度 ${scheduler?.running ? '运行中' : '已停止'}</span>`,
    ];
    $('pills').innerHTML = pills.join('');
  }

  function renderStats() {
    const stats = state.stats || {};
    const cost = Number(stats.estimatedCost24h || 0);
    const fb = stats.feedback || {};
    const precisionText = fb.precisionRate !== null && fb.precisionRate !== undefined
      ? `${Math.round(fb.precisionRate * 100)}%`
      : '—';
    const precisionSub = fb.judged ? `有用 ${fb.useful} / 判 ${fb.judged}` : '暂无反馈';
    const tokenSub = stats.actualTokens24h > 0 ? '模型实报' : '按字符估算';
    const items = [
      ['24h 事件', num(stats.events24h), 'accent', `7天 ${num(stats.events7d)}`],
      ['24h 分析', num(stats.analyses24h), stats.failures24h ? 'warn' : '', stats.failures24h ? `失败 ${num(stats.failures24h)}` : '全部成功'],
      ['24h 候选', num(stats.candidates24h), '', `总计 ${num(stats.totals?.candidates)}`],
      ['反馈有用率', precisionText, fb.precisionRate >= 0.6 ? 'accent' : '', precisionSub],
      ['24h Token', num(stats.estimatedTokens24h), '', tokenSub],
      ['预估费用', cost > 0 ? `¥${cost.toFixed(4)}` : '¥0', '', cost > 0 ? '含输入输出' : '未配单价或免费'],
    ];
    $('stats').innerHTML = items.map(([label, value, cls, sub]) => (
      `<div class="stat ${cls}"><b>${esc(value)}</b><span>${esc(label)}</span><small>${esc(sub)}</small></div>`
    )).join('');
  }

  function renderEventFilters() {
    const appSelect = $('event-app');
    const domainSelect = $('event-domain');
    const apps = [...new Set(state.events.map((item) => item.app).filter(Boolean))].sort();
    const domains = [...new Set(state.events.map((item) => item.domain).filter(Boolean))].sort();
    const prevApp = state.appFilter;
    const prevDomain = state.domainFilter;
    appSelect.innerHTML = ['<option value="">全部应用</option>', ...apps.map((app) => `<option value="${esc(app)}">${esc(app)}</option>`)].join('');
    domainSelect.innerHTML = ['<option value="">全部领域</option>', ...domains.map((d) => `<option value="${esc(d)}">${esc(domainLabel(d))}</option>`)].join('');
    appSelect.value = apps.includes(prevApp) ? prevApp : '';
    domainSelect.value = domains.includes(prevDomain) ? prevDomain : '';
  }

  function matchesFilter(event) {
    if (state.source && event.source !== state.source) return false;
    if (state.appFilter && event.app !== state.appFilter) return false;
    if (state.domainFilter && event.domain !== state.domainFilter) return false;
    if (!state.filter) return true;
    const needle = state.filter.toLowerCase();
    return [event.kind, event.domain, event.target, event.app, event.payload && JSON.stringify(event.payload)]
      .filter(Boolean).some((field) => String(field).toLowerCase().includes(needle));
  }

  function renderEvents() {
    const list = $('event-list');
    const rows = state.events.filter(matchesFilter);
    $('event-count').textContent = `显示 ${rows.length} / ${state.events.length} 条`;
    if (!rows.length) {
      list.innerHTML = '<div class="empty">还没有匹配的事件。可以打开试验台点几下，或向 /api/events 推送。</div>';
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
        const redacted = state.redactedCache.get(event.id);
        const rawObj = {
          id: event.id, kind: event.kind, source: event.source, domain: event.domain,
          target: event.target, session: event.session, actor: event.actor,
          occurredAt: new Date(event.occurredAt).toISOString(), payload: event.payload,
        };
        html.push(`<div class="event-detail">
          <div class="detail-bar">
            <span class="toolbar-hint" style="margin-left:0">事件详情</span>
            <button class="ghost mini-btn" type="button" data-redact="${esc(event.id)}">${redacted ? '隐藏脱敏对比' : '查看脱敏后内容'}</button>
          </div>
          <div class="detail-split">
            <div class="detail-col"><h4>原始事件</h4><pre>${esc(JSON.stringify(rawObj, null, 2))}</pre></div>
            ${redacted ? `<div class="detail-col"><h4>发模型前脱敏视图</h4><pre>${esc(JSON.stringify({ target: redacted.target, payload: redacted.payload }, null, 2))}</pre></div>` : ''}
          </div>
        </div>`);
      }
    }
    list.innerHTML = html.join('');
  }

  function renderGate() {
    const el = $('gate-card');
    const gate = state.gate;
    if (!gate) {
      el.innerHTML = '';
      return;
    }
    const cooldownSec = Math.ceil((gate.cooldownRemainingMs || 0) / 1000);
    const cooldownText = cooldownSec > 0 ? `剩余 ${Math.floor(cooldownSec / 60)}分${cooldownSec % 60}秒` : '冷却就绪';
    const triggerText = gate.trigger
      ? `${triggerLabel(gate.trigger.trigger)}（${gate.trigger.reason}）`
      : (BLOCKED_LABELS[gate.blockedBy] || '等待更多信号');
    const stateCls = !gate.modelEnabled ? 'blocked' : gate.wouldTrigger ? 'ready' : 'blocked';
    el.innerHTML = `
      <div class="gate-item"><span>待评估事件</span><b>${num(gate.informativeCount)} 有效 / ${num(gate.eventsCount)} 总计</b></div>
      <div class="gate-item"><span>每小时配额</span><b>${num(gate.callsLastHour)} / ${num(gate.maxPerHour)} 次</b></div>
      <div class="gate-item"><span>冷却状态</span><b>${esc(cooldownText)}</b></div>
      <div class="gate-item ${stateCls}"><span>规则闸门</span><b>${esc(gate.modelEnabled ? triggerText : '模型未启用')}</b></div>
    `;
  }

  function renderWindows() {
    const list = $('window-list');
    if (!state.windows.length) {
      list.innerHTML = '<div class="empty">还没有窗口。命中规则或点击上方「立即分析最近 60 分钟」即可建窗。</div>';
      return;
    }
    list.innerHTML = state.windows.map((win) => {
      const badgeClass = win.status === 'analyzed' ? 'data' : win.status === 'failed' ? 'system' : 'engine';
      const ana = win.latestAnalysis;
      const expanded = state.expandedWindows.has(win.id);
      const tokenSum = ana ? (ana.promptTokens + ana.completionTokens) : 0;
      const anaSummary = ana
        ? `${ana.status} · ${ana.latencyMs}ms${tokenSum ? ` · ${num(tokenSum)} tok` : ''} · 候选 ${ana.candidatesCount}`
        : '尚无分析记录';
      const droppedHtml = ana?.dropped?.length
        ? `<ul class="dropped-list">${ana.dropped.map((d) => `<li>丢弃 ${esc(d.intent || '')}：${esc(d.reason)}</li>`).join('')}</ul>`
        : '<div class="toolbar-hint" style="margin-left:0">无被丢弃候选</div>';
      return `<div class="window-card">
        <div class="window-row">
          <div>
            <div class="trigger">${esc(triggerLabel(win.trigger))} <span class="badge ${badgeClass}">${esc(win.status)}</span></div>
            <div class="when">${esc(timeText(win.fromAt, true))} → ${esc(timeText(win.toAt, true))}</div>
          </div>
          <div class="meta">${num(win.eventCount)} 条事件<br>${esc(anaSummary)}</div>
          <div class="actions">
            <button class="ghost" type="button" data-win-detail="${esc(win.id)}">${expanded ? '收起' : '详情'}</button>
            <button class="ghost" type="button" data-analyze="${esc(win.id)}">再分析</button>
          </div>
        </div>
        ${expanded ? `<div class="window-detail">
          <div><b>模型</b>：${esc(ana?.model || '—')} ${ana?.error ? `· <span style="color:var(--rose)">${esc(ana.error)}</span>` : ''}</div>
          ${droppedHtml}
          <div style="margin-top:6px"><b>模型原始输出</b></div>
          <pre>${esc(ana?.raw || '(空)')}</pre>
        </div>` : ''}
      </div>`;
    }).join('');
  }

  function renderCandidates() {
    const list = $('candidate-list');
    const rows = state.candidates.filter((item) => state.candidateStatus === 'all' || item.status === state.candidateStatus);
    $('candidate-count').textContent = `显示 ${rows.length} / 共 ${state.candidates.length} 条`;
    if (!rows.length) {
      list.innerHTML = '<div class="empty">当前筛选下没有候选意图。</div>';
      return;
    }
    list.innerHTML = rows.map((item) => {
      const percent = Math.round((item.confidence || 0) * 100);
      const rawPercent = Math.round((item.rawConfidence || 0) * 100);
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
        ${rawPercent !== percent ? `<div class="raw-conf">原始置信度 ${rawPercent}% → 校准后 ${percent}%</div>` : ''}
        ${action.label ? `<div class="suggested">建议：<b>${esc(action.label)}</b>${action.target ? ` · ${esc(action.target)}` : ''}</div>` : ''}
        <div class="evidence">${evidence || '<span class="suggested">无证据</span>'}</div>
        ${detail}
        <div class="candidate-actions">
          <button class="ghost ${item.feedback === 'useful' ? 'active' : ''}" data-feedback="useful" data-id="${esc(item.id)}">有用</button>
          <button class="ghost ${item.feedback === 'not_useful' ? 'active' : ''}" data-feedback="not" data-id="${esc(item.id)}">没用</button>
          <button class="ghost ${item.feedback === 'dismissed' ? 'active' : ''}" data-feedback="dismiss" data-id="${esc(item.id)}">忽略</button>
          <span class="suggested">${esc(statusLabel(item.status))}</span>
        </div>
      </article>`;
    }).join('');
  }

  function renderInsights() {
    const host = $('insights-body');
    const data = state.insights;
    if (!data) {
      host.innerHTML = '<div class="empty">正在加载行为洞察…</div>';
      return;
    }
    const maxHour = Math.max(1, ...data.hourlyRhythm.map((h) => h.events));
    const peakHour = data.summary.peakHour;
    const bars = data.hourlyRhythm.map((h, idx) => {
      const barH = Math.round((h.events / maxHour) * 105);
      const y = 120 - barH;
      const x = idx * 24 + 6;
      const fill = idx === peakHour ? '#5eead4' : (h.informative > 0 ? '#7fb2ff' : '#2b3545');
      return `<g>
        <rect x="${x}" y="${y}" width="16" height="${Math.max(2, barH)}" rx="3" fill="${fill}">
          <title>${idx}:00 · 总计 ${h.events} 条（有效 ${h.informative} 条）</title>
        </rect>
        ${idx % 3 === 0 ? `<text x="${x + 8}" y="138" text-anchor="middle" fill="#626c7e" font-size="10">${idx}</text>` : ''}
      </g>`;
    }).join('');

    const domainsHtml = data.domainShare.length
      ? data.domainShare.map((d) => `
          <div class="domain-bar-row">
            <span>${esc(d.label)}</span>
            <div class="domain-track"><i style="width:${Math.max(4, Math.round(d.share * 100))}%"></i></div>
            <span style="text-align:right;color:var(--muted)">${Math.round(d.share * 100)}%</span>
          </div>`).join('')
      : '<div class="toolbar-hint" style="margin-left:0">暂无领域数据</div>';

    const seqHtml = data.topSequences.length
      ? data.topSequences.map((s) => `<span class="seq-pill">${esc(s.sequence)}<b>×${s.count}</b></span>`).join('')
      : '<div class="toolbar-hint" style="margin-left:0">暂未发现重复 2 步链路</div>';

    const matrixHtml = data.intentMatrix.length
      ? `<table class="data-table">
          <thead><tr><th>意图</th><th>出现次数</th><th>平均置信度</th><th>有用 / 没用</th><th>有用率</th><th>校准系数</th></tr></thead>
          <tbody>${data.intentMatrix.map((m) => `<tr>
            <td><b>${esc(m.label)}</b> <code>${esc(m.intent)}</code></td>
            <td>${num(m.count)}</td>
            <td>${m.avgConfidence !== null ? `${Math.round(m.avgConfidence * 100)}%` : '—'}</td>
            <td>${m.useful} / ${m.notUseful}</td>
            <td>${m.precisionRate !== null ? `${Math.round(m.precisionRate * 100)}%` : '—'}</td>
            <td><code>×${m.feedbackFactor.toFixed(2)}</code></td>
          </tr>`).join('')}</tbody>
        </table>`
      : '<div class="toolbar-hint" style="margin-left:0">暂无候选意图数据</div>';

    host.innerHTML = `
      <div class="insight-grid">
        <div class="card">
          <h2>24 小时行为节律（近 ${num(data.summary.days)} 天）</h2>
          <p class="card-hint">共 ${num(data.summary.totalEvents)} 条事件 · 活跃 ${num(data.summary.activeHoursCount)} 个时段${peakHour !== null ? ` · 高峰 ${peakHour}:00` : ''}</p>
          <svg class="rhythm-svg" viewBox="0 0 584 146" preserveAspectRatio="none">${bars}</svg>
        </div>
        <div class="card">
          <h2>领域分布</h2>
          <p class="card-hint">按事件所属领域统计占比</p>
          <div class="domain-bars">${domainsHtml}</div>
          <h2 class="spaced">高频操作链路</h2>
          <div class="seq-list">${seqHtml}</div>
        </div>
      </div>
      <div class="card">
        <h2>意图表现与反馈校准系数</h2>
        <p class="card-hint">当某一意图的标记样本 ≥ 2 时，系统按贝叶斯平滑有用率自动调整置信度系数（0.75 ～ 1.15）并注入提示词参考。</p>
        ${matrixHtml}
      </div>
    `;
  }

  function renderEval() {
    const host = $('eval-body');
    const runsHtml = state.evalRuns.length
      ? `<div class="eval-runs">${state.evalRuns.map((run) => {
          const active = state.activeEvalReport?.id === run.id;
          return `<button type="button" class="ghost mini-btn ${active ? 'active' : ''}" data-eval-run="${esc(run.id)}">${esc(run.mode)} · ${esc(run.model)} · ${run.passedScenarios}/${run.totalScenarios}</button>`;
        }).join('')}</div>`
      : '';

    const report = state.activeEvalReport;
    if (!report || !report.summary) {
      host.innerHTML = `${runsHtml}<div class="empty">还没有评测记录。点上方按钮即可对 12 套标准场景跑一次基准评测。</div>`;
      return;
    }
    const s = report.summary;
    const pct = (v) => `${Math.round((v || 0) * 100)}%`;
    const kpis = [
      ['通过场景', `${s.passedScenarios}/${s.totalScenarios}`, 'accent'],
      ['Top-1 准确率', pct(s.top1Accuracy), ''],
      ['Recall@3', pct(s.recall3), ''],
      ['负样本误报率', pct(s.negativeFpRate), s.negativeFpRate > 0 ? 'warn' : 'accent'],
      ['合法证据率', pct(s.evidenceRate), ''],
      ['平均耗时', `${num(s.avgLatencyMs)}ms`, ''],
    ].map(([label, val, cls]) => `<div class="stat ${cls}"><b>${esc(val)}</b><span>${esc(label)}</span></div>`).join('');

    const rows = (report.scenarios || []).map((row) => {
      const expected = row.negative ? '（负样本：空）' : (row.expectedIntents || []).join(', ');
      const predicted = (row.predicted || []).length
        ? row.predicted.map((p) => `${p.intent} (${Math.round(p.confidence * 100)}%)`).join('、')
        : '（空）';
      return `<tr>
        <td><b>${esc(row.name)}</b></td>
        <td><code>${esc(row.category)}</code></td>
        <td><code>${esc(expected)}</code></td>
        <td>${esc(predicted)}</td>
        <td>${num(row.latencyMs)}ms</td>
        <td><span class="${row.passed ? 'pass-tag' : 'fail-tag'}">${row.passed ? 'PASS' : 'FAIL'}</span></td>
      </tr>`;
    }).join('');

    host.innerHTML = `
      ${runsHtml}
      <div class="eval-kpis">${kpis}</div>
      <div class="card">
        <h2>场景明细（${esc(report.mode)} · ${esc(report.model)}）</h2>
        <table class="data-table">
          <thead><tr><th>场景</th><th>领域</th><th>期望</th><th>实际识别</th><th>耗时</th><th>结果</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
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
      ['实时连接', state.sseConnected ? 'SSE 已连接' : '轮询模式'],
      ['调度', scheduler.running ? '运行中' : '已停止'],
      ['上次分析', scheduler.state?.lastAnalysisAt ? timeText(scheduler.state.lastAnalysisAt, true) : '—'],
      ['正在分析', num(runtime.analyzerInFlight)],
      ['数据目录', config.dataDir],
      ['模型地址', config.model.baseUrl || '—'],
    ];
    const adapterHtml = adapters.map((adapter) => {
      let detail = '';
      if (adapter.name === 'shunshou') detail = `${adapter.exists ? '目录在线' : '目录缺失'} · 已发 ${num(adapter.emitted)} 条`;
      else if (adapter.name === 'vibetrace') detail = `${adapter.exists ? '目录在线' : '目录缺失'} · ${num(adapter.days)} 天 · 已发 ${num(adapter.emitted)} 条`;
      else if (adapter.name === 'jsonl') detail = `${adapter.sources?.length ?? 0} 个文件 · 已读 ${num(adapter.sources?.reduce((s, x) => s + (x.read || 0), 0))}`;
      else detail = '运行中';
      const firstErr = adapter.lastError || adapter.sources?.find((s) => s.error)?.error;
      const error = firstErr ? `<div><span>最近错误</span><b style="color:var(--rose)">${esc(firstErr)}</b></div>` : '';
      return `<div><span>适配器 ${esc(adapter.name)}</span><b>${esc(detail)}</b></div>${error}`;
    }).join('');
    $('runtime').innerHTML = rows.map(([label, value]) => `<div><span>${esc(label)}</span><b>${esc(value)}</b></div>`).join('') + adapterHtml;

    const origin = location.origin;
    $('beacon-snippet').textContent =
`<script src="${origin}/intent-beacon.js"></script>
<script>
  IntentLens.init({
    endpoint: '${origin}',
    token: '<ingestToken>',
    app: 'my-app'
  });
</script>`;

    $('mcp-snippet').textContent = JSON.stringify({
      mcpServers: {
        'intent-lens': {
          command: 'node',
          args: ['src/mcp.mjs'],
        },
      },
    }, null, 2);

    const hooks = config.webhooks || [];
    const webhookHost = $('webhook-actions');
    if (webhookHost) {
      const hookHtml = hooks.map((hook) => `<div class="webhook-item">
        <div><b>${esc(hook.name || hook.id)}</b> · <code>${esc(hook.url)}</code> · ${hook.enabled ? '启用' : '停用'}</div>
        <button class="ghost mini-btn" type="button" data-test-hook="${esc(hook.id)}">测试推送</button>
      </div>`).join('');
      const dlvHtml = state.deliveries.slice(0, 5).map((d) => `<div class="webhook-item">
        <span>${esc(d.eventType)} → ${esc(d.webhookName || d.webhookId)}</span>
        <span class="${d.status === 'ok' ? 'pass-tag' : 'fail-tag'}">${d.status === 'ok' ? `HTTP ${d.httpStatus} · ${d.latencyMs}ms` : esc(d.error || '失败')}</span>
      </div>`).join('');
      webhookHost.innerHTML = hookHtml + dlvHtml;
    }
  }

  function fillSettings() {
    const config = state.config;
    if (!config) return;
    $('model-enabled').checked = Boolean(config.model.enabled);
    $('model-base').value = config.model.baseUrl || '';
    $('model-name').value = config.model.model || '';
    $('model-json').value = config.model.jsonMode || 'auto';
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
    $('price-in').value = config.pricing?.inputPerMillion ?? 0;
    $('price-out').value = config.pricing?.outputPerMillion ?? 0;
    $('privacy-redact').checked = Boolean(config.privacy.redactBeforeModel);
    const activePatterns = new Set(config.privacy.patterns || []);
    for (const box of document.querySelectorAll('input[name="privacy-pattern"]')) {
      box.checked = activePatterns.has(box.value);
    }
    $('privacy-strip').value = (config.privacy.stripKeys || []).join(', ');
    $('adapter-shunshou').checked = Boolean(config.adapters?.shunshouFiles?.enabled);
    $('adapter-dir').value = config.adapters?.shunshouFiles?.dir || '';
    $('adapter-poll').value = config.adapters?.shunshouFiles?.pollMs || 15000;
    $('adapter-app').value = config.adapters?.shunshouFiles?.app || 'shunshou';
    $('adapter-vt').checked = Boolean(config.adapters?.vibetrace?.enabled);
    $('adapter-vt-dir').value = config.adapters?.vibetrace?.dir || '';
    $('adapter-vt-poll').value = config.adapters?.vibetrace?.pollMs || 60000;
    $('adapter-vt-days').value = config.adapters?.vibetrace?.backfillDays || 7;
    $('adapter-vt-min').value = config.adapters?.vibetrace?.minTotalSeconds ?? 30;
    $('adapter-jsonl').checked = Boolean(config.adapters?.jsonlWatch?.enabled);
    $('adapter-jsonl-poll').value = config.adapters?.jsonlWatch?.pollMs || 10000;
    $('adapter-jsonl-sources').value = JSON.stringify(config.adapters?.jsonlWatch?.sources || [], null, 2);
    $('webhooks-json').value = JSON.stringify(config.webhooks || [], null, 2);
    $('taxonomy').value = JSON.stringify(config.taxonomy || [], null, 2);
  }

  /* ---------- 交互 ---------- */

  function switchTab(tab) {
    state.tab = tab;
    for (const button of document.querySelectorAll('#tabs button')) {
      button.classList.toggle('active', button.dataset.tab === tab);
    }
    for (const name of ['events', 'windows', 'candidates', 'insights', 'eval', 'settings']) {
      $(`panel-${name}`).hidden = name !== tab;
    }
    if (tab === 'settings') fillSettings();
  }

  async function analyzeWindow(id) {
    $('window-status-hint').textContent = '正在分析窗口…';
    try {
      const result = await api('/api/analyze', { method: 'POST', body: { windowId: id } });
      await refreshLists();
      const count = (result.candidates?.length ?? 0) + (result.merged?.length ?? 0);
      $('window-status-hint').textContent = `分析完成：${count} 条候选（耗时 ${result.latencyMs ?? '—'}ms）`;
    } catch (error) {
      if (error.message !== 'unauthorized') $('window-status-hint').textContent = `分析失败：${error.message}`;
    }
  }

  async function analyzeRecent() {
    const button = $('analyze-recent');
    button.disabled = true;
    $('window-status-hint').textContent = '正在分析最近 60 分钟…';
    try {
      const now = Date.now();
      const result = await api('/api/analyze', { method: 'POST', body: { from: now - 3600 * 1000, to: now } });
      await refreshLists();
      const count = (result.candidates?.length ?? 0) + (result.merged?.length ?? 0);
      $('window-status-hint').textContent = `完成：新增 ${result.candidates?.length ?? 0} 条、合并 ${result.merged?.length ?? 0} 条（${result.latencyMs ?? '—'}ms）`;
      if (count > 0) switchTab('candidates');
    } catch (error) {
      if (error.message !== 'unauthorized') $('window-status-hint').textContent = `分析失败：${error.message}`;
    } finally {
      button.disabled = false;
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
    if (state.eventDetail?.id === id) {
      state.eventDetail = null;
      renderCandidates();
      return;
    }
    try {
      const result = await api(`/api/events/${encodeURIComponent(id)}`);
      state.eventDetail = result.event;
      renderCandidates();
    } catch (error) {
      if (error.message !== 'unauthorized') alert(`取事件失败：${error.message}`);
    }
  }

  async function toggleRedacted(id) {
    if (state.redactedCache.has(id)) {
      state.redactedCache.delete(id);
      renderEvents();
      return;
    }
    try {
      const result = await api(`/api/events/${encodeURIComponent(id)}?redact=1`);
      state.redactedCache.set(id, result.redacted);
      renderEvents();
    } catch (error) {
      if (error.message !== 'unauthorized') alert(`获取脱敏内容失败：${error.message}`);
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

    let jsonlSources = [];
    const rawSources = $('adapter-jsonl-sources').value.trim();
    if (rawSources) {
      try {
        jsonlSources = JSON.parse(rawSources);
      } catch (error) {
        throw new Error(`JSONL 数据源不是合法 JSON：${error.message}`);
      }
      if (!Array.isArray(jsonlSources)) throw new Error('JSONL 数据源必须是数组。');
    }

    const patterns = [...document.querySelectorAll('input[name="privacy-pattern"]:checked')].map((el) => el.value);
    const stripKeys = $('privacy-strip').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);

    let webhooks = [];
    const rawHooks = $('webhooks-json').value.trim();
    if (rawHooks) {
      try {
        webhooks = JSON.parse(rawHooks);
      } catch (error) {
        throw new Error(`Webhooks 不是合法 JSON：${error.message}`);
      }
      if (!Array.isArray(webhooks)) throw new Error('Webhooks 必须是数组。');
    }

    return {
      model: {
        enabled: $('model-enabled').checked,
        baseUrl: $('model-base').value.trim(),
        model: $('model-name').value.trim(),
        jsonMode: $('model-json').value,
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
      pricing: {
        inputPerMillion: Number($('price-in').value),
        outputPerMillion: Number($('price-out').value),
      },
      privacy: {
        redactBeforeModel: $('privacy-redact').checked,
        patterns,
        stripKeys,
      },
      adapters: {
        shunshouFiles: {
          enabled: $('adapter-shunshou').checked,
          dir: $('adapter-dir').value.trim(),
          pollMs: Number($('adapter-poll').value),
          app: $('adapter-app').value.trim(),
        },
        vibetrace: {
          enabled: $('adapter-vt').checked,
          dir: $('adapter-vt-dir').value.trim(),
          pollMs: Number($('adapter-vt-poll').value),
          backfillDays: Number($('adapter-vt-days').value),
          minTotalSeconds: Number($('adapter-vt-min').value),
        },
        jsonlWatch: {
          enabled: $('adapter-jsonl').checked,
          pollMs: Number($('adapter-jsonl-poll').value),
          sources: jsonlSources,
        },
      },
      retentionDays: Number($('retention-days').value),
      webhooks,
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

  async function clearData(scope) {
    const tip = scope === 'all'
      ? '确定清空全部事件、窗口、候选与采集基线？这一步不可恢复。'
      : '确定清空事件、窗口与分析记录？适配器游标将保留。';
    if (!confirm(tip)) return;
    const status = $('clear-status');
    status.textContent = '正在清空…';
    try {
      const res = await api('/api/data', { method: 'DELETE', body: { scope } });
      status.textContent = res.message || '已清空。';
      state.redactedCache.clear();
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
      localStorage.setItem(DEMO_TOKEN_KEY, token);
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
    $('event-app').addEventListener('change', (event) => {
      state.appFilter = event.target.value;
      renderEvents();
    });
    $('event-domain').addEventListener('change', (event) => {
      state.domainFilter = event.target.value;
      renderEvents();
    });
    $('event-live').addEventListener('change', () => {
      if ($('event-live').checked) startLive();
      else stopLive();
      renderPills();
    });
    $('event-list').addEventListener('click', (event) => {
      const redactBtn = event.target.closest('[data-redact]');
      if (redactBtn) {
        toggleRedacted(redactBtn.dataset.redact);
        return;
      }
      const row = event.target.closest('[data-event]');
      if (!row) return;
      const id = row.dataset.event;
      if (state.expanded.has(id)) state.expanded.delete(id);
      else state.expanded.add(id);
      renderEvents();
    });
    $('analyze-recent').addEventListener('click', analyzeRecent);
    $('window-list').addEventListener('click', (event) => {
      const detailBtn = event.target.closest('[data-win-detail]');
      if (detailBtn) {
        const id = detailBtn.dataset.winDetail;
        if (state.expandedWindows.has(id)) state.expandedWindows.delete(id);
        else state.expandedWindows.add(id);
        renderWindows();
        return;
      }
      const button = event.target.closest('[data-analyze]');
      if (button) analyzeWindow(button.dataset.analyze);
    });
    $('candidate-filter').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-cstatus]');
      if (!btn) return;
      state.candidateStatus = btn.dataset.cstatus;
      for (const b of document.querySelectorAll('#candidate-filter button')) {
        b.classList.toggle('active', b === btn);
      }
      renderCandidates();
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
    $('preset-ollama').addEventListener('click', () => {
      $('model-enabled').checked = true;
      $('model-base').value = 'http://127.0.0.1:11434/v1';
      $('model-name').value = 'ling-3.0-tiny:32k';
      $('model-json').value = 'auto';
      $('model-key').value = '';
    });
    $('preset-mock').addEventListener('click', () => {
      $('model-enabled').checked = true;
      $('model-base').value = 'http://127.0.0.1:18990/v1';
      $('model-name').value = 'mock-intent';
      $('model-json').value = 'auto';
      $('model-key').value = '';
    });
    $('taxonomy-reset').addEventListener('click', () => {
      if (state.meta.defaultTaxonomy?.length) {
        $('taxonomy').value = JSON.stringify(state.meta.defaultTaxonomy, null, 2);
      }
    });
    $('insight-range').addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-days]');
      if (!btn) return;
      state.insightDays = Number(btn.dataset.days) || 7;
      for (const b of document.querySelectorAll('#insight-range button')) b.classList.toggle('active', b === btn);
      await refreshLists();
    });
    async function downloadExport(format) {
      const res = await fetch(`/api/export?format=${format}&days=${state.insightDays}&redact=1`, {
        headers: { Authorization: `Bearer ${state.token}` },
      });
      if (!res.ok) return;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = format === 'jsonl' ? `intentlens-events-${state.insightDays}d.jsonl` : `intentlens-dataset-${state.insightDays}d.json`;
      a.click();
      URL.revokeObjectURL(url);
    }
    $('export-jsonl').addEventListener('click', () => downloadExport('jsonl'));
    $('export-json').addEventListener('click', () => downloadExport('json'));
    async function triggerEval(mode) {
      $('eval-status').textContent = `正在运行 ${mode} 评测（共 12 套场景）…`;
      $('eval-real').disabled = true;
      $('eval-mock').disabled = true;
      try {
        const res = await api('/api/eval/run', { method: 'POST', body: { mode } });
        state.activeEvalReport = res.report;
        await refreshLists();
        $('eval-status').textContent = `评测完成：通过 ${res.report.summary.passedScenarios}/${res.report.summary.totalScenarios}（Top-1 ${Math.round(res.report.summary.top1Accuracy * 100)}%）`;
      } catch (error) {
        $('eval-status').textContent = `评测失败：${error.message}`;
      } finally {
        $('eval-real').disabled = false;
        $('eval-mock').disabled = false;
      }
    }
    $('eval-real').addEventListener('click', () => triggerEval('real'));
    $('eval-mock').addEventListener('click', () => triggerEval('mock'));
    $('eval-body').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-eval-run]');
      if (!btn) return;
      const run = state.evalRuns.find((r) => r.id === btn.dataset.evalRun);
      if (run) {
        state.activeEvalReport = run.report;
        renderEval();
      }
    });
    $('webhook-add-sample').addEventListener('click', () => {
      let current = [];
      try { current = JSON.parse($('webhooks-json').value || '[]'); } catch { current = []; }
      if (!Array.isArray(current)) current = [];
      current.push({
        id: `hook_${current.length + 1}`,
        name: '本地执行器',
        enabled: false,
        url: 'http://127.0.0.1:19000/intent-hook',
        events: ['candidate.accepted'],
        intents: [],
        minConfidence: 0.6,
        secret: '',
        timeoutMs: 5000,
      });
      $('webhooks-json').value = JSON.stringify(current, null, 2);
    });
    $('webhook-actions').addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-test-hook]');
      if (!btn) return;
      btn.disabled = true;
      try {
        await api(`/api/webhooks/${encodeURIComponent(btn.dataset.testHook)}/test`, { method: 'POST' });
        await refreshLists();
      } catch (error) {
        alert(`测试推送失败：${error.message}`);
      } finally {
        btn.disabled = false;
      }
    });
    $('settings-form').addEventListener('submit', saveSettings);
    $('model-test').addEventListener('click', testModel);
    $('clear-events').addEventListener('click', () => clearData('events'));
    $('clear-data').addEventListener('click', () => clearData('all'));
  }

  bind();
  if (state.token) boot();
  else {
    $('gate').hidden = false;
    $('gate-token').focus();
  }
})();
