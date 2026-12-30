// Who to reach, by day and by night. Change the names or add phone numbers here.
const PEOPLE = {
  emergency: { day: 'Emergency services (112)', night: 'Emergency services (112)', from: 0, to: 1440 },
  manager: { day: 'Duty manager', night: 'Manager on call', from: 420, to: 1320 },
  reception: { day: 'Reception', night: 'Night porter', from: 420, to: 1320 },
  repair: { day: 'Repair person', night: 'Repair person on call', from: 420, to: 1320 },
  cleaning: { day: 'Cleaners', night: 'Night porter', from: 420, to: 1320 },
};
export function whoNow(role, minute) {
  const p = PEOPLE[role], t = ((minute % 1440) + 1440) % 1440;
  return t >= p.from && t < p.to ? p.day : p.night;
}
