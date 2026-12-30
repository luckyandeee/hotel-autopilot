// Call the API by hand:  npm run call -- GET /rooms     npm run call -- POST /clean '{"room":"304"}'
import './env.js';
import { HotelApi } from './api.js';
const [method = 'GET', path = '/status', body] = process.argv.slice(2);
const res = await new HotelApi(process.env.HOTEL_KEY).call(method.toUpperCase(), path, body && JSON.parse(body));
console.log(res.status, JSON.stringify(res.data, null, 1));
