import { toMin } from './util.js';

// A tiny in-memory copy of the hotel, driven by hand-moved time. Implements the same methods as HotelApi.
export class FakeHotel {
  constructor({ bookings, script = [], dirty = [] }) {
    this.t = 360; this.hotelTime = 360;
    this.b = new Map(bookings.map((b) => [b.booking_id, { comment: '', step_free: false, children: 0, nights: 1, room: null, ...b }]));
    this.r = [];
    for (let f = 1; f <= 4; f++) for (let n = 1; n <= 5; n++) {
      this.r.push({ room: `${f}0${n}`, floor: f, type: n < 3 ? 'single' : n < 5 ? 'double' : 'family', occupied_by: null, clean: !dirty.includes(`${f}0${n}`), cleaner_inside: false });
    }
    for (const b of this.b.values()) if (b.room) this.room(b.room).occupied_by = b.booking_id;
    this.script = [...script]; this.ev = []; this.count = 0; this.jobs = []; this.arrived = new Map();
    this.left = []; this.replies = []; this.bad = []; this.repaired = [];
  }
  room(n) { return this.r.find((x) => x.room === String(n)); }
  push(type, data, at = hh(this.t)) {
    if (data.room) data = { ...data, room: Number(data.room) };
    const e = { event_id: `E${++this.count}`, type, occurred_at: at, data };
    this.ev.push(e);
    if (this.count % 3 === 0) this.ev.push(e); // the real system repeats events
  }
  advance(min) {
    for (let i = 0; i < min; i++) {
      this.t++; this.hotelTime = this.t;
      for (const j of this.jobs.filter((j) => j.at === this.t)) {
        if (j.kind === 'clean') { const r = this.room(j.room); r.clean = true; r.cleaner_inside = false; this.push('cleaning.finished', { room: j.room }); }
        else { this.repaired.push(j.room); this.push('repair.finished', { room: j.room }); }
      }
      this.jobs = this.jobs.filter((j) => j.at > this.t);
      for (const b of this.b.values()) {
        if (toMin(b.arrival_time) === this.t && b.status === 'expected') { this.arrived.set(b.booking_id, this.t); this.push('guest.arrived', { booking_id: b.booking_id }); }
        if (b.checkout_due === hh(this.t) && b.status === 'in_house') {
          const r = this.r.find((x) => x.occupied_by === b.booking_id);
          b.status = 'checked_out'; r.occupied_by = null; r.clean = false;
          this.push('guest.checked_out', { booking_id: b.booking_id, room: r.room });
        }
      }
      for (const [id, at] of this.arrived) if (this.b.get(id).status === 'expected' && this.t > at + 30) { this.b.get(id).status = 'left'; this.left.push(id); }
      for (const s of this.script.filter((s) => s.at === hh(this.t))) { if (s.apply?.(this) !== false) this.push(s.type, s.data, s.occurred_at); }
    }
  }
  ok(data = {}) { return { ok: true, status: 200, data: { ...data, hotel_time: hh(this.t) } }; }
  no(error) { this.bad.push(error); return { ok: false, status: 409, data: { error } }; }
  async rooms() {
    if (this.t >= 1320) return { ok: false, status: 410, data: { error: 'The hotel day is over.' } };
    return this.ok({ rooms: this.r.map((r) => ({ ...r, room: Number(r.room) })) });
  }
  async bookings() { return this.ok({ bookings: structuredClone([...this.b.values()]) }); }
  async events(after) { return this.ok({ events: this.ev.slice(after, after + 50), next: Math.min(this.ev.length, after + 50) }); }
  async assign(id, n) {
    const r = this.room(n), b = this.b.get(id);
    if (r.occupied_by || !r.clean) return this.no(`bad assign ${id} ${n}`);
    const old = this.r.find((x) => x.occupied_by === id);
    if (old) { old.occupied_by = null; old.clean = false; }
    r.occupied_by = id; b.status = 'in_house'; b.room = String(n);
    return this.ok();
  }
  async clean(n) {
    const r = this.room(n);
    if (r.occupied_by || this.r.filter((x) => x.cleaner_inside).length >= 2) return this.no(`bad clean ${n}`);
    r.cleaner_inside = true; this.jobs.push({ kind: 'clean', room: String(n), at: this.t + 30 });
    return this.ok();
  }
  async repair(n) {
    if (this.jobs.some((j) => j.kind === 'repair')) return this.no(`bad repair ${n}`);
    this.jobs.push({ kind: 'repair', room: String(n), at: this.t + 45 });
    return this.ok();
  }
  async reply(x) { this.replies.push({ ...x, at: this.t }); return this.ok(); }
}
const hh = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
