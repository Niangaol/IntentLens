/**
 * 进程内轻量事件总线：用于将事件摄取、建窗、模型分析、反馈与配置变更实时推送到 SSE。
 */
export function createEventBus() {
  const listeners = new Set();

  function on(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function emit(type, data = {}) {
    if (!listeners.size) return;
    const event = { type, ts: Date.now(), data };
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        /* 单个订阅方异常不影响其他订阅方。 */
      }
    }
  }

  return {
    on,
    emit,
    subscriberCount: () => listeners.size,
  };
}
