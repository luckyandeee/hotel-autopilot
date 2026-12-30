import { RANK } from './util.js';

// Costs, from "never" down to "slightly nicer".
const FORBIDDEN = 1e7;
const NO_ROOM = 50000;
const TOO_LATE = 20000;
const BREAKS_COMMENT = 3000;
const BREAKS_WISH = 200;

export const CLEAN_MIN = 30;
export const TURNOVER = CLEAN_MIN + 6;

// Does this room respect what the guest wrote?  Returns a penalty.
export function commentPenalty(c, room, roomOf = () => null) {
  if (!c) return 0;
  const cost = c.must === false ? BREAKS_WISH : BREAKS_COMMENT;
  let p = 0;
  if (c.min_type && RANK[room.type] < RANK[c.min_type]) p += cost;
  if (c.min_floor && room.floor < c.min_floor) p += cost;
  if (c.max_floor && room.floor > c.max_floor) p += cost;
  if (c.avoid_floors?.includes(room.floor)) p += cost;
  if (c.avoid_rooms?.includes(room.room)) p += cost;
  if (c.wanted_rooms?.length && !c.wanted_rooms.includes(room.room)) p += cost;
  if (c.near?.booking_id) {
    const other = roomOf(c.near.booking_id);
    if (other && !isNear(c.near.how, room, other)) p += cost;
  }
  return p;
}

export function isNear(how, a, b) {
  if (how === 'away') return a.floor !== b.floor;
  if (a.floor !== b.floor) return false;
  return how === 'next_door' ? Math.abs(Number(a.room) - Number(b.room)) === 1 : true;
}

export function pairCost(d, room, ctx) {
  if (d.min_type && RANK[room.type] < RANK[d.min_type]) return FORBIDDEN;
  if (d.step_free && room.floor !== 1) return FORBIDDEN;
  if (d.only_rooms && !d.only_rooms.includes(room.room)) return FORBIDDEN;
  if (d.not_rooms?.includes(room.room)) return FORBIDDEN;
  if (ctx.blocked?.(room.room, d.need)) return FORBIDDEN;
  const ready = ctx.readyAt(room);
  if (!Number.isFinite(ready)) return FORBIDDEN;

  let cost = commentPenalty(d.comment, room, ctx.roomOf);
  const late = ready - d.need;
  if (late > d.patience) cost += TOO_LATE + late * 10;
  else if (late > 0) cost += late * 20;
  if (d.min_type) cost += (RANK[room.type] - RANK[d.min_type]) * 10;
  if (room.floor === 1 && !d.step_free) cost += 6; // keep step-free rooms for those who need them
  if (room.occupied_by) cost += 25;                // guests often check out hours late, so avoid depending on it
  else if (!room.clean) cost += 2;
  if (ctx.previous?.get(d.id) === room.room) cost -= 1; // do not flip between equal plans
  return cost;
}

// Hungarian algorithm, rows <= columns. Returns the column chosen for every row.
export function hungarian(a) {
  const n = a.length;
  if (!n) return [];
  const m = a[0].length;
  const u = Array(n + 1).fill(0), v = Array(m + 1).fill(0), p = Array(m + 1).fill(0), way = Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const min = Array(m + 1).fill(Infinity), used = Array(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity, j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = a[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < min[j]) { min[j] = cur; way[j] = j0; }
        if (min[j] < delta) { delta = min[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else min[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const out = Array(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j]) out[p[j] - 1] = j - 1;
  return out;
}

function solve(demands, rooms, ctx, forced = new Map()) {
  const matrix = demands.map((d) => [
    ...rooms.map((r) => (forced.has(d.id) && forced.get(d.id) !== r.room ? FORBIDDEN : pairCost(d, r, ctx))),
    ...demands.map(() => d.noRoomCost ?? NO_ROOM),
  ]);
  const pick = hungarian(matrix);
  let total = 0;
  const plan = new Map();
  pick.forEach((c, i) => {
    total += matrix[i][c];
    if (c < rooms.length) plan.set(demands[i].id, rooms[c].room);
  });
  return { plan, total };
}

// Plans the whole day at once, so an early guest never takes the only room
// that a later guest could have used.
export function makePlan(demands, rooms, ctx) {
  const byId = new Map(demands.map((d) => [d.id, d]));
  const roomBy = new Map(rooms.map((r) => [r.room, r]));
  const forced = new Map();
  // Two guests who both still have to arrive and want to be close: try the pairs of rooms.
  for (const d of demands) {
    const near = d.comment?.near;
    if (!near?.booking_id || !byId.has(near.booking_id) || ctx.roomOf(near.booking_id)) continue;
    if (forced.has(d.id) && forced.has(near.booking_id)) continue;
    let best = solve(demands, rooms, ctx, forced);
    const a = best.plan.get(d.id), b = best.plan.get(near.booking_id);
    if (!(a && b && isNear(near.how, roomBy.get(a), roomBy.get(b)))) best.total += BREAKS_COMMENT;
    let choice = null;
    for (const ra of rooms) for (const rb of rooms) {
      if (ra === rb || !isNear(near.how, ra, rb)) continue;
      if (forced.has(d.id) && forced.get(d.id) !== ra.room) continue;
      if (forced.has(near.booking_id) && forced.get(near.booking_id) !== rb.room) continue;
      if (pairCost(d, ra, ctx) >= TOO_LATE || pairCost(byId.get(near.booking_id), rb, ctx) >= TOO_LATE) continue;
      const trial = solve(demands, rooms, ctx, new Map([...forced, [d.id, ra.room], [near.booking_id, rb.room]]));
      if (trial.total < best.total) { best = trial; choice = [ra.room, rb.room]; }
    }
    if (choice) { forced.set(d.id, choice[0]); forced.set(near.booking_id, choice[1]); }
  }
  return solve(demands, rooms, ctx, forced).plan;
}
