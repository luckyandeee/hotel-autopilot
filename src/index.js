// Terminal version, without the dashboard. Reads the key from .env.
import './env.js';
import { Runner } from './runner.js';
if (!process.env.HOTEL_KEY) { console.error('Put HOTEL_KEY in .env first, or use "npm start" for the dashboard.'); process.exit(1); }
await new Runner({ onLine: (l) => console.log(`[${l.time}] ${l.text}`) }).start(process.env.HOTEL_KEY);
