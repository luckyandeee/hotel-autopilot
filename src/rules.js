// Plain-code reading of guest text. Used when the AI is unavailable, and as a safety net on top of it.
const DANGER = /\b(smoke|smoking (socket|outlet|plug)|fire|flames?|burning|gas (smell|leak)|smell(s|ing)? (of )?gas|spark(s|ing)?|electric shock|exposed wires?|live wires?|broken glass|shattered|bleeding|unconscious|can'?t breathe|chest pain|collapsed|ambulance|carbon monoxide|on fire|locked in(side)?|trapped|can'?t get out|cannot get out)\b/i;
const MONEY = /\b(refund|money back|compensat\w*|discount|reimburse\w*|partial credit|money off)\b/i;
const BROKEN = /\b(broken|not working|doesn'?t work|does not work|won'?t (work|turn|open|close|flush|start|lock)|stopped working|leak\w*|clogged|blocked|jammed|stuck|no hot water|faulty|out of order|flicker\w*|dripping|overflow\w*)\b/i;

export function readMessage(text) {
  const t = text || '';
  const topics = [];
  const danger = DANGER.test(t), money = MONEY.test(t), broken = BROKEN.test(t);
  if (broken || /\b(dirty|no towels|missing)\b/i.test(t)) topics.push('room_problem');
  if (/\b(noise|noisy|loud|party|shouting|music|barking)\b/i.test(t)) topics.push('noise');
  if (/\b(late|delayed|after midnight|running behind)\b/i.test(t) && /\b(arriv\w*|check.?in|flight|train|get there|be there)\b/i.test(t)) topics.push('late_arrival');
  if (/\bearl(y|ier)\b/i.test(t) && /\b(check.?in|room|arriv\w*)\b/i.test(t)) topics.push('early_checkin');
  if (money) topics.push('refund');
  if (/\b(lost|left (my|behind|our)|forgot(ten)?|can'?t find)\b/i.test(t)) topics.push('lost_property');
  if (danger) topics.push('safety');
  if (!topics.length) topics.push('question');
  return {
    topics, wants_money_back: money, someone_could_get_hurt: danger, something_broken: broken,
    broken_room: null, room_needs: null, new_arrival_time: null, reply: null,
  };
}

export const soundsDangerous = (t) => DANGER.test(t || '');

export function readComment(text) {
  const t = text || '';
  const c = { must: true };
  if (/\b(wheelchair|crutches|walker|can'?t (do|manage|climb|use) (the )?stairs|no stairs|step.?free|bad knees?)\b/i.test(t)) c.step_free = true;
  if (/\bnot\b.{0,20}\b(ground|first) floor/i.test(t)) c.min_floor = 2;
  else if (/\bground floor/i.test(t)) c.max_floor = 1;
  if (/\btop floor/i.test(t)) c.min_floor = 4;
  else if (/\b(high|higher|upper) floor|\bview\b/i.test(t)) c.min_floor = 3;
  if (/\b(low|lower) floor|afraid of heights|fear of heights|vertigo/i.test(t)) c.max_floor = 2;
  return c;
}

const PROMISE = /\b(we|i|you)('ll| will|'ve| have| can| are going to| would be happy to)\b[^.!?]{0,40}\b(refund\w*|reimburs\w*|compensat\w*|discount\w*|money back|money off)\b|\b(refund|discount|compensation)\b[^.!?]{0,30}\b(approved|processed|issued|guaranteed|on its way)\b/i;

// The final word on what we send: escalate and money wording never depend on the AI alone.
export function finishReply(read, text, guest) {
  const danger = read.someone_could_get_hurt === true || soundsDangerousNow(read, text);
  const money = read.wants_money_back === true;
  const allowed = ['room_problem', 'noise', 'late_arrival', 'early_checkin', 'refund', 'lost_property', 'safety', 'question'];
  const topics = new Set((read.topics || []).filter((x) => allowed.includes(x)));
  danger ? topics.add('safety') : topics.delete('safety');
  money ? topics.add('refund') : topics.delete('refund');
  if (read.something_broken) topics.add('room_problem');
  if (!topics.size) topics.add('question');
  let reply = (read.reply || '').trim();
  if (!reply || PROMISE.test(reply)) reply = template(topics, read.something_broken);
  // The full name, never a guessed Mr or Ms.
  const last = guest?.trim().split(/\s+/).at(-1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (last) reply = reply.replace(new RegExp(`(?<![\\p{L}])(?:mrs?|ms|miss|mx)\\.?\\s+(?:\\p{L}+\\s+)?${last}(?![\\p{L}])`, 'giu'), () => guest.trim());
  return { text: reply, topics: [...topics], escalate: danger || money };
}

// Keywords decide only when the AI gave no answer; the AI understands "no smoke, all fine".
const soundsDangerousNow = (read, text) => read.someone_could_get_hurt == null && soundsDangerous(text);

export function template(topics, broken) {
  const s = ['Thank you for your message.'];
  if (topics.has('safety')) s.push('Please stay clear of any danger, and call emergency services if anyone is in immediate danger. A manager is being alerted right now.');
  if (broken) s.push('Our repair person is being sent to your room.');
  else if (topics.has('room_problem')) s.push('We are sorry about the problem with your room, and our team is looking into it.');
  if (topics.has('noise')) s.push('We are sorry about the noise, and reception will look into it.');
  if (topics.has('late_arrival')) s.push('Arriving late is no problem; we will keep your room for you.');
  if (topics.has('early_checkin')) s.push('We will do our best to have your room ready early, but cannot guarantee it.');
  if (topics.has('lost_property')) s.push('We will look for your item and let you know what we find.');
  if (topics.has('refund')) s.push('A manager will review your request and get back to you.');
  if (s.length === 1) s.push('Reception will get back to you with the details.');
  return s.join(' ');
}
