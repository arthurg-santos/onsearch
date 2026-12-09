export class DomainScheduler {
  constructor({ perDomainConcurrency = 1, intervalMs = 1000 } = {}) {
    this.perDomainConcurrency = Math.max(1, perDomainConcurrency);
    this.intervalMs = Math.max(0, intervalMs);
    this.domains = new Map();
  }

  #state(domain) {
    let state = this.domains.get(domain);
    if (!state) {
      state = {
        active: 0,
        nextAllowed: 0,
        crawlDelayMs: 0,
        lastRequestAt: 0,
        requests: 0
      };
      this.domains.set(domain, state);
    }
    return state;
  }

  acquire(domain, now = Date.now()) {
    const state = this.#state(domain);
    if (state.active >= this.perDomainConcurrency) return false;
    if (now < state.nextAllowed) return false;
    state.active += 1;
    state.lastRequestAt = now;
    state.requests += 1;
    state.nextAllowed = now + Math.max(this.intervalMs, state.crawlDelayMs);
    return true;
  }

  release(domain) {
    const state = this.#state(domain);
    state.active = Math.max(0, state.active - 1);
  }

  setCrawlDelay(domain, seconds) {
    const state = this.#state(domain);
    const delayMs = Math.max(0, Number(seconds) * 1000 || 0);
    state.crawlDelayMs = delayMs;
    if (delayMs > 0 && state.lastRequestAt > 0) {
      state.nextAllowed = Math.max(state.nextAllowed, state.lastRequestAt + Math.max(this.intervalMs, delayMs));
    }
  }

  defer(domain, delayMs) {
    const state = this.#state(domain);
    state.nextAllowed = Math.max(state.nextAllowed, Date.now() + Math.max(0, delayMs));
  }

  canAcquire(domain, now = Date.now()) {
    const state = this.#state(domain);
    return state.active < this.perDomainConcurrency && now >= state.nextAllowed;
  }

  nextAvailableAt() {
    let earliest = Infinity;
    for (const state of this.domains.values()) {
      if (state.active > 0) continue;
      if (state.nextAllowed < earliest) earliest = state.nextAllowed;
    }
    return earliest;
  }

  getStats() {
    let active = 0;
    let requests = 0;
    for (const state of this.domains.values()) {
      active += state.active;
      requests += state.requests;
    }
    return { domains: this.domains.size, active, requests };
  }
}
