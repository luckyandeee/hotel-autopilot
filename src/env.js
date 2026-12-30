// Settings from .env, read before anything else. Real environment variables win.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(file)) process.loadEnvFile(file);

// TEST_MODE=false is production: only the real hotel, no invented days, no score.
export const TEST_MODE = !/^\s*(false|0|no|off)\s*$/i.test(process.env.TEST_MODE ?? 'true');
