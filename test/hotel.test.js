import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { FakeHotel } from '../src/fake-hotel.js';
import { Hotel } from '../src/hotel.js';
import { hungarian, isNear } from '../src/planner.js';
import { quickTriage, fromAi } from '../src/triage.js';
import { whoNow } from '../src/contacts.js';
import { testApi } from '../src/test-day.js';
import { Runner } from '../src/runner.js';
import { HotelApi } from '../src/api.js';
import { toMin } from '../src/util.js';
import { finishReply, readMessage } from '../src/rules.js';

process.chdir(mkdtempSync(join(tmpdir(), 'hotel-test-'))); // keep test logs out of the project
const quiet = process.env.SHOW ? console.log : () => {};
async function run(fake, answers = {}) {
  const ask = async (system, prompt) => {
    if (system.includes('booking comments')) return answers.comments ?? {};
    if (system.includes('operational notice')) { if (answers.notice) return answers.notice; }
    throw new Error('AI is off');
  };
  const h = new Hotel(fake, { log() {}, say: quiet, ask });
  while (fake.t < 1320) { await h.step(); await new Promise(setImmediate); fake.advance(1); }
  return h;
}
const arrive = (id, room_type, arrival_time, more) => ({ booking_id: id, guest: `Guest ${id}`, room_type, arrival_time, status: 'expected', ...more });
const stay = (id, room, room_type, checkout_due, more) => ({ booking_id: id, guest: `Guest ${id}`, room, room_type, checkout_due, status: 'in_house', ...more });

test('hungarian finds the cheapest matching', () => {
  assert.deepEqual(hungarian([[4, 1, 3], [2, 0, 5], [3, 2, 2]]), [1, 0, 2]);
});

test('nearness', () => {
  const r = (room) => ({ room, floor: Number(room[0]) });
  assert.ok(isNear('next_door', r('201'), r('202')));
  assert.ok(!isNear('next_door', r('201'), r('203')));
  assert.ok(isNear('away', r('201'), r('301')));
});

test('a full day: stale report, comments, cleaning, messages, repair', async () => {
  const fake = new FakeHotel({
    dirty: ['102', '305'],
    bookings: [
      stay('S1', '101', 'single', '10:00'), stay('S2', '103', 'double', '11:00'), stay('S3', '105', 'family', '11:00'),
      stay('S4', '205', 'family', null), stay('S5', '405', 'family', null), stay('S6', '304', 'double', null),
      arrive('A1', 'single', '14:00'), arrive('A2', 'single', '14:05', { step_free: true }), arrive('A3', 'double', '14:10', { comment: 'top floor please' }),
      arrive('A4', 'family', '15:00'), arrive('A5', 'family', '15:00', { step_free: true }), arrive('A6', 'single', '16:00', { comment: 'next to Guest A7' }),
      arrive('A7', 'single', '17:00'), arrive('A8', 'double', '18:00'),
    ],
    script: [
      { at: '09:00', type: 'booking.changed', data: { booking_id: 'A1', changes: { room_type: 'double' } }, apply: (f) => (f.b.get('A1').room_type = 'double') },
      { at: '09:10', type: 'booking.cancelled', data: { booking_id: 'A8' }, apply: (f) => (f.b.get('A8').status = 'cancelled') },
      { at: '12:00', type: 'message.received', data: { message_id: 'M1', booking_id: 'S6', text: 'The shower is broken and I want a refund.' } },
      { at: '12:10', type: 'message.received', data: { message_id: 'M2', booking_id: 'S4', text: 'There is smoke coming from the socket!' } },
    ],
  });
  const h = await run(fake, { comments: {
    A3: { min_floor: 4, must: true }, A6: { near: { booking_id: 'A7', how: 'next_door' }, must: true },
  } });
  assert.deepEqual(fake.left, []);
  assert.deepEqual(fake.bad, []);
  const at = (id) => fake.room(fake.b.get(id).room);
  assert.notEqual(at('A1').type, 'single');
  assert.equal(at('A2').floor, 1);
  assert.equal(at('A3').floor, 4);
  assert.equal(at('A5').room, '105');
  assert.ok(isNear('next_door', at('A6'), at('A7')));
  assert.equal(fake.b.get('A8').status, 'cancelled');
  assert.ok(fake.r.every((r) => r.occupied_by || r.clean));
  assert.deepEqual(fake.repaired, ['304']);
  assert.equal(fake.replies.length, 2);
  assert.ok(fake.replies.every((r) => r.escalate));
  assert.equal(h.repairs.length, 1);
});

test('notice: floor closes, guests are moved out and nobody new goes in', async () => {
  const fake = new FakeHotel({
    bookings: [stay('S1', '201', 'single', null), stay('S2', '203', 'double', null), stay('S3', '204', 'double', '12:30'), arrive('A1', 'double', '15:00'), arrive('A2', 'single', '15:00')],
    script: [{ at: '12:00', type: 'notice', data: { text: 'Floor 2 closes at 13:00.' } }],
  });
  await run(fake, { notice: { deadline: '13:00', blocks: [{ rooms: ['201', '202', '203', '204', '205'], from: '13:00', until: null, move_guests_out: true }] } });
  assert.ok(fake.r.filter((r) => r.floor === 2).every((r) => !r.occupied_by));
  assert.equal(fake.r.filter((r) => r.occupied_by).length, 4);
  assert.deepEqual(fake.bad, []);
});

test('notice: rooms held free and clean, named and unnamed', async () => {
  const fake = new FakeHotel({
    dirty: ['205', '305', '405'],
    bookings: [stay('S1', '301', 'single', null), stay('S2', '105', 'family', null), arrive('A1', 'family', '13:30')],
    script: [{ at: '12:00', type: 'notice', data: { text: 'x' } }],
  });
  const h = await run(fake, { notice: { deadline: '14:00', ready_rooms: [{ rooms: ['301'], by: '14:00', until: '15:00' }, { count: 1, min_type: 'family', by: '14:00' }] } });
  assert.equal(fake.room('301').occupied_by, null);
  assert.ok(fake.room('301').clean);
  assert.ok(fake.r.some((r) => r.type === 'family' && !r.occupied_by && r.clean));
  assert.deepEqual(fake.left, []);
  assert.equal(h.directives.holds.length, 1);
});

test('a money promise never leaves the building', () => {
  const r = finishReply({ ...readMessage('I want my money back'), reply: 'Of course, we will refund you today.' }, '');
  assert.doesNotMatch(r.text, /we will refund/);
  assert.equal(r.escalate, true);
  assert.deepEqual(r.topics, ['refund']);
});

test('times in every format the hotel uses', () => {
  for (const [text, want] of [['16:35', 995], ['3:45pm', 945], ['3 PM', 900], ['12:10am', 10], ['12pm', 720], ['8:05', 485], ['2026-12-30T14:20:00', 860], ['', null], ['soon', null]]) {
    assert.equal(toMin(text), want, text);
  }
});

test('all pages of the booking report are read', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const page = Number(new URL(url).searchParams.get('page') || 1);
    return new Response(JSON.stringify({ page, pages: 3, bookings: [{ booking_id: `B${page}` }], hotel_time: '08:00' }));
  });
  const res = await new HotelApi('k', () => {}, 0).bookings();
  assert.deepEqual(res.data.bookings.map((b) => b.booking_id), ['B1', 'B2', 'B3']);
});

test('a cancellation that arrives before its own booking still counts', () => {
  const h = new Hotel(new FakeHotel({ bookings: [] }), { log() {}, say: quiet });
  h.takeEvent({ event_id: 'E16', type: 'booking.cancelled', occurred_at: '10:32', data: { booking_id: 'B1' } });
  h.takeEvent({ event_id: 'E15', type: 'booking.created', occurred_at: '10:17', data: { booking_id: 'B1', guest: 'Sam', room_type: 'single', status: 'expected', arrival_time: '13:10' } });
  assert.equal(h.arriving().length, 0);
});

test('the inspector notice from practice: 402 and 403 empty and clean for an hour', async () => {
  const fake = new FakeHotel({
    dirty: ['401', '404'],
    bookings: [stay('S1', '402', 'single', null), stay('S2', '403', 'double', null), arrive('A1', 'double', '4:50pm'), arrive('A2', 'single', '17:00')],
    script: [
      { at: '13:44', type: 'notice', data: { text: 'x' } },
      { at: '13:59', type: 'message.received', data: { message_id: 'M1', booking_id: 'S2', text: 'The air conditioning stopped working.' } },
    ],
  });
  const problems = [];
  const advance = fake.advance.bind(fake);
  fake.advance = (n) => { advance(n); if (fake.t >= 1004 && fake.t <= 1064) for (const r of ['402', '403']) if (fake.room(r).occupied_by || !fake.room(r).clean) problems.push(`${r}@${fake.t}`); };
  const h = await run(fake, { notice: { deadline: '16:44', ready_rooms: [{ rooms: ['402', '403'], by: '16:44', until: '17:44' }] } });
  assert.deepEqual(problems, []);
  const steps = h.noticeSteps.map((x) => x.text).join('; ');
  assert.match(steps, /Moved Guest S1 from 402/);
  assert.match(steps, /Sent a cleaner to 403/);
  assert.match(steps, /Room 402 is empty and clean, kept free until 17:44/);
  const sc = h.score.result();
  assert.equal(sc.groups.find((g) => g.id === 'notice').points, 25);
  assert.equal(sc.groups.find((g) => g.id === 'rooms').points, 30);
  assert.equal(sc.groups.find((g) => g.id === 'cleaning').wrong, 0);
  assert.deepEqual(fake.left, []);
  assert.deepEqual(fake.bad, []);
});

test('a person is asked only when no suitable room exists, and the answer is used', async () => {
  const fake = new FakeHotel({
    bookings: [stay('S1', '105', 'family', null), stay('S2', '205', 'family', null), stay('S3', '305', 'family', null), stay('S4', '405', 'family', null), arrive('A1', 'family', '12:00'), arrive('A2', 'single', '12:00')],
  });
  const h = new Hotel(fake, { log() {}, say: quiet, ask: async () => { throw new Error('off'); } });
  let asked = 0;
  while (fake.t < 780) {
    await h.step(); await new Promise(setImmediate);
    for (const q of [...h.questions.values()]) { asked++; await h.answer(q.id, '304'); }
    fake.advance(1);
  }
  assert.equal(asked, 1);
  assert.equal(fake.b.get('A1').room, '304');
  assert.deepEqual(fake.left, []);
});

test('the runner notices the end of the day', async () => {
  const fake = new FakeHotel({ bookings: [stay('S1', '101', 'single', null)] });
  fake.t = fake.hotelTime = 1318;
  fake.status = async () => fake.ok({ finished: fake.t >= 1320 });
  const timer = setInterval(() => fake.advance(1), 300);
  const r = new Runner();
  await r.start('', { makeApi: () => fake });
  clearInterval(timer);
  assert.equal(r.phase, 'over');
  assert.equal(r.snapshot().rooms.length, 20);
});

test('notice about guests: a broken lift moves only those who need floor 1', async () => {
  const fake = new FakeHotel({
    bookings: [stay('S1', '302', 'single', null), stay('S2', '403', 'double', null), stay('S3', '101', 'single', null), arrive('A1', 'single', '17:00')],
    script: [{ at: '13:00', type: 'notice', data: { text: 'x' } }],
  });
  await run(fake, { notice: { deadline: '15:00', guest_needs: { S1: { step_free: true }, S3: { step_free: true }, A1: { step_free: true } } } });
  assert.equal(fake.room(fake.b.get('S1').room).floor, 1);
  assert.equal(fake.b.get('S2').room, '403');
  assert.equal(fake.b.get('S3').room, '101');
  assert.equal(fake.room(fake.b.get('A1').room).floor, 1);
  assert.deepEqual(fake.bad, []);
});

test('issues board: several questions open together, with how each one ended', async () => {
  const fake = new FakeHotel({ bookings: [stay('S1', '101', 'single', null), arrive('A1', 'single', '20:00'), arrive('A2', 'single', '20:00')], script: [
    { at: '07:00', type: 'message.received', data: { message_id: 'M1', booking_id: 'A1', text: 'The lamp there is broken.' } },
    { at: '07:10', type: 'message.received', data: { message_id: 'M2', booking_id: 'A2', text: 'A door there is jammed.' } },
  ] });
  const r = new Runner();
  const h = new Hotel(fake, { log() {}, say: quiet, ask: async () => { throw new Error('off'); } });
  Object.assign(r, { hotel: h, api: fake, phase: 'running' });
  const go = async (until) => { while (fake.t < until) { await h.step(); await new Promise(setImmediate); fake.advance(1); } };
  await go(450);
  assert.equal(r.snapshot().questions.length, 2);
  await r.answer({ id: 'repair-M1', value: '203' });
  await go(600);
  const found = Object.fromEntries(r.snapshot().issues.map((i) => [i.id, i.state]));
  assert.equal(found['repair-M1'], 'done');
  assert.equal(found['repair-M2'], 'person'); // late, but never thrown away
  await r.answer({ id: 'repair-M2', value: '204' });
  await go(660);
  assert.deepEqual(fake.repaired, ['203', '204']);
  assert.equal(h.score.result().groups.find((g) => g.id === 'messages').wrong, 1);
  assert.equal(found['repair-job-0'], 'done');
});

test('a danger asks for a person at once, is on top, and stays until confirmed', async () => {
  const fake = new FakeHotel({ bookings: [stay('S1', '304', 'double', null)], script: [
    { at: '07:00', type: 'message.received', data: { message_id: 'M1', booking_id: 'S1', text: 'The shower is broken.' } },
    { at: '07:05', type: 'message.received', data: { message_id: 'M2', booking_id: 'S1', text: 'Sparks are coming out of the socket and it does not work!' } },
  ] });
  const r = new Runner();
  const h = new Hotel(fake, { log() {}, say: quiet, ask: async () => { throw new Error('off'); } });
  Object.assign(r, { hotel: h, api: fake, phase: 'running' });
  while (fake.t < 700) { await h.step(); await new Promise(setImmediate); fake.advance(1); }
  const s = r.snapshot();
  assert.equal(s.questions.length, 1);
  assert.equal(s.questions[0].details.length, 5);
  assert.equal(s.issues[0].id, 'danger-M2');
  await r.answer({ id: 'danger-M2', value: 'seen' });
  assert.equal(r.snapshot().questions.length, 0);
});

test('by hand: a guest can be found by name, and unsafe actions are refused', async () => {
  const fake = new FakeHotel({ dirty: ['202'], bookings: [stay('S1', '101', 'single', null), arrive('A1', 'single', '20:00')] });
  const r = new Runner();
  r.say = () => {};
  const h = new Hotel(fake, { log() {}, say: quiet });
  Object.assign(r, { hotel: h, api: fake, phase: 'running' });
  h.cleaners = 0;
  await h.step();
  await assert.rejects(r.manual({ action: 'clean', room: '101' }), /guest in it/);
  await assert.rejects(r.manual({ action: 'assign', room: '202', booking_id: 'S1' }), /not clean/);
  await assert.rejects(r.manual({ action: 'assign', room: '201', booking_id: 'Nobody' }), /No guest/);
  await r.manual({ action: 'assign', room: '201', booking_id: 'guest s1' });
  assert.equal(fake.b.get('S1').room, '201');
  assert.equal(r.guests().find((g) => g.id === 'A1').status, 'expected');
});

test('the score reports what went wrong', async () => {
  const fake = new FakeHotel({ dirty: ['101'], bookings: [...['105', '205', '305', '405'].map((r, i) => stay(`S${i}`, r, 'family', null)), arrive('A1', 'family', '12:00'), arrive('A2', 'single', '12:00')] });
  fake.clean = async () => fake.ok(); // cleaners never come
  const h = await run(fake);
  const wrong = h.score.result().list.filter((c) => !c.ok).map((c) => c.text);
  assert.ok(wrong.some((t) => /Guest A1 waited/.test(t)));
  assert.ok(wrong.some((t) => /101 not cleaned/.test(t)));
  assert.equal(h.score.result().groups[0].points, 15);
});

test('the repair room is worked out from a name or the last room, without asking', async () => {
  const fake = new FakeHotel({ bookings: [stay('S1', '304', 'double', null, { guest: 'Omar Aziz' }), stay('S2', '203', 'double', '08:00'), arrive('A1', 'single', '20:00')], script: [
    { at: '07:00', type: 'message.received', data: { message_id: 'M1', booking_id: 'A1', text: 'My friend Omar Aziz says his shower is broken.' } },
    { at: '09:00', type: 'message.received', data: { message_id: 'M2', booking_id: 'S2', text: 'I left this morning. The lamp there is broken by the way.' } },
  ] });
  const h = await run(fake);
  assert.deepEqual(fake.repaired, ['304', '203']);
  assert.equal(h.asked.size, 0);
});

test('room numbers and names are found in a message', () => {
  const fake = new FakeHotel({ bookings: [stay('S1', '304', 'double', null, { guest: 'Omar Aziz' }), stay('S2', '203', 'double', null, { guest: 'Rose May' }), stay('S3', '205', 'family', null, { guest: 'Olga Jones' }), stay('S4', '405', 'family', null, { guest: 'Daniel Jones' })] });
  const h = new Hotel(fake, { log() {}, say: quiet });
  h.takeRooms({ rooms: fake.r });
  for (const b of fake.b.values()) h.report.set(b.booking_id, b);
  h.rebuild();
  const cases = [['The lamp in room 303 is broken', '303'], ['rm.203: no hot water', '203'], ['Mr Aziz told me the shower leaks', '304'], ['It may be broken, not sure', null], ['Jones says the tap drips', null], ['Daniel Jones says the tap drips', '405'], ['It cost me $204 and at 10:30 it broke', null], ['304 or 203, one of them leaks', null], ['Call me on 07304203', null]];
  for (const [text, want] of cases) assert.equal(h.guessRoom(text, null), want, text);
});

test('a bad page of bookings does not lose the others, and an unknown guest still gets a room', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const page = Number(new URL(url).searchParams.get('page') || 1);
    return page === 3 ? new Response('{"error":"no"}', { status: 400 }) : new Response(JSON.stringify({ page, pages: 3, bookings: [{ booking_id: `B${page}` }] }));
  });
  const res = await new HotelApi('k', () => {}, 0).bookings();
  assert.equal(res.ok, true);
  assert.equal(res.data.bookings.length, 2);
  assert.match(res.incomplete, /page 3/);

  const fake = new FakeHotel({ bookings: [stay('S1', '101', 'single', null), arrive('X9', 'double', '12:00', { step_free: true })] });
  const real = fake.bookings.bind(fake);
  fake.bookings = async () => { const r = await real(); r.data.bookings = r.data.bookings.filter((b) => b.booking_id !== 'X9'); return r; };
  await run(fake);
  assert.equal(fake.b.get('X9').room, '105');
});

// Taken from a real practice day: repeated events, a cancellation before its booking, mixed time formats.
test('the real practice day events give the right plan', async () => {
  const say = [];
  const rooms = [[101, 0], [102, 0], [103, 'B2393'], [104, 1], [105, 1], [201, 0], [202, 0], [203, 0], [204, 0], [205, 0], [301, 0], [302, 1], [303, 'B2394'], [304, 0], [305, 0], [401, 'B2400'], [402, 'B2378'], [403, 'B2385'], [404, 1], [405, 0]];
  const inHouse = [['B2378', 'Daniel Jones', 'single', 402], ['B2385', 'Olga Jones', 'double', 403], ['B2393', 'Priya Taylor', 'double', 103], ['B2394', 'Xin Young', 'double', 303], ['B2400', 'Maria Okafor', 'single', 401]];
  const fake = new FakeHotel({ dirty: rooms.filter((r) => r[1] === 0).map((r) => String(r[0])), bookings: inHouse.map(([booking_id, guest, room_type, room]) => ({ booking_id, guest, room_type, room: String(room), status: 'in_house' })) });
  const add = (id, guest, room_type, arrival_time, more) => { const d = { booking_id: id, guest, room_type, children: 0, step_free: false, status: 'expected', room: null, comment: '', arrival_time, ...more }; fake.b.set(id, { ...d }); return d; };
  const dev = add('B2502', 'Dev Khan', 'double', '14:40', { children: 1 });
  const kavya = add('B2480', 'Kavya Evans', 'single', '3:45pm', { comment: 'My father uses a wheelchair.' });
  const zoe = add('B2486', 'Zoe Walker', 'single', '16:35', { step_free: true, comment: 'Second visit, we loved it last time.' });
  const sam = add('B2495', 'Sam Ito', 'single', '13:10');
  fake.b.get('B2495').status = 'cancelled';
  const report = structuredClone([...fake.b.values()]).slice(0, 5); // the new ones are not in the report yet
  fake.bookings = async () => fake.ok({ bookings: structuredClone(report) });
  const e = (id, at, type, data) => ({ event_id: id, occurred_at: at, type, data });
  fake.push('booking.created', dev); // time 06:00 here; the order is what matters
  fake.ev.push(e('E13x', '10:03', 'booking.created', kavya), e('E10x', '09:59', 'booking.created', zoe), e('E16x', '10:32', 'booking.cancelled', { booking_id: 'B2495' }), e('E15x', '10:17', 'booking.created', sam), e('E13x', '10:03', 'booking.created', kavya));
  fake.script = [
    { at: '13:44', type: 'notice', data: { text: 'inspector' } },
    { at: '13:59', type: 'message.received', data: { message_id: 'M105', booking_id: 'B2385', text: "Hi, the air conditioning in my room stopped working and it's getting really hot in here." } },
  ];
  const h = await run(fake, { notice: { summary: 's', deadline: '16:44', ready_rooms: [{ rooms: ['402', '403'], by: '16:44', until: '17:44' }] } });
  assert.deepEqual(fake.left, []);
  assert.deepEqual(fake.bad, []);
  assert.equal(fake.room(fake.b.get('B2480').room).floor, 1);
  assert.equal(fake.room(fake.b.get('B2486').room).floor, 1);
  assert.equal(fake.b.get('B2495').room, null);
  assert.deepEqual(fake.repaired, [fake.b.get('B2385').room]); // already moved out of 403 by then
  assert.deepEqual(h.score.result().list.filter((c) => !c.ok), []);
});

test('triage: what kind of problem, and who to reach by day and night', () => {
  for (const [text, kind] of [['Help, the curtain is on fire!', 'fire'], ['I am locked inside and cannot get out', 'trapped'], ['Water is leaking through the roof', 'water_leak'], ['I do not like this room', 'dislikes_room'], ['There is a burning smell from the socket', 'electric'], ['The key card does not work', 'locked_out'], ['Your cleaner lied to me', 'staff_claim'], ['Someone stole my watch', 'theft'], ['Wonderful, five stars!', 'good_review'], ['Worst hotel ever', 'bad_review'], ['No smoke, all fine', 'other'], ['Is there parking?', 'other']]) {
    assert.equal(quickTriage(text).kind, kind, text);
  }
  assert.equal(quickTriage('The TV is broken and the curtain is on fire').kind, 'fire');
  assert.equal(fromAi({ kind: 'nonsense' }, 'x', true).level, 1);
  assert.equal(whoNow('manager', 720), 'Duty manager');
  assert.equal(whoNow('manager', 30), 'Manager on call');
  assert.equal(whoNow('reception', 1380), 'Night porter');
});

test('full hotel day: four problems at once in the right order, nobody sent into a fire, full hotel reported', async () => {
  const fake = testApi(30, 'full');
  fake.close();
  const r = new Runner();
  r.say = quiet;
  const h = new Hotel(fake, { log() {}, say: quiet, autopilot: false, ask: async (system) => { if (system.includes('operational notice')) return { summary: 'lift', deadline: '16:00', guest_needs: { A2: { step_free: true }, A4: { step_free: true } } }; throw new Error('off'); } });
  Object.assign(r, { hotel: h, api: fake, phase: 'running' });
  const go = async (until) => { while (fake.t < until) { await h.step(); await new Promise(setImmediate); await new Promise(setImmediate); fake.advance(1); } };
  await go(640);
  const q = r.snapshot().questions;
  assert.match(q[0].text, /on fire/);
  assert.equal(q[0].title, 'Fire, room 304');
  assert.match(q[0].details[0][1], /^Emergency services/);
  assert.match(q[1].text, /locked inside/);
  assert.ok(q.some((x) => x.kind === 'wish'));
  assert.ok(!h.repairs.some((j) => j.room === '304' && j.at === 630 && j.sentAt != null), 'repair person kept out of the fire');
  assert.ok(h.repairs.some((j) => j.room === '405' || j.room === '403'));
  const move = q[0].options.find((o) => o.value.startsWith('move:'));
  await r.answer({ id: q[0].id, value: move.value });
  assert.equal(h.roomOfGuest(h.bookings.get('S4')).room, move.value.slice(5));
  await go(860);
  const s = r.snapshot();
  assert.ok(s.questions.some((x) => /No suitable room for Eva Klein/.test(x.title) && x.options.some((o) => o.value === 'arranged')));
  assert.ok(s.questions.some((x) => x.kind === 'claim'));
  await go(1310);
  assert.deepEqual(fake.bad, []);
  assert.deepEqual(fake.left, ['A3']);
  assert.equal(fake.replies.length, 10);
});

test('guest texts: welcome, move and reply, each once; without score everything else is the same', async () => {
  const run = async (score) => {
    const fake = testApi(30, 'normal');
    fake.close();
    const r = new Runner();
    r.say = quiet;
    const h = new Hotel(fake, { log() {}, say: quiet, score, ask: async () => { throw new Error('off'); } });
    Object.assign(r, { hotel: h, api: fake, phase: 'running', test: score, texts: [], texted: new Map(), staffTexts: [], staffTexted: new Set(), cleanerIn: [null, null] });
    while (fake.t < 1310) { await h.step(); await new Promise(setImmediate); await new Promise(setImmediate); r.noteTexts(); r.noteStaff(); fake.advance(1); }
    return { r, h, fake };
  };
  const [a, b] = [await run(true), await run(false)];
  assert.deepEqual([...a.fake.b.values()].map((x) => [x.booking_id, x.room]), [...b.fake.b.values()].map((x) => [x.booking_id, x.room]));
  assert.deepEqual(a.fake.replies, b.fake.replies);
  assert.equal(b.r.snapshot().score, undefined);
  assert.ok(a.r.snapshot().score.possible > 0);
  const t = b.r.texts;
  assert.equal(t.filter((x) => x.from === 'hotel' && x.sent).length, b.fake.replies.length);
  assert.equal(t.filter((x) => x.id === 'A1' && /Your room is \d+/.test(x.text)).length, 1);
  assert.ok(!t.some((x) => x.id === 'S2' && !x.sent), 'guests already here are not welcomed again');
  assert.equal(new Set(t.map((x) => x.n)).size, t.length);
  const staff = b.r.staffTexts, to = (id) => staff.filter((x) => x.id === id && x.from === 'hotel');
  const cleaned = b.h.history.filter((x) => /^Room \d+ is clean/.test(x.text)).length;
  assert.equal(to('cleaner-1').length + to('cleaner-2').length, cleaned, 'one text for each cleaning job');
  assert.equal(to('repair').length, b.fake.repaired.length);
  assert.ok(to('manager').some((x) => x.urgent && /sparks/.test(x.text)) && to('manager').some((x) => /money back/.test(x.text)) && to('manager').some((x) => /notice/i.test(x.text)));
  assert.ok(to('reception').some((x) => /parking/.test(x.text)));
});

test('guests are called by their full name, never Mr or Ms', () => {
  const say = (reply, guest) => finishReply({ topics: ['question'], reply, someone_could_get_hurt: false }, 'x', guest).text;
  assert.equal(say("I'm sorry, Ms Sen. Mr. Priya Sen, hello.", 'Priya Sen'), "I'm sorry, Priya Sen. Priya Sen, hello.");
  assert.equal(say('Dear Mr Senna, the terms are clear.', 'Priya Sen'), 'Dear Mr Senna, the terms are clear.');
  assert.equal(say('Hello Mr Smith.', undefined), 'Hello Mr Smith.');
});

test('a lost answer to a repair call does not send the repair person twice', async () => {
  const fake = testApi(30, 'own');
  fake.close();
  let calls = 0;
  const real = fake.repair.bind(fake);
  fake.repair = async (n) => { calls++; const res = await real(n); return calls === 1 ? { ok: false, status: 0, data: { error: 'timeout' } } : res; };
  const h = new Hotel(fake, { log() {}, say: quiet, ask: async () => { throw new Error('off'); } });
  fake.advance(5);
  fake.addOwn({ kind: 'message', booking_id: 'S4', text: 'The heater is broken.' });
  await h.step();
  await new Promise((r) => setTimeout(r, 400)); // the message waited for the guest list
  while (fake.t < 520) { await h.step(); await new Promise(setImmediate); await new Promise(setImmediate); fake.advance(1); }
  assert.deepEqual(fake.repaired, ['304']);
  assert.ok(h.repairs[0].done);
});

test('by itself: nobody is moved for a wish, a complaint or a danger, and staff are told', async () => {
  const fake = testApi(30, 'hard');
  fake.close();
  const r = new Runner();
  r.say = quiet;
  const h = new Hotel(fake, { log() {}, say: quiet, ask: async (system) => { if (system.includes('operational notice')) return { summary: 'lift', deadline: '16:00', guest_needs: {} }; throw new Error('off'); } });
  Object.assign(r, { hotel: h, api: fake, phase: 'running', test: true, texts: [], texted: new Map(), staffTexts: [], staffTexted: new Set(), cleanerIn: [null, null] });
  const rooms = new Map();
  while (fake.t < 1310) {
    await h.step(); await new Promise(setImmediate); await new Promise(setImmediate); r.noteTexts(); r.noteStaff();
    for (const q of r.snapshot().questions) {
      assert.ok(q.kind !== 'wish' && q.kind !== 'claim', q.title);
      assert.ok(!q.options.some((o) => o.value.startsWith('move:')), 'no move is offered');
      if (q.kind === 'danger') await r.answer({ id: q.id, value: 'seen' });
    }
    for (const x of fake.r) if (x.occupied_by) { assert.equal(rooms.get(x.occupied_by) ?? x.room, x.room, 'nobody is moved'); rooms.set(x.occupied_by, x.room); }
    fake.advance(1);
  }
  assert.ok(r.issues().some((i) => i.who === 'Program' && /stays in the room/.test(i.note)));
  assert.ok(r.staffTexts.some((x) => x.id === 'reception' && /talk to them/.test(x.text)));
  assert.ok(r.staffTexts.some((x) => x.id === 'manager' && /Nothing is proven/.test(x.text)));
  assert.deepEqual(fake.left, []);
});

test('a second fault during a repair gets its own repair, a repeated one before it does not', async () => {
  const fake = testApi(30, 'own');
  fake.close();
  const h = new Hotel(fake, { log() {}, say: quiet, ask: async () => { throw new Error('off'); } });
  const go = async (until) => { while (fake.t < until) { await h.step(); await new Promise(setImmediate); await new Promise(setImmediate); fake.advance(1); } };
  await go(400);
  fake.addOwn({ kind: 'message', booking_id: 'S4', text: 'The heater is broken.' });
  await go(420);
  fake.addOwn({ kind: 'message', booking_id: 'S4', text: 'The toilet is blocked.' }); // the repair person is in the room
  fake.addOwn({ kind: 'message', booking_id: 'S5', text: 'The lamp is broken.' });
  await go(425);
  fake.addOwn({ kind: 'message', booking_id: 'S5', text: 'The lamp is still broken.' }); // nobody was sent yet
  await go(640);
  assert.deepEqual(fake.repaired.toSorted(), ['304', '304', '402']);
  assert.deepEqual(fake.bad, []);
});

test('a reply whose confirmation got lost counts as sent', async () => {
  const fake = testApi(30, 'own');
  fake.close();
  fake.reply = async () => ({ ok: false, status: 409, data: { error: 'This message already has a reply.' } });
  const h = new Hotel(fake, { log() {}, say: quiet, ask: async () => { throw new Error('off'); } });
  await h.step();
  fake.advance(1);
  fake.addOwn({ kind: 'message', booking_id: 'S4', text: 'Is there parking?' });
  for (let i = 0; i < 4; i++) { await h.step(); await new Promise(setImmediate); await new Promise(setImmediate); fake.advance(1); }
  const m = h.messages.get('T1');
  assert.equal(m.state, 'done');
  assert.equal(m.accepted, true);
});

test('own tests: message, notice, booking, cancellation and early departure are handled like real ones', async () => {
  const fake = testApi(30, 'own');
  fake.close();
  assert.equal(fake.script.length, 0);
  const r = new Runner();
  r.say = quiet;
  const h = new Hotel(fake, { log() {}, say: quiet, ask: async () => { throw new Error('off'); } });
  assert.throws(() => r.addOwn({ kind: 'notice', text: 'x' }), /test day first/);
  Object.assign(r, { hotel: h, api: fake, phase: 'running' });
  assert.throws(() => r.addOwn({ kind: 'notice', text: 'x' }), /test day first/, 'never in live mode');
  r.test = true;
  const go = async (until) => { while (fake.t < until) { await h.step(); await new Promise(setImmediate); await new Promise(setImmediate); fake.advance(1); } };
  await go(400);
  for (const [bad, why] of [[{ kind: 'message', booking_id: 'nobody', text: 'hi' }, /Choose a guest/], [{ kind: 'message', booking_id: 'S4', text: ' ' }, /Write the text/], [{ kind: 'notice', text: 'x', at: '06:01' }, /Choose a time/], [{ kind: 'booking', guest: 'A', room_type: 'castle', at: '12:00' }, /room type/], [{ kind: 'cancel', booking_id: 'S4' }, /not arrived/], [{ kind: 'leave', booking_id: 'A1' }, /staying/], [{ kind: 'zzz' }, /Unknown/]]) assert.throws(() => r.addOwn(bad), why);
  r.addOwn({ kind: 'message', booking_id: 'S4', text: 'The heater is broken.' });
  r.addOwn({ kind: 'message', booking_id: 'S5', text: 'Is there a gym?', at: '09:00' });
  r.addOwn({ kind: 'booking', guest: 'Test Person', room_type: 'single', step_free: true, at: '11:00' });
  r.addOwn({ kind: 'cancel', booking_id: 'A1', at: '10:00' });
  r.addOwn({ kind: 'leave', booking_id: 'S7' });
  assert.equal(r.snapshot().own.find((x) => x.id === 'T2').state, 'waiting');
  await go(700);
  assert.deepEqual(r.snapshot().own.map((x) => [x.id, x.state]), [['T5', 'done'], ['T4', 'done'], ['T3', 'done'], ['T2', 'done'], ['T1', 'done']]);
  assert.equal(h.roomOfGuest(h.bookings.get('T3')).floor, 1);
  assert.deepEqual(fake.replies.map((x) => x.message_id), ['T1', 'T2']);
  assert.ok(h.repairs.some((j) => j.room === '304'));
  assert.deepEqual(fake.bad, []);
  assert.deepEqual(fake.left, []);
});

test('a completely full hotel is reported, not hidden', async () => {
  const all = [1, 2, 3, 4].flatMap((f) => [1, 2, 3, 4, 5].map((n) => `${f}0${n}`));
  const fake = new FakeHotel({ bookings: [...all.map((r, i) => stay(`S${i}`, r, 'single', null)), arrive('A1', 'single', '12:00')] });
  const r = new Runner();
  const h = new Hotel(fake, { log() {}, say: quiet, ask: async () => { throw new Error('off'); } });
  Object.assign(r, { hotel: h, api: fake, phase: 'running' });
  const go = async (until) => { while (fake.t < until) { await h.step(); await new Promise(setImmediate); fake.advance(1); } };
  await go(600);
  assert.ok(r.snapshot().issues.some((i) => /No room will be ready for Guest A1/.test(i.what)), 'warned hours before');
  await go(735);
  assert.match(r.snapshot().questions[0].title, /hotel is full/);
});
