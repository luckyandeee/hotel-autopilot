import { sleep, toMin } from './util.js';

const BASE = process.env.HOTEL_URL || 'https://ai-interview.azzurrohotels.com/api/hotel/v1';

// One shared queue keeps us under 5 requests a second. Reads are retried freely.
// A write is only retried when repeating it cannot do harm.
export class HotelApi {
  constructor(key, log = () => {}, gapMs = 240) {
    this.key = key;
    this.log = log;
    this.gapMs = gapMs;
    this.nextSlot = 0;
    this.hotelTime = null;
    this.lastAnswer = null; // when the hotel last answered, and how fast
    this.failedSince = null;
    this.speed = null;
  }

  // For the dashboard: is the connection to the hotel fine, slow or gone?
  connection() {
    if (this.failedSince) return { state: Date.now() - this.failedSince > 3000 ? 'lost' : 'slow', seconds: Math.round((Date.now() - this.failedSince) / 1000) };
    return this.lastAnswer == null ? null : { state: this.speed > 1500 ? 'slow' : 'good', seconds: 0 };
  }

  async slot() {
    const now = Date.now();
    const at = Math.max(now, this.nextSlot);
    this.nextSlot = at + this.gapMs;
    if (at > now) await sleep(at - now);
  }

  async call(method, path, body, { tries = 4, timeout = 5000 } = {}) {
    let last;
    for (let i = 0; i < tries; i++) {
      await this.slot();
      const started = Date.now();
      try {
        const res = await fetch(BASE + path, {
          method,
          headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeout),
        });
        const text = await res.text();
        const ms = Date.now() - started;
        this.speed = this.speed == null ? ms : this.speed * 0.8 + ms * 0.2;
        this.lastAnswer = Date.now();
        this.failedSince = null;
        let data;
        try { data = JSON.parse(text); } catch { data = null; }
        last = { ok: res.ok && data !== null, status: res.status, data: data ?? { error: text.slice(0, 200) } };
        const t = toMin(data?.hotel_time);
        if (t != null) this.hotelTime = t;
        if (res.status === 429) {
          const wait = Number(res.headers.get('retry-after')) || 1;
          this.nextSlot = Math.max(this.nextSlot, Date.now() + Math.min(wait, 5) * 1000);
        }
      } catch (e) {
        this.failedSince ??= started;
        last = { ok: false, status: 0, data: { error: String(e.message || e) } };
      }
      this.log('http', { method, path, body, status: last.status, ms: Date.now() - started, data: last.data });
      const temporary = last.status === 0 || last.status === 429 || last.status >= 500 || (last.status === 200 && !last.ok);
      if (!temporary) return last;
      await sleep(200 * (i + 1));
    }
    return last;
  }

  status() { return this.call('GET', '/status', null, { tries: 1 }); }
  rooms() { return this.call('GET', '/rooms'); }
  // The report comes in pages. Without all of them there is no complete picture.
  async bookings() {
    const rows = [];
    let pages = 1, res;
    for (let page = 1; page <= pages; page++) {
      res = await this.call('GET', page === 1 ? '/bookings' : `/bookings?page=${page}`);
      // Some bookings are far better than none, so a bad page never throws away the good ones.
      if (!res.ok || !Array.isArray(res.data.bookings) || (page > 1 && res.data.page !== page)) {
        if (page === 1) return { ...res, ok: false };
        return { ok: true, status: 200, incomplete: `page ${page} of ${pages}: ${res.ok ? `got page ${res.data.page}` : JSON.stringify(res.data)}`, data: { bookings: rows } };
      }
      pages = res.data.pages || 1;
      rows.push(...res.data.bookings);
    }
    return { ...res, data: { ...res.data, bookings: rows } };
  }
  events(after) { return this.call('GET', `/events?after=${encodeURIComponent(after)}`); }
  // Assigning the same guest to the same room twice, or replying twice, changes nothing.
  assign(booking_id, room) { return this.call('POST', '/assign', { booking_id, room: Number(room) }); }
  reply(body) { return this.call('POST', '/reply', body); }
  // A repeated clean or repair could tie up a second worker, so the main loop
  // looks at the real room state before it tries again.
  clean(room) { return this.call('POST', '/clean', { room: Number(room) }, { tries: 1 }); }
  repair(room) { return this.call('POST', '/repair', { room: Number(room) }, { tries: 1 }); }
}
