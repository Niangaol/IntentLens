import crypto from 'node:crypto';

export function signPayload(bodyText, secret) {
  return `sha256=${crypto.createHmac('sha256', secret).update(bodyText).digest('hex')}`;
}

function makeDeliveryId(now) {
  return `dlv_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * 安全动作分发器：默认仅在人工确认或订阅事件发生时，按 Webhook 规则签名投递并留存审计日志。
 */
export function createDispatcher({
  store, getConfig, fetchImpl = globalThis.fetch, logger = console, now = Date.now, bus = null,
}) {
  async function deliverOne(hook, eventType, payload, { targetId = null } = {}) {
    const stamp = now();
    const id = makeDeliveryId(stamp);
    const bodyText = JSON.stringify({
      id,
      event: eventType,
      timestamp: new Date(stamp).toISOString(),
      service: 'intent-lens',
      data: payload,
    });
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'X-IntentLens-Event': eventType,
      'X-IntentLens-Delivery': id,
    };
    if (hook.secret) {
      headers['X-IntentLens-Signature'] = signPayload(bodyText, hook.secret);
    }

    const controller = new AbortController();
    const timeoutMs = Number(hook.timeoutMs) || 5000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    const startedAt = Date.now();
    let status = 'ok';
    let httpStatus = 0;
    let errorMsg = null;

    try {
      const response = await fetchImpl(hook.url, {
        method: 'POST',
        headers,
        body: bodyText,
        signal: controller.signal,
      });
      httpStatus = response.status;
      if (!response.ok) {
        status = 'error';
        errorMsg = `HTTP ${response.status}`;
      }
    } catch (error) {
      status = 'error';
      errorMsg = error?.name === 'AbortError'
        ? `超时（${timeoutMs}ms）`
        : (error?.message ?? String(error));
    } finally {
      clearTimeout(timer);
    }

    const record = {
      id,
      webhookId: hook.id,
      webhookName: hook.name || hook.id,
      eventType,
      targetId,
      url: hook.url,
      status,
      httpStatus,
      latencyMs: Date.now() - startedAt,
      error: errorMsg,
      createdAt: stamp,
    };
    try {
      store.saveDelivery(record);
    } catch (error) {
      logger.warn?.(`保存 Webhook 投递记录失败：${error.message}`);
    }
    bus?.emit('delivery:done', record);
    return record;
  }

  async function dispatch(eventType, payload, { intent = null, confidence = 1, targetId = null } = {}) {
    const hooks = getConfig()?.webhooks ?? [];
    const matched = hooks.filter((hook) => {
      if (!hook.enabled) return false;
      if (!Array.isArray(hook.events) || !hook.events.includes(eventType)) return false;
      if (intent && Array.isArray(hook.intents) && hook.intents.length && !hook.intents.includes(intent)) return false;
      if (eventType.startsWith('candidate.') && Number(confidence) < Number(hook.minConfidence ?? 0)) return false;
      return true;
    });
    if (!matched.length) return [];
    const settled = await Promise.allSettled(
      matched.map((hook) => deliverOne(hook, eventType, payload, { targetId })),
    );
    return settled.map((item) => (item.status === 'fulfilled' ? item.value : null)).filter(Boolean);
  }

  async function testWebhook(webhookId) {
    const hooks = getConfig()?.webhooks ?? [];
    const hook = hooks.find((item) => item.id === webhookId);
    if (!hook) {
      const error = new Error('Webhook 不存在。');
      error.code = 'webhook_not_found';
      throw error;
    }
    return deliverOne(hook, 'webhook.test', {
      test: true,
      message: 'IntentLens webhook connectivity check',
    }, { targetId: hook.id });
  }

  return {
    dispatch,
    deliverOne,
    testWebhook,
  };
}
