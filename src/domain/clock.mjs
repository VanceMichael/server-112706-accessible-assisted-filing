export class SystemClock {
  now() {
    return new Date().toISOString();
  }
}

/** 测试时钟：固定起点并支持手动推进，所有时刻均为 UTC ISO 字符串。 */
export class FakeClock {
  #at;

  constructor(iso) {
    this.#at = iso;
  }

  now() {
    return this.#at;
  }

  set(iso) {
    this.#at = iso;
  }

  advance(ms) {
    const t = Date.parse(this.#at) + ms;
    this.#at = new Date(t).toISOString();
    return this.#at;
  }
}
