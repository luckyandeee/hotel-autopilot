import { whoNow } from './contacts.js';

// Level 1: life in danger. 2: urgent. 3: today. 4: no hurry.
// The AI only picks a kind; what a kind means is decided here.
export const KINDS = {
  fire: { level: 1, title: 'Fire', reach: ['emergency', 'manager'], todo: 'Get everyone out of the room and the rooms next to it. Nobody goes in, also not the repair person.' },
  gas: { level: 1, title: 'Gas or carbon monoxide', reach: ['emergency', 'manager'], todo: 'Everyone out, no switches, no flames.' },
  medical: { level: 1, title: 'Medical emergency', reach: ['emergency', 'manager'], todo: 'Send someone to stay with the guest until help arrives.' },
  threat: { level: 1, title: 'Threat or violence', reach: ['emergency', 'manager'], todo: 'Keep the guest in a safe place. Do not go alone.' },
  trapped: { level: 1, title: 'Someone is locked in', reach: ['manager', 'repair', 'emergency'], todo: 'Stay in contact with the guest and open the door.' },
  electric: { level: 1, title: 'Electrical danger', reach: ['manager', 'repair'], todo: 'Guest stays away from it. Switch off the power to the room.' },
  danger: { level: 1, title: 'Possible danger', reach: ['manager'], todo: 'Check it in person.' },
  water_leak: { level: 2, title: 'Water leak', reach: ['repair', 'manager'], todo: 'Stop the water, protect sockets, check the rooms below and next to it.' },
  locked_out: { level: 2, title: 'Guest cannot get into the room', reach: ['reception', 'repair'], todo: 'Bring a spare key. If the lock is broken, the repair person opens it.' },
  theft: { level: 2, title: 'Something stolen', reach: ['manager'], todo: 'Write down what is missing and when. Do not accuse anyone. Offer help with a police report.' },
  broken: { level: 3, title: 'Something is broken', reach: ['repair'], todo: 'The repair person goes there.' },
  dirty: { level: 3, title: 'Room not clean', reach: ['cleaning', 'reception'], todo: 'Agree a time with the guest; cleaners do not enter while the guest is staying.' },
  noise: { level: 3, title: 'Noise', reach: ['reception'], todo: 'Talk to the noisy room.' },
  staff_claim: { level: 3, title: 'Complaint about staff', reach: ['manager'], todo: 'Hear both sides and check the log before saying who is right.' },
  dislikes_room: { level: 3, title: 'Guest does not like the room', reach: ['reception'], todo: 'Decide whether another room is worth a move.' },
  bad_review: { level: 3, title: 'Bad review', reach: ['manager'], todo: 'Compare it with the log, then answer calmly.' },
  good_review: { level: 4, title: 'Good review', reach: ['reception'], todo: 'Pass the thanks on to the team.' },
  other: { level: 4, title: 'Message', reach: ['reception'], todo: '' },
};

const PATTERNS = [
  ['fire', /\b(on fire|in flames|flames?|fire (in|at|on)|there('s| is) (a )?fire|is burning)\b/i],
  ['gas', /\b(gas (smell|leak)|smell(s|ing)? (of |like )?gas|carbon monoxide)\b/i],
  ['medical', /\b(unconscious|can'?t breathe|cannot breathe|chest pain|collapsed|bleeding|heart attack|seizure|ambulance|overdose)\b/i],
  ['threat', /\b(threaten\w*|attack(ed|ing)|has a (knife|gun)|hit me|violent)\b/i],
  ['trapped', /\b(locked in(side)?|trapped|stuck (in(side)?|behind)|can'?t get out|cannot get out)\b/i],
  ['electric', /\b(spark\w*|electric shock|(exposed|bare|live) wires?|burning smell|smoke)\b/i],
  ['water_leak', /\b((roof|ceiling|pipe|water)\b.{0,30}\b(leak\w*|drip\w*|pouring|flood\w*|coming (in|through))|leak\w*|flood\w*)\b/i],
  ['locked_out', /\b(locked( me| us)? out|(key|card|lock)\b.{0,25}\b(not|n't|broken|stopped|lost)|can'?t (get in|open)|room is locked|door (is|won'?t).{0,10}(locked|open))\b/i],
  ['theft', /\b(stole\w*|theft|robbed|went missing from my room)\b/i],
  ['staff_claim', /\b(staff|receptionist|cleaner|housekeep\w*|employee|manager|your people)\b.{0,60}\b(rude|lied|lying|bluff\w*|ignored|shouted|insult\w*|refused|never came|steal\w*)\b/i],
  ['dislikes_room', /\b((don'?t|do not|didn'?t|did not) like (the|this|my|our) room|(another|different|change (my|our|the)|better) room|hate (the|this) room)\b/i],
  ['dirty', /\b(dirty|filthy|not (been )?clean(ed)?|stains?|hair in)\b/i],
  ['noise', /\b(noise|noisy|loud|shouting)\b/i],
  ['bad_review', /\b(worst|terrible|awful|horrible|disgusting|never (again|coming back)|bad review|one star|1 star|tripadvisor)\b/i],
  ['broken', /\b(broken|not working|doesn'?t work|stopped working|won'?t (work|turn on)|no hot water|jammed)\b/i],
  ['good_review', /\b(loved|wonderful|amazing|excellent|fantastic|great (stay|staff|hotel|service)|five stars?|5 stars?|best hotel|thank you (so much|for everything))\b/i],
];
const NOT_REALLY = /\b(no|not any|without|isn'?t any) (smoke|fire|flames?|gas|leak)\b/i;

export function quickTriage(text) {
  const t = String(text || '').replace(NOT_REALLY, '');
  return make(PATTERNS.filter(([, re]) => re.test(t)).map(([k]) => k), {});
}

export function make(kinds, extra) {
  const known = [...new Set(kinds)].filter((k) => KINDS[k]);
  if (known.length > 1 && known.includes('other')) known.splice(known.indexOf('other'), 1);
  known.sort((a, b) => KINDS[a].level - KINDS[b].level);
  const kind = known[0] || 'other';
  return { kind, kinds: known.length ? known : ['other'], level: KINDS[kind].level, wants_other_room: extra.wants_other_room === true || known.includes('dislikes_room'), unproven: extra.unproven_claim === true || known.includes('staff_claim') || known.includes('theft') };
}

// The AI may add or lower things, but a pattern that sees danger is only dropped when the AI looked at the same words.
export function fromAi(answer, text, safety) {
  const t = make([answer.kind, ...(Array.isArray(answer.also) ? answer.also : [])], answer);
  if (t.kind === 'other' && !answer.kind) return quickTriage(text);
  return safety && t.level > 2 ? make(['danger', ...t.kinds], answer) : t;
}

export const reach = (kind, minute) => KINDS[kind].reach.map((r) => whoNow(r, minute));
