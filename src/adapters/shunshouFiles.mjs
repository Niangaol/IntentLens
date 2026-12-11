import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FILES = {
  planner: 'planner.json',
  ledger: 'ledger.json',
  samples: 'samples.json',
  audit: 'agent-audit.json',
};

const DOMAINS = {
  events: 'schedule',
  courseRules: 'course',
  focusSessions: 'focus',
  countdowns: 'countdown',
  trips: 'trip',
  serviceEntries: 'service',
};

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function diffById(previous, next) {
  const left = new Map((previous ?? []).map((item) => [String(item?.id ?? ''), item]));
  const right = new Map((next ?? []).map((item) => [String(item?.id ?? ''), item]));
  const added = [];
  const updated = [];
  const removed = [];
  for (const [id, item] of right) {
    if (!id) continue;
    const before = left.get(id);
    if (!before) added.push(item);
    else if (JSON.stringify(before) !== JSON.stringify(item)) updated.push({ before, after: item });
  }
  for (const [id, item] of left) {
    if (id && !right.has(id)) removed.push(item);
  }
  return { added, updated, removed };
}

function plannerSummary(collection, item) {
  if (!item || typeof item !== 'object') return {};
  if (collection === 'events') {
    return { title: item.title, kind: item.kind, start: item.start, end: item.end, location: item.location, source: item.source };
  }
  if (collection === 'courseRules') {
    return { title: item.title, weekday: item.weekday, startTime: item.startTime, endTime: item.endTime, location: item.location };
  }
  if (collection === 'focusSessions') {
    return { task: item.task, minutes: item.minutes, status: item.status, startedAt: item.startedAt };
  }
  if (collection === 'countdowns') return { title: item.title, kind: item.kind, date: item.date };
  if (collection === 'trips') {
    return {
      title: item.title,
      startDate: item.startDate,
      endDate: item.endDate,
      days: Array.isArray(item.days) ? item.days.length : 0,
      packing: Array.isArray(item.packing) ? item.packing.length : 0,
      visits: Array.isArray(item.visits) ? item.visits.length : 0,
    };
  }
  if (collection === 'serviceEntries') return { title: item.title, category: item.category, entryType: item.entryType };
  return {};
}

function titleOf(collection, item) {
  if (!item || typeof item !== 'object') return '';
  if (collection === 'focusSessions') return item.task ?? '';
  return item.title ?? item.name ?? '';
}

function ledgerSummary(record) {
  if (!record || typeof record !== 'object') return {};
  if (record.type === 'expense') {
    return {
      type: 'expense', title: record.title, category: record.category,
      amountCents: record.amountCents, date: record.date,
    };
  }
  return {
    type: 'work', title: record.title, workplaceId: record.workplaceId,
    durationMinutes: record.durationMinutes, hourlyRateCents: record.hourlyRateCents, date: record.date,
  };
}

function workplaceSummary(workplace) {
  return { name: workplace?.name, hourlyRateCents: workplace?.hourlyRateCents };
}

function sampleSummary(sample) {
  return {
    amountCents: typeof sample?.amountCents === 'number' ? sample.amountCents : null,
    direction: sample?.direction ?? 'UNKNOWN',
    merchant: sample?.merchant ?? '',
    package: sample?.packageName ?? '',
    source: sample?.source ?? '',
    title: sample?.title ?? '',
    text: typeof sample?.text === 'string' ? sample.text.slice(0, 300) : '',
  };
}

export function createShunshouAdapter({
  dir, app = 'shunshou', pollMs = 15000, onEvents, logger = console, now = Date.now,
}) {
  const state = {
    name: 'shunshou',
    enabled: true,
    dir,
    exists: false,
    files: {},
    lastPollAt: null,
    lastError: null,
    baselineAt: null,
    emitted: 0,
  };
  let timer = null;
  let running = false;
  let snapshots = { planner: null, ledger: null, samples: null, audit: null };
  let baselineDone = false;
  const seenSamples = new Set();
  let missingReported = false;

  async function emit(rawEvents, stamp) {
    if (!rawEvents.length) return;
    try {
      const result = await onEvents(rawEvents);
      state.emitted += rawEvents.length;
      if (result?.inserted === 0 && rawEvents.length > 1) {
        logger.debug?.(`顺手适配器：${rawEvents.length} 条事件都已在库里。`);
      }
    } catch (error) {
      state.lastError = `写入事件失败：${error.message}`;
      logger.warn?.(state.lastError);
    }
    state.lastPollAt = stamp;
  }

  function readJson(filePath) {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (error) {
      return { ok: false, missing: true, error };
    }
    const key = path.basename(filePath);
    const previous = state.files[key];
    if (previous && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size) {
      return { ok: true, unchanged: true, mtimeMs: stat.mtimeMs };
    }
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      const value = JSON.parse(text);
      state.files[key] = { ok: true, mtimeMs: stat.mtimeMs, size: stat.size };
      return { ok: true, value, mtimeMs: stat.mtimeMs, size: stat.size };
    } catch (error) {
      state.files[key] = { ok: false, mtimeMs: stat.mtimeMs, size: stat.size, error: error.message };
      state.lastError = `${key} 解析失败：${error.message}`;
      logger.warn?.(`顺手适配器：${key} 不是合法 JSON，本轮跳过。`);
      return { ok: false, error, mtimeMs: stat.mtimeMs };
    }
  }

  function plannerEvents(previous, next, at) {
    const events = [];
    const revision = Number.isFinite(next?.revision) ? next.revision : 0;
    const prevState = previous?.state ?? {};
    const nextState = next?.state ?? {};
    for (const collection of Object.keys(DOMAINS)) {
      const diff = diffById(prevState[collection], nextState[collection]);
      const domain = DOMAINS[collection];
      for (const item of diff.added) {
        events.push({
          app, session: 'desktop', source: 'data', kind: 'data.create', domain,
          target: titleOf(collection, item).slice(0, 120),
          occurredAt: at,
          payload: { ...plannerSummary(collection, item), collection, entityId: item?.id, revision },
          dedupeKey: `shunshou:planner:${collection}:${item?.id}:create:${revision}`,
        });
      }
      for (const { before, after } of diff.updated) {
        const payload = { ...plannerSummary(collection, after), entityId: after?.id, revision };
        if (collection === 'focusSessions') {
          payload.statusBefore = before?.status;
          payload.statusAfter = after?.status;
        }
        events.push({
          app, session: 'desktop', source: 'data', kind: 'data.update', domain,
          target: titleOf(collection, after).slice(0, 120),
          occurredAt: at, payload,
          dedupeKey: `shunshou:planner:${collection}:${after?.id}:update:${revision}`,
        });
      }
      for (const item of diff.removed) {
        events.push({
          app, session: 'desktop', source: 'data', kind: 'data.delete', domain,
          target: titleOf(collection, item).slice(0, 120),
          occurredAt: at,
          payload: { ...plannerSummary(collection, item), collection, entityId: item?.id, revision },
          dedupeKey: `shunshou:planner:${collection}:${item?.id}:delete:${revision}`,
        });
      }
    }
    return events;
  }

  function ledgerEvents(previousDoc, nextDoc, at) {
    const events = [];
    const revision = toMs(nextDoc?.updatedAt) ?? at;
    const prev = previousDoc?.ledger ?? {};
    const next = nextDoc?.ledger ?? {};
    const records = diffById(prev.records, next.records);
    for (const record of records.added) {
      events.push({
        app, session: 'desktop', source: 'data', kind: 'data.create',
        domain: 'ledger', target: String(record?.title ?? '').slice(0, 120), occurredAt: at,
        payload: { ...ledgerSummary(record), entityId: record?.id, collection: 'records', revision },
        dedupeKey: `shunshou:ledger:records:${record?.id}:create:${revision}`,
      });
    }
    for (const { after } of records.updated) {
      events.push({
        app, session: 'desktop', source: 'data', kind: 'data.update',
        domain: 'ledger', target: String(after?.title ?? '').slice(0, 120), occurredAt: at,
        payload: { ...ledgerSummary(after), entityId: after?.id, collection: 'records', revision },
        dedupeKey: `shunshou:ledger:records:${after?.id}:update:${revision}`,
      });
    }
    for (const record of records.removed) {
      events.push({
        app, session: 'desktop', source: 'data', kind: 'data.delete',
        domain: 'ledger', target: String(record?.title ?? '').slice(0, 120), occurredAt: at,
        payload: { ...ledgerSummary(record), entityId: record?.id, collection: 'records', revision },
        dedupeKey: `shunshou:ledger:records:${record?.id}:delete:${revision}`,
      });
    }
    const workplaces = diffById(prev.workplaces, next.workplaces);
    for (const workplace of workplaces.added) {
      events.push({
        app, session: 'desktop', source: 'data', kind: 'data.create', domain: 'workplace',
        target: String(workplace?.name ?? '').slice(0, 120), occurredAt: at,
        payload: { ...workplaceSummary(workplace), entityId: workplace?.id, collection: 'workplaces', revision },
        dedupeKey: `shunshou:ledger:workplaces:${workplace?.id}:create:${revision}`,
      });
    }
    for (const { after } of workplaces.updated) {
      events.push({
        app, session: 'desktop', source: 'data', kind: 'data.update', domain: 'workplace',
        target: String(after?.name ?? '').slice(0, 120), occurredAt: at,
        payload: { ...workplaceSummary(after), entityId: after?.id, collection: 'workplaces', revision },
        dedupeKey: `shunshou:ledger:workplaces:${after?.id}:update:${revision}`,
      });
    }
    for (const workplace of workplaces.removed) {
      events.push({
        app, session: 'desktop', source: 'data', kind: 'data.delete', domain: 'workplace',
        target: String(workplace?.name ?? '').slice(0, 120), occurredAt: at,
        payload: { ...workplaceSummary(workplace), entityId: workplace?.id, collection: 'workplaces', revision },
        dedupeKey: `shunshou:ledger:workplaces:${workplace?.id}:delete:${revision}`,
      });
    }
    return events;
  }

  function sampleEvents(previousSamples, nextSamples, at) {
    const events = [];
    for (const sample of nextSamples ?? []) {
      const id = String(sample?.id ?? '');
      if (!id || seenSamples.has(id)) continue;
      seenSamples.add(id);
      if (previousSamples) {
        const occurredAt = toMs(sample?.at) ?? at;
        events.push({
          app, session: 'android', source: 'system', kind: 'system.payment',
          domain: 'ledger', target: String(sample?.merchant || sample?.title || '付款通知').slice(0, 120),
          occurredAt,
          payload: { ...sampleSummary(sample), entityId: id },
          dedupeKey: `shunshou:sample:${id}`,
        });
      }
    }
    return events;
  }

  function auditEvents(previousAudit, nextAudit, at) {
    const events = [];
    const previousCount = Array.isArray(previousAudit) ? previousAudit.length : 0;
    if (!Array.isArray(nextAudit)) return events;
    for (let index = previousCount; index < nextAudit.length; index += 1) {
      const entry = nextAudit[index];
      if (!entry || typeof entry !== 'object') continue;
      const occurredAt = toMs(entry.at) ?? at;
      const key = crypto.createHash('sha1').update(`${entry.at}|${entry.tool}|${entry.actor}|${index}`).digest('hex').slice(0, 12);
      events.push({
        app, session: 'desktop', source: 'agent', kind: 'agent.call',
        domain: 'assistant', target: String(entry.tool ?? '').slice(0, 120), occurredAt,
        payload: {
          tool: entry.tool, actor: entry.actor, actorKind: entry.actorKind,
          ok: entry.ok, error: entry.error, summary: String(entry.summary ?? '').slice(0, 200),
        },
        dedupeKey: `shunshou:audit:${key}`,
      });
    }
    return events;
  }

  async function poll() {
    if (running) return;
    running = true;
    try {
      state.exists = fs.existsSync(dir);
      if (!state.exists) {
        if (!missingReported) {
          logger.warn?.(`顺手适配器：目录不存在，先空转：${dir}`);
          missingReported = true;
        }
        state.lastPollAt = now();
        return;
      }
      if (missingReported) {
        logger.info?.(`顺手适配器：目录已出现，开始观察：${dir}`);
        missingReported = false;
      }
      const stamp = now();
      const planner = readJson(path.join(dir, FILES.planner));
      const ledger = readJson(path.join(dir, FILES.ledger));
      const samples = readJson(path.join(dir, FILES.samples));
      const audit = readJson(path.join(dir, FILES.audit));

      const firstObservation = !baselineDone && snapshots.planner === null &&
        (planner.ok || ledger.ok || samples.ok || audit.ok);
      if (firstObservation) {
        baselineDone = true;
        state.baselineAt = stamp;
        const summary = {
          planner: planner.ok ? { revision: planner.value?.revision ?? null, records: countCollections(planner.value?.state) } : null,
          ledger: ledger.ok ? { records: ledger.value?.ledger?.records?.length ?? 0, workplaces: ledger.value?.ledger?.workplaces?.length ?? 0 } : null,
          samples: samples.ok ? { count: Array.isArray(samples.value) ? samples.value.length : 0 } : null,
          audit: audit.ok ? { count: Array.isArray(audit.value) ? audit.value.length : 0 } : null,
        };
        snapshots.planner = planner.ok ? planner.value : null;
        snapshots.ledger = ledger.ok ? ledger.value : null;
        snapshots.samples = samples.ok ? samples.value : null;
        snapshots.audit = audit.ok ? audit.value : null;
        for (const sample of snapshots.samples ?? []) {
          if (sample?.id) seenSamples.add(String(sample.id));
        }
        await emit([{
          app, session: 'desktop', source: 'engine', kind: 'engine.baseline',
          domain: 'system', target: '顺手数据基线', occurredAt: stamp,
          payload: summary, dedupeKey: null,
        }], stamp);
        return;
      }

      const events = [];
      const plannerMtime = planner.mtimeMs ?? stamp;
      if (planner.ok && !planner.unchanged && planner.value) {
        events.push(...plannerEvents(snapshots.planner, planner.value, plannerMtime));
        snapshots.planner = planner.value;
      }
      const ledgerMtime = ledger.mtimeMs ?? stamp;
      if (ledger.ok && !ledger.unchanged && ledger.value) {
        const changedAt = toMs(ledger.value?.updatedAt) ?? ledgerMtime;
        events.push(...ledgerEvents(snapshots.ledger, ledger.value, changedAt));
        snapshots.ledger = ledger.value;
      }
      const sampleMtime = samples.mtimeMs ?? stamp;
      if (samples.ok && !samples.unchanged && Array.isArray(samples.value)) {
        events.push(...sampleEvents(snapshots.samples, samples.value, sampleMtime));
        snapshots.samples = samples.value;
      }
      const auditMtime = audit.mtimeMs ?? stamp;
      if (audit.ok && !audit.unchanged && Array.isArray(audit.value)) {
        events.push(...auditEvents(snapshots.audit, audit.value, auditMtime));
        snapshots.audit = audit.value;
      }
      await emit(events, stamp);
      state.lastPollAt = stamp;
    } catch (error) {
      state.lastError = error.message;
      logger.warn?.(`顺手适配器本轮失败：${error.message}`);
    } finally {
      running = false;
    }
  }

  function countCollections(plannerState) {
    if (!plannerState || typeof plannerState !== 'object') return null;
    const out = {};
    for (const key of Object.keys(DOMAINS)) {
      out[key] = Array.isArray(plannerState[key]) ? plannerState[key].length : 0;
    }
    return out;
  }

  return {
    start() {
      if (timer) return;
      poll().catch(() => {});
      timer = setInterval(() => { poll().catch(() => {}); }, pollMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    poll,
    status() {
      return {
        name: state.name,
        enabled: state.enabled,
        dir: state.dir,
        exists: state.exists,
        baselineAt: state.baselineAt,
        lastPollAt: state.lastPollAt,
        lastError: state.lastError,
        files: state.files,
        emitted: state.emitted,
      };
    },
  };
}
