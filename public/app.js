const $ = (id) => document.getElementById(id);

// Guest text is always inserted as text, never as HTML.
function el(tag, cls, ...kids) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...kids.filter((k) => k != null && k !== false && k !== ''));
  return e;
}
function ico(name, label) {
  const NS = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(NS, 'svg'), u = document.createElementNS(NS, 'use');
  s.setAttribute('class', 'i');
  if (label) { s.setAttribute('role', 'img'); s.setAttribute('aria-label', label); } else s.setAttribute('aria-hidden', 'true');
  u.setAttribute('href', `/vendor/icons.svg#${name}`);
  s.append(u);
  return s;
}
const ROOM_ICON = { ready: 'check-circle', guest: 'person-fill', cleaning: 'stars', dirty: 'bucket', closed: 'lock' };
const DONE_ICON = { room: 'key', cleaning: 'bucket', repair: 'wrench-adjustable', message: 'chat-dots', notice: 'megaphone', booking: 'person-walking', person: 'person-check' };
const TOPIC_ICON = { room_problem: 'wrench-adjustable', noise: 'volume-up', late_arrival: 'clock', early_checkin: 'alarm', refund: 'cash-coin', lost_property: 'bag', safety: 'fire', question: 'question-circle' };
const empty = (text) => el('p', 'text-secondary mb-0', text);

// A panel is only redrawn when its own data changed. This keeps the page light and the scroll position steady.
const shown = {};
function panel(id, data, make) {
  const sign = JSON.stringify(data);
  if (shown[id] === sign) return;
  shown[id] = sign;
  $(id).replaceChildren(...[make()].flat().filter(Boolean));
}

const span = (sec) => {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60;
  return h ? `${h} h ${m} min` : `${m} min ${String(sec % 60).padStart(2, '0')} s`;
};
const STATE = { ready: 'Ready', guest: 'Guest staying', cleaning: 'Being cleaned', dirty: 'Needs cleaning', closed: 'Closed' };
const PHASE = { waiting: 'Waiting for a hotel day to start', running: 'Running the hotel', over: 'The hotel day is over', error: 'Stopped by a problem' };
const active = (s) => s && (s.phase === 'running' || s.phase === 'waiting');

let mode = 'live', last = null;

function showError(text) { $('error').textContent = text || ''; $('error').hidden = !text; }

function setMode(m) {
  mode = m;
  document.body.classList.toggle('test', m === 'test');
  window.testTools?.setMode(m);
}

const PHONES = [['phone', 'texts', 'textsSeen', '/guests'], ['staff', 'staffTexts', 'staffSeen', '/staff']];
function drawPhone(s) {
  for (const [id, field, seen] of PHONES) {
    const [day, n] = (localStorage[seen] ?? '').split(/:(?=\d+$)/);
    const fresh = (s[field] ?? []).filter((t) => t.from === 'hotel' && t.n > (day === s.day ? Number(n) : 0));
    $(`${id}-new`).hidden = !fresh.length; $(`${id}-new`).textContent = fresh.length;
    $(`${id}-new`).classList.toggle('urgent', fresh.some((t) => t.urgent));
  }
}
for (const [id, , , url] of PHONES) $(id).onclick = () => window.open(url, id, 'width=420,height=760')?.focus();

function draw(s) {
  if (active(s)) setMode(s.test ? 'test' : 'live');
  // Results of one mode are never shown under the name of the other.
  else if (s.phase !== 'idle' && s.test !== (mode === 'test')) s = { phase: 'idle', time: '--:--', minute: null };
  const busy = active(s), rooms = s.rooms || [], arr = s.arrivals || [], msgs = s.messages || [], jobs = s.pending || [], team = s.team;

  $('phase').textContent = s.phase === 'idle' ? 'Paste your key and press start' : `Live. ${PHASE[s.phase]}`;
  $('clock').textContent = s.time;
  $('progress').style.width = s.minute == null ? '0' : `${Math.min(100, Math.max(0, (s.minute - 360) / 9.6))}%`;
  $('day-left').textContent = s.secondsLeft == null ? '–' : span(s.secondsLeft);
  $('start').hidden = busy;
  $('key').hidden = busy;
  $('stop').hidden = !busy;
  $('m-go').disabled = s.phase !== 'running';
  if (s.error) showError(s.error);
  const net = busy && s.connection;
  $('net').hidden = !net;
  if (net) panel('net', [net.state, net.state === 'lost' && net.seconds], () => [ico(net.state === 'good' ? 'check-circle' : 'broadcast'), { good: 'Hotel connection good', slow: 'Hotel connection slow, still working', lost: `Hotel not reachable for ${net.seconds} s. Trying again by itself; nothing is forgotten` }[net.state]]);
  $('net').className = net ? `badge ${{ good: 'soft-green', slow: 'soft-amber', lost: 'soft-red' }[net.state]}` : '';
  drawPhone(s);
  window.testTools?.draw(s, busy);

  const count = (f) => rooms.filter(f).length;
  const need = (s.questions || []).length;
  const stats = [
    [need, 'need you now', 1, 'person-raised-hand'], [arr.filter((a) => a.state === 'waiting').length, 'waiting for a room', 1, 'hourglass-split'], [arr.filter((a) => a.state === 'left').length, 'left without a room', 1, 'person-x'],
    [msgs.filter((m) => m.state !== 'done').length, 'messages to answer', 0, 'envelope-open'],
    [count((r) => r.state === 'ready'), 'rooms ready', 0, 'check-circle'], [count((r) => r.state === 'guest'), 'rooms with guests', 0, 'person-fill'],
    [count((r) => r.state === 'dirty' || r.state === 'cleaning'), 'rooms to clean', 0, 'bucket'], [arr.filter((a) => a.state === 'expected').length, 'guests still to come', 0, 'luggage'],
  ];
  panel('stats', [stats, rooms.length > 0], () => stats.map(([n, label, bad, icon]) => el('div', 'col', el('div', `card stat px-3 py-2 h-100${bad && n ? ' alarm' : ''}`, ico(icon),
    el('b', '', rooms.length ? String(n) : '–'), el('small', '', label)))));

  const notices = s.notices || [], unread = notices.filter((n) => !n.dismissed);
  const steps = (n) => el('ul', 'steps mb-0', ...(n.steps.length ? n.steps.map((x) => el('li', '', el('time', '', x.at), x.text)) : [el('li', '', n.summary ? 'The plan is updated. Actions appear here as they happen.' : 'Reading the notice…')]));
  $('notice').hidden = !unread.length;
  panel('notice', unread, () => unread.map((n) => {
    const b = el('button', 'btn btn-outline-dark btn-sm', ico('eye'), 'I have read this');
    b.type = 'button'; b.disabled = !n.summary;
    b.onclick = async () => { b.disabled = true; try { await post('/api/dismiss', { id: n.id }); } catch (e) { showError(e.message); b.disabled = false; } };
    return el('div', 'alert alert-warning', el('div', 'd-flex justify-content-between align-items-start flex-wrap gap-2', el('h2', 'h5 mb-0', ico('megaphone'), `Notice at ${n.time}${n.deadline ? `, deadline ${n.deadline}` : ''}`), b),
      el('p', 'my-2', n.text), el('p', 'mb-2', el('b', '', 'Program understood: '), n.summary || 'reading it now…'),
      n.unhandled && el('p', 'text-danger fw-semibold', `Needs a person: ${n.unhandled}`), el('p', 'mb-1 fw-semibold', 'Done automatically'), steps(n));
  }));
  panel('notice-log', notices, () => notices.length ? notices.map((n) => el('div', 'border-bottom pb-2 mb-2', el('div', 'd-flex flex-wrap gap-2 align-items-center', el('b', '', `${n.time}${n.deadline ? `, deadline ${n.deadline}` : ''}`), el('span', `badge ${n.dismissed ? 'soft-green' : 'soft-amber'}`, n.dismissed ? `read at ${n.dismissed}` : 'not read yet')),
    el('p', 'mb-1', n.text), n.unhandled && el('p', 'text-danger mb-1', `Needs a person: ${n.unhandled}`), steps(n))) : empty('No notice so far. Every notice and what was done about it stays here.'));

  const kind = $('history-kind').value, done = (s.history || []).filter((x) => !kind || x.kind === kind).slice(-250).reverse();
  panel('history', [kind, done], () => done.length ? done.map((x) => el('div', `done kind-${x.kind}`, ico(DONE_ICON[x.kind]), el('time', '', x.at), el('span', '', x.text))) : empty('Everything the program does is listed here.'));

  panel('room-grid', rooms, () => rooms.length ? [4, 3, 2, 1].map((f) => el('div', 'floor', el('span', 'small text-secondary', `Floor ${f}`),
    ...rooms.filter((r) => r.floor === f).map((r) => roomTile(r, `room ${r.state}${r.kept ? ' kept' : ''}`,
      el('div', 'd-flex justify-content-between align-items-baseline gap-1', el('b', '', r.room), el('small', 'type', r.type)),
      el('div', '', ico(ROOM_ICON[r.state]), r.guest || STATE[r.state]), r.leaves && el('div', '', `Leaves ${r.leaves}`),
      r.kept ? el('div', '', ico('pin-angle'), 'Kept for notice') : r.next && el('div', '', ico('luggage'), `Next: ${r.next}`),
      r.repair && el('div', 'text-danger fw-semibold', ico('wrench-adjustable'), r.repair === 'now' ? 'Repair under way' : 'Repair queued'))))) : empty('Rooms appear here when a hotel day is running.'));

  const worker = (title, job, minutes) => {
    const box = el('div', 'worker border rounded p-2 mb-2', ico(title.startsWith('Repair') ? 'wrench-adjustable' : 'bucket'), el('b', '', title), job ? ` in room ${job.room}` : ' is free');
    if (job) {
      const bar = el('div', 'progress-bar bg-success');
      bar.style.width = `${Math.min(100, ((s.minute - job.since) / minutes) * 100)}%`;
      box.append(el('div', 'progress mt-2', bar));
    }
    return box;
  };
  const line = (text) => el('p', 'small text-secondary mb-1', text);
  const working = team && (team.cleaning.length || team.repairing);
  panel('team', [team, working ? s.minute : 0], () => team ? [
    ...Array.from({ length: Math.max(team.cleaners, team.cleaning.length) }, (_, i) => worker(`Cleaner ${i + 1}`, team.cleaning[i], 30)),
    line(`Waiting for cleaning: ${team.cleanQueue.join(', ') || 'none'}`), el('hr', 'my-2'), worker('Repair person', team.repairing, 45),
    line(`Waiting for repair: ${team.repairQueue.join(', ') || 'none'}`), line(`Repairs finished: ${team.repairsDone}`)] : empty('Two cleaners and one repair person, ready for the day.'));

  const TAG = { housed: 'soft-green', waiting: 'soft-amber', left: 'soft-red' };
  panel('arrivals', arr, () => arr.length ? el('table', 'table table-sm align-top mb-0', el('thead', '', el('tr', '', ...['Time', 'Guest', 'Booked', 'Room', 'Status'].map((h) => el('th', 'small text-secondary', h)))),
    el('tbody', '', ...arr.map((a) => el('tr', '', el('td', '', a.time),
      el('td', '', a.guest || '', el('small', 'd-block text-secondary', a.id + (a.comment ? `: “${a.comment}”` : ''))),
      el('td', '', a.type || '', a.step_free && el('small', 'd-block text-secondary', ico('universal-access'), 'step-free')),
      el('td', '', a.room ? (a.state === 'housed' ? a.room : `${a.room} (plan)`) : '–'),
      el('td', '', el('span', `badge ${TAG[a.state] || 'text-bg-light border'}`, a.state === 'waiting' ? `waiting ${a.waited} min` : a.state === 'housed' ? 'has a room' : a.state)))))) : empty('No arrivals yet.'));

  panel('messages', msgs, () => msgs.length ? msgs.map((m) => el('div', 'border-bottom pb-2 mb-2',
    el('div', 'small text-secondary', el('b', '', m.guest), ` ${[m.room && `room ${m.room}`, m.time].filter(Boolean).join(', ')}`), el('div', '', m.text),
    el('div', 'reply', m.answer ? m.answer.text : 'Reading and writing a reply…'),
    m.answer && el('div', 'd-flex flex-wrap gap-1', ...m.answer.topics.map((t) => el('span', 'badge text-bg-light border', ico(TOPIC_ICON[t]), t.replaceAll('_', ' '))), m.answer.escalate && el('span', 'badge soft-red', ico('bell'), 'manager alerted')))) : empty('No messages yet.'));

  panel('pending', [jobs, rooms.length > 0], () => jobs.length ? jobs.map((j) => el('div', 'd-flex justify-content-between gap-2 border-bottom py-1 small',
    el('span', '', j.what + (j.who ? `: ${j.who} is on it` : j.doing ? ' (under way)' : '')),
    el('span', `text-nowrap ${j.left != null && j.left < 15 ? 'text-danger fw-semibold' : 'text-secondary'}`, j.left == null ? 'reading' : j.left < 0 ? `was due ${j.by}` : `by ${j.by}`))) : empty(rooms.length ? 'Nothing is waiting.' : 'Jobs and their time limits appear here.'));

  drawIssues(s.issues || [], rooms.length > 0);
  drawFound(s);
  const present = (s.guests || []).filter((g) => /staying|expected|waiting/.test(g.status));
  panel('guest-list', present.map((g) => [g.id, g.guest, g.room]), () => present.map((g) => { const o = el('option', '', `${g.id}${g.room ? `, room ${g.room}` : ''}`); o.value = g.guest; return o; }));
  const questions = s.phase === 'running' ? s.questions || [] : [];
  callPerson(questions);
  drawDanger(questions.filter((q) => q.kind === 'danger'));
  drawQuestions(questions.filter((q) => q.kind !== 'danger'));
  tellManager(msgs, s);
}

// ---- calling a person: sound, Windows notification and a flashing tab title ----
let sound = localStorage.sound !== 'off', audio = null, lastRing = 0;
const called = new Set();
function ring(urgent) {
  if (!sound || !audio) return;
  lastRing = Date.now();
  (urgent ? [880, 660, 880, 660] : [660, 880]).forEach((hz, i) => {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + i * 0.2;
    o.frequency.value = hz;
    g.gain.setValueAtTime(0.25, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
    o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.19);
  });
}
// Browsers only allow sound and notifications after a click.
function allowAlerts() {
  audio ??= new AudioContext();
  audio.resume();
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
}
document.addEventListener('click', allowAlerts, { once: true });
let calling = false;
function callPerson(list) {
  calling = list.length > 0;
  let news = false;
  for (const q of list) {
    // Once when it appears, and once more when time is running out.
    for (const key of [q.id, q.left != null && q.left < 30 && `${q.id} last call`]) {
      if (!key || called.has(key)) continue;
      called.add(key); news = true;
      if ('Notification' in window && Notification.permission === 'granted') {
        const n = new Notification(q.kind === 'danger' ? q.title : `Needs you: ${q.title}`, { body: q.text + (q.by ? ` Answer by ${q.by}.` : ''), tag: q.id, renotify: true, requireInteraction: q.kind === 'danger' });
        n.onclick = () => { window.focus(); n.close(); };
      }
    }
  }
  if (!calling) called.clear();
  const danger = list.some((q) => q.kind === 'danger');
  if (news || (danger && Date.now() - lastRing > 8000)) ring(danger);
}
setInterval(() => { document.title = calling && !document.title.startsWith('NEEDS') ? 'NEEDS YOU' : 'Hotel Autopilot'; }, 1000);
function showSound() { $('sound').replaceChildren(ico(sound ? 'bell' : 'bell-slash'), 'Alert sound', el('span', `badge ms-2 ${sound ? 'soft-green' : 'soft-grey'}`, sound ? 'ON' : 'OFF')); $('sound').title = sound ? 'You hear a sound when a person is needed. Click to switch it off.' : 'No sound. Alerts are still shown on the screen. Click to switch it on.'; $('sound').setAttribute('aria-checked', sound); }
$('sound').onclick = () => { sound = !sound; localStorage.sound = sound ? 'on' : 'off'; showSound(); allowAlerts(); ring(false); };
showSound();

// ---- danger: middle of the screen ----
function drawDanger(list) {
  $('danger').hidden = !list.length;
  panel('danger', list.map((q) => [q.id, q.title, q.text, q.options]), () => list.map((q, nr) => {
    const error = el('p', 'text-danger small mt-2 mb-0');
    const b = el('div', 'd-flex flex-wrap gap-2', ...q.options.map((o, i) => {
      const x = el('button', `btn ${i ? 'btn-outline-danger' : 'btn-danger fw-semibold'}`, o.label);
      x.type = 'button';
      x.onclick = async () => { x.disabled = true; try { await post('/api/answer', { id: q.id, value: o.value }); } catch (e) { x.disabled = false; error.textContent = e.message; } };
      return x;
    }));
    const facts = el('dl', 'mb-3');
    facts.dataset.danger = q.id;
    return el('section', 'p-3 p-sm-4', list.length > 1 && el('p', 'fw-semibold mb-1', nr ? `Number ${nr + 1} of ${list.length}` : `Number 1 of ${list.length}: handle this first`), el('h2', 'h4 text-danger', ico('fire'), q.title), el('p', 'fs-5', q.text), facts, b, error);
  }));
  for (const q of list) {
    const box = document.querySelector(`[data-danger="${CSS.escape(q.id)}"]`), sign = JSON.stringify(q.details);
    if (!box || (box.dataset.sign === sign && box.childElementCount)) continue;
    box.dataset.sign = sign;
    box.replaceChildren(...q.details.flatMap(([k, v]) => [el('dt', '', k), el('dd', '', v)]));
  }
}

// Hotel minutes say little about real time, so show both.
function realTime(minutes) {
  if (!last?.secondsLeft || !(last.minute < 1320)) return '';
  return `, about ${span((minutes * last.secondsLeft) / (1320 - last.minute))}`;
}

// ---- questions for a person: all open ones side by side, next to the page ----
const known = new Set();
const panelBox = () => bootstrap.Offcanvas.getOrCreateInstance($('ask'));
function drawQuestions(list) {
  const n = list.length;
  $('ask-open').hidden = !n;
  $('ask-open').replaceChildren(ico('person-raised-hand'), `Needs you (${n})`);
  // The buttons are only rebuilt when the questions change, so a click is never lost.
  panel('ask-list', list.map((q) => q.id), () => n ? list.map((q) => {
    const error = el('p', 'text-danger small mb-0 mt-2');
    error.setAttribute('role', 'alert');
    const time = el('p', 'fw-semibold small mb-2');
    time.dataset.q = q.id;
    const many = q.options.length > 8;
    const search = many && el('input', 'form-control form-control-sm mb-2');
    if (many) { search.type = 'search'; search.placeholder = 'Search guest name, room or floor'; search.setAttribute('aria-label', 'Search rooms by guest name'); search.oninput = () => drawChoices(last?.rooms || []); }
    return el('section', 'border rounded p-3 mb-3', el('h3', 'h6', q.title), el('p', 'mb-2', q.text), q.hint && el('p', 'small text-secondary mb-2', q.hint), time, search,
      el('div', `choices${q.options.length > 8 ? ' many' : ''}`, ...q.options.map((o) => {
        const b = el('button', `btn btn-sm ${/^\d+$/.test(o.value) ? 'btn-outline-success' : 'btn-secondary wide'}`, many && /^\d+$/.test(o.value) ? el('b', '', o.value) : o.label);
        b.type = 'button';
        if (many && /^\d+$/.test(o.value)) { b.dataset.room = o.value; b.append(' ', el('span', '', '')); }
        b.onclick = async () => { b.disabled = true; try { await post('/api/answer', { id: q.id, value: o.value }); } catch (e) { error.textContent = e.message; b.disabled = false; } };
        return b;
      })), many && el('p', 'small text-secondary mt-2 mb-0', 'No room matches this search.'), error);
  }) : empty('No open questions.'));
  drawChoices(last?.rooms || []);
  for (const q of list) {
    const t = document.querySelector(`[data-q="${CSS.escape(q.id)}"]`);
    if (t) { t.textContent = q.left == null ? 'No time limit' : q.left < 0 ? `This was due at ${q.by}. You can still answer.` : `Answer by ${q.by} (${q.left} hotel minutes left${realTime(q.left)})`; t.classList.toggle('text-danger', q.left != null && q.left < 30); }
  }
  if (list.some((q) => !known.has(q.id))) panelBox().show(); // opens for a new question only, so closing it is respected
  known.clear(); list.forEach((q) => known.add(q.id));
  if (!n && $('ask').classList.contains('show')) panelBox().hide();
}
$('ask-open').onclick = () => panelBox().toggle();
$('ask').addEventListener('show.bs.offcanvas', () => document.body.classList.add('asking'));
$('ask').addEventListener('hide.bs.offcanvas', () => document.body.classList.remove('asking'));

// A click on a room shows everything about it.
function roomTile(r, cls, ...kids) {
  const b = el('button', cls, ...kids);
  b.type = 'button';
  b.setAttribute('aria-label', `Room ${r.room}, ${r.type}, ${r.guest || STATE[r.state]}. Show details`);
  b.onclick = () => { $('find').value = r.room; if (last) draw(last); $('find').scrollIntoView({ block: 'center' }); };
  return b;
}

// ---- search ----
const plain = (t) => String(t ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
// Every word must be found somewhere, so "omar shower" and "wheelchair floor 1" both work.
const matches = (words, ...texts) => { const all = plain(texts.join(' ')); return words.every((w) => all.includes(w)); };
const toWords = (t) => plain(t).match(/floor \d|\S+/g) || []; // "floor 3" belongs together

function fillManual(action, room, guest) {
  $('m-action').value = action; $('m-action').onchange();
  $('m-room').value = room || ''; $('m-guest').value = guest || ''; $('m-out').textContent = '';
  $('manual').scrollIntoView({ block: 'center' });
  (room ? $('m-go') : $('m-room')).focus({ preventScroll: true });
}
function drawFound(s) {
  const words = toWords($('find').value);
  $('found').hidden = !words.length;
  if (!words.length) return;
  const issuesOf = (g) => (s.issues || []).filter((i) => i.state !== 'done' && ((g.guest && i.what.includes(g.guest)) || (g.room && i.what.includes(g.room))));
  const hits = (s.guests || []).filter((g) => matches(words, g.guest, g.id, g.room && `room ${g.room} floor ${g.room[0]}`, g.planned && `room ${g.planned}`, g.last_room && `room ${g.last_room}`, g.type, g.status, g.step_free && 'step-free', g.comment, ...(s.messages || []).filter((m) => m.booking_id === g.id).map((m) => m.text)))
    .sort((a, b) => Number(!!b.room) - Number(!!a.room));
  const empties = (s.rooms || []).filter((r) => !r.guest && matches(words, `room ${r.room} floor ${r.floor}`, r.type, STATE[r.state]));
  const act = (label, ...args) => { const b = el('button', 'btn btn-sm btn-outline-success', label); b.type = 'button'; b.onclick = () => fillManual(...args); return b; };
  const guests = hits.slice(0, 12).map((g) => ({ ...g, messages: (s.messages || []).filter((m) => m.booking_id === g.id).map((m) => `${m.time} ${m.text}`), issues: issuesOf(g).map((i) => `${i.what}: ${i.note}`) }));
  const more = hits.length - guests.length;
  panel('found', [words, guests, more, empties, !!s.rooms], () => el('div', 'card-body scroll', !s.rooms ? empty('Start a day first, then you can search it.')
    : !guests.length && !empties.length ? empty('Nothing found. Try part of a name, a room number or a word from a message.') : el('div', '',
      ...guests.map((g) => el('div', 'border-bottom pb-2 mb-2',
        el('div', 'd-flex flex-wrap align-items-center gap-2', el('b', '', g.guest), el('span', 'badge text-bg-light border', g.status), el('span', '', g.room ? `Room ${g.room}` : g.planned ? `Planned: room ${g.planned}` : g.last_room ? `Was in room ${g.last_room}` : 'No room')),
        el('small', 'd-block text-secondary', [g.id, `booked ${g.type}`, g.step_free && 'step-free', g.arrives && `arrives ${g.arrives}`, g.leaves && `leaves ${g.leaves}`].filter(Boolean).join(', ')),
        g.comment && el('small', 'd-block', `Comment: “${g.comment}”`), ...g.messages.map((m) => el('small', 'd-block', `Message ${m}`)), ...g.issues.map((i) => el('small', 'd-block text-danger', i)),
        el('div', 'd-flex flex-wrap gap-2 mt-2', g.room && act(`Repair room ${g.room}`, 'repair', g.room), g.room ? act('Move to another room', 'assign', '', g.id) : /expected|waiting/.test(g.status) && act('Give a room', 'assign', g.planned, g.id)))),
      more > 0 && el('p', 'small text-secondary', `${more} more. Type more to narrow it down.`),
      empties.length > 0 && el('b', 'd-block mb-1', 'Rooms without a guest'),
      ...empties.map((r) => el('div', 'd-flex flex-wrap align-items-center gap-2 mb-1', `Room ${r.room}, ${r.type}, ${STATE[r.state].toLowerCase()}${r.next ? `, next: ${r.next}` : ''}`, r.state === 'dirty' && act('Clean', 'clean', r.room), act('Repair', 'repair', r.room))))));
}
$('history-kind').onchange = () => { if (last) draw(last); };
$('save-log').onclick = () => {
  if (!last?.history?.length) return;
  const link = el('a');
  link.href = URL.createObjectURL(new Blob([last.history.map((x) => `${x.at}\t${x.kind}\t${x.text}`).join('\r\n')], { type: 'text/plain;charset=utf-8' }));
  link.download = `hotel-day-${last.day}.txt`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};
$('find').oninput = () => { if (last) draw(last); };

// Inside a question: every room button shows who is there and can be searched by name.
function drawChoices(rooms) {
  for (const box of document.querySelectorAll('#ask-list .choices.many')) {
    const words = toWords(box.previousElementSibling.value);
    let seen = 0;
    for (const b of box.querySelectorAll('button[data-room]')) {
      const r = rooms.find((x) => x.room === b.dataset.room);
      const who = r?.guest || 'empty';
      const text = b.lastElementChild;
      if (text.textContent !== who) { text.textContent = who; b.setAttribute('aria-label', `Room ${b.dataset.room}, ${who}`); }
      b.style.order = r?.guest ? 0 : 1; // rooms with guests first
      b.hidden = !matches(words, b.dataset.room, `floor ${b.dataset.room[0]}`, who, r?.type, r?.next && `next ${r.next}`);
      if (!b.hidden) seen++;
    }
    box.nextElementSibling.hidden = seen > 0;
  }
}

// ---- issues board ----
const ISSUE = { person: ['soft-red', 'Needs you', 'person-raised-hand'], open: ['soft-amber', 'Waiting', 'hourglass-split'], working: ['soft-blue', 'Under way', 'tools'], done: ['soft-green', 'Done', 'check-circle'], failed: ['soft-grey', 'Missed', 'x-circle'] };
let showIssues = 'all';
function drawIssues(all, running) {
  const list = showIssues === 'all' ? all : all.filter((i) => i.state !== 'done' && i.state !== 'failed');
  panel('issues', [list, running], () => list.length ? el('table', 'table table-sm align-top mb-0', el('thead', '', el('tr', '', ...['Since', 'Issue', 'Handled by', 'Status', 'Time limit'].map((h) => el('th', 'small text-secondary', h)))),
    el('tbody', '', ...list.map((i) => {
      const ended = i.state === 'done' || i.state === 'failed';
      return el('tr', i.state === 'person' ? 'needs' : '', el('td', '', i.at), el('td', 'issue', i.what, i.first && i.state !== 'done' && el('small', 'd-block text-secondary', `Reach first: ${i.first}`)), el('td', '', i.who),
        el('td', '', !ended && i.level < 3 && el('span', `badge me-1 ${i.level === 1 ? 'soft-red' : 'soft-amber'}`, i.level === 1 ? 'Danger' : 'Urgent'), el('span', `badge ${ISSUE[i.state][0]}`, ico(ISSUE[i.state][2]), ISSUE[i.state][1]), el('small', 'd-block text-secondary', i.note)),
        el('td', `text-nowrap${!ended && i.left != null && i.left < 15 ? ' text-danger fw-semibold' : ''}`, ended || i.by == null ? '–' : i.left < 0 ? `was ${i.by}` : `${i.by} (${i.left} min)`));
    }))) : empty(running ? 'No issues right now.' : 'Every issue of the day appears here, with who is handling it.'));
}
$('issue-filter').onclick = (e) => {
  if (!e.target.dataset.show) return;
  showIssues = e.target.dataset.show;
  for (const b of $('issue-filter').children) b.classList.toggle('active', b === e.target);
  if (last) draw(last);
};

// Refunds are for the manager. The guest is already answered and nothing is urgent, so a small message is enough.
let told = null;
function tellManager(msgs, s) {
  const list = msgs.filter((m) => m.answer?.escalate && !m.answer.topics.includes('safety'));
  if (told === null || !s.rooms) { told = new Set(list.map((m) => m.id)); return; }
  for (const m of list) {
    if (told.has(m.id)) continue;
    told.add(m.id);
    const close = el('button', 'btn-close');
    close.type = 'button'; close.dataset.bsDismiss = 'toast'; close.setAttribute('aria-label', 'Close');
    const t = el('div', 'toast', el('div', 'toast-header', el('strong', 'me-auto', ico('cash-coin'), 'Manager: guest wants money back'), close),
      el('div', 'toast-body', `${m.guest}${m.room ? `, room ${m.room}` : ''}: ${m.text}`));
    $('toasts').append(t);
    t.addEventListener('hidden.bs.toast', () => t.remove());
    new bootstrap.Toast(t, { delay: 10000 }).show();
  }
}

// ---- log, buttons and connection ----
function addLine(l) {
  const box = $('log');
  if (!box) return;
  box.prepend(el('div', l.text.startsWith('!') ? 'text-danger' : '', `${l.time}  ${l.text}`));
  while (box.childElementCount > 250) box.lastChild.remove();
}
async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error);
}
$('key-form').onsubmit = async (e) => {
  e.preventDefault(); showError('');
  try { await post('/api/start', { mode, key: $('key').value, ...window.testTools?.startWith() }); $('key').value = ''; } catch (x) { showError(x.message); }
};
$('stop').onclick = () => { if (mode !== 'live' || confirm('Stop the automation? Guests will not be looked after until you start it again.')) post('/api/stop', {}); };
$('m-action').onchange = () => { $('m-guest-row').hidden = $('m-action').value !== 'assign'; };
$('manual').onsubmit = async (e) => {
  e.preventDefault();
  const action = $('m-action').value;
  $('m-out').textContent = 'Sending…';
  try { await post('/api/manual', { action, room: $('m-room').value.trim(), booking_id: action === 'assign' ? $('m-guest').value.trim() : undefined }); $('m-out').textContent = 'Done.'; } catch (x) { $('m-out').textContent = x.message; }
};

const stream = new EventSource('/api/stream');
stream.addEventListener('state', (e) => {
  const s = JSON.parse(e.data);
  if (last && last.boot !== s.boot) return location.reload(); // the server restarted with newer code
  last = s;
  draw(s);
});
stream.addEventListener('line', (e) => addLine(JSON.parse(e.data)));
stream.addEventListener('lines', (e) => { $('log')?.replaceChildren(); JSON.parse(e.data).forEach(addLine); });
stream.onerror = () => { $('phase').textContent = 'Lost contact with the program. Is it still running?'; };

// The navigation shows which part of the page you are looking at.
const links = [...document.querySelectorAll('.jump a')];
const watch = new IntersectionObserver((list) => {
  for (const x of list) if (x.isIntersecting) for (const a of links) a.toggleAttribute('aria-current', a.hash === `#${x.target.id}`);
}, { rootMargin: '-15% 0px -75%' });
for (const a of links) watch.observe(document.querySelector(a.hash));
