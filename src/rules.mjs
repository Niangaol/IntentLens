import crypto from 'node:crypto';

export const NOISE_KINDS = new Set([
  'ui.route.enter', 'ui.session.start', 'ui.session.end', 'engine.baseline', 'engine.warning',
]);

export function isInformative(event) {
  return !NOISE_KINDS.has(event.kind);
}

export function localClock(now = Date.now(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(now));
  const pick = (type) => parts.find((part) => part.type === type)?.value ?? '00';
  const hour = Number(pick('hour')) % 24;
  const minute = Number(pick('minute'));
  return {
    date: `${pick('year')}-${pick('month')}-${pick('day')}`,
    hour,
    minute,
    minutes: hour * 60 + minute,
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function clockToMinutes(text, fallback) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? ''));
  if (!match) return fallback;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function sequenceHits(events) {
  const counts = new Map();
  for (let index = 0; index < events.length - 1; index += 1) {
    const left = events[index];
    const right = events[index + 1];
    if (right.occurredAt - left.occurredAt > 15 * 60 * 1000) continue;
    // 同类事件连续出现不算「操作序列」，那是重复动作，交给 residue 规则。
    if (left.kind === right.kind) continue;
    const key = `${left.kind}>${right.kind}`;
    const entry = counts.get(key) ?? { key, count: 0, informative: false };
    entry.count += 1;
    if (isInformative(left) || isInformative(right)) entry.informative = true;
    counts.set(key, entry);
  }
  return [...counts.values()].sort((a, b) => b.count - a.count);
}

export function computeFeatures(events) {
  const byKind = new Map();
  const byDomain = new Map();
  const byTarget = new Map();
  let informative = 0;
  for (const event of events) {
    byKind.set(event.kind, (byKind.get(event.kind) ?? 0) + 1);
    if (event.domain) byDomain.set(event.domain, (byDomain.get(event.domain) ?? 0) + 1);
    if (event.target) byTarget.set(event.target, (byTarget.get(event.target) ?? 0) + 1);
    if (isInformative(event)) informative += 1;
  }
  const sorted = (map) => [...map.entries()].sort((a, b) => b[1] - a[1]);
  return {
    total: events.length,
    informative,
    firstAt: events.length ? events[0].occurredAt : null,
    lastAt: events.length ? events[events.length - 1].occurredAt : null,
    byKind: sorted(byKind),
    byDomain: sorted(byDomain),
    byTarget: sorted(byTarget).slice(0, 10),
    sequences: sequenceHits(events).slice(0, 8),
  };
}

/**
 * 判断这批事件该不该交给模型。
 * 返回 { trigger, reason, windowFrom, windowTo } 或 null。
 */
export function detectTrigger({
  events, now = Date.now(), rules, state = {},
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
}) {
  if (!events.length) return null;
  const clock = localClock(now, timeZone);
  const informative = events.filter(isInformative);
  const features = computeFeatures(events);

  const dailyMinutes = clockToMinutes(rules.dailyAt, 22 * 60);
  if (clock.minutes >= dailyMinutes && state.dailyKey !== clock.date && events.length >= 2) {
    return {
      trigger: 'daily',
      reason: `${rules.dailyAt} 每日复盘窗口`,
      windowFrom: events[0].occurredAt,
      windowTo: now,
    };
  }

  const morningMinutes = clockToMinutes(rules.morningAt, 8 * 60);
  if (clock.minutes >= morningMinutes && clock.minutes < Math.min(dailyMinutes, 12 * 60) && state.morningKey !== clock.date && events.length >= 2) {
    return {
      trigger: 'morning',
      reason: `${rules.morningAt} 早间梳理窗口`,
      windowFrom: events[0].occurredAt,
      windowTo: now,
    };
  }

  const burstFrom = now - rules.burstWindowMinutes * 60 * 1000;
  const recentInformative = informative.filter((event) => event.occurredAt >= burstFrom);
  if (recentInformative.length >= rules.burstMinEvents) {
    return {
      trigger: 'burst',
      reason: `${rules.burstWindowMinutes} 分钟内 ${recentInformative.length} 个有效操作`,
      windowFrom: Math.max(recentInformative[0].occurredAt, burstFrom),
      windowTo: now,
    };
  }

  const repeated = features.sequences.find((item) => item.count >= 2 && item.informative);
  if (repeated) {
    return {
      trigger: 'sequence',
      reason: `重复出现的操作序列 ${repeated.key} ×${repeated.count}`,
      windowFrom: events[0].occurredAt,
      windowTo: now,
    };
  }

  const abandoned = events.some((event) => event.kind === 'ui.form.abandon');
  const errored = events.some((event) => event.kind === 'ui.error');
  const searches = events.filter((event) => event.kind === 'ui.search').length;
  if (abandoned || errored || searches >= 3) {
    return {
      trigger: 'residue',
      reason: abandoned ? '有表单填到一半放弃' : errored ? '操作过程中出现报错' : `连续搜索 ${searches} 次`,
      windowFrom: events[0].occurredAt,
      windowTo: now,
    };
  }

  const lastAnalysis = Number(state.lastAnalysisAt ?? 0);
  if (lastAnalysis && now - lastAnalysis >= rules.quietMaxMinutes * 60 * 1000 && features.informative >= 3) {
    return {
      trigger: 'quiet',
      reason: `静默 ${rules.quietMaxMinutes} 分钟后的常规梳理`,
      windowFrom: events[0].occurredAt,
      windowTo: now,
    };
  }

  return null;
}

export function makeWindowId(now = Date.now()) {
  return `win_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function windowSignature(events) {
  const kinds = events.map((event) => event.kind).join(',');
  return crypto.createHash('sha1').update(kinds).digest('hex').slice(0, 12);
}

export function createScheduler({
  store, getConfig, analyzer, logger = console, now = Date.now, tickMs = 30000, timeZone,
}) {
  let timer = null;
  let running = false;
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  function readState() {
    return store.getKV('scheduler') ?? {
      lastWindowTo: null,
      lastAnalysisAt: null,
      calls: [],
      dailyKey: null,
      morningKey: null,
      purgedDate: null,
    };
  }

  function saveState(state) {
    store.setKV('scheduler', state);
  }

  async function tick() {
    if (running) return { skipped: 'busy' };
    running = true;
    try {
      const config = getConfig();
      const stamp = now();
      const state = readState();

      // 每天清一次过期数据。
      const clock = localClock(stamp, zone);
      if (state.purgedDate !== clock.date) {
        try {
          store.purge({ retentionDays: config.retentionDays, now: stamp });
          state.purgedDate = clock.date;
          saveState(state);
        } catch (error) {
          logger.warn?.(`清理旧数据失败：${error.message}`);
        }
      }

      if (!config.model.enabled) return { skipped: 'model_disabled' };

      const since = state.lastWindowTo ?? stamp - 30 * 60 * 1000;
      const events = store.listEvents({ since, until: stamp, limit: 1000, order: 'asc' });
      if (!events.length) return { skipped: 'no_events' };

      const trigger = detectTrigger({ events, now: stamp, rules: config.rules, state, timeZone: zone });
      if (!trigger) return { skipped: 'no_trigger' };

      const calls = (Array.isArray(state.calls) ? state.calls : []).filter((at) => stamp - at < 3600 * 1000);
      if (calls.length >= config.rules.maxPerHour) {
        return { skipped: 'hourly_limit' };
      }
      const bypassGap = trigger.trigger === 'daily' || trigger.trigger === 'morning';
      if (!bypassGap && state.lastAnalysisAt && stamp - state.lastAnalysisAt < config.rules.minGapMinutes * 60 * 1000) {
        return { skipped: 'cooldown' };
      }

      const windowEvents = events.filter((event) => event.occurredAt >= trigger.windowFrom && event.occurredAt <= trigger.windowTo);
      const window = {
        // 窗口不绑定单一应用：同一条时间线上可能混着顺手、VibeTrace 和复刻应用的事件。
        id: makeWindowId(stamp),
        app: null,
        fromAt: trigger.windowFrom,
        toAt: trigger.windowTo,
        eventCount: windowEvents.length,
        trigger: trigger.trigger,
        status: 'pending',
        createdAt: stamp,
      };
      store.insertWindow(window);

      state.lastWindowTo = stamp;
      state.lastAnalysisAt = stamp;
      state.calls = [...calls, stamp];
      if (trigger.trigger === 'daily') state.dailyKey = clock.date;
      if (trigger.trigger === 'morning') state.morningKey = clock.date;
      saveState(state);

      try {
        await analyzer.analyzeWindow(window.id);
        store.updateWindowStatus(window.id, 'analyzed');
      } catch (error) {
        store.updateWindowStatus(window.id, 'failed');
        logger.warn?.(`窗口 ${window.id} 分析失败：${error.message}`);
      }
      return { analyzed: window.id, trigger: trigger.trigger, reason: trigger.reason };
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = setInterval(() => { tick().catch((error) => logger.warn?.(`调度失败：${error.message}`)); }, tickMs);
      tick().catch((error) => logger.warn?.(`首次调度失败：${error.message}`));
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    status() {
      return { running: Boolean(timer), tickMs, state: readState() };
    },
  };
}
