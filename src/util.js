// Hotel times are handled as minutes since midnight.
export function toMin(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  // The hotel system mixes formats: "16:35", "3:45pm", "3 pm", "15.45".
  const text = String(v);
  const m = /(\d{1,2})[:.h](\d{2})(?::\d{2})?\s*(?:([ap])\.?m)?/i.exec(text) || /(\d{1,2})()\s*([ap])\.?m/i.exec(text);
  if (!m) return null;
  let h = Number(m[1]);
  if (m[3]) h = (h % 12) + (m[3].toLowerCase() === 'p' ? 12 : 0);
  return h * 60 + Number(m[2] || 0);
}

export const fmt = (m) =>
  m == null || !Number.isFinite(m)
    ? '--:--'
    : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.floor(m % 60)).padStart(2, '0')}`;

export const RANK = { single: 1, double: 2, family: 3 };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
