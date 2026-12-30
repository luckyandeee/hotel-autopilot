// The guest phone (/guests) and the staff phone (/staff). Read only: this window never sends anything.
const STAFF = location.pathname === '/staff';
const NAME = STAFF ? 'Staff phone' : 'Guest phone', FIELD = STAFF ? 'staffTexts' : 'texts', SEEN = STAFF ? 'staffSeen' : 'textsSeen';
const $ = (id) => document.getElementById(id);
document.title = NAME;
document.body.classList.toggle('staff', STAFF);
function el(tag, cls, ...kids) { const e = document.createElement(tag); if (cls) e.className = cls; e.append(...kids.filter((k) => k)); return e; }
const ICON = { cleaner: 'bucket', repair: 'wrench-adjustable', manager: 'person-check', reception: 'bell' };
function face(t) {
  const icon = STAFF && ICON[t.id.split('-')[0]];
  if (!icon) return el('span', 'face', t.guest.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase());
  const NS = 'http://www.w3.org/2000/svg', s = document.createElementNS(NS, 'svg'), u = document.createElementNS(NS, 'use');
  s.setAttribute('aria-hidden', 'true'); u.setAttribute('href', `/vendor/icons.svg#${icon}`); s.append(u);
  return el('span', 'face', s);
}
let texts = [], open = null, last = null, day = null, boot = null, sign = '', hide;
const wide = matchMedia('(min-width:700px)'); // list and chat side by side
const read = new Map(); // person -> number of the last text seen

function draw() {
  const now = JSON.stringify([open, texts.length, day, wide.matches]);
  if (sign === now) return;
  sign = now;
  const by = new Map();
  for (const t of texts) by.set(t.id, [...(by.get(t.id) ?? []), t]);
  const list = by.get(open) ?? [], one = open != null && !wide.matches;
  $('list').hidden = one; $('back').hidden = !one; $('chat').hidden = !one && !wide.matches;
  if (open != null) read.set(open, list.at(-1)?.n ?? 0);
  $('title').textContent = one ? list.at(-1)?.guest ?? '' : NAME;
  $('sub').textContent = one ? (STAFF ? 'Hotel staff' : `Booking ${open}`) : texts.length ? `${by.size} ${STAFF ? 'contacts' : by.size === 1 ? 'guest' : 'guests'} with texts` : `Texts to ${STAFF ? 'staff' : 'guests'} appear here`;
  $('chat').replaceChildren(...(open == null ? [el('p', 'text-secondary text-center p-4', texts.length ? 'Choose a name to read the texts.' : 'The texts open here.')] : [wide.matches && el('h2', '', list.at(-1)?.guest ?? ''),
    ...list.map((t) => el('div', `bubble${t.from === 'guest' ? ' mine' : ''}${t.urgent ? ' urgent' : ''}`, t.text, el('small', '', `${t.at}${t.from === 'guest' ? '' : t.sent ? ', sent through the hotel' : ', shown here only'}`)))].filter(Boolean)));
  $('chat').scrollTop = $('chat').scrollHeight;
  const groups = [...by.values()].sort((a, b) => b.at(-1).n - a.at(-1).n);
  $('list').replaceChildren(...(groups.length ? groups.map((list) => {
    const t = list.at(-1), fresh = list.filter((x) => x.from === 'hotel' && x.n > (read.get(t.id) ?? 0)).length;
    const count = fresh ? el('span', 'fresh', String(fresh)) : null;
    count?.setAttribute('aria-label', `${fresh} new`);
    const b = el('button', 'who', face(t), el('div', '', el('div', 'd-flex justify-content-between gap-2', el('b', '', t.guest), el('small', '', t.at)),
      el('div', 'd-flex justify-content-between align-items-center gap-2', el('p', '', t.text), count)));
    b.type = 'button'; if (t.id === open) b.setAttribute('aria-current', 'true'); b.onclick = () => show(t.id);
    return b;
  }) : [el('p', 'text-secondary p-4 text-center', STAFF ? 'No texts yet. Cleaning jobs, repairs, dangers and requests for the manager or reception arrive here.' : 'No texts yet. Replies, room numbers and room changes arrive here as the day goes on.')]));
}
function show(id) { open = id; $('banner').hidden = true; draw(); }
$('back').onclick = () => show(null);
wide.addEventListener('change', draw);

function notify(t) {
  $('banner').className = t.urgent ? 'urgent' : '';
  $('banner').replaceChildren(el('b', 'd-block', `${t.urgent ? 'Urgent: ' : ''}text to ${t.guest}`.replace(/^t/, 'T')), el('span', '', t.text));
  $('banner').onclick = () => show(t.id);
  $('banner').hidden = false;
  clearTimeout(hide); hide = setTimeout(() => { $('banner').hidden = true; }, t.urgent ? 15000 : 7000);
}

const stream = new EventSource('/api/stream');
stream.addEventListener('state', (e) => {
  const s = JSON.parse(e.data);
  if (boot && boot !== s.boot) return location.reload();
  boot = s.boot;
  $('clock').textContent = s.time;
  if (day !== s.day) { day = s.day; open = null; last = null; read.clear(); }
  texts = s[FIELD] ?? [];
  const fresh = last == null ? [] : texts.filter((t) => t.n > last && t.from === 'hotel');
  last = texts.at(-1)?.n ?? 0;
  localStorage[SEEN] = `${day}:${last}`; // clears the counter on the dashboard
  draw();
  const tell = fresh.findLast((t) => t.urgent) ?? fresh.at(-1);
  if (tell && tell.id !== open) notify(tell);
});
stream.onerror = () => { $('sub').textContent = 'Lost contact with the program.'; };
