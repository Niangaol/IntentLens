(() => {
  'use strict';

  const KIND_LABELS = {
    'ui.session.start': '打开应用', 'ui.route.enter': '进入页面', 'ui.click': '点击',
    'ui.input': '输入', 'ui.form.submit': '提交表单', 'ui.form.abandon': '放弃填写',
    'ui.search': '搜索', 'ui.error': '报错',
    'data.create': '新增数据', 'data.update': '修改数据', 'data.delete': '删除数据',
    'system.payment': '付款通知', 'system.usage': '使用记录', 'agent.call': '助手调用', 'engine.baseline': '建立基线',
  };
  const DOMAIN_LABELS = {
    ledger: '账本', schedule: '日程', focus: '专注', assistant: '助手', system: '系统', app: '应用',
    social: '社交', video: '视频', work: '工作', device: '电脑',
  };
  const TOKEN_KEY = 'intent-lens.demo.token';
  const PANEL_TOKEN_KEY = 'intent-lens.token';
  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const money = (cents) => '¥' + (cents / 100).toFixed(2);
  const hhmm = (stamp) => new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(stamp));

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || localStorage.getItem(PANEL_TOKEN_KEY) || '',
    sseController: null,
    sseConnected: false,
    sseTimer: null,
    sseDebounce: null,
    screen: 'shunshou',
    tab: 'today',
    wechat: {
      view: 'list',
      chatId: null,
      threads: {
        mom: {
          name: '老妈', color: '#8a9a8e', time: '12:40', unread: 2,
          messages: [{ me: false, text: '周末回来吃饭吗' }, { me: false, text: '你爸买了螃蟹' }],
        },
        ta: {
          name: '助教群', color: '#6f7f8f', time: '11:02', unread: 1,
          messages: [{ me: false, text: '周四的答疑换到 6 教 204' }, { me: false, text: '记得带名单' }],
        },
        file: {
          name: '文件传输助手', color: '#9a8f6f', time: '昨天', unread: 0,
          messages: [{ me: true, text: '复习提纲.pdf' }],
        },
        class: {
          name: '班级通知群', color: '#8f7f9a', time: '09:15', unread: 99,
          messages: [{ me: false, text: '明天班会改到 8:30，别迟到' }],
        },
      },
    },
    bili: { videoId: null, liked: false, coined: false, saved: false },
    douyin: { index: 0, liked: false },
    dingtalk: { checkedIn: false, approvals: ['报销单 · ¥86.50', '请假审批 · 周五下午'] },
    vibetrace: { loading: false, data: null, error: null },
    records: [],
    plans: [
      { title: '高数复习', date: '今天', time: '19:00' },
      { title: '英语听力', date: '明天', time: '08:30' },
    ],
    focus: { task: '写周报', minutes: 25, running: false, startedAt: null, timer: null, total: 0 },
    feed: [],
    scheduleDay: 2,
    searchOpen: false,
    outbox: [],
    flushTimer: null,
    inputEmitted: new Set(),
    candidates: [],
    events: [],
    windows: [],
    stats: null,
    health: null,
    seen: new Set(),
    detail: null,
    connected: false,
    localCount: 0,
    scriptRunning: false,
    toastTimer: null,
  };

  /* ---------- 基础 ---------- */

  function toast(message, isError) {
    const el = $('toast');
    el.textContent = message;
    el.classList.toggle('error', Boolean(isError));
    el.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  function api(path, options = {}) {
    const headers = { ...(options.headers || {}), Authorization: 'Bearer ' + state.token };
    const init = { ...options, headers };
    if (options.body) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    return fetch(path, init).then(async (response) => {
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || data.ok !== true) {
        if (response.status === 401) {
          setConn('bad', 'token 不对');
          const input = $('token');
          input.classList.add('attention');
        }
        throw new Error(data?.message || data?.error || '请求失败：' + response.status);
      }
      return data;
    });
  }

  function setConn(kind, text) {
    const el = $('conn');
    el.className = 'conn ' + kind;
    $('conn-text').textContent = text;
    state.connected = kind === 'ok';
  }

  /* ---------- 事件上报 ---------- */

  function emit(kind, domain, target, payload = {}) {
    state.outbox.push({
      kind, domain, target,
      payload: payload || {},
      occurredAt: new Date().toISOString(),
    });
    state.localCount += 1;
    if (!state.token) {
      setConn('wait', '待填 token');
      return;
    }
    setConn('wait', '记录中');
    clearTimeout(state.flushTimer);
    state.flushTimer = setTimeout(flush, 160);
  }

  async function flush() {
    if (!state.token || !state.outbox.length) return;
    const batch = state.outbox.slice(0, 100);
    state.outbox = state.outbox.slice(batch.length);
    try {
      const response = await fetch('/api/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + state.token },
        body: JSON.stringify({
          app: 'shunshou-demo',
          events: batch.map((event) => ({
            kind: event.kind,
            source: event.kind.split('.')[0],
            domain: event.domain,
            target: event.target,
            session: 'demo-web',
            occurredAt: event.occurredAt,
            payload: event.payload,
          })),
        }),
      });
      if (response.status === 401) {
        state.outbox = batch.concat(state.outbox);
        setConn('bad', 'token 不对');
        $('token').classList.add('attention');
        return;
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      setConn('ok', '已记录');
      refresh();
    } catch (error) {
      state.outbox = batch.concat(state.outbox);
      setConn('bad', '上报失败');
      toast('事件没送出去：' + error.message, true);
    }
  }

  /* ---------- 迷你顺手：渲染 ---------- */

  function renderTab() {
    const screen = $('screen');
    const builders = { today: todayHtml, ledger: ledgerHtml, focus: focusHtml, schedule: scheduleHtml };
    screen.innerHTML = (builders[state.tab] || todayHtml)() + (state.searchOpen ? searchHtml() : '');
    for (const button of document.querySelectorAll('#tabbar .tab')) {
      button.classList.toggle('active', button.dataset.tab === state.tab);
    }
    if (state.searchOpen) {
      const input = $('search-input');
      if (input) input.focus();
    }
  }

  function todayHtml() {
    const spent = state.records.reduce((sum, record) => sum + record.amountCents, 0);
    const feed = state.feed.length
      ? state.feed.slice(-5).reverse().map((item) => `<li><time>${esc(item.time)}</time><span>${esc(item.text)}</span></li>`).join('')
      : '<li><time>—</time><span>今天还没有记录</span></li>';
    return `
      <div class="sheet-head">
        <h3>今天</h3>
        <p>${esc(new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }).format(new Date()))}</p>
      </div>
      <div class="stat-row">
        <div class="stat"><b>${esc(state.focus.total + (state.focus.running ? Math.floor((Date.now() - state.focus.startedAt) / 60000) : 0))}</b><span>专注分钟</span></div>
        <div class="stat expense"><b>${esc(money(spent))}</b><span>今日支出</span></div>
      </div>
      <div class="quick">
        <button data-act="go-ledger">记一笔</button>
        <button data-act="go-focus">开始专注</button>
        <button data-act="go-schedule">看日程</button>
      </div>
      <div class="feed">
        <h4>今天发生</h4>
        <ul>${feed}</ul>
      </div>
      <div class="form-actions" style="margin-top:18px">
        <button class="btn ghost" data-act="open-search">搜索一下</button>
      </div>
    `;
  }

  function ledgerHtml() {
    const rows = state.records.length
      ? state.records.slice().reverse().map((record) => `<li><span>${esc(record.title)} · ${esc(record.category)}</span><span>${esc(money(record.amountCents))}</span></li>`).join('')
      : '<li class="empty">这个月还没有账目</li>';
    return `
      <div class="sheet-head"><h3>账本</h3><p>先记一笔，再决定要不要记第二笔</p></div>
      <form id="ledger-form" autocomplete="off">
        <label class="field"><span>标题</span><input name="title" data-field="标题" placeholder="例如 食堂午饭" maxlength="40" /></label>
        <label class="field"><span>金额（元）</span><input name="amount" data-field="金额" inputmode="decimal" placeholder="18.5" maxlength="10" /></label>
        <div class="field"><span>分类</span>
          <div class="chips" data-group="category">
            ${['吃饭', '交通', '日用', '学习'].map((name, index) => `<button type="button" data-category="${name}" class="${index === 0 ? 'on' : ''}">${name}</button>`).join('')}
          </div>
        </div>
        <div class="form-actions">
          <button type="button" class="btn ghost" data-act="ledger-cancel">算了</button>
          <span class="spacer"></span>
          <button type="submit" class="btn primary">保存</button>
        </div>
      </form>
      <ul class="records">${rows}</ul>
    `;
  }

  function focusHtml() {
    const minutes = state.focus.minutes;
    const running = state.focus.running;
    return `
      <div class="sheet-head"><h3>专注</h3><p>一次只做一件事，25 分钟起步</p></div>
      <div class="focus-card">
        <div class="timer ${running ? '' : 'idle'}" id="focus-timer">${running ? '25:00' : '--:--'}</div>
        <small>${running ? esc(state.focus.task) + ' · 进行中' : '还没有开始'}</small>
      </div>
      <label class="field"><span>这次做什么</span><input id="focus-task" data-field="任务" value="${esc(state.focus.task)}" maxlength="40" /></label>
      <div class="field"><span>时长</span>
        <div class="chips" data-group="minutes">
          ${[15, 25, 45].map((value) => `<button type="button" data-minutes="${value}" class="${value === minutes ? 'on' : ''}">${value} 分钟</button>`).join('')}
        </div>
      </div>
      <div class="form-actions">
        ${running
          ? '<button type="button" class="btn ghost" data-act="focus-cancel">放弃</button><button type="button" class="btn primary" data-act="focus-end">结束并记下</button>'
          : '<button type="button" class="btn primary" data-act="focus-start">开始专注</button>'}
      </div>
    `;
  }

  function scheduleHtml() {
    const days = [-2, -1, 0, 1, 2, 3, 4].map((offset) => {
      const date = new Date(Date.now() + offset * 86400000);
      const label = offset === 0 ? '今天' : new Intl.DateTimeFormat('zh-CN', { weekday: 'short' }).format(date);
      const day = date.getDate();
      return `<button type="button" data-day="${offset}" class="${offset === state.scheduleDay ? 'on' : ''}"><b>${day}</b><span>${label}</span></button>`;
    }).join('');
    const plans = state.plans.length
      ? state.plans.map((plan) => `<li><time>${esc(plan.time)}</time><span>${esc(plan.title)} <em style="color:var(--muted);font-size:11px">· ${esc(plan.date)}</em></span></li>`).join('')
      : '<li style="color:var(--muted)">这几天没有安排</li>';
    return `
      <div class="sheet-head"><h3>日程</h3><p>翻翻日子，看看有没有空档</p></div>
      <div class="week" data-group="week">${days}</div>
      <ul class="plan-list">${plans}</ul>
      <form id="plan-form" autocomplete="off">
        <label class="field"><span>要加什么</span><input name="title" data-field="安排标题" placeholder="例如 高数复习" maxlength="40" /></label>
        <label class="field"><span>几点</span><input name="time" data-field="时间" type="time" value="19:00" /></label>
        <div class="form-actions">
          <span class="spacer"></span>
          <button type="submit" class="btn primary">加到日程</button>
        </div>
      </form>
    `;
  }

  function searchHtml() {
    return `
      <div class="search-layer">
        <div class="form-actions">
          <strong style="font-family:var(--serif);font-size:16px;letter-spacing:.04em">搜点什么</strong>
          <span class="spacer"></span>
          <button type="button" class="btn ghost" data-act="close-search">收起</button>
        </div>
        <input id="search-input" data-field="搜索词" placeholder="课表 / 账单 / 四级…" maxlength="30" />
        <div class="search-empty">还没有结果。这里只是模拟，不会真的查。</div>
      </div>
    `;
  }

  /* ---------- 手机桌面与生活应用复刻 ---------- */

  const APP_LABELS = { shunshou: '顺手', wechat: '微信', bilibili: '哔哩哔哩', douyin: '抖音', dingtalk: '钉钉', vibetrace: 'VibeTrace' };
  const APP_DOMAINS = { wechat: 'social', bilibili: 'video', douyin: 'video', dingtalk: 'work', vibetrace: 'device' };

  const BILI_VIDEOS = [
    { id: 'v1', title: '线性代数 4 小时速通：从行列式到特征值', up: '宋浩老师官方', meta: '128.4 万播放 · 32.1 万弹幕', dur: '4:12:06', tone: 'linear-gradient(135deg,#fb7299,#ffb199)' },
    { id: 'v2', title: '在宿舍 30 分钟做完一顿晚饭', up: '小高的深夜食堂', meta: '23.7 万播放 · 1.2 万弹幕', dur: '12:30', tone: 'linear-gradient(135deg,#ffb199,#ffd9a0)' },
    { id: 'v3', title: '杭州骑行 vlog：从下沙到西湖', up: '年糕不是糕', meta: '8.2 万播放 · 4300 弹幕', dur: '18:42', tone: 'linear-gradient(135deg,#8fd3f4,#a6e3c7)' },
  ];

  const DY_VIDEOS = [
    { author: '@阿鱼的日常', text: '今天食堂的糖醋里脊居然没翻车', music: '原声 · 阿鱼的日常', tone: 'linear-gradient(155deg,#2b1b2f,#101018 55%,#10222b)' },
    { author: '@考研上岸指南', text: '英语作文模板别背了，直接抄这个结构', music: '轻音乐 · 学习', tone: 'linear-gradient(155deg,#1b2b1f,#101018 55%,#2b1b1b)' },
    { author: '@宿舍健身', text: '睡前 3 分钟，肩颈真的会松', music: '原声 · 宿舍健身', tone: 'linear-gradient(155deg,#1b1f2b,#101018 55%,#2b1b2f)' },
  ];

  function homeHtml() {
    const now = new Date();
    const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
    const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }).format(now);
    const apps = [
      ['wechat', '微', '微信', 'wx'],
      ['bilibili', 'B', '哔哩哔哩', 'bili'],
      ['douyin', '抖', '抖音', 'dy'],
      ['dingtalk', '钉', '钉钉', 'dd'],
    ];
    return `
      <div class="home-clock"><b>${esc(time)}</b><span>${esc(date)} · 模拟手机</span></div>
      <div class="home-grid">
        ${apps.map(([key, mark, label, cls]) => `<button type="button" class="app-icon ${cls}" data-app-open="${key}"><i>${mark}</i>${label}</button>`).join('')}
      </div>
      <div class="home-widget">
        <span>本次试验</span>
        <b>${state.localCount}</b>
        <span>条操作已记录</span>
      </div>
      <div class="home-dock">
        <button type="button" class="app-icon shun" data-app-open="shunshou"><i>顺</i>顺手</button>
        <button type="button" class="app-icon vt" data-app-open="vibetrace"><i>V</i>VibeTrace</button>
      </div>
      <p class="home-tip">模拟界面 · 不会真的发消息、下单或打卡<br>点开应用随便用，右侧会记下你的操作</p>
    `;
  }

  function wechatHtml() {
    const wx = state.wechat;
    if (wx.view === 'chat' && wx.threads[wx.chatId]) {
      const thread = wx.threads[wx.chatId];
      const bubbles = thread.messages.map((message) => `<div class="bubble ${message.me ? 'me' : ''}">${esc(message.text)}</div>`).join('');
      return `
        <div class="app-head">
          <button type="button" class="app-back" data-wx-back>‹ 微信</button>
          <h2>${esc(thread.name)}</h2>
          <span class="app-tag">模拟</span>
        </div>
        <div class="wx-chat">${bubbles || '<p class="home-tip">还没有消息</p>'}</div>
        <div class="wx-input">
          <input id="wx-input" data-field="微信输入框" placeholder="发消息…（不会真的发出去）" maxlength="60" autocomplete="off" />
          <button type="button" class="btn primary" data-wx-send>发送</button>
        </div>
      `;
    }
    const rows = Object.entries(wx.threads).map(([id, thread]) => {
      const last = thread.messages[thread.messages.length - 1];
      return `<li role="button" tabindex="0" data-wx-open="${id}">
        <span class="avatar" style="background:${thread.color}">${esc(thread.name.slice(0, 1))}</span>
        <div><b>${esc(thread.name)}</b><p>${esc(last?.text || '')}</p></div>
        <div class="chat-meta"><time>${esc(thread.time)}</time>${thread.unread ? `<i class="unread">${thread.unread}</i>` : ''}</div>
      </li>`;
    }).join('');
    return `
      <div class="app-head"><h2>微信</h2><span class="app-tag">模拟</span></div>
      <ul class="chat-list">${rows}</ul>
      <p class="home-tip">三个假会话 · 点进去回一句，会记成社交操作</p>
    `;
  }

  function biliHtml() {
    if (state.bili.videoId) {
      const video = BILI_VIDEOS.find((item) => item.id === state.bili.videoId) || BILI_VIDEOS[0];
      return `
        <div class="app-head">
          <button type="button" class="app-back" data-bili-back>‹ 首页</button>
          <h2>播放中</h2>
          <span class="app-tag">模拟</span>
        </div>
        <div class="player-thumb" style="background:${video.tone}"><b>▶</b></div>
        <h3 class="player-title">${esc(video.title)}</h3>
        <p class="player-meta">${esc(video.up)} · ${esc(video.meta)}</p>
        <div class="action-row">
          <button type="button" data-bili-like class="${state.bili.liked ? 'on' : ''}">点赞${state.bili.liked ? ' ✓' : ''}</button>
          <button type="button" data-bili-coin class="${state.bili.coined ? 'on' : ''}">投币</button>
          <button type="button" data-bili-fav class="${state.bili.saved ? 'on' : ''}">收藏</button>
          <button type="button" data-bili-later>稍后再看</button>
        </div>
      `;
    }
    return `
      <div class="app-head"><h2>哔哩哔哩</h2><span class="app-tag">模拟</span></div>
      <div class="video-list">
        ${BILI_VIDEOS.map((video) => `<div class="video-card" role="button" tabindex="0" data-bili-open="${video.id}">
          <div class="thumb" style="background:${video.tone}"><span>${esc(video.dur)}</span></div>
          <div><b>${esc(video.title)}</b><small>${esc(video.up)} · ${esc(video.meta)}</small></div>
        </div>`).join('')}
      </div>
      <p class="home-tip">点卡片进播放页；收藏 / 稍后再看会记一条数据变化</p>
    `;
  }

  function douyinHtml() {
    const video = DY_VIDEOS[state.douyin.index % DY_VIDEOS.length];
    return `
      <div class="app-head"><h2>抖音</h2><span class="app-tag">模拟</span></div>
      <div class="dy-stage" style="background:${video.tone}">
        <div class="dy-frame"><b>▶</b><span>模拟视频 · 不播放</span></div>
        <div class="dy-rail">
          <button type="button" data-dy-like><b>♥</b><span>${state.douyin.liked ? '已赞' : '点赞'}</span></button>
          <button type="button" data-dy-comment><b>◌</b><span>评论</span></button>
          <button type="button" data-dy-next><b>↕</b><span>下一条</span></button>
        </div>
        <div class="dy-info">
          <h4>${esc(video.author)}</h4>
          <p>${esc(video.text)}</p>
          <p class="dy-music">♫ ${esc(video.music)}</p>
        </div>
      </div>
      <p class="home-tip dark-tip">上滑 = 点「下一条」 · 连刷几条会被判成想放松</p>
    `;
  }

  function dingtalkHtml() {
    const dd = state.dingtalk;
    return `
      <div class="app-head"><h2>钉钉</h2><span class="app-tag">模拟</span></div>
      <div class="checkin ${dd.checkedIn ? 'done' : ''}">
        <b>${dd.checkedIn ? '已打卡 · 09:02' : '上班打卡'}</b>
        <p>${dd.checkedIn ? '今天已记录，不会真的同步公司' : '点一下模拟打卡，会写一条 data.create'}</p>
        <button type="button" data-dd-checkin ${dd.checkedIn ? 'disabled' : ''}>${dd.checkedIn ? '已完成' : '打卡'}</button>
      </div>
      <div class="dd-grid">
        ${[['审批', '2'], ['日程', '3'], ['日志', ''], ['考勤', '']].map(([label, badge]) => `<button type="button" class="dd-tile" data-dd-tile="${label}"><i>${label}</i>${badge ? `<span>${badge}</span>` : ''}</button>`).join('')}
      </div>
      <h4 class="dd-sub">待我审批</h4>
      <ul class="approve-list">
        ${dd.approvals.length
          ? dd.approvals.map((text, index) => `<li><span>${esc(text)}</span><button type="button" data-dd-approve="${index}">同意</button></li>`).join('')
          : '<li style="color:var(--muted)">没有待审批了</li>'}
      </ul>
    `;
  }

  function vibetraceHtml() {
    const vt = state.vibetrace;
    const head = '<div class="app-head"><h2>VibeTrace</h2><span class="app-tag">真实数据 · 只读</span></div>';
    if (vt.loading) return head + '<p class="home-tip">正在读 VibeTrace 的每日记录…</p>';
    if (vt.error) return head + `<p class="home-tip">读取失败：${esc(vt.error)}</p><button class="btn ghost" data-vt-refresh>重试</button>`;
    const days = (vt.data?.days || []).filter((day) => day.sessions > 0);
    if (!days.length) {
      return head + '<p class="home-tip">还没有可读的使用记录。<br>让 VibeTrace 的 monitor 跑一会儿再来。</p><button class="btn ghost" data-vt-refresh>重新读取</button>';
    }
    const maxSeconds = Math.max(...days.map((day) => day.totalSeconds), 1);
    const human = (seconds) => {
      if (seconds < 60) return `${seconds} 秒`;
      if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
      return `${(seconds / 3600).toFixed(1)} 小时`;
    };
    const rows = days.map((day) => {
      const percent = Math.round((day.totalSeconds / maxSeconds) * 100);
      const top = day.apps.slice(0, 3).map((app) => `${esc(app.app)} ${human(app.seconds)}`).join(' · ');
      return `<div class="vt-day">
        <div class="vt-day-head"><b>${esc(day.day.slice(5))}</b><span>${human(day.totalSeconds)} · ${day.sessions} 段</span></div>
        <div class="vt-bar"><i style="width:${percent}%"></i></div>
        <p>${top}</p>
      </div>`;
    }).join('');
    return head
      + `<p class="home-tip" style="text-align:left;margin:0 0 8px">最近 ${days.length} 个有记录的日子 · 数据来自 VibeTrace 的 usage.jsonl</p>`
      + rows
      + '<button class="btn ghost" data-vt-refresh style="margin-top:12px">重新读取</button>';
  }

  async function loadVibeTrace() {
    state.vibetrace = { loading: true, data: state.vibetrace.data, error: null };
    renderScreen();
    try {
      const result = await api('/api/vibetrace/days?limit=7');
      state.vibetrace = { loading: false, data: result, error: null };
    } catch (error) {
      state.vibetrace = { loading: false, data: null, error: error.message };
    }
    if (state.screen === 'vibetrace') renderScreen();
  }

  const APP_VIEWS = { wechat: wechatHtml, bilibili: biliHtml, douyin: douyinHtml, dingtalk: dingtalkHtml, vibetrace: vibetraceHtml };

  function renderScreen() {
    const screen = $('screen');
    const tabbar = $('tabbar');
    const hint = $('device-hint');
    const homeBtn = $('home-btn');
    if (state.screen === 'shunshou') {
      tabbar.hidden = false;
      homeBtn.hidden = false;
      hint.textContent = '顺手 · 小程序版';
      renderTab();
      return;
    }
    tabbar.hidden = true;
    homeBtn.hidden = state.screen === 'home';
    if (state.screen === 'home') {
      hint.textContent = '手机桌面 · 模拟';
      screen.innerHTML = homeHtml();
      return;
    }
    hint.textContent = (APP_LABELS[state.screen] || state.screen) + ' · 模拟界面';
    screen.innerHTML = APP_VIEWS[state.screen]();
  }

  function openApp(name) {
    if (!APP_LABELS[name]) return;
    state.screen = name;
    state.searchOpen = false;
    if (name === 'shunshou') {
      emit('ui.route.enter', 'app', '顺手');
    } else {
      emit('ui.click', 'app', '桌面图标 · ' + APP_LABELS[name], { platform: name });
      emit('system.app', APP_DOMAINS[name], APP_LABELS[name], { platform: name });
    }
    renderScreen();
    if (name === 'vibetrace') loadVibeTrace();
  }

  function goHome() {
    if (state.screen !== 'home') {
      emit('ui.click', 'app', '回到桌面', { from: APP_LABELS[state.screen] || state.screen });
    }
    state.screen = 'home';
    state.wechat.view = 'list';
    state.bili.videoId = null;
    renderScreen();
  }

  /* ---------- 迷你顺手：动作 ---------- */

  function goTab(tab, options = {}) {
    const changed = state.screen !== 'shunshou' || state.tab !== tab || options.force;
    state.screen = 'shunshou';
    if (!changed) return;
    state.tab = tab;
    state.searchOpen = false;
    state.inputEmitted.clear();
    emit('ui.route.enter', 'app', { today: '今天', ledger: '账本', focus: '专注', schedule: '日程' }[tab] || tab);
    renderScreen();
  }

  function addFeed(text) {
    state.feed.push({ time: hhmm(Date.now()), text });
  }

  function saveLedger() {
    const title = document.querySelector('#ledger-form [name="title"]');
    const amount = document.querySelector('#ledger-form [name="amount"]');
    const category = document.querySelector('#ledger-form [data-category].on')?.dataset.category || '其他';
    if (!title || !amount) return;
    const titleValue = title.value.trim();
    const yuan = Number(amount.value);
    if (!titleValue) { title.focus(); toast('先给这笔账起个名字'); return; }
    if (!Number.isFinite(yuan) || yuan <= 0) { amount.focus(); toast('金额要写个正数'); return; }
    const cents = Math.round(yuan * 100);
    emit('ui.form.submit', 'ledger', '新增支出', { fields: 3 });
    emit('data.create', 'ledger', titleValue, { amountCents: cents, category, type: 'expense' });
    state.records.push({ title: titleValue, amountCents: cents, category });
    addFeed('记了一笔 · ' + titleValue + ' ' + money(cents));
    title.value = '';
    amount.value = '';
    state.inputEmitted.clear();
    emit('ui.route.enter', 'app', '今天');
    state.tab = 'today';
    renderTab();
    toast('记好了：' + titleValue + ' ' + money(cents));
  }

  function cancelLedger() {
    const title = document.querySelector('#ledger-form [name="title"]');
    const amount = document.querySelector('#ledger-form [name="amount"]');
    const hasContent = Boolean(title?.value.trim() || amount?.value.trim());
    if (hasContent) {
      emit('ui.form.abandon', 'ledger', '新增支出', {
        hasTitle: Boolean(title?.value.trim()),
        hasAmount: Boolean(amount?.value.trim()),
      });
    }
    state.inputEmitted.clear();
    state.tab = 'today';
    emit('ui.route.enter', 'app', '今天');
    renderTab();
  }

  function setMinutes(value) {
    state.focus.minutes = value;
    emit('ui.click', 'focus', value + ' 分钟');
    renderTab();
  }

  function startFocus() {
    const taskInput = $('focus-task');
    const task = (taskInput?.value || state.focus.task || '专注').trim();
    state.focus.task = task;
    state.focus.running = true;
    state.focus.startedAt = Date.now();
    emit('ui.click', 'focus', '开始专注', { minutes: state.focus.minutes });
    emit('data.create', 'focus', task, { minutes: state.focus.minutes, status: 'running' });
    addFeed('开始专注 · ' + task + ' ' + state.focus.minutes + ' 分钟');
    startTimer();
    renderTab();
  }

  function startTimer() {
    clearInterval(state.focus.timer);
    state.focus.timer = setInterval(() => {
      const el = $('focus-timer');
      if (!el || !state.focus.running) { clearInterval(state.focus.timer); return; }
      const left = Math.max(0, state.focus.minutes * 60000 - (Date.now() - state.focus.startedAt));
      const minutes = String(Math.floor(left / 60000)).padStart(2, '0');
      const seconds = String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
      el.textContent = minutes + ':' + seconds;
      if (left <= 0) endFocus();
    }, 1000);
  }

  function endFocus() {
    if (!state.focus.running) return;
    clearInterval(state.focus.timer);
    state.focus.running = false;
    state.focus.total += state.focus.minutes;
    emit('data.update', 'focus', state.focus.task, {
      status: 'completed', minutes: state.focus.minutes, statusBefore: 'running', statusAfter: 'completed',
    });
    addFeed('完成专注 · ' + state.focus.task + ' ' + state.focus.minutes + ' 分钟');
    toast('这段专注记下了');
    renderTab();
  }

  function cancelFocus() {
    if (!state.focus.running) return;
    clearInterval(state.focus.timer);
    state.focus.running = false;
    emit('data.update', 'focus', state.focus.task, { status: 'cancelled', statusBefore: 'running', statusAfter: 'cancelled' });
    addFeed('放弃专注 · ' + state.focus.task);
    renderTab();
  }

  function savePlan() {
    const title = document.querySelector('#plan-form [name="title"]');
    const time = document.querySelector('#plan-form [name="time"]');
    if (!title || !title.value.trim()) { title?.focus(); toast('先写个安排名字'); return; }
    const value = title.value.trim();
    const clock = (time?.value || '19:00').slice(0, 5);
    const day = new Date(Date.now() + state.scheduleDay * 86400000);
    const dateLabel = state.scheduleDay === 0 ? '今天' : new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(day);
    emit('ui.form.submit', 'schedule', '新建安排', { fields: 2 });
    emit('data.create', 'schedule', value, { date: day.toISOString().slice(0, 10), time: clock });
    state.plans.push({ title: value, date: dateLabel, time: clock });
    addFeed('排了个安排 · ' + value + ' ' + clock);
    title.value = '';
    renderTab();
    toast('安排好了：' + value);
  }

  /* ---------- 生活应用：动作 ---------- */

  function wxOpen(id) {
    const thread = state.wechat.threads[id];
    if (!thread) return;
    state.wechat.view = 'chat';
    state.wechat.chatId = id;
    thread.unread = 0;
    emit('ui.click', 'social', '微信聊天 · ' + thread.name, { platform: 'wechat', conversation: id });
    renderScreen();
  }

  function wxBack() {
    state.wechat.view = 'list';
    state.wechat.chatId = null;
    state.inputEmitted.clear();
    emit('ui.click', 'social', '返回微信列表', { platform: 'wechat' });
    renderScreen();
  }

  function wxSend() {
    const input = $('wx-input');
    const text = (input?.value || '').trim();
    const thread = state.wechat.threads[state.wechat.chatId];
    if (!thread) return;
    if (!text) { input?.focus(); toast('先写一句再发'); return; }
    emit('ui.form.submit', 'social', '发送微信消息', { platform: 'wechat', conversation: state.wechat.chatId, chars: text.length });
    emit('data.create', 'social', '发出消息', { platform: 'wechat', conversation: state.wechat.chatId });
    thread.messages.push({ me: true, text });
    thread.time = hhmm(Date.now());
    state.inputEmitted.delete('微信输入框');
    renderScreen();
    toast('发出去了（只是模拟）');
  }

  function biliOpen(id) {
    const video = BILI_VIDEOS.find((item) => item.id === id);
    if (!video) return;
    state.bili = { videoId: id, liked: false, coined: false, saved: false };
    emit('ui.click', 'video', 'B站视频 · ' + video.title.slice(0, 18), { platform: 'bilibili' });
    emit('ui.route.enter', 'video', 'B站播放页', { platform: 'bilibili' });
    renderScreen();
  }

  function biliBack() {
    state.bili.videoId = null;
    emit('ui.click', 'video', '返回 B 站首页', { platform: 'bilibili' });
    renderScreen();
  }

  function biliToggle(kind) {
    const labels = { like: '点赞', coin: '投币', fav: '收藏' };
    const flags = { like: 'liked', coin: 'coined', fav: 'saved' };
    const flag = flags[kind];
    if (!flag) return;
    state.bili[flag] = !state.bili[flag];
    const video = BILI_VIDEOS.find((item) => item.id === state.bili.videoId);
    emit('ui.click', 'video', 'B站 · ' + labels[kind], { platform: 'bilibili', active: state.bili[flag] });
    if (kind === 'fav' && state.bili[flag]) {
      emit('data.create', 'video', '收藏视频', { platform: 'bilibili', title: video?.title || '' });
    }
    renderScreen();
  }

  function biliLater() {
    const video = BILI_VIDEOS.find((item) => item.id === state.bili.videoId);
    emit('ui.click', 'video', 'B站 · 稍后再看', { platform: 'bilibili' });
    emit('data.create', 'video', '稍后再看', { platform: 'bilibili', title: video?.title || '' });
    toast('加进了稍后再看（模拟）');
    renderScreen();
  }

  function dyNext() {
    state.douyin.index = (state.douyin.index + 1) % DY_VIDEOS.length;
    state.douyin.liked = false;
    emit('ui.click', 'video', '抖音 · 下一条', { platform: 'douyin', index: state.douyin.index });
    renderScreen();
  }

  function dyLike() {
    state.douyin.liked = !state.douyin.liked;
    emit('ui.click', 'video', state.douyin.liked ? '抖音 · 点赞' : '抖音 · 取消点赞', { platform: 'douyin' });
    renderScreen();
  }

  function dyComment() {
    emit('ui.click', 'video', '抖音 · 打开评论', { platform: 'douyin' });
    toast('评论框没做，先记一笔点击');
  }

  function ddCheckin() {
    if (state.dingtalk.checkedIn) return;
    state.dingtalk.checkedIn = true;
    emit('ui.click', 'work', '钉钉 · 打卡', { platform: 'dingtalk' });
    emit('data.create', 'work', '上班打卡', { platform: 'dingtalk', time: hhmm(Date.now()), status: 'checked_in' });
    renderScreen();
    toast('打卡记下了（模拟）');
  }

  function ddApprove(index) {
    const text = state.dingtalk.approvals[index];
    if (!text) return;
    state.dingtalk.approvals.splice(index, 1);
    emit('ui.click', 'work', '钉钉 · 同意审批', { platform: 'dingtalk' });
    emit('data.update', 'work', '审批通过', { platform: 'dingtalk', title: text });
    renderScreen();
    toast('审批已同意（模拟）');
  }

  /* ---------- 剧本 ---------- */

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function fillField(selector, value) {
    const input = document.querySelector(selector);
    if (!input) return;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function runScript(name) {
    if (state.scriptRunning) return;
    state.scriptRunning = true;
    $('run').disabled = true;
    toast('剧本开演，跟着点就行');
    try {
      if (name === 'ledger') {
        goTab('ledger'); await sleep(420);
        fillField('#ledger-form [name="title"]', '食堂午饭'); await sleep(360);
        fillField('#ledger-form [name="amount"]', '18.5'); await sleep(520);
        cancelLedger(); await sleep(460);
        goTab('today'); await sleep(420);
        goTab('ledger'); await sleep(420);
        fillField('#ledger-form [name="title"]', '食堂午饭'); await sleep(300);
        fillField('#ledger-form [name="amount"]', '18.5'); await sleep(360);
        document.querySelector('#ledger-form [data-category="吃饭"]')?.click();
        saveLedger(); await sleep(500);
        goTab('focus'); await sleep(300);
        setMinutes(25); await sleep(240);
        startFocus(); await sleep(700);
        endFocus(); await sleep(420);
        goTab('today');
      } else if (name === 'review') {
        goTab('schedule'); await sleep(420);
        for (const day of [1, 2, 3]) {
          document.querySelector(`.week [data-day="${day}"]`)?.click();
          await sleep(300);
        }
        goTab('focus'); await sleep(400);
        setMinutes(45); await sleep(260);
        startFocus(); await sleep(620);
        endFocus(); await sleep(420);
        goTab('ledger'); await sleep(360);
        fillField('#ledger-form [name="title"]', '助教值班'); await sleep(240);
        fillField('#ledger-form [name="amount"]', '100'); await sleep(300);
        document.querySelector('#ledger-form [data-category="学习"]')?.click();
        saveLedger(); await sleep(400);
        goTab('today');
      } else if (name === 'social') {
        openApp('douyin'); await sleep(700);
        for (let index = 0; index < 3; index += 1) {
          dyNext(); await sleep(650);
        }
        dyLike(); await sleep(500);
        goHome(); await sleep(450);
        openApp('bilibili'); await sleep(650);
        biliOpen('v2'); await sleep(800);
        biliToggle('fav'); await sleep(450);
        goHome(); await sleep(400);
        openApp('wechat'); await sleep(550);
        wxOpen('mom'); await sleep(500);
        fillField('#wx-input', '好，周六回'); await sleep(450);
        wxSend(); await sleep(700);
        goHome();
      } else if (name === 'work') {
        openApp('dingtalk'); await sleep(700);
        ddCheckin(); await sleep(650);
        ddApprove(0); await sleep(550);
        goHome(); await sleep(450);
        openApp('wechat'); await sleep(550);
        wxOpen('ta'); await sleep(500);
        fillField('#wx-input', '收到，周四 6 教见'); await sleep(450);
        wxSend(); await sleep(700);
        goHome();
      } else {
        goTab('today'); await sleep(360);
        for (const query of ['四级', '高数', '物理']) {
          document.querySelector('[data-act="open-search"]')?.click(); await sleep(260);
          fillField('#search-input', query); await sleep(260);
          const input = $('search-input');
          input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await sleep(440);
          document.querySelector('[data-act="close-search"]')?.click(); await sleep(200);
        }
        goTab('schedule'); await sleep(380);
        for (const day of [-1, 0, 2]) {
          document.querySelector(`.week [data-day="${day}"]`)?.click(); await sleep(220);
        }
        goTab('ledger'); await sleep(380);
        fillField('#ledger-form [name="title"]', '奶茶'); await sleep(300);
        fillField('#ledger-form [name="amount"]', '12'); await sleep(300);
        cancelLedger(); await sleep(300);
        goTab('today');
      }
      await analyzeNow(true);
    } catch (error) {
      toast('剧本卡住了：' + error.message, true);
    } finally {
      state.scriptRunning = false;
      $('run').disabled = false;
    }
  }

  /* ---------- 批注 ---------- */

  async function analyzeNow(silent) {
    if (!state.token) {
      $('token').classList.add('attention');
      $('token').focus();
      toast('先填右上角的 adminToken');
      return;
    }
    if (!silent) toast('正在批注…');
    const to = Date.now();
    const from = to - 60 * 60 * 1000;
    try {
      const result = await api('/api/analyze', { method: 'POST', body: { from, to } });
      const added = (result.candidates?.length || 0) + (result.merged?.length || 0);
      const seconds = result.latencyMs ? '（' + (result.latencyMs / 1000).toFixed(1) + 's）' : '';
      if (result.status === 'disabled') toast('模型没启用：去 / 设置里打开，或接一个模拟模型');
      else if (result.status === 'invalid_json') toast('模型返回的不是 JSON，面板里能看到原文');
      else toast(added ? '批注完成：新增 ' + added + ' 条' + seconds : '批注完成：这次没有候选' + seconds);
    } catch (error) {
      if (/token/i.test(error.message)) toast('token 不对，去 config.json 里找 adminToken', true);
      else toast('批注失败：' + error.message, true);
    }
    await refresh();
  }

  function candidateHtml(candidate, index) {
    const percent = Math.round((candidate.confidence || 0) * 100);
    const fresh = !state.seen.has(candidate.id);
    const detail = state.detail && state.detail.id && (candidate.evidence || []).includes(state.detail.id) ? state.detail : null;
    const evidence = (candidate.evidence || []).map((id) => `<button class="ref" data-evidence="${esc(id)}">${esc(id.slice(-10))}</button>`).join(' ');
    return `
      <article class="note ${esc(candidate.status)} ${fresh ? 'is-fresh' : ''}">
        <div class="seal-stamp"><b>${percent}%</b><span>${esc(candidate.label || '意图')}</span></div>
        <div class="note-body">
          <h4>${esc(candidate.label || candidate.intent)}</h4>
          <p class="rationale">${esc(candidate.rationale || '模型没写理由')}</p>
          <div class="evidence">依据 ${evidence || '<span style="color:var(--red)">无</span>'}</div>
        </div>
        <div class="note-foot">
          <code>${esc(candidate.intent)}</code>
          <span>${esc(hhmm(candidate.createdAt))}</span>
          <span class="grow"></span>
          <button class="mini ${candidate.feedback === 'useful' ? 'active' : ''}" data-fb="useful" data-id="${esc(candidate.id)}">有用</button>
          <button class="mini ${candidate.feedback === 'not_useful' ? 'active' : ''}" data-fb="not" data-id="${esc(candidate.id)}">没用</button>
        </div>
        ${detail ? `<pre>${esc(JSON.stringify(detail.event, null, 2))}</pre>` : ''}
      </article>
    `;
  }

  function renderCandidates() {
    const container = $('candidates');
    if (!state.token) {
      container.innerHTML = `
        <div class="empty-state">
          <strong>先连上引擎</strong>
          <p>右上角填 adminToken（在 config.json 里），<br>或者直接打开 <a href="/" style="color:var(--brand)">调试面板</a> 把它复制过来。</p>
        </div>`;
      return;
    }
    if (!state.candidates.length) {
      container.innerHTML = `
        <div class="empty-state">
          <strong>还没有批注</strong>
          <p>跑一段剧本，或者点「立即批注」，<br>引擎会先过规则，再把值得看的一段交给模型。</p>
          <button class="btn ghost" data-act="analyze">现在批注一次</button>
        </div>`;
      return;
    }
    container.innerHTML = state.candidates.map(candidateHtml).join('');
    for (const candidate of state.candidates) state.seen.add(candidate.id);
  }

  function renderMeta() {
    const stats = state.stats;
    const health = state.health;
    if (stats) {
      const failures = stats.failures24h || 0;
      $('mirror-sub').textContent = `最近 60 分钟 · 24h 分析 ${stats.analyses24h} 次${failures ? ` · 失败 ${failures} 次` : ''}`;
      $('event-count').textContent = `${stats.events24h || 0} 条操作 / 24h`;
    }
    if (health?.model) {
      $('model-state').textContent = health.model.enabled ? `模型 · ${health.model.model || '未命名'}` : '模型 · 未启用';
    } else if (state.token) {
      $('model-state').textContent = '引擎未响应';
    }
  }

  function renderTicker() {
    const list = $('ticker');
    if (!state.events.length) {
      list.innerHTML = '<li><time>—</time><span>还没有事件</span></li>';
      return;
    }
    list.innerHTML = state.events.slice(0, 8).map((event) => `
      <li>
        <time>${esc(hhmm(event.occurredAt))}</time>
        <span>${esc(KIND_LABELS[event.kind] || event.kind)} <em>${esc(DOMAIN_LABELS[event.domain] || '')}${event.target ? ' · ' + esc(event.target) : ''}</em></span>
      </li>
    `).join('');
  }

  async function refresh() {
    if (!state.token) { renderCandidates(); return; }
    const results = await Promise.allSettled([
      fetch('/health').then((response) => response.json()),
      api('/api/candidates?status=all&limit=8'),
      api('/api/events?limit=8'),
      api('/api/stats?hours=24'),
      api('/api/windows?limit=4'),
    ]);
    const [health, candidates, events, stats, windows] = results;
    if (health.status === 'fulfilled') state.health = health.value;
    if (candidates.status === 'fulfilled') state.candidates = candidates.value.candidates;
    if (events.status === 'fulfilled') state.events = events.value.events;
    if (stats.status === 'fulfilled') state.stats = stats.value;
    if (windows.status === 'fulfilled') state.windows = windows.value.windows;
    if (candidates.status === 'fulfilled' || events.status === 'fulfilled') {
      setConn('ok', '已连接');
    }
    if (candidates.status === 'rejected' && /token/i.test(candidates.reason?.message || '')) {
      setConn('bad', 'token 不对');
    }
    renderCandidates();
    renderMeta();
    renderTicker();
  }

  /* ---------- 交互绑定 ---------- */

  document.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-tab]');
    if (tab) { goTab(tab.dataset.tab); return; }

    const appOpen = event.target.closest('[data-app-open]');
    if (appOpen) { openApp(appOpen.dataset.appOpen); return; }

    if (event.target.closest('[data-wx-open]')) { wxOpen(event.target.closest('[data-wx-open]').dataset.wxOpen); return; }
    if (event.target.closest('[data-wx-back]')) { wxBack(); return; }
    if (event.target.closest('[data-wx-send]')) { wxSend(); return; }

    if (event.target.closest('[data-bili-open]')) { biliOpen(event.target.closest('[data-bili-open]').dataset.biliOpen); return; }
    if (event.target.closest('[data-bili-back]')) { biliBack(); return; }
    if (event.target.closest('[data-bili-like]')) { biliToggle('like'); return; }
    if (event.target.closest('[data-bili-coin]')) { biliToggle('coin'); return; }
    if (event.target.closest('[data-bili-fav]')) { biliToggle('fav'); return; }
    if (event.target.closest('[data-bili-later]')) { biliLater(); return; }

    if (event.target.closest('[data-dy-next]')) { dyNext(); return; }
    if (event.target.closest('[data-dy-like]')) { dyLike(); return; }
    if (event.target.closest('[data-dy-comment]')) { dyComment(); return; }

    if (event.target.closest('[data-dd-checkin]')) { ddCheckin(); return; }
    if (event.target.closest('[data-dd-approve]')) { ddApprove(Number(event.target.closest('[data-dd-approve]').dataset.ddApprove)); return; }
    if (event.target.closest('[data-vt-refresh]')) { loadVibeTrace(); return; }
    if (event.target.closest('[data-dd-tile]')) {
      emit('ui.click', 'work', '钉钉 · ' + event.target.closest('[data-dd-tile]').dataset.ddTile, { platform: 'dingtalk' });
      return;
    }

    const category = event.target.closest('[data-category]');
    if (category) {
      for (const button of document.querySelectorAll('[data-category]')) button.classList.remove('on');
      category.classList.add('on');
      emit('ui.click', 'ledger', '分类 ' + category.dataset.category);
      return;
    }

    const minutes = event.target.closest('[data-minutes]');
    if (minutes) { setMinutes(Number(minutes.dataset.minutes)); return; }

    const day = event.target.closest('[data-day]');
    if (day) {
      state.scheduleDay = Number(day.dataset.day);
      emit('ui.click', 'schedule', '看 ' + (state.scheduleDay === 0 ? '今天' : new Date(Date.now() + state.scheduleDay * 86400000).toLocaleDateString('zh-CN')));
      renderTab();
      return;
    }

    const feedback = event.target.closest('[data-fb]');
    if (feedback) {
      api(`/api/candidates/${encodeURIComponent(feedback.dataset.id)}/feedback`, {
        method: 'POST',
        body: { verdict: feedback.dataset.fb },
      }).then(() => { toast('记下了'); return refresh(); }).catch((error) => toast(error.message, true));
      return;
    }

    const evidence = event.target.closest('[data-evidence]');
    if (evidence) {
      api('/api/events/' + encodeURIComponent(evidence.dataset.evidence))
        .then((result) => { state.detail = { id: evidence.dataset.evidence, event: result.event }; renderCandidates(); })
        .catch((error) => toast('取不到这条事件：' + error.message, true));
      return;
    }

    const action = event.target.closest('[data-act]')?.dataset.act;
    if (!action) return;
    if (action === 'go-ledger') goTab('ledger');
    else if (action === 'go-focus') goTab('focus');
    else if (action === 'go-schedule') goTab('schedule');
    else if (action === 'open-search') { state.searchOpen = true; state.inputEmitted.delete('搜索词'); emit('ui.click', 'app', '搜索'); renderTab(); }
    else if (action === 'close-search') { state.searchOpen = false; renderTab(); }
    else if (action === 'ledger-cancel') cancelLedger();
    else if (action === 'focus-start') startFocus();
    else if (action === 'focus-end') endFocus();
    else if (action === 'focus-cancel') cancelFocus();
    else if (action === 'analyze') analyzeNow();
  });

  document.addEventListener('submit', (event) => {
    if (event.target.id === 'ledger-form') { event.preventDefault(); saveLedger(); }
    if (event.target.id === 'plan-form') { event.preventDefault(); savePlan(); }
  });

  document.addEventListener('input', (event) => {
    const field = event.target.closest('[data-field]');
    if (!field) return;
    if (field.id === 'wx-input') {
      if (!state.inputEmitted.has('微信输入框')) {
        state.inputEmitted.add('微信输入框');
        emit('ui.input', 'social', '微信输入框', { platform: 'wechat', conversation: state.wechat.chatId });
      }
      return;
    }
    if (field.id === 'search-input') {
      if (!state.inputEmitted.has('搜索词')) {
        state.inputEmitted.add('搜索词');
        emit('ui.input', 'app', '搜索词');
      }
      return;
    }
    if (field.closest('#ledger-form')) {
      const key = 'ledger:' + field.dataset.field;
      if (!state.inputEmitted.has(key)) {
        state.inputEmitted.add(key);
        emit('ui.input', 'ledger', field.dataset.field);
      }
      return;
    }
    if (field.closest('#plan-form')) {
      const key = 'plan:' + field.dataset.field;
      if (!state.inputEmitted.has(key)) {
        state.inputEmitted.add(key);
        emit('ui.input', 'schedule', field.dataset.field);
      }
      return;
    }
    if (field.id === 'focus-task') {
      if (!state.inputEmitted.has('任务')) {
        state.inputEmitted.add('任务');
        emit('ui.input', 'focus', '任务');
      }
      state.focus.task = field.value;
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      const row = event.target.closest('[data-wx-open], [data-bili-open]');
      if (row) { row.click(); return; }
    }
    const input = event.target.closest('#search-input');
    if (!input) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      const value = input.value.trim();
      emit('ui.search', 'app', value || '空搜索', { queryLength: value.length, results: 0 });
      toast(value ? `搜了「${value}」，没有结果` : '空搜索');
    }
    if (event.key === 'Escape') { state.searchOpen = false; renderTab(); }
  });

  let tokenTimer = null;
  $('token').addEventListener('input', (event) => {
    const value = event.target.value.trim();
    state.token = value;
    state.seen.clear();
    clearTimeout(tokenTimer);
    if (!value) {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(PANEL_TOKEN_KEY);
      disconnectSSE();
      setConn('wait', '未连接');
      renderCandidates();
      return;
    }
    localStorage.setItem(TOKEN_KEY, value);
    localStorage.setItem(PANEL_TOKEN_KEY, value);
    event.target.classList.remove('attention');
    setConn('wait', '连接中');
    tokenTimer = setTimeout(() => {
      refresh();
      connectSSE();
      if (state.outbox.length) {
        clearTimeout(state.flushTimer);
        state.flushTimer = setTimeout(flush, 80);
      }
    }, 320);
  });

  async function resetAll() {
    if (!confirm('清空引擎里的事件与候选，并把左边恢复成初始状态？')) return;
    try {
      await api('/api/data', { method: 'DELETE', body: { scope: 'events' } });
    } catch (error) {
      toast('清空失败：' + error.message, true);
      return;
    }
    clearInterval(state.focus.timer);
    state.records = [];
    state.plans = [
      { title: '高数复习', date: '今天', time: '19:00' },
      { title: '英语听力', date: '明天', time: '08:30' },
    ];
    state.feed = [];
    state.focus = { task: '写周报', minutes: 25, running: false, startedAt: null, timer: null, total: 0 };
    state.scheduleDay = 2;
    state.searchOpen = false;
    state.tab = 'today';
    state.screen = 'shunshou';
    state.wechat.view = 'list';
    state.wechat.chatId = null;
    state.bili = { videoId: null, liked: false, coined: false, saved: false };
    state.douyin = { index: 0, liked: false };
    state.dingtalk = { checkedIn: false, approvals: ['报销单 · ¥86.50', '请假审批 · 周五下午'] };
    state.vibetrace = { loading: false, data: null, error: null };
    state.inputEmitted.clear();
    state.candidates = [];
    state.events = [];
    state.seen.clear();
    state.detail = null;
    renderScreen();
    renderCandidates();
    renderTicker();
    toast('清空了，重新来');
    refresh();
  }

  $('reset').addEventListener('click', resetAll);
  $('home-btn').addEventListener('click', goHome);
  $('run').addEventListener('click', () => runScript($('script').value));
  $('analyze').addEventListener('click', () => analyzeNow());

  function tickClock() {
    const text = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    $('clock').textContent = text;
    const homeClock = document.querySelector('.home-clock b');
    if (homeClock) homeClock.textContent = text;
  }

  function disconnectSSE() {
    clearTimeout(state.sseTimer);
    state.sseTimer = null;
    clearTimeout(state.sseDebounce);
    state.sseDebounce = null;
    if (state.sseController) {
      state.sseController.abort();
      state.sseController = null;
    }
    state.sseConnected = false;
  }

  async function connectSSE() {
    if (!state.token) return;
    disconnectSSE();
    const controller = new AbortController();
    state.sseController = controller;
    try {
      const response = await fetch('/api/stream', {
        headers: { Authorization: 'Bearer ' + state.token },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error('HTTP ' + response.status);
      state.sseConnected = true;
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
          if (eventName && eventName !== 'connected' && !state.sseDebounce) {
            state.sseDebounce = setTimeout(() => {
              state.sseDebounce = null;
              refresh().catch(() => {});
            }, 300);
          }
        }
      }
    } catch (error) {
      if (error.name === 'AbortError') return;
    } finally {
      if (state.sseController === controller) {
        state.sseController = null;
        state.sseConnected = false;
        if (state.token) {
          state.sseTimer = setTimeout(() => { connectSSE(); }, 4000);
        }
      }
    }
  }

  /* ---------- 启动 ---------- */

  if (state.token) {
    $('token').value = state.token;
    setConn('wait', '连接中');
    refresh().then(() => {
      if (state.candidates.length || state.events.length) setConn('ok', '已连接');
    });
    connectSSE();
  } else {
    setConn('wait', '待填 token');
  }
  renderScreen();
  renderCandidates();
  tickClock();
  setInterval(tickClock, 30000);
  setInterval(() => {
    if (document.visibilityState !== 'visible' || !state.token || state.sseConnected) return;
    refresh().catch(() => {});
  }, 10000);
})();
