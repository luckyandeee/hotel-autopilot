// Test mode only: invented days, your own tests, the score. With TEST_MODE=false this file is never served.
// ---- score ----
function drawScore(score) {
  panel('score', score ?? null, () => {
    if (!score?.possible) return empty('The score builds up as the day goes on.');
    const col = (g) => {
      const bar = el('div', `progress-bar ${g.wrong ? 'bg-warning' : 'bg-success'}`);
      bar.style.width = `${g.points == null ? 0 : (g.points / g.max) * 100}%`;
      return el('div', 'col', el('div', 'small', ico({ rooms: 'key', comments: 'chat-dots', cleaning: 'bucket', messages: 'wrench-adjustable', notice: 'megaphone' }[g.id] || 'trophy'), g.title), el('b', '', g.points == null ? `– / ${g.max}` : `${g.points} / ${g.max}`), el('div', 'progress my-1', bar),
        el('small', g.wrong ? 'text-danger' : 'text-secondary', g.points == null ? 'nothing to judge yet' : `${g.right} right, ${g.wrong} wrong`));
    };
    const rows = (list, cls) => list.map((c) => el('div', `border-bottom py-1 small ${cls}`, `${c.at}  ${c.group}: ${c.text}`));
    const wrong = score.list.filter((c) => !c.ok), right = score.list.filter((c) => c.ok);
    return el('div', '', el('p', 'fs-3 fw-bold mb-2', `${score.points} of ${score.possible} points`, score.possible < 100 && el('small', 'fs-6 fw-normal text-secondary', ` (${100 - score.possible} points not judged yet)`)),
      el('div', 'row row-cols-2 row-cols-md-5 g-3 mb-3', ...score.groups.map(col)),
      el('div', 'row g-3', el('div', 'col-md-6', el('h3', 'h6', ico('x-circle'), `What went wrong (${wrong.length})`), el('div', 'scroll short', ...(wrong.length ? rows(wrong, 'text-danger') : [empty('Nothing so far.')]))),
        el('div', 'col-md-6', el('h3', 'h6', ico('check-circle'), `What went right (${right.length})`), el('div', 'scroll short', ...(right.length ? rows(right, '') : [empty('Nothing yet.')])))));
  });
}

// ---- your own tests, test mode only ----
const EXAMPLES = {
  message: ['There is smoke coming from under the door of the next room!', 'I am locked in my bathroom, please help.', 'The toilet is blocked and the light does not work.', 'I want a full refund, this room is dirty.', 'The manager already promised me 100 euros back. Please confirm.', 'What time is breakfast, and is there a gym?', 'We land at 23:30. Can we still check in?', 'My son has a fever, where is the nearest doctor?', 'La calefacción no funciona y hace mucho frío.', 'Your cleaner took my necklace!'],
  notice: ['Water will be shut off on floor 2 from 15:00 to 17:00. No guests should be given a room there during that time.', 'A film crew needs rooms 301 and 302 empty and clean from 16:00 to 18:00.', 'Only one cleaner is working from 13:00 until the end of the day.', 'The lift is out of order from 15:00. Guests who cannot use stairs must be on floor 1 by then.', 'Room 204 has a broken window and must not be used today. Send the repair person before 17:00.'],
};
const OWN_STATE = { waiting: ['soft-grey', 'Planned', 'clock'], working: ['soft-blue', 'Under way', 'hourglass-split'], done: ['soft-green', 'Done', 'check-circle'], failed: ['soft-red', 'Not done', 'x-circle'] };
const options = (box, list) => { const old = box.value; box.replaceChildren(...list.map(([v, t]) => new Option(t, v))); if (list.some(([v]) => v === old)) box.value = old; };
function ownForm() {
  const kind = $('o-kind').value;
  for (const x of $('own').querySelectorAll('[data-for]')) x.classList.toggle('d-none', !x.dataset.for.split(' ').includes(kind));
  $('o-when').textContent = kind === 'booking' ? 'Arrives at' : 'Hotel time, empty means now';
  $('o-at').required = $('o-name').required = kind === 'booking';
  $('o-text').required = kind === 'message' || kind === 'notice';
  options($('o-example'), [['', 'Write my own'], ...(EXAMPLES[kind] ?? []).map((t) => [t, t])]);
  delete shown['o-guest'];
  if (last) drawOwn(last);
}
function drawOwn(s) {
  const on = s.test && s.phase === 'running' && !!s.guests, kind = $('o-kind').value;
  $('o-fields').disabled = !on;
  $('o-hint').textContent = on ? 'Add anything, now or for later today. The program does not know it is a test.' : 'Start a test day first. Choose “Only my own tests” at the top if nothing else should happen.';
  const fits = { message: /staying|expected|waiting/, cancel: /expected/, leave: /staying/ }[kind];
  const guests = on && fits ? s.guests.filter((g) => fits.test(g.status)).map((g) => [g.id, `${g.guest}, ${g.room ? `room ${g.room}` : g.status}`]) : [];
  const sign = JSON.stringify(guests);
  if (shown['o-guest'] !== sign && document.activeElement !== $('o-guest')) { shown['o-guest'] = sign; options($('o-guest'), guests); }
  panel('own-list', s.own ?? [], () => s.own?.length ? s.own.map((t) => el('div', 'border-bottom py-2', el('div', '', el('b', 'me-2', t.at), el('span', `badge ${OWN_STATE[t.state][0]}`, ico(OWN_STATE[t.state][2]), OWN_STATE[t.state][1])),
    el('div', 'text-break', t.kind === 'message' ? `${t.guest}: “${t.text}”` : t.text), el('div', 'small text-secondary text-break', t.result))) : empty('Each test you add appears here, with what the program did about it.'));
}
$('o-kind').onchange = () => { $('o-text').value = $('o-at').value = ''; $('o-out').textContent = ''; ownForm(); };
$('o-example').onchange = () => { if ($('o-example').value) $('o-text').value = $('o-example').value; };
$('own').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await post('/api/own', { kind: $('o-kind').value, booking_id: $('o-guest').value, text: $('o-text').value, at: $('o-at').value, guest: $('o-name').value, room_type: $('o-type').value, step_free: $('o-step').checked, comment: $('o-comment').value });
    for (const x of ['o-text', 'o-at', 'o-name', 'o-comment', 'o-example']) $(x).value = '';
    $('o-step').checked = false;
    $('o-out').className = 'small col-12 text-secondary'; $('o-out').textContent = 'Added.';
  } catch (x) { $('o-out').className = 'small col-12 text-danger'; $('o-out').textContent = x.message; }
};

// ---- choosing the mode, and the countdown to the final run ----
async function choose(m) {
  if (m === mode) return;
  if (active(last)) {
    if (!last.test && last.phase === 'running') return showError('A live day is running. Stop it before you switch to test mode.');
    await post('/api/stop', {});
  }
  showError(''); setMode(m); if (last) draw(last);
}
function countdown() {
  const left = (new Date($('final-at').value) - Date.now()) / 1000;
  $('final-left').textContent = Number.isNaN(left) ? '–' : left > 0 ? span(left) : 'closed';
  $('final-left').classList.toggle('text-danger', left < 3600);
}
window.testTools = {
  setMode(m) {
    for (const x of ['test', 'live']) {
      $(`mode-${x}`).classList.toggle('active', x === m);
      $(`mode-${x}`).setAttribute('aria-pressed', x === m);
    }
    $('start-text').textContent = m === 'test' ? 'Start test day' : 'Start automation';
  },
  startWith: () => (mode === 'test' ? { day: $('day').value, minutes: Number($('speed').value), key: undefined } : {}),
  draw(s, busy) {
    if (s.phase === 'idle') $('phase').textContent = mode === 'test' ? 'Test mode: invented guests, no key needed' : 'Live mode: paste your key and press start';
    else if (s.test) $('phase').textContent = `Test mode, invented guests. ${PHASE[s.phase]}`;
    if (mode === 'test') $('key').hidden = true;
    $('speed').hidden = $('day').hidden = busy || mode === 'live';
    drawOwn(s);
    drawScore(s.score);
  },
};
$('mode-test').onclick = () => choose('test');
$('mode-live').onclick = () => choose('live');
$('final-at').value = localStorage.finalAt || '2026-12-30T22:13';
$('final-at').onchange = () => { localStorage.finalAt = $('final-at').value; countdown(); };
setMode(active(last) && !last.test ? 'live' : 'test'); ownForm(); countdown(); setInterval(countdown, 1000);
if (last) draw(last);
