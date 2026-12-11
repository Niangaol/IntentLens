export class ModelError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ModelError';
    this.code = code;
    this.details = details;
  }
}

function joinUrl(baseUrl, suffix) {
  return `${String(baseUrl).replace(/\/+$/, '')}${suffix}`;
}

function isLoopback(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname;
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
  } catch {
    return false;
  }
}

function snippet(text, max = 300) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function createModelClient({ config, fetchImpl = globalThis.fetch, logger = console }) {
  let jsonSupported = config.jsonMode !== 'off';

  async function request(messages, { jsonMode, timeoutMs }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    const body = {
      model: config.model,
      messages,
      temperature: config.temperature,
      max_tokens: config.maxTokens,
      stream: false,
    };
    // 本机 Ollama 上的推理模型默认会先“想”一大段，把正文挤出 max_tokens；
    // 顺手那边的约定是本机模型关掉思考模式，这里保持一致。
    if (isLoopback(config.baseUrl)) {
      body.reasoning_effort = 'none';
      // Ollama 默认 5 分钟卸载模型；带 keep_alive 让常驻引擎少付冷启动的时间。
      body.keep_alive = '60m';
    }
    if (jsonMode) body.response_format = { type: 'json_object' };
    const startedAt = Date.now();
    try {
      const response = await fetchImpl(joinUrl(config.baseUrl, '/chat/completions'), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      const latencyMs = Date.now() - startedAt;
      if (!response.ok) {
        return { ok: false, status: response.status, text, latencyMs };
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new ModelError('invalid_response', '模型服务返回的不是 JSON。', { text: snippet(text) });
      }
      const message = data?.choices?.[0]?.message ?? {};
      // 有的推理模型把正文放进 reasoning / reasoning_content，content 为空；
      // 优先用 content，只有它为空时才回退。
      const content = (typeof message.content === 'string' && message.content.trim())
        ? message.content
        : [message.reasoning_content, message.reasoning].find((value) => typeof value === 'string' && value.trim()) ?? '';
      if (!content.trim()) {
        throw new ModelError('empty_content', '模型没有返回文本内容。', {
          text: snippet(text),
          messageKeys: Object.keys(message ?? {}),
        });
      }
      return {
        ok: true,
        content,
        latencyMs,
        usage: data?.usage ?? null,
        model: data?.model ?? config.model,
      };
    } catch (error) {
      if (error instanceof ModelError) throw error;
      if (error?.name === 'AbortError') {
        throw new ModelError('timeout', `模型调用超过 ${Math.round(timeoutMs / 1000)} 秒没有响应。`);
      }
      throw new ModelError('network', `连不上模型服务：${error?.message ?? error}`, { cause: String(error?.cause ?? '') });
    } finally {
      clearTimeout(timer);
    }
  }

  async function complete(messages, { timeoutMs = config.timeoutMs } = {}) {
    if (!config.enabled) throw new ModelError('disabled', '意图模型未启用。');
    if (!config.baseUrl) throw new ModelError('config', '还没有配置模型地址。');
    if (!config.model) throw new ModelError('config', '还没有配置模型名称。');

    const wantJson = config.jsonMode === 'on' || (config.jsonMode === 'auto' && jsonSupported);
    const first = await request(messages, { jsonMode: wantJson, timeoutMs });
    if (first.ok) return { ...first, jsonModeUsed: wantJson };

    // auto 模式下，有些服务不认识 response_format：降级重试一次（只在这种情况下发生第二次请求）。
    if (first.status === 400 && wantJson && config.jsonMode === 'auto') {
      jsonSupported = false;
      logger.warn?.('模型服务不接受 response_format，已自动回退为纯提示词 JSON。');
      const second = await request(messages, { jsonMode: false, timeoutMs });
      if (second.ok) return { ...second, jsonModeUsed: false };
      throw new ModelError(`http_${second.status}`, `模型服务返回 ${second.status}：${snippet(second.text)}`, { status: second.status });
    }
    throw new ModelError(`http_${first.status}`, `模型服务返回 ${first.status}：${snippet(first.text)}`, { status: first.status });
  }

  async function test() {
    if (!config.baseUrl || !config.model) throw new ModelError('config', '请先填写模型地址和模型名称。');
    const startedAt = Date.now();
    const result = await complete(
      [{ role: 'user', content: '只回复两个字：在线' }],
      { timeoutMs: Math.min(config.timeoutMs, 20000) },
    );
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      reply: snippet(result.content, 80),
      model: result.model,
      jsonMode: result.jsonModeUsed,
    };
  }

  return {
    complete,
    test,
    get jsonSupported() { return jsonSupported; },
    config,
  };
}
