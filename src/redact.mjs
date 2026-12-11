import crypto from 'node:crypto';

const PLACEHOLDER_RE = /\[\[[A-Z]+:[0-9a-f]{8}\]\]/g;

const PATTERNS = {
  phone: { tag: 'PHONE', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
  id: { tag: 'ID', re: /(?<!\d)\d{17}[\dXx](?!\d)/g },
  card: { tag: 'CARD', re: /(?<!\d)\d{16,19}(?!\d)/g },
  email: { tag: 'EMAIL', re: /[\w.+-]+@[\w-]+\.[\w.-]+/g },
};

function hashToken(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 8);
}

export function createRedactor({ patterns = ['phone', 'id', 'card', 'email'], stripKeys = [] } = {}) {
  const active = patterns.filter((name) => PATTERNS[name]).map((name) => PATTERNS[name]);
  const strip = new Set(stripKeys.map((key) => String(key).toLowerCase()));

  function redactText(value) {
    if (typeof value !== 'string' || !value) return value;
    // 先把已有占位符换成哨兵，避免二次脱敏改写哈希。
    const saved = [];
    let text = value.replace(PLACEHOLDER_RE, (match) => {
      saved.push(match);
      return `\u0000PLACEHOLDER${saved.length - 1}\u0000`;
    });
    for (const pattern of active) {
      pattern.re.lastIndex = 0;
      text = text.replace(pattern.re, (match) => `[[${pattern.tag}:${hashToken(match)}]]`);
    }
    text = text.replace(/\u0000PLACEHOLDER(\d+)\u0000/g, (_, index) => saved[Number(index)]);
    return text;
  }

  function redactValue(value, depth = 0) {
    if (depth > 6) return value;
    if (typeof value === 'string') return redactText(value);
    if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) {
        if (strip.has(key.toLowerCase())) continue;
        out[key] = redactValue(item, depth + 1);
      }
      return out;
    }
    return value;
  }

  return {
    stripKeys: [...strip],
    redactText,
    redactValue,
    /** 事件进入提示词前的脱敏副本，不修改原事件。 */
    redactEvent(event) {
      return {
        ...event,
        target: redactText(event.target),
        payload: strip.size || active.length ? redactValue(event.payload) : event.payload,
      };
    },
  };
}
