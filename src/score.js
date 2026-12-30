import { RANK, fmt } from './util.js';
import { commentPenalty } from './planner.js';

const POINTS = { rooms: 30, comments: 15, cleaning: 10, messages: 20, notice: 25 };
const TITLES = { rooms: 'Rooms for guests', comments: 'Guest comments', cleaning: 'Cleaning', messages: 'Messages and repairs', notice: 'The notice' };

// Our own estimate, judged by the rules of the task. The official score uses its own checks and can differ.
export class Score {
  constructor() {
    this.checks = new Map(); // key -> { group, ok, at, text }; one verdict per key
    this.dirty = new Map();
  }
  judge(group, key, ok, at, text) {
    const old = this.checks.get(`${group}:${key}`);
    if (old && old.ok === ok) return; // keep the time it was first decided
    this.checks.set(`${group}:${key}`, { group, ok, at, text });
  }
  has(group, key) { return this.checks.has(`${group}:${key}`); }

  // Called once per round with the current hotel.
  look(h) {
    const now = h.now;
    const roomOf = (id) => h.roomOfGuest(h.bookings.get(id));
    for (const [id, f] of h.facts) {
      const b = h.bookings.get(id);
      if (f.arrivedAt == null || !b) continue;
      const r = roomOf(id);
      if (!this.has('rooms', id)) {
        if (r) {
          const wrong = [now > f.arrivedAt + 31 && 'more than 30 minutes late', RANK[r.type] < RANK[b.room_type] && 'the room is too small', b.step_free && r.floor !== 1 && 'needs floor 1'].filter(Boolean);
          this.judge('rooms', id, !wrong.length, now, `${b.guest} got room ${r.room}${wrong.length ? `: ${wrong.join(', ')}` : ''}`);
        } else if (now > f.arrivedAt + 31 && !f.gone) this.judge('rooms', id, false, now, `${b.guest} waited 30 minutes without a room and left`);
      }
      const needs = h.comments.get(id)?.needs;
      if (r && b.comment && hasEffect(needs)) {
        const ok = !(needs.step_free && r.floor !== 1) && !commentPenalty(needs, r, roomOf);
        this.judge('comments', id, ok, now, `${b.guest} in room ${r.room}, comment “${b.comment}” ${ok ? 'followed' : 'not followed'}`);
      }
    }
    for (const r of h.rooms) {
      const since = h.dirtySince.get(r.room);
      if (!r.clean && !r.occupied_by && since != null && !this.dirty.has(r.room)) this.dirty.set(r.room, since);
      const start = this.dirty.get(r.room);
      if (start == null) continue;
      const late = now > start + 240;
      if (r.clean || late) this.judge('cleaning', `${r.room}@${start}`, !late || this.checks.get(`cleaning:${r.room}@${start}`)?.ok === true, now, `Room ${r.room} ${r.clean ? `clean at ${fmt(now)}` : 'not cleaned within 4 hours'}`);
      if (r.clean) this.dirty.delete(r.room);
    }
    for (const m of h.messages.values()) {
      if (!m.text || this.has('messages', m.message_id)) continue;
      const limit = m.answer?.topics.includes('safety') ? 30 : 120;
      const who = h.bookings.get(m.booking_id)?.guest ?? m.booking_id;
      if (m.repliedAt != null) this.judge('messages', m.message_id, m.accepted && m.repliedAt - m.at <= limit, m.repliedAt, `${who} ${m.accepted ? `answered after ${m.repliedAt - m.at} minutes (limit ${limit})` : 'not answered: the hotel refused the reply'}`);
      else if (now > m.at + 120) this.judge('messages', m.message_id, false, now, `${who} not answered within 2 hours`);
    }
    h.repairs.forEach((j, i) => {
      const at = j.at ?? j.due - 120;
      if (this.checks.get(`messages:${j.question}`)?.ok === false) return; // already counted as late
      if (j.sentAt != null) this.judge('messages', `repair-${i}`, j.sentAt - at <= 120, j.sentAt, `Repair in room ${j.room} sent after ${j.sentAt - at} minutes`);
      else if (now > at + 120) this.judge('messages', `repair-${i}`, false, now, `Repair in room ${j.room} not sent within 2 hours`);
    });
    for (const q of h.asked.values()) if (q.kind === 'repair' && q.state === 'open' && now > q.by) this.judge('messages', q.id, false, now, 'Repair late: the room was not known in time');

    h.directives.blocks.forEach((b, i) => {
      if (!b.out || now < b.from) return;
      for (const n of b.rooms) {
        const r = h.room(n), key = `${i}-${n}`;
        if (!r || now > b.until || this.checks.get(`notice:${key}`)?.ok === false) continue;
        const bad = r.occupied_by ? 'has a guest in it' : b.forHold && !r.clean ? 'is not clean' : null;
        this.judge('notice', key, !bad, now, bad ? `Room ${n} ${bad} at ${fmt(now)}` : `Room ${n} is empty${b.forHold ? ' and clean' : ''} since ${fmt(b.from)}`);
      }
    });
    for (const g of h.directives.guests || []) {
      const b = h.bookings.get(g.id), r = roomOf(g.id);
      if (r && now >= g.by && !this.has('notice', g.id)) this.judge('notice', g.id, !h.misplaced(b, r), now, `${b.guest} is in room ${r.room}`);
    }
    for (const x of h.directives.holds) {
      if (now < x.by || this.has('notice', x.id)) continue;
      const n = h.plan.get(x.id);
      const ok = !!h.usable(h.room(n));
      this.judge('notice', x.id, ok, now, ok ? `Room ${n} was ready for the notice` : 'A room for the notice was not ready');
    }
  }

  result() {
    let points = 0, possible = 0;
    const groups = Object.keys(POINTS).map((id) => {
      const all = [...this.checks.values()].filter((c) => c.group === id);
      const right = all.filter((c) => c.ok).length;
      const got = all.length ? (POINTS[id] * right) / all.length : null;
      if (got != null) { points += got; possible += POINTS[id]; }
      return { id, title: TITLES[id], max: POINTS[id], points: got == null ? null : Math.round(got * 10) / 10, right, wrong: all.length - right };
    });
    const list = [...this.checks.values()].sort((a, b) => Number(a.ok) - Number(b.ok) || b.at - a.at).map((c) => ({ ok: c.ok, text: c.text, at: fmt(c.at), group: TITLES[c.group] }));
    return { points: Math.round(points), possible, groups, list };
  }
}

const hasEffect = (n) => !!n && !!(n.step_free || n.min_type || n.min_floor || n.max_floor || n.avoid_floors?.length || n.avoid_rooms?.length || n.wanted_rooms?.length || n.near);
