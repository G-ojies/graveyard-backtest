import { mode } from '../lib/cg.js';
import { send } from '../lib/http.js';

export default function handler(req, res) {
  send(res, 200, { coingecko: mode(), note: mode() === 'pro' ? 'pro-api.coingecko.com' : 'keyless public API (rate limited)' });
}
