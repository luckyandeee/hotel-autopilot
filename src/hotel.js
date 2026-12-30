import { readFileSync, existsSync, writeFileSync, statSync } from 'node:fs';
import { makePlan, commentPenalty, TURNOVER, CLEAN_MIN } from './planner.js';
import { askJson } from './ai.js';
import { COMMENTS, MESSAGE, NOTICE, TRIAGE } from './prompts.js';
import { quickTriage, fromAi, KINDS, reach } from './triage.js';
import { readComment, readMessage, finishReply } from './rules.js';
import { Score } from './score.js';
import { toMin, fmt, RANK, sleep } from './util.js';

const WAIT_LIMIT = 30;
const REPAIR_MIN = 45;
const GONE = new Set(['cancelled', 'canceled', 'checked_out', 'no_show', 'left', 'departed', 'completed']);
const HERE = new Set(['staying', 'checked_in', 'in_house', 'occupied', 'inhouse']);

export class Hotel {
  constructor(api, { log, say, stateFile, controlFile, ask = askJson, score = true, autopilot = true }) {
    Object.assign(this, { api, log, say, stateFile, controlFile, ask, autopilot });
    this.now = 0;
    this.cursor = 0;
    this.seenEvents = new Set();
    this.report = new Map();   // booking_id -> row from the hourly report
    this.patches = [];         // booking events in order, replayed on top of the report
    this.bookings = new Map(); // report + patches
    this.rooms = [];
    this.facts = new Map();    // booking_id -> { arrivedAt, assigned, assignedTick }
    this.comments = new Map(); // booking_id -> { text, needs }
    this.dirtySince = new Map();
    this.cleaningSince = new Map();
    this.messages = new Map(); // message_id -> { state, ... }
    this.repairs = [];         // { room, due, urgent, sentAt, done }
    this.notices = [];
    this.directives = { blocks: [], holds: [] };
    this.cleaners = 2;
    this.plan = new Map();
    this.demands = [];
    this.history = [];
    this.hazards = new Map(); // room -> until when nobody may be sent in
    this.noticeSteps = []; // what was done for the notice, for the person watching
    this.score = score ? new Score() : null; // an estimate for test days, never used for decisions
    this.moves = [];
    this.questions = new Map(); // things only a person can decide
    this.settled = new Set();   // questions already answered
    this.asked = new Map();     // every question with how it ended, for the issues board
    this.reportHour = -1;
    this.wantReport = true;
    this.tick = 0;
    this.control = {};
    this.controlStamp = 0;
    this.waitingForAi = new Set();
    this.load();
  }

  // ---------- small helpers ----------
  fact(id) {
    if (!this.facts.has(id)) this.facts.set(id, {});
    return this.facts.get(id);
  }
  room(n) { return this.rooms.find((r) => r.room === String(n)); }
  occupantIs(r, b) { return r.occupied_by != null && (r.occupied_by === b.booking_id || r.occupied_by === b.guest); }
  bookingIn(r) {
    if (r?.occupied_by == null) return null;
    return this.bookings.get(r.occupied_by) || [...this.bookings.values()].find((b) => b.guest === r.occupied_by && !this.isGone(b)) || null;
  }
  roomOfGuest(b) { return b ? this.rooms.find((r) => this.occupantIs(r, b)) || null : null; }
  status(b) { return String(b.status || '').toLowerCase(); }
  isGone(b) { return GONE.has(this.status(b)) || this.fact(b.booking_id).gone; }
  isHere(b) { return HERE.has(this.status(b)) || this.roomOfGuest(b) != null; }

  save() {
    if (!this.stateFile) return;
    writeFileSync(this.stateFile, JSON.stringify({
      savedAt: Date.now(), now: this.now,
      comments: [...this.comments], messages: [...this.messages].filter(([, m]) => m.state === 'done'),
      repairs: this.repairs, notices: this.notices, directives: this.directives, cleaners: this.cleaners,
      dirtySince: [...this.dirtySince],
    }));
  }
  load() {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    const s = JSON.parse(readFileSync(this.stateFile, 'utf8'));
    this.comments = new Map(s.comments);
    this.messages = new Map(s.messages);
    this.dirtySince = new Map(s.dirtySince);
    Object.assign(this, { repairs: s.repairs, notices: s.notices, directives: s.directives, cleaners: s.cleaners });
    this.say(`resumed from ${fmt(s.now)}`);
  }

  // ---------- reading the hotel ----------
  async step() {
    this.tick++;
    this.readControl();
    await this.readEvents();
    const rooms = await this.api.rooms();
    if (rooms.status === 410) return false;
    if (rooms.ok) this.takeRooms(rooms.data);
    this.now = this.api.hotelTime ?? this.now;
    const hour = Math.floor(this.now / 60);
    if (this.tick >= (this.reportRetry ?? 0) && (this.wantReport || hour !== this.reportHour)) await this.readReport(hour);
    this.addStrangers();
    if (!this.rooms.length || !this.bookings.size) return true;

    this.readComments();
    this.makePlan();
    await this.placeGuests();
    await this.sendCleaners();
    await this.sendRepair();
    this.reviewQuestions();
    this.noteReadyRooms();
    this.score?.look(this);
    this.save();
    return true;
  }

  async readEvents() {
    for (let page = 0; page < 10; page++) {
      const res = await this.api.events(this.cursor);
      if (!res.ok) return;
      const list = res.data.events || [];
      this.now = this.api.hotelTime ?? this.now;
      for (const e of list) {
        if (this.seenEvents.has(e.event_id)) continue;
        this.seenEvents.add(e.event_id);
        try { this.takeEvent(e); } catch (err) { this.say(`! event ${e.event_id} failed: ${err.message}`); }
      }
      const next = res.data.next;
      const moved = next != null && next !== this.cursor;
      if (moved) this.cursor = next;
      if (!moved || list.length < 50) return;
    }
  }

  takeEvent(e) {
    const d = e.data || {};
    const id = d.booking_id;
    const at = toMin(e.occurred_at) ?? this.now;
    this.log('event', e);
    switch (e.type) {
      case 'booking.created':
      case 'booking.changed':
        this.patches.push({ id, at, fields: flatten(d), created: e.type === 'booking.created' });
        this.rebuild();
        if (!this.bookings.has(id)) this.wantReport = true;
        this.say(`${e.type} ${id} ${JSON.stringify(d)}`);
        break;
      case 'booking.cancelled':
        this.patches.push({ id, at, fields: { status: 'cancelled' } });
        this.rebuild();
        this.say(`cancelled ${id}`);
        this.did('booking', `Booking of ${this.bookings.get(id)?.guest ?? id} was cancelled`);
        break;
      case 'guest.arrived':
        this.fact(id).arrivedAt ??= at;
        if (!this.bookings.has(id)) this.wantReport = true;
        this.did('booking', `${this.bookings.get(id)?.guest ?? id} arrived`);
        this.say(`arrived ${id} ${this.bookings.get(id)?.guest ?? ''} (at ${fmt(at)})`);
        break;
      case 'guest.checked_out':
        this.fact(id).gone = true;
        if (d.room) this.dirtySince.set(String(d.room), at);
        this.say(`checked out ${id} from ${d.room}`);
        this.did('booking', `${this.bookings.get(id)?.guest ?? id} left room ${d.room}`);
        break;
      case 'message.received':
        this.takeMessage(d, at);
        break;
      case 'cleaning.finished':
        this.cleaningSince.delete(String(d.room));
        this.did('cleaning', `Room ${d.room} is clean`);
        break;
      case 'repair.finished': {
        const job = this.repairs.find((r) => r.room === String(d.room) && (r.sentAt != null || r.unsure) && !r.done);
        if (job) Object.assign(job, { done: true, doneAt: at });
        this.say(`repair finished ${d.room}`);
        this.did('repair', `Repair finished in room ${d.room}`);
        break;
      }
      case 'notice':
        if (!this.notices.some((n) => n.id === e.event_id)) this.takeNotice(e.event_id, d.text, at);
        break;
      default:
        this.say(`? unknown event ${JSON.stringify(e)}`);
    }
  }

  takeRooms(data) {
    const list = Array.isArray(data) ? data : data.rooms;
    if (!Array.isArray(list) || !list.length) return;
    this.rooms = list.map((r) => ({ ...r, room: String(r.room), floor: Number(r.floor ?? String(r.room)[0]) }));
    for (const r of this.rooms) {
      if (r.clean) this.dirtySince.delete(r.room);
      else if (!r.occupied_by && !this.dirtySince.has(r.room)) this.dirtySince.set(r.room, this.api.hotelTime ?? this.now);
      if (!r.cleaner_inside) this.cleaningSince.delete(r.room);
      else if (!this.cleaningSince.has(r.room)) this.cleaningSince.set(r.room, this.api.hotelTime ?? this.now);
    }
  }

  async readReport(hour) {
    const res = await this.api.bookings();
    if (!res.ok) return this.say(`! booking report failed: ${JSON.stringify(res.data)}`);
    const list = Array.isArray(res.data) ? res.data : res.data.bookings;
    if (!Array.isArray(list)) return;
    for (const b of list) this.report.set(b.booking_id, b);
    if (res.incomplete) this.say(`! booking report is incomplete, ${res.incomplete}`);
    // An incomplete report is tried again soon, but not every second.
    this.reportHour = res.incomplete ? -1 : hour;
    this.reportRetry = res.incomplete ? this.tick + 10 : 0;
    this.wantReport = false;
    this.rebuild();
  }

  // The report can be an hour old, so everything the events told us is applied on top of it.
  rebuild() {
    const all = new Map([...this.report].map(([k, b]) => [k, { ...b }]));
    // Events can arrive out of order, even a cancellation before its own booking.
    const inOrder = [...this.patches].sort((a, b) => Number(b.created) - Number(a.created) || a.at - b.at);
    for (const p of inOrder) {
      if (!all.has(p.id)) {
        if (!p.created) continue;
        all.set(p.id, { booking_id: p.id, status: 'booked' });
      }
      const target = all.get(p.id);
      if (p.created && this.report.has(p.id)) continue; // the report already holds at least this much
      Object.assign(target, p.fields);
    }
    this.bookings = all;
  }

  // Somebody is at the desk but in no report or event. A large room on floor 1 suits whatever they booked.
  addStrangers() {
    for (const [id, f] of this.facts) {
      if (f.arrivedAt == null || this.bookings.has(id)) continue;
      f.strangeSince ??= this.tick;
      if (this.tick === f.strangeSince) { this.wantReport = true; continue; }
      if (this.tick < f.strangeSince + 3) continue;
      this.say(`! no booking found for ${id}; giving the best free room`);
      this.report.set(id, { booking_id: id, guest: id, room_type: 'single', status: 'expected', comment: '', arrival_time: fmt(f.arrivedAt) });
      this.comments.set(id, { text: '', needs: { min_type: 'family', max_floor: 1, must: false } });
      this.rebuild();
    }
  }

  // The history a person can read: what was done, when, and about what.
  did(kind, text) { this.history.push({ at: this.now, kind, text }); }

  // ---------- understanding text ----------
  readComments() {
    const fresh = [...this.bookings.values()].filter((b) => {
      const text = (b.comment || '').trim();
      return text && !this.isGone(b) && this.comments.get(b.booking_id)?.text !== text;
    });
    if (!fresh.length) return;
    for (const b of fresh) this.comments.set(b.booking_id, { text: b.comment.trim(), needs: readComment(b.comment) });
    const guests = [...this.bookings.values()].map((b) => `${b.booking_id}: ${b.guest}`).join('\n');
    const items = fresh.map((b) => ({ booking_id: b.booking_id, guest: b.guest, room_type: b.room_type, children: b.children, comment: b.comment }));
    this.background(`comments`, async () => {
      const out = await this.ask(COMMENTS, `Guest list:\n${guests}\n\nComments:\n${JSON.stringify(items, null, 1)}`, { timeout: 40000 });
      for (const b of fresh) {
        const needs = cleanNeeds(out[b.booking_id]);
        if (!needs) continue;
        this.comments.set(b.booking_id, { text: b.comment.trim(), needs });
        this.say(`comment ${b.booking_id} "${b.comment}" -> ${short(needs)}`);
      }
    });
  }

  takeMessage(d, at) {
    if (this.messages.has(d.message_id)) return;
    const m = { ...d, at, state: 'reading', triage: quickTriage(d.text) };
    this.messages.set(d.message_id, m);
    this.say(`message ${d.message_id} from ${d.booking_id}: ${d.text}`);
    this.background(`triage ${d.message_id}`, () => this.sortMessage(m));
    this.background(`message ${d.message_id}`, async () => {
      // After a restart a message can come in before the guest list is loaded.
      for (let i = 0; i < 40 && !this.bookings.size; i++) await sleep(250);
      const b = this.bookings.get(d.booking_id);
      const own = this.roomOfGuest(b)?.room ?? null;
      const where = own ? `is staying in room ${own}` : 'has not been given a room yet';
      const about = b ? `Guest ${b.guest}, booked ${b.room_type}, ${b.nights} night(s), ${where}. Arrival ${b.arrival_time ?? '-'}, checkout ${b.checkout_due ?? '-'}.` : `Guest ${where}.`;
      let read;
      try {
        read = await this.ask(MESSAGE, `Time now: ${fmt(this.now)}. ${about}\nMessage:\n<<<${d.text}>>>`, { timeout: 15000 });
        if (!Array.isArray(read.topics)) throw new Error('no topics');
      } catch (err) {
        this.say(`! AI failed on ${d.message_id} (${err.message}); using rules`);
        read = readMessage(d.text);
      }
      const answer = finishReply(read, d.text, b?.guest);
      m.answer = answer;
      if (answer.topics.includes('safety')) this.raiseDanger(m);
      const broken = read.broken_room || own || this.facts.get(d.booking_id)?.assigned || this.guessRoom(d.text, b);
      if (read.something_broken && broken) this.addRepair(broken, at, answer.topics.includes('safety'));
      else if (read.something_broken) {
        this.askPerson({
          id: `repair-${d.message_id}`, kind: 'repair', title: 'Which room needs the repair person?', by: at + 120, at,
          text: `${b?.guest ?? d.booking_id} wrote: “${d.text}”`,
          hint: `The message names no room, and ${b?.guest ?? 'the sender'} has no room here yet. Rooms with guests are listed first. Search by name, or choose “No repair needed” if it is not about our hotel.`,
          options: [...this.rooms.map((r) => ({ value: r.room, label: `Room ${r.room}` })), { value: 'none', label: 'No repair needed' }],
        });
      }
      const needs = cleanNeeds(read.room_needs);
      if (needs && b && !own) {
        const old = this.comments.get(d.booking_id);
        this.comments.set(d.booking_id, { text: old?.text ?? (b.comment || '').trim(), needs: { ...(old?.needs || {}), ...dropEmpty(needs) } });
      }
      if (read.new_arrival_time) this.fact(d.booking_id).toldArrival = toMin(read.new_arrival_time);
      const res = await this.api.reply({ message_id: d.message_id, ...answer });
      // The hotel saved the first try but its answer got lost: the guest has the reply.
      if (res.status === 409 && /already has a reply/i.test(res.data?.error)) res.ok = true;
      Object.assign(m, { repliedAt: this.now, accepted: res.ok });
      this.did('message', `${res.ok ? 'Answered' : 'Could not answer'} ${b?.guest ?? d.booking_id}${answer.escalate ? ', manager alerted' : ''}: ${answer.text}`);
      m.state = res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429) ? 'done' : 'failed';
      this.say(`${res.ok ? 'replied' : `! reply refused ${res.status} ${JSON.stringify(res.data)}`} ${d.message_id} [${answer.topics}] escalate=${answer.escalate} | ${answer.text}`);
      if (m.state === 'failed') this.messages.delete(d.message_id), this.takeMessage(d, at);
    });
  }

  // Decides what people should handle first. Runs beside the reply and never changes it.
  async sortMessage(m) {
    this.guardFire(m);
    try {
      const read = await this.ask(TRIAGE, `Message:\n<<<${m.text}>>>`, { timeout: 15000 });
      const safety = m.answer?.topics.includes('safety');
      m.triage = fromAi(read, m.text, safety);
    } catch { /* the quick reading stays */ }
    this.guardFire(m);
    const b = this.bookings.get(m.booking_id), own = this.roomOfGuest(b);
    const t = m.triage, name = b?.guest ?? m.booking_id;
    if (t.level === 1) return this.raiseDanger(m); // either reader may raise the alarm
    if (t.wants_other_room && own) {
      const free = this.rooms.filter((r) => this.usable(r) && !this.blockedAt(r.room, this.now) && ![...this.plan.values()].includes(r.room)
        && RANK[r.type] >= RANK[b.room_type] && !((b.step_free || this.comments.get(b.booking_id)?.needs?.step_free) && r.floor !== 1));
      this.askPerson({
        id: `wish-${m.message_id}`, kind: 'wish', booking_id: m.booking_id, at: m.at, by: m.at + 120, title: `${name} does not like room ${own.room}`,
        text: `“${m.text}”`, hint: `${free.length ? 'The rooms below are free, suit the booking and are not needed for anyone else today.' : 'No other suitable room can be spared today.'} Nobody is moved unless you choose a room.`,
        options: [...free.map((r) => ({ value: r.room, label: `${r.room}, ${r.type}` })), { value: 'keep', label: 'Keep the room' }],
      });
    }
    if (t.unproven && t.kinds.some((k) => ['theft', 'staff_claim', 'bad_review'].includes(k))) {
      this.askPerson({
        id: `claim-${m.message_id}`, kind: 'claim', booking_id: m.booking_id, at: m.at, by: null, title: `${KINDS[t.kind].title}: please check`,
        text: `${name} wrote: “${m.text}”`, hint: `Nothing is proven yet, for or against. ${this.factsAbout(b, own?.room)}`,
        options: [{ value: 'check', label: 'I am checking it' }, { value: 'true', label: 'It is true' }, { value: 'false', label: 'It is not true' }, { value: 'unclear', label: 'Cannot be proven' }],
      });
    }
  }

  raiseDanger(m) {
    const b = this.bookings.get(m.booking_id), own = this.roomOfGuest(b)?.room ?? null;
    this.askPerson({
      id: `danger-${m.message_id}`, kind: 'danger', message_id: m.message_id, booking_id: m.booking_id, room: own, at: m.at, by: null, title: `Possible danger${own ? ` in room ${own}` : ''}`,
      text: `${b?.guest ?? m.booking_id}: “${m.text}”`, options: [{ value: 'seen', label: 'A manager is on it' }],
    });
  }

  // Nobody is sent into a burning room until a person says it is safe, or an hour has passed.
  guardFire(m) {
    if (!['fire', 'gas'].includes(m.triage.kind) || m.guarded) return;
    const room = this.roomOfGuest(this.bookings.get(m.booking_id))?.room;
    if (!room) return;
    m.guarded = true;
    this.hazards.set(room, this.now + 60);
    this.did('person', `Room ${room} is off limits for staff until it is safe`);
  }
  offLimits(room) { return (this.hazards.get(String(room)) ?? -1) > this.now; }

  // What our own records say, so a claim can be checked.
  factsAbout(b, room) {
    const words = [b?.guest, room && `room ${room}`].filter(Boolean);
    const lines = this.history.filter((x) => ['room', 'cleaning', 'repair', 'message'].includes(x.kind) && words.some((w) => x.text.includes(w))).slice(-6);
    return lines.length ? `Our log says: ${lines.map((x) => `${fmt(x.at)} ${x.text.slice(0, 90)}`).join('; ')}.` : 'Our log has nothing about this guest or room today.';
  }

  async moveGuest(b, value, why) {
    const to = this.room(value), from = this.roomOfGuest(b);
    if (!this.usable(to)) throw new Error(`Room ${value} is no longer free and clean.`);
    const res = await this.api.assign(b.booking_id, value);
    if (!res.ok) throw new Error(res.data?.error || `The hotel answered ${res.status}`);
    to.occupied_by = b.booking_id;
    if (from) { from.occupied_by = null; from.clean = false; this.dirtySince.set(from.room, this.now); }
    this.did('room', `Moved ${b.guest} ${from ? `from ${from.room} ` : ''}to ${value}, ${why}`);
  }

  // The message names no room: look for another guest's name in it, then for the room the sender had.
  guessRoom(text, sender) {
    const numbers = [...new Set([...text.matchAll(/(?<![\d€$£]|\d[:.,])([1-4]0[1-5])(?!\d|[:.,]\d)/g)].map((m) => m[1]))];
    const others = this.rooms.map((r) => ({ room: r.room, guest: this.bookingIn(r)?.guest })).filter((x) => x.guest && x.guest !== sender?.guest);
    const word = (w) => new RegExp(`(?<![\\p{L}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}])`, 'iu').test(text);
    const full = others.filter((x) => word(x.guest));
    // A first or last name counts only when one single guest in the house has it. Capital letters are required.
    const part = others.filter((x) => x.guest.split(/\s+/).some((w) => w.length > 2 && new RegExp(`(?<![\\p{L}])${w}(?![\\p{L}])`, 'u').test(text)));
    const named = full.length ? full : part;
    const room = numbers.length === 1 ? numbers[0] : named.length === 1 ? named[0].room : sender && this.isGone(sender) && sender.room ? String(sender.room) : null;
    if (room) this.say(`worked out that the message is about room ${room}`);
    return room;
  }

  addRepair(room, at, urgent, question = null) {
    room = String(room);
    // One visit covers everything reported before it starts. A fault reported during a repair needs a new visit.
    if (this.repairs.some((r) => r.room === room && !r.done && r.sentAt == null)) return;
    this.repairs.push({ room, question, at, due: at + 120, urgent: !!urgent, sentAt: null, done: false });
  }

  takeNotice(id, text, at) {
    const n = { id, text, at, read: null };
    this.notices.push(n);
    this.say(`*** NOTICE *** ${text}`);
    this.did('notice', `Notice received: ${text}`);
    this.background('notice', async () => {
      const state = {
        time_now: fmt(this.now),
        rooms: this.rooms.map((r) => ({ room: r.room, type: r.type, clean: r.clean, booking_id: r.occupied_by, step_free: this.bookingIn(r)?.step_free || undefined, comment: this.bookingIn(r)?.comment || undefined, checkout_due: this.bookingIn(r)?.checkout_due })),
        arriving_today: this.arriving().map((b) => ({ booking_id: b.booking_id, guest: b.guest, room_type: b.room_type, step_free: b.step_free, comment: b.comment || undefined, arrival_time: b.arrival_time })),
      };
      for (let i = 0; i < 3 && !n.read; i++) {
        try {
          n.read = await this.ask(NOTICE, `Notice received at ${fmt(at)}:\n<<<${text}>>>\n\nHotel state:\n${JSON.stringify(state)}`, { timeout: 45000 });
        } catch (err) { this.say(`! notice reading failed: ${err.message}`); }
      }
      if (n.read) { this.applyNotice(n.read); this.did('notice', `Notice understood: ${n.read.summary}`); }
      if (!n.read || n.read.unhandled) {
        this.askPerson({
          id: `notice-${id}`, kind: 'notice', title: 'The notice needs you', by: toMin(n.read?.deadline), at,
          text: n.read ? `The program is doing the rest, but cannot do this: ${n.read.unhandled}` : `The program could not read this notice: ${text}`,
          options: [{ value: 'done', label: 'I will handle it' }, { value: 'again', label: 'Read the notice again' }],
        });
      }
      this.say(`NOTICE UNDERSTOOD AS ${JSON.stringify(n.read)}`);
    });
  }

  applyNotice(x) {
    const deadline = toMin(x.deadline);
    for (const b of x.blocks || []) {
      this.directives.blocks.push({
        rooms: (b.rooms || []).map(String), from: toMin(b.from) ?? this.now, until: toMin(b.until) ?? Infinity, out: b.move_guests_out === true,
      });
    }
    for (const h of x.ready_rooms || []) {
      const by = toMin(h.by) ?? deadline ?? this.now;
      const until = toMin(h.until) ?? Infinity;
      // Named rooms must be empty, so whoever is staying there has to be moved.
      if (h.rooms?.length) {
        this.directives.blocks.push({ rooms: h.rooms.map(String), from: by, until, out: true, forHold: true });
        continue;
      }
      for (let i = 0; i < (h.count || 1); i++) {
        this.directives.holds.push({
          id: `HOLD-${this.directives.holds.length + 1}`, by, until, step_free: !!h.step_free, min_type: h.min_type || null,
          exact: !!h.exact_type, floor: h.floor || null,
        });
      }
    }
    for (const [id, raw] of Object.entries(x.guest_needs || {})) {
      const needs = cleanNeeds(raw);
      const b = this.bookings.get(id);
      if (!needs || !b) continue;
      const old = this.comments.get(id);
      this.comments.set(id, { text: old?.text ?? (b.comment || '').trim(), needs: { ...(old?.needs || {}), ...dropEmpty(needs), must: true } });
      (this.directives.guests ??= []).push({ id, by: deadline ?? this.now });
    }
    for (const r of x.repair_rooms || []) this.addRepair(r, this.now, true);
    for (const r of x.clean_rooms || []) if (this.room(r) && !this.room(r).clean) this.dirtySince.set(String(r), this.now - 180);
    if (Number.isInteger(x.cleaners_available)) this.cleaners = x.cleaners_available;
    this.save();
  }

  background(name, job) {
    this.waitingForAi.add(name);
    job().catch((e) => this.say(`! ${name}: ${e.stack || e}`)).finally(() => this.waitingForAi.delete(name));
  }

  // A person can steer the running program by editing control.json.
  readControl() {
    if (!this.controlFile || !existsSync(this.controlFile)) return;
    const stamp = statSync(this.controlFile).mtimeMs;
    if (stamp === this.controlStamp) return;
    try {
      this.control = JSON.parse(readFileSync(this.controlFile, 'utf8'));
      this.controlStamp = stamp;
      if (this.control.replace_directives) this.directives = { blocks: [], holds: [] };
      if (this.control.notice) this.applyNotice(this.control.notice);
      for (const [id, needs] of Object.entries(this.control.comments || {})) {
        this.comments.set(id, { text: (this.bookings.get(id)?.comment || '').trim(), needs });
      }
      this.say(`control.json applied: ${JSON.stringify(this.control)}`);
    } catch (e) { this.say(`! control.json: ${e.message}`); }
  }

  // ---------- planning ----------
  arriving() {
    return [...this.bookings.values()].filter((b) => {
      if (this.isGone(b) || this.isHere(b)) return false;
      const f = this.fact(b.booking_id);
      if (f.assignedTick != null) return false;
      if (f.arrivedAt != null) return this.now <= f.arrivedAt + WAIT_LIMIT + 1;
      return b.arrival_time != null;
    });
  }

  blockedAt(room, when) {
    return this.directives.blocks.some((b) => b.rooms.includes(room) && b.until > when);
  }

  // A staying guest whose room no longer suits them because of the notice.
  misplaced(b, r) {
    const order = b && (this.directives.guests || []).find((g) => g.id === b.booking_id);
    if (!order) return null;
    const needs = this.comments.get(b.booking_id)?.needs;
    const fits = !(needs?.step_free && r.floor !== 1) && !commentPenalty(needs, r, (id) => this.roomOfGuest(this.bookings.get(id)));
    return fits ? null : { from: order.by };
  }

  mustMoveOut() {
    const out = [];
    for (const r of this.rooms) {
      if (!r.occupied_by) continue;
      const b = this.bookingIn(r);
      const block = this.directives.blocks.find((x) => x.out && x.until > this.now && x.rooms.includes(r.room)) || this.misplaced(b, r);
      if (!block) continue;
      const due = toMin(b?.checkout_due);
      const needBy = block.forHold ? block.from - TURNOVER : block.from;
      if (b && due != null && due > this.now && due <= needBy - 5) continue; // leaves in time anyway
      if (b) out.push({ b, r, by: needBy });
    }
    return out;
  }

  makePlan() {
    const now = this.now;
    this.moves = this.mustMoveOut();
    const demands = this.arriving().map((b) => {
      const f = this.fact(b.booking_id);
      const here = f.arrivedAt != null;
      const c = this.comments.get(b.booking_id)?.needs;
      return {
        id: b.booking_id, kind: 'guest', here,
        min_type: b.room_type, step_free: b.step_free === true || c?.step_free === true, comment: c,
        need: here ? now : Math.max(now, Math.min(toMin(b.arrival_time), f.toldArrival ?? Infinity)),
        patience: here ? Math.max(0, f.arrivedAt + WAIT_LIMIT - 3 - now) : WAIT_LIMIT - 5,
      };
    });
    for (const { b, r, by } of this.moves) {
      const c = this.comments.get(b.booking_id)?.needs;
      demands.push({
        id: b.booking_id, kind: 'move', min_type: b.room_type, step_free: b.step_free === true || c?.step_free === true, comment: c,
        need: now, patience: Math.max(0, by - now), not_rooms: [r.room], noRoomCost: 45000,
      });
    }
    for (const h of this.directives.holds.filter((x) => !(x.until <= now))) {
      demands.push({
        id: h.id, kind: 'hold', min_type: h.min_type, step_free: h.step_free,
        not_rooms: this.rooms.filter((r) => (h.floor && r.floor !== h.floor) || (h.exact && h.min_type && r.type !== h.min_type)).map((r) => r.room),
        need: Math.max(now, h.by), patience: 0, noRoomCost: 60000,
      });
    }
    const movingRooms = new Set(this.moves.map((m) => m.r.room));
    const dirtyQueue = this.rooms.filter((r) => !r.occupied_by && !r.clean && !r.cleaner_inside).length;
    const ctx = {
      previous: this.plan,
      blocked: (room, when) => this.blockedAt(room, when),
      roomOf: (id) => this.roomOfGuest(this.bookings.get(id)) || this.room(this.fact(id).assigned) || null,
      readyAt: (r) => {
        if (r.occupied_by) {
          if (movingRooms.has(r.room)) return now + TURNOVER + 10;
          const due = toMin(this.bookingIn(r)?.checkout_due);
          return due == null ? Infinity : Math.max(now, due) + TURNOVER;
        }
        if (this.repairs.some((j) => j.room === r.room && !j.done)) return now + REPAIR_MIN + 10;
        if (r.cleaner_inside) return Math.max(now + 1, (this.cleaningSince.get(r.room) ?? now) + CLEAN_MIN + 1);
        if (!r.clean) return now + TURNOVER + (dirtyQueue > 4 ? 10 : 0);
        return now;
      },
    };

    const next = makePlan(demands, this.rooms, ctx);
    const text = [...next].map(([k, v]) => `${k}>${v}`).join(' ');
    if (text !== [...this.plan].map(([k, v]) => `${k}>${v}`).join(' ')) this.say(`plan: ${text || '(empty)'}`);
    for (const d of demands) if (!next.has(d.id) && !this.warned?.has(d.id)) {
      (this.warned ??= new Set()).add(d.id);
      this.say(`! no room in the plan for ${d.id} (${d.kind}, ${d.min_type}, step_free=${d.step_free})`);
    }
    this.plan = next;
    this.demands = demands;
  }

  // ---------- acting ----------
  usable(r) { return r && !r.occupied_by && r.clean && !r.cleaner_inside; }

  async placeGuests() {
    // Check that earlier assignments really happened; the system is old.
    for (const [id, f] of this.facts) {
      if (f.assignedTick == null || f.checked || this.tick < f.assignedTick + 2) continue;
      const b = this.bookings.get(id);
      if (!b || this.isGone(b)) { f.checked = true; continue; }
      const r = this.room(f.assigned);
      if (r && this.occupantIs(r, b)) f.checked = true;
      else {
        this.say(`! ${id} is not in ${f.assigned} after assigning (room shows ${r?.occupied_by}); trying again`);
        f.assignedTick = null; f.assigned = null;
      }
    }
    const waiting = this.demands.filter((d) => d.here).sort((a, b) => a.patience - b.patience);
    for (const d of waiting) {
      const r = this.room(this.plan.get(d.id));
      if (!this.usable(r)) continue;
      const res = await this.api.assign(d.id, r.room);
      this.say(`${res.ok ? 'assign' : '! assign failed'} ${d.id} ${this.bookings.get(d.id)?.guest} -> ${r.room} (${r.type})${res.ok ? '' : ` ${res.status} ${JSON.stringify(res.data)}`}`);
      if (res.ok) {
        this.did('room', `${this.bookings.get(d.id)?.guest} got room ${r.room} (${r.type})`);
        Object.assign(this.fact(d.id), { assigned: r.room, assignedTick: this.tick, checked: false });
        r.occupied_by = d.id;
      }
    }
    for (const { b, r } of this.moves) {
      const to = this.room(this.plan.get(b.booking_id));
      if (!this.usable(to)) continue;
      const res = await this.api.assign(b.booking_id, to.room);
      this.say(`${res.ok ? 'move' : '! move failed'} ${b.booking_id} ${b.guest} ${r.room} -> ${to.room} ${res.ok ? '' : JSON.stringify(res.data)}`);
      if (res.ok) this.did('room', `Moved ${b.guest} from ${r.room} to ${to.room} because of the notice`);
      if (res.ok) this.noticeSteps.push({ at: this.now, text: `Moved ${b.guest} from ${r.room} to ${to.room}` });
      if (res.ok) { to.occupied_by = b.booking_id; r.occupied_by = null; r.clean = false; this.dirtySince.set(r.room, this.now); }
    }
  }

  async sendCleaners() {
    let free = this.cleaners - this.rooms.filter((r) => r.cleaner_inside).length;
    if (free <= 0) return;
    const neededAt = new Map(this.demands.filter((d) => this.plan.has(d.id)).map((d) => [this.plan.get(d.id), d.need]));
    const urgency = (r) => Math.min((neededAt.get(r.room) ?? Infinity) - CLEAN_MIN, (this.dirtySince.get(r.room) ?? this.now) + 240 - CLEAN_MIN - 30);
    for (const b of this.directives.blocks) if (b.forHold && b.until > this.now) for (const n of b.rooms) neededAt.set(n, b.from);
    const todo = this.rooms
      .filter((r) => !r.clean && !r.occupied_by && !r.cleaner_inside && !this.offLimits(r.room))
      .sort((a, b) => urgency(a) - urgency(b));
    for (const r of todo) {
      if (free <= 0) break;
      const res = await this.api.clean(r.room);
      this.say(`${res.ok ? 'clean' : '! clean refused'} ${r.room}${res.ok ? '' : ` ${res.status} ${JSON.stringify(res.data)}`}`);
      if (res.ok && this.heldForNotice(r.room)) this.noticeSteps.push({ at: this.now, room: r.room, text: `Sent a cleaner to ${r.room}` });
      if (res.ok) this.did('cleaning', `Cleaner sent to room ${r.room}`);
      if (res.ok) { r.cleaner_inside = true; this.cleaningSince.set(r.room, this.now); free--; }
      else if (res.status === 0 || res.status >= 500) free--; // unclear: look at the rooms again first
    }
  }

  // A leak goes before a dead remote control, unless a job is running out of time.
  repairLevel(job) {
    if (this.repairBy(job) - this.now < REPAIR_MIN + 15) return 0;
    return Math.min(3, ...[...this.messages.values()].filter((m) => m.triage && m.at === job.at && this.roomOfGuest(this.bookings.get(m.booking_id))?.room === job.room).map((m) => m.triage.level));
  }

  heldForNotice(room) { return this.directives.blocks.some((b) => b.forHold && b.until > this.now && b.rooms.includes(room)); }

  noteReadyRooms() {
    for (const b of this.directives.blocks) {
      if (!b.forHold || b.until <= this.now) continue;
      for (const n of b.rooms) {
        const r = this.room(n);
        if (this.usable(r) && !b.ready?.includes(n)) {
          (b.ready ??= []).push(n);
          this.noticeSteps.push({ at: this.now, text: `Room ${n} is empty and clean, kept free until ${fmt(b.until)}` });
        }
      }
    }
  }

  // A room the notice wants empty must also be free of the repair person by then.
  repairBy(job) {
    const holds = this.directives.blocks.filter((b) => b.forHold && b.until > this.now && b.rooms.includes(job.room)).map((b) => b.from - REPAIR_MIN);
    return Math.min(job.due, ...holds);
  }

  // ---------- asking a person ----------
  // The program never stops for an answer; everything else goes on in the meantime.
  // Questions with one right answer are not worth a person's time. The hotel counts every move the guest
  // did not need as a mistake, so a guest who is unhappy or wants another room stays, and people are told.
  settle(q) {
    if (this.settled.has(q.id)) return;
    this.settled.add(q.id);
    const done = q.kind === 'wish' ? 'The guest stays in the room. Reception was asked to talk to them.' : 'The manager was asked to check it. Nothing was admitted or denied.';
    this.asked.set(q.id, { ...q, options: [], askedAt: this.now, doneAt: this.now, state: 'solved', auto: done });
    this.did('message', `${q.title}. ${done}`);
    this.say(`settled by the program: ${q.title}`);
  }

  askPerson(q) {
    if (this.autopilot && (q.kind === 'wish' || q.kind === 'claim')) return this.settle(q);
    if (this.settled.has(q.id) || this.questions.has(q.id)) return;
    this.questions.set(q.id, q);
    this.asked.set(q.id, { ...q, askedAt: this.now, state: 'open' });
    this.say(`? needs a person: ${q.title} ${q.text}`);
  }

  reviewQuestions() {
    for (const d of this.demands) {
      if (!d.here) continue;
      const r = this.room(this.plan.get(d.id));
      const f = this.fact(d.id);
      if (f.assignedTick != null || this.usable(r) || this.now < f.arrivedAt + 8) continue;
      const b = this.bookings.get(d.id);
      const free = this.rooms.filter((x) => this.usable(x) && !this.blockedAt(x.room, this.now));
      if (!free.length && !r) {
        this.askPerson({
          id: `room-${d.id}`, kind: 'room', booking_id: d.id, title: `The hotel is full: no room for ${b.guest}`, by: f.arrivedAt + WAIT_LIMIT, at: f.arrivedAt,
          text: `Booked: ${b.room_type}${d.step_free ? ', needs floor 1' : ''}. The guest is at the desk and no room is free or will be free in time.`,
          hint: 'The program keeps looking and gives a room at once if one becomes free. Offer a drink and a seat, and ask a manager to call a hotel nearby.',
          options: [{ value: 'arranged', label: 'A manager arranges another hotel' }, { value: 'wait', label: 'Keep waiting' }],
        });
        continue;
      }
      if (!free.length) continue;
      this.askPerson({
        id: `room-${d.id}`, kind: 'room', booking_id: d.id, title: r ? `Which room for ${b.guest}?` : `No suitable room for ${b.guest}`, by: f.arrivedAt + WAIT_LIMIT, at: f.arrivedAt,
        text: `Booked: ${b.room_type}${d.step_free ? ', needs floor 1' : ''}. ${b.comment ? `Comment: “${b.comment}” ` : ''}No suitable room is ready.`,
        hint: r ? `The program is waiting for room ${r.room} and gives it as soon as it is ready. Choose another room only if you do not want to wait.` : 'Everything that fits is taken. The rooms below are free, but smaller or not what was asked for: ask the guest first, or let a manager find another hotel. The program keeps looking too.',
        options: [...free.map((x) => ({ value: x.room, label: `${x.room}, ${x.type}` })), ...(r ? [] : [{ value: 'arranged', label: 'A manager arranges another hotel' }]), { value: 'wait', label: 'Keep waiting' }],
      });
    }
    // A danger can be answered with an action too; the choices follow the situation.
    for (const q of this.questions.values()) {
      if (q.kind !== 'danger') continue;
      const b = this.bookings.get(q.booking_id), own = this.roomOfGuest(b);
      const spare = own && own.room === q.room && this.rooms.filter((r) => this.usable(r) && !this.blockedAt(r.room, this.now) && ![...this.plan.values()].includes(r.room)
        && RANK[r.type] >= RANK[b.room_type] && !((b.step_free || this.comments.get(b.booking_id)?.needs?.step_free) && r.floor !== 1))
        .sort((x, y) => Number(x.floor === own.floor) - Number(y.floor === own.floor) || RANK[x.type] - RANK[y.type])[0];
      q.options = [{ value: 'seen', label: 'A manager is on it' }];
      if (spare && !this.autopilot) q.options.push({ value: `move:${spare.room}`, label: `Move the guest to ${spare.room}` });
      if (q.room && this.offLimits(q.room)) q.options.push({ value: 'safe', label: 'It is safe, staff may go in' });
    }
    // Questions that answered themselves, or are too late, disappear.
    for (const [id, q] of this.questions) {
      const housed = q.kind === 'room' && !this.demands.some((d) => d.id === q.booking_id && d.here && this.fact(d.id).assignedTick == null);
      if (q.kind !== 'room' && q.by != null && this.now > q.by && !q.late) {
        // Late is still better than never, so the question stays until somebody answers it.
        q.late = true;
        this.say(`! still waiting for a person: ${q.title}`);
      }
      if (housed || (q.kind === 'room' && q.by != null && this.now > q.by)) {
        this.questions.delete(id);
        this.settled.add(id);
        const solved = q.kind === 'room' && this.fact(q.booking_id).assigned != null;
        Object.assign(this.asked.get(id), { state: solved ? 'solved' : 'missed', doneAt: this.now });
        if (!solved) this.say(`! nobody answered in time: ${q.title}`);
      }
    }
  }

  async answer(id, value) {
    const q = this.questions.get(id);
    if (!q) throw new Error('This question is no longer open.');
    if (!q.options.some((o) => o.value === value)) throw new Error('Not one of the choices.');
    if (q.kind === 'wish' && value !== 'keep') await this.moveGuest(this.bookings.get(q.booking_id), value, 'because they asked for another room');
    if (q.kind === 'danger' && q.room && value === 'safe') { this.hazards.delete(q.room); this.did('person', `Room ${q.room} is safe again`); }
    if (q.kind === 'danger' && value.startsWith('move:')) await this.moveGuest(this.bookings.get(q.booking_id), value.slice(5), 'away from danger');
    if (q.kind === 'room' && /^\d+$/.test(value)) {
      const res = await this.api.assign(q.booking_id, value);
      if (!res.ok) throw new Error(res.data?.error || `The hotel answered ${res.status}`);
      Object.assign(this.fact(q.booking_id), { assigned: value, assignedTick: this.tick, checked: false });
      const r = this.room(value);
      if (r) r.occupied_by = q.booking_id;
    }
    if (q.kind === 'repair' && value !== 'none') this.addRepair(value, q.at, false, q.id);
    this.questions.delete(id);
    Object.assign(this.asked.get(id), { state: 'answered', doneAt: this.now, answer: q.options.find((o) => o.value === value).label });
    if (value === 'again') {
      const n = this.notices.find((x) => `notice-${x.id}` === id);
      this.notices = this.notices.filter((x) => x !== n);
      this.directives = { blocks: [], holds: [] };
      this.takeNotice(n.id, n.text, n.at);
    } else this.settled.add(id);
    this.did('person', `You answered “${q.title}”: ${q.options.find((o) => o.value === value).label}`);
    this.say(`a person answered: ${q.title} ${value}`);
  }

  async sendRepair() {
    for (const j of this.repairs) {
      if (j.sentAt != null && !j.done && this.now > j.sentAt + REPAIR_MIN + 20) {
        this.say(`! repair in ${j.room} never reported finished; treating it as done`);
        Object.assign(j, { done: true, doneAt: this.now });
      }
    }
    if (this.repairs.some((j) => j.sentAt != null && !j.done)) return;
    const next = this.repairs.filter((j) => !j.done && j.sentAt == null && !(j.retryAt > this.now) && !this.offLimits(j.room))
      .sort((a, b) => Number(b.urgent) - Number(a.urgent) || this.repairLevel(a) - this.repairLevel(b) || this.repairBy(a) - this.repairBy(b))[0];
    if (!next) return;
    const res = await this.api.repair(next.room);
    this.say(`${res.ok ? 'repair' : '! repair refused'} ${next.room}${res.ok ? '' : ` ${res.status} ${JSON.stringify(res.data)}`}`);
    if (res.ok) this.did('repair', `Repair person sent to room ${next.room}`);
    if (res.ok) next.sentAt = this.now;
    else next.retryAt = this.now + 3;
    if (res.status === 0) next.unsure = true; // the answer got lost: the repair person may be on the way
  }
}

function flatten(d) {
  const { booking_id, ...rest } = d;
  const out = {};
  for (const [k, v] of Object.entries(rest)) {
    if (['changes', 'changed', 'booking', 'fields'].includes(k) && v && typeof v === 'object' && !Array.isArray(v)) Object.assign(out, flatten(v));
    else if (v && typeof v === 'object' && ('to' in v || 'new' in v)) out[k] = v.to ?? v.new;
    else out[k] = v;
  }
  return out;
}

const int = (v) => (Number.isInteger(v) && v >= 1 && v <= 4 ? v : null);
const roomList = (v) => (Array.isArray(v) ? v.map(String).filter((x) => /^[1-4]0[1-5]$/.test(x)) : []);

// Only known fields with sensible values get through from the AI.
export function cleanNeeds(n) {
  if (!n || typeof n !== 'object') return null;
  return {
    min_type: RANK[n.min_type] ? n.min_type : null,
    step_free: n.step_free === true,
    min_floor: int(n.min_floor), max_floor: int(n.max_floor),
    avoid_floors: Array.isArray(n.avoid_floors) ? n.avoid_floors.filter(int) : [],
    avoid_rooms: roomList(n.avoid_rooms), wanted_rooms: roomList(n.wanted_rooms),
    near: n.near?.booking_id && ['next_door', 'same_floor', 'away'].includes(n.near.how) ? { booking_id: n.near.booking_id, how: n.near.how } : null,
    must: n.must !== false,
  };
}
const dropEmpty = (n) => Object.fromEntries(Object.entries(n).filter(([, v]) => v != null && v !== false && !(Array.isArray(v) && !v.length)));
const short = (n) => { const { must, ...rest } = dropEmpty(n); return Object.keys(rest).length ? JSON.stringify({ ...rest, must: n.must }) : 'no effect on the room'; };
