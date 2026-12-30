import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { HotelApi } from './api.js';
import { Hotel } from './hotel.js';
import { fmt, sleep, toMin } from './util.js';
import { KINDS, reach } from './triage.js';
import { whoNow } from './contacts.js';
import { soundsDangerous } from './rules.js';

const STATE = 'runs/state.json';

// Waits for a hotel day, runs it, and describes what is going on.
// Used by both the terminal program and the web dashboard.
export class Runner {
  constructor({ onLine = () => {} } = {}) {
    this.onLine = onLine;
    this.test = false;   // test mode: an invented hotel, nothing is sent to the real one
    this.phase = 'idle'; // idle, waiting, running, over, error
    this.error = null;
    this.lines = [];
    this.lineNo = 0;
    this.generation = 0;
  }

  get busy() { return this.phase === 'waiting' || this.phase === 'running'; }

  say(text) {
    const line = { n: ++this.lineNo, time: fmt(this.api?.hotelTime), text };
    this.lines.push(line);
    if (this.lines.length > 400) this.lines.shift();
    appendFileSync('runs/latest.log', `[${line.time}] ${text}\n`);
    this.log('say', text);
    this.onLine(line);
  }
  log(kind, data) {
    appendFileSync(this.file, JSON.stringify({ t: new Date().toISOString(), hotel: fmt(this.api?.hotelTime), kind, data }) + '\n');
  }

  stop() {
    if (!this.busy) return;
    this.generation++; // the running loop sees this and ends
    this.api?.close?.();
    this.phase = 'idle';
    this.say('stopped by hand');
  }

  async start(key, { makeApi = null } = {}) {
    if (this.busy) throw new Error('Already running');
    this.test = makeApi != null;
    const mine = ++this.generation;
    const live = () => mine === this.generation;
    mkdirSync('runs', { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    this.file = `runs/${stamp}.jsonl`;
    this.error = null;
    this.hotel = null;
    this.day = stamp;
    this.texts = [];
    this.texted = new Map();
    this.staffTexts = [];
    this.staffTexted = new Set();
    this.cleanerIn = [null, null];
    this.lines = [];
    this.phase = 'waiting';
    this.api = makeApi ? makeApi() : new HotelApi(key, (k, d) => this.log(k, d));
    this.startedAt = null;
    try {
      this.say(this.test ? 'TEST MODE: invented guests, nothing reaches the real hotel' : 'LIVE MODE: looking for a running hotel day');
      for (;;) {
        const s = await this.api.status();
        if (!live()) return;
        if (s.status === 401 || s.status === 403) throw new Error('The hotel refused this key. Check it and try again.');
        if (s.ok && s.data.finished === false) break;
        await sleep(1000);
        if (!live()) return;
      }
      // Restarted in the middle of a day? Then carry on where we were.
      if (!this.test && existsSync(STATE)) {
        const old = JSON.parse(readFileSync(STATE, 'utf8'));
        const sameDay = Date.now() - old.savedAt < 5 * 60e3 && old.now <= this.api.hotelTime && this.api.hotelTime > 365;
        if (!sameDay) rmSync(STATE);
      }
      this.phase = 'running';
      this.startedAt = { real: Date.now(), hotel: this.api.hotelTime };
      this.say('the hotel day is running');
      this.hotel = new Hotel(this.api, {
        log: (k, d) => this.log(k, d), say: (t) => this.say(t),
        stateFile: this.test ? null : STATE, controlFile: this.test ? null : 'control.json', score: this.test,
      });
      while (live()) {
        const began = Date.now();
        let goOn = true;
        try { goOn = await this.hotel.step(); } catch (e) { this.say(`! step failed: ${e.stack}`); }
        try { this.noteTexts(); this.noteStaff(); } catch (e) { this.say(`! phone texts: ${e.message}`); }
        if (!goOn) {
          const s = await this.api.status();
          if (s.ok && s.data.finished) break;
        }
        await sleep(Math.max(50, 1000 - (Date.now() - began)));
      }
      if (!live()) return;
      this.phase = 'over';
      this.api.close?.();
      const { score, notices, issues, history } = this.snapshot();
      writeFileSync(this.file.replace('.jsonl', '-report.json'), JSON.stringify({ test: this.test, score, notices, issues, history }, null, 1));
      this.say(`the hotel day is over; full log in ${this.file}`);
    } catch (e) {
      if (!live()) return;
      this.phase = 'error';
      this.error = e.message;
      this.say(`! ${e.message}`);
    }
  }

  // Test mode only: the real hotel has no such thing.
  addOwn(x) {
    if (!this.test || this.phase !== 'running' || !this.api.addOwn) throw new Error('Start a test day first.');
    this.api.addOwn(x);
    const t = this.api.own.at(-1);
    this.say(`your own test: ${t.kind} at ${t.at}: ${t.text}`);
  }

  // What the program made of each of your own tests.
  ownResults() {
    const h = this.hotel;
    return (this.api.own ?? []).map((t) => {
      const b = h.bookings.get(t.booking_id), out = { ...t, guest: b?.guest ?? null, state: 'waiting', result: `Will happen at ${t.at}` };
      const set = (state, result) => Object.assign(out, { state, result });
      const m = h.messages.get(t.id), n = t.kind === 'notice' && h.notices.findLast((x) => x.text === t.text);
      if (t.kind === 'message' && m) {
        if (m.state === 'done') set('done', `Answered: ${m.answer.text}${m.answer.escalate ? ' (manager alerted)' : ''}`); else set('working', 'Writing a reply');
      } else if (n) set(n.read ? 'done' : 'working', n.read ? `Understood: ${n.read.summary ?? 'yes'}${n.read.unhandled ? `. Needs a person: ${n.read.unhandled}` : ''}` : 'Reading the notice');
      else if (t.kind === 'booking' && b) {
        const f = h.fact(t.id), room = h.roomOfGuest(b)?.room ?? f.assigned;
        if (/cancel/i.test(b.status)) set('done', 'Cancelled');
        else if (room) set('done', `In room ${room}`);
        else if (f.gone) set('done', 'Has left');
        else if (f.arrivedAt != null && h.now > f.arrivedAt + 30) set('failed', 'Left without a room');
        else set('working', h.plan.get(t.id) ? `Room ${h.plan.get(t.id)} is planned` : 'Looking for a room');
      } else if (t.kind === 'cancel' && b && /cancel/i.test(b.status)) set('done', 'Cancelled, the room is free for others');
      else if (t.kind === 'cancel' && h.now > toMin(t.at) + 2) set('failed', 'Not cancelled: the guest had already arrived');
      else if (t.kind === 'leave' && h.fact(t.booking_id).gone) set('done', 'Left, the room goes to the cleaners');
      return out;
    }).reverse();
  }

  // What a guest reads on the phone. Replies really go out through the hotel. The hotel has no way to
  // text a room number or a room change, so those are only shown in the guest window (sent: false).
  noteTexts() {
    const h = this.hotel, seen = this.texted, first = !seen.size;
    if (!h.rooms.length || !h.bookings.size) return;
    seen.set('started', true);
    const add = (key, id, from, text, sent, at = h.now) => {
      if (seen.has(key)) return;
      seen.set(key, true);
      this.texts.push({ n: this.texts.length + 1, id, guest: h.bookings.get(id)?.guest ?? id, from, text, sent, at: fmt(at) });
    };
    for (const m of h.messages.values()) {
      if (!m.text) continue;
      add(`in-${m.message_id}`, m.booking_id, 'guest', m.text, true, m.at);
      if (m.state === 'done' && m.accepted) add(`out-${m.message_id}`, m.booking_id, 'hotel', m.answer.text, true, m.repliedAt);
    }
    for (const b of h.bookings.values()) {
      const id = b.booking_id, f = h.fact(id), room = h.roomOfGuest(b)?.room, before = seen.get(`room-${id}`);
      if (room && room !== before) {
        seen.set(`room-${id}`, room);
        if (before) add(`moved-${id}-${h.now}`, id, 'hotel', `Hello ${b.guest}, your room changes from ${before} to ${room}. It is clean and ready for you. We are sorry for the trouble.`, false);
        else if (!first && f.arrivedAt != null) add(`ready-${id}`, id, 'hotel', `Welcome ${b.guest}! Your room is ${room}, on floor ${room[0]}. It is clean and ready for you.`, false);
      } else if (!room && !f.assigned && !f.gone && f.arrivedAt != null && h.now - f.arrivedAt >= 3 && h.now - f.arrivedAt <= 30) {
        add(`wait-${id}`, id, 'hotel', `Welcome ${b.guest}! Your room is not ready yet. We will text you the room number as soon as it is.`, false);
      }
    }
  }

  // What each member of staff reads on the phone. Cleaning and repair jobs really go out through the hotel.
  // The hotel has no call for the manager or reception, so theirs are only shown in the staff window (sent: false).
  noteStaff() {
    const h = this.hotel, name = (id) => h.bookings.get(id)?.guest ?? id;
    const add = (key, id, who, text, { sent = false, urgent = false, from = 'hotel', at = h.now } = {}) => {
      if (this.staffTexted.has(key)) return;
      this.staffTexted.add(key);
      this.staffTexts.push({ n: this.staffTexts.length + 1, id, guest: who, from, text, sent, urgent, at: fmt(at) });
    };
    const inside = h.rooms.filter((r) => r.cleaner_inside).map((r) => r.room);
    this.cleanerIn.forEach((room, i) => {
      if (!room || inside.includes(room)) return;
      add(`cleaned-${room}-${h.now}`, `cleaner-${i + 1}`, `Cleaner ${i + 1}`, `Room ${room} is finished.`, { from: 'guest' });
      this.cleanerIn[i] = null;
    });
    for (const room of inside) {
      if (this.cleanerIn.includes(room)) continue;
      const i = this.cleanerIn.indexOf(null);
      if (i < 0) continue;
      this.cleanerIn[i] = room;
      const next = [...h.plan].find(([, r]) => r === room)?.[0], b = h.bookings.get(next);
      add(`clean-${room}-${h.now}`, `cleaner-${i + 1}`, `Cleaner ${i + 1}`, `Please clean room ${room} now.${b ? ` ${b.guest} gets this room${b.arrival_time ? ` and arrives at ${fmt(toMin(b.arrival_time))}` : ''}.` : next ? ' It has to be ready for the notice.' : ''}`, { sent: true });
    }
    h.repairs.forEach((j, i) => {
      if (j.sentAt == null) return;
      const guest = h.bookingIn(h.room(j.room))?.guest;
      add(`repair-${i}`, 'repair', 'Repair person', `Please go to room ${j.room} now.${guest ? ` ${guest} is staying there, so please knock.` : ''}${j.urgent ? ' This is urgent.' : ''}`, { sent: true, urgent: j.urgent, at: j.sentAt });
      if (j.done) add(`repaired-${i}`, 'repair', 'Repair person', `The repair in room ${j.room} is finished.`, { from: 'guest', at: j.doneAt });
    });
    for (const m of h.messages.values()) {
      if (!m.text || m.state !== 'done') continue;
      const room = h.roomOfGuest(h.bookings.get(m.booking_id))?.room, who = `${name(m.booking_id)}${room ? `, room ${room}` : ''}`, topics = m.answer.topics;
      if (topics.includes('refund')) add(`money-${m.message_id}`, 'manager', whoNow('manager', h.now), `${who} wants money back: “${m.text}” The guest knows you will review it. Nothing was promised.`);
      const ask = ['noise', 'late_arrival', 'early_checkin', 'lost_property', 'question'].some((t) => topics.includes(t));
      if (ask && !m.answer.escalate) add(`desk-${m.message_id}`, 'reception', whoNow('reception', h.now), `Please follow up with ${who}: “${m.text}” We answered: “${m.answer.text}”`);
    }
    for (const q of h.asked.values()) {
      if (q.auto) {
        const desk = q.kind === 'wish';
        add(`auto-${q.id}`, desk ? 'reception' : 'manager', whoNow(desk ? 'reception' : 'manager', h.now), desk ? `${q.title}: ${q.text} The guest stays there for now. Please talk to them.` : `${q.title}. ${q.text} ${q.hint}`);
      } else if (q.kind === 'danger') add(`danger-${q.id}`, 'manager', whoNow('manager', h.now), `${this.titleOf(q)}. ${q.text} Please confirm on the dashboard.`, { urgent: true });
      else add(`ask-${q.id}`, 'manager', whoNow('manager', h.now), `Decision needed${q.by ? ` by ${fmt(q.by)}` : ''}: ${q.title.replace(/(?<![.?!])$/, ".")} Please answer on the dashboard.`);
    }
    for (const n of h.notices) if (n.read) add(`notice-${n.id}`, 'manager', whoNow('manager', h.now), `Notice from the hotel: ${n.read.summary ?? n.text} The program is carrying it out.${n.read.unhandled ? ` You need to do this part: ${n.read.unhandled}` : ''}`);
  }

  // One action by hand while the program keeps running.
  async manual({ action, room, booking_id }) {
    if (this.phase !== 'running' || !this.hotel) throw new Error('No hotel day is running');
    if (!this.hotel.room(room)) throw new Error('Unknown room');
    const target = this.hotel.room(room);
    if (action !== 'repair' && target.occupied_by) throw new Error(`Room ${room} has a guest in it.`);
    if (action === 'assign' && (!target.clean || target.cleaner_inside)) throw new Error(`Room ${room} is not clean yet.`);
    let res;
    if (action === 'clean') res = await this.api.clean(room);
    else if (action === 'repair') {
      res = await this.api.repair(room);
      if (res.ok) this.hotel.repairs.push({ room, at: this.hotel.now, byHand: true, due: this.hotel.now + 120, urgent: true, sentAt: this.hotel.now, done: false });
    } else if (action === 'assign') {
      booking_id = this.findBooking(booking_id);
      res = await this.api.assign(booking_id, room);
      if (res.ok) Object.assign(this.hotel.fact(booking_id), { assigned: room, assignedTick: this.hotel.tick, checked: false });
    } else throw new Error('Unknown action');
    this.say(`${res.ok ? '' : '! '}by hand: ${action} ${booking_id ?? ''} ${room} ${res.ok ? 'ok' : JSON.stringify(res.data)}`);
    if (!res.ok) throw new Error(res.data?.error || `The hotel answered ${res.status}`);
  }

  // Accepts a booking number or a guest's full name.
  findBooking(text) {
    const wanted = String(text || '').trim().toLowerCase();
    const open = [...this.hotel.bookings.values()].filter((b) => !this.hotel.isGone(b));
    const byId = open.find((b) => b.booking_id.toLowerCase() === wanted);
    const byName = open.filter((b) => (b.guest || '').toLowerCase() === wanted);
    if (byId) return byId.booking_id;
    if (byName.length === 1) return byName[0].booking_id;
    throw new Error(byName.length ? 'Several guests have this name. Use the booking number.' : 'No guest with this name or booking number.');
  }

  // Everyone the program knows about, for the search box.
  guests() {
    const h = this.hotel;
    return [...h.bookings.values()].map((b) => {
      const f = h.fact(b.booking_id), room = h.roomOfGuest(b)?.room ?? null;
      const status = room ? 'staying' : /cancel/i.test(b.status || '') ? 'cancelled' : h.isGone(b) ? 'departed'
        : f.arrivedAt != null ? (h.now > f.arrivedAt + 30 ? 'left without a room' : 'waiting for a room') : 'expected';
      return {
        id: b.booking_id, guest: b.guest || '', type: b.room_type, step_free: !!b.step_free, comment: b.comment || '', status, room,
        planned: room ? null : h.plan.get(b.booking_id) ?? null, last_room: room || !b.room ? null : String(b.room),
        arrives: b.arrival_time ? fmt(toMin(b.arrival_time)) : null, leaves: b.checkout_due ? fmt(toMin(b.checkout_due)) : null,
      };
    });
  }

  async answer({ id, value }) {
    if (this.phase !== 'running' || !this.hotel) throw new Error('No hotel day is running');
    await this.hotel.answer(id, value);
  }

  // Real seconds until 22:00, judged by how fast the hotel clock has moved so far.
  secondsLeft() {
    const s = this.startedAt, now = this.api?.hotelTime;
    if (this.phase !== 'running' || !s || now - s.hotel < 5) return null;
    return Math.round(((1320 - now) * (Date.now() - s.real)) / (now - s.hotel) / 1000);
  }

  // What has been done about a danger so far, always up to date.
  dangerDetails(q) {
    const h = this.hotel, m = h.messages.get(q.message_id);
    const room = h.roomOfGuest(h.bookings.get(m?.booking_id))?.room;
    const job = h.repairs.findLast((j) => j.room === room);
    const kind = m?.triage?.level === 1 ? m.triage.kind : 'danger';
    return [
      ['Reach first', reach(kind, h.now).join(', then ')],
      ['What to do', KINDS[kind].todo],
      ['Reported', `${fmt(q.at)}, ${h.now - q.at} hotel minutes ago`],
      ['Reply to guest', m?.state === 'done' ? `Sent: ${m.answer.text}` : `Being sent, limit ${fmt(q.at + 30)}`],
      ['Repair person', job && !job.done && h.offLimits(room) ? 'Held back until the room is safe' : !job ? 'Not needed so far' : job.done ? `Finished at ${fmt(job.doneAt)}` : job.sentAt != null ? `In the room since ${fmt(job.sentAt)}` : `Next in line, limit ${fmt(h.repairBy(job))}`],
    ];
  }

  // "Fire in room 304" says more than "Possible danger".
  titleOf(q) {
    const t = q.kind === 'danger' && this.hotel.messages.get(q.message_id)?.triage;
    return t && t.level <= 2 ? `${KINDS[t.kind].title}${q.room ? `, room ${q.room}` : ''}` : q.title;
  }

  // Fire before a person locked in, before everything else that is dangerous.
  levelOf(q) {
    const kind = this.hotel.messages.get(q.message_id)?.triage?.kind;
    if (q.kind === 'danger') return ['fire', 'gas', 'medical', 'threat', 'trapped', 'electric'].indexOf(kind) < 0 ? 9 : ['fire', 'gas', 'medical', 'threat', 'trapped', 'electric'].indexOf(kind);
    return { room: 10, repair: 11, notice: 11 }[q.kind] ?? 20;
  }

  dismissNotice({ id }) {
    const n = this.hotel?.notices.find((x) => x.id === id);
    if (!n) throw new Error('This notice is not known.');
    if (!n.dismissedAt) { n.dismissedAt = this.hotel.now; this.hotel.did('person', 'You read and dismissed the notice'); }
  }

  // Everything that went wrong or needed attention today, from start to finish.
  // state: person (needs you), open, working, done, failed
  issues() {
    const h = this.hotel, list = [];
    const guest = (id) => h.bookings.get(id)?.guest ?? id;
    const add = (id, at, what, who, state, note, by = null, level = 3, first = null) => list.push({ id, at, what, who, state, note, by, level, first });
    for (const q of h.asked.values()) {
      const [state, note] = {
        open: ['person', q.by != null && h.now > q.by ? 'Late, but you can still answer' : 'Waiting for your answer'], answered: ['done', `You answered at ${fmt(q.doneAt)}: ${q.answer}`],
        solved: ['done', q.auto ?? `Solved by the program at ${fmt(q.doneAt)}`], missed: ['failed', `No answer by ${fmt(q.by)}`],
      }[q.state];
      add(q.id, q.askedAt, this.titleOf(q), q.auto ? 'Program' : 'You', state, note, q.by, { danger: 1, room: 2, notice: 2, repair: 2 }[q.kind] ?? 3);
    }
    for (const n of h.notices) {
      const by = toMin(n.read?.deadline);
      const ends = Math.max(by ?? 0, ...h.directives.blocks.filter((b) => b.forHold && Number.isFinite(b.until)).map((b) => b.until));
      const kept = h.directives.blocks.filter((b) => b.forHold).flatMap((b) => b.rooms);
      const notReady = kept.filter((r) => h.room(r)?.occupied_by || !h.room(r)?.clean);
      const ready = kept.length && !notReady.length;
      const over = by != null && h.now > ends;
      add(`notice-${n.id}`, n.at, `Notice: ${n.read?.summary ?? n.text}`, 'Program', over ? 'done' : 'working',
        !n.read ? 'Reading the notice' : over ? 'Finished' : ready ? `Rooms ${kept.join(', ')} are ready` : kept.length ? `Not ready yet: ${notReady.join(', ')}` : 'Being carried out', by);
    }
    for (const [i, j] of h.repairs.entries()) {
      add(`repair-job-${i}`, j.at ?? j.due - 120, `Repair in room ${j.room}`, `Repair person, ${j.byHand ? 'sent by you' : j.sentAt != null ? 'assigned automatically' : 'next when free'}`, j.done ? 'done' : j.sentAt != null ? 'working' : 'open',
        j.done ? `Finished at ${fmt(j.doneAt)}` : j.sentAt != null ? `In the room since ${fmt(j.sentAt)}` : 'Waiting for the repair person', h.repairBy(j));
    }
    for (const m of h.messages.values()) {
      if (!m.text) continue;
      const topics = m.answer?.topics ?? [];
      const t = m.triage ?? { kind: 'other', level: 4 };
      const kind = topics.includes('refund') && t.level > 2 ? 'Wants money back' : KINDS[t.kind].title;
      const done = m.state === 'done';
      add(`message-${m.message_id}`, m.at, `${kind}: ${guest(m.booking_id)} wrote “${m.text}”`, m.answer?.escalate ? 'Program, then manager' : 'Program', done ? 'done' : 'working',
        done ? (m.answer?.escalate ? 'Answered, manager alerted' : 'Answered') : 'Writing a reply', m.at + (soundsDangerous(m.text) ? 30 : 120), t.level, t.level < 4 ? reach(t.kind, h.now).join(', then ') : null);
    }
    // Known before the guest is even here.
    for (const d of h.demands) {
      if (d.kind === 'guest' && !d.here && !h.plan.has(d.id)) add(`short-${d.id}`, h.now, `No room will be ready for ${guest(d.id)}`, 'Program', 'open', 'Still looking. Ask a manager to prepare another solution', d.need, 2, reach('dislikes_room', h.now)[0]);
    }
    for (const [id, f] of h.facts) {
      if (f.arrivedAt == null || f.assigned || f.gone || h.roomOfGuest(h.bookings.get(id))) continue;
      const left = h.now > f.arrivedAt + 30;
      add(`waiting-${id}`, f.arrivedAt, `${guest(id)} has no room`, 'Program', left ? 'failed' : 'open', left ? 'Left after 30 minutes' : `Waiting ${h.now - f.arrivedAt} minutes`, f.arrivedAt + 30, 2);
    }
    const order = { person: 0, open: 1, working: 1, failed: 2, done: 3 };
    return list.sort((a, b) => order[a.state] - order[b.state] || (a.state === 'done' ? 0 : a.level - b.level) || (a.state === 'done' || a.state === 'failed' ? b.at - a.at : (a.by ?? 1e9) - (b.by ?? 1e9)))
      .map((x) => ({ ...x, at: fmt(x.at), left: x.by == null ? null : x.by - h.now, by: x.by == null ? null : fmt(x.by) }));
  }

  // Everything still to be done, with the time by which the rules want it finished.
  pending() {
    const h = this.hotel, list = [];
    for (const d of h.demands || []) {
      const f = h.fact(d.id);
      if (d.here) list.push({ what: `Give ${h.bookings.get(d.id)?.guest ?? d.id} a room`, by: f.arrivedAt + 30 });
    }
    for (const m of h.messages.values()) {
      if (m.state !== 'done') list.push({ what: `Answer ${h.bookings.get(m.booking_id)?.guest ?? m.booking_id}`, by: m.at + (soundsDangerous(m.text) ? 30 : 120) });
    }
    for (const j of h.repairs) if (!j.done) list.push({ what: `Repair room ${j.room}`, who: j.sentAt != null ? 'Repair person' : null, by: h.repairBy(j), doing: j.sentAt != null });
    for (const r of h.rooms) if (!r.clean && !r.occupied_by) list.push({ what: `Clean room ${r.room}`, who: r.cleaner_inside ? `Cleaner ${h.rooms.filter((x) => x.cleaner_inside).indexOf(r) + 1}` : null, by: (h.dirtySince.get(r.room) ?? h.now) + 240, doing: r.cleaner_inside });
    for (const n of h.notices) {
      const by = toMin(n.read?.deadline);
      if (by == null || by > h.now) list.push({ what: 'Deal with the notice', by, doing: n.read != null });
    }
    return list
      .sort((a, b) => (a.by ?? 0) - (b.by ?? 0))
      .map((x) => ({ ...x, left: x.by == null ? null : x.by - h.now, by: fmt(x.by) }));
  }

  snapshot() {
    const base = { test: this.test, day: this.day ?? null, secondsLeft: this.secondsLeft(), phase: this.phase, error: this.error, time: fmt(this.api?.hotelTime), minute: this.api?.hotelTime ?? null };
    const h = this.hotel;
    if (!h) return base;
    const plannedFor = new Map([...h.plan].map(([id, room]) => [room, id]));
    const name = (id) => h.bookings.get(id)?.guest ?? id;
    const rooms = h.rooms.map((r) => {
      const guest = h.bookingIn(r);
      const job = h.repairs.find((j) => j.room === r.room && !j.done);
      const closed = h.directives.blocks.some((b) => !b.forHold && b.rooms.includes(r.room) && b.from <= h.now && b.until > h.now);
      const next = plannedFor.get(r.room);
      return {
        room: r.room, floor: r.floor, type: r.type,
        state: closed ? 'closed' : r.cleaner_inside ? 'cleaning' : r.occupied_by ? 'guest' : r.clean ? 'ready' : 'dirty',
        guest: r.occupied_by ? guest?.guest ?? r.occupied_by : null,
        leaves: r.occupied_by && guest?.checkout_due ? fmt(toMin(guest.checkout_due)) : null,
        next: next ? (next.startsWith('HOLD') ? 'kept for the notice' : name(next)) : null,
        kept: h.directives.blocks.some((b) => b.forHold && b.rooms.includes(r.room) && b.until > h.now),
        repair: job ? (job.sentAt != null ? 'now' : 'queued') : null,
      };
    });
    const arrivals = [...h.bookings.values()]
      .filter((b) => b.arrival_time || h.fact(b.booking_id).arrivedAt != null)
      .map((b) => {
        const f = h.fact(b.booking_id);
        const now = h.roomOfGuest(b)?.room ?? f.assigned ?? null;
        const waited = f.arrivedAt != null ? h.now - f.arrivedAt : null;
        const cancelled = /cancel/i.test(b.status || '');
        const state = cancelled ? 'cancelled' : f.gone ? 'departed' : now ? 'housed' : waited == null ? 'expected' : waited > 30 ? 'left' : 'waiting';
        return {
          id: b.booking_id, guest: b.guest, type: b.room_type, step_free: !!b.step_free, comment: b.comment || '',
          time: fmt(toMin(b.arrival_time) ?? f.arrivedAt), state, waited, room: now ?? h.plan.get(b.booking_id) ?? null,
        };
      })
      .sort((a, b) => a.time.localeCompare(b.time));
    const messages = [...h.messages.values()].reverse().map((m) => ({
      id: m.message_id, booking_id: m.booking_id, guest: name(m.booking_id), room: h.roomOfGuest(h.bookings.get(m.booking_id))?.room ?? null,
      text: m.text, time: fmt(m.at), state: m.state, answer: m.answer ?? null,
    }));
    const cleaning = h.rooms.filter((r) => r.cleaner_inside).map((r) => ({ room: r.room, since: h.cleaningSince.get(r.room) ?? h.now }));
    const active = h.repairs.find((j) => j.sentAt != null && !j.done);
    return {
      ...base, ...(this.test && { own: this.ownResults(), score: h.score.result() }), rooms, arrivals, messages, pending: this.pending(), issues: this.issues(), guests: this.guests(), connection: this.api.connection?.() ?? null, texts: this.texts, staffTexts: this.staffTexts, history: h.history.map((x) => ({ ...x, at: fmt(x.at) })), questions: [...h.questions.values()].sort((x, y) => this.levelOf(x) - this.levelOf(y) || x.at - y.at).map((q) => ({ ...q, title: this.titleOf(q), details: q.kind === 'danger' ? this.dangerDetails(q) : null, left: q.by == null ? null : q.by - h.now, by: q.by == null ? null : fmt(q.by) })),
      team: {
        cleaners: h.cleaners, cleaning,
        cleanQueue: h.rooms.filter((r) => !r.clean && !r.occupied_by && !r.cleaner_inside).map((r) => r.room),
        repairing: active ? { room: active.room, since: active.sentAt } : null,
        repairQueue: h.repairs.filter((j) => j.sentAt == null && !j.done).map((j) => j.room),
        repairsDone: h.repairs.filter((j) => j.done).length,
      },
      notices: h.notices.map((n) => ({ id: n.id, dismissed: n.dismissedAt ? fmt(n.dismissedAt) : null, text: n.text, time: fmt(n.at), summary: n.read?.summary ?? null, deadline: n.read?.deadline ?? null, unhandled: n.read?.unhandled ?? null, steps: h.noticeSteps.filter((x) => x.at >= n.at).map((x) => ({ at: fmt(x.at), text: x.text })) })),
    };
  }
}
