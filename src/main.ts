import { open } from './db.ts';
import { createApp } from './server.ts';

const token = process.env['FLEET_TOKEN'] ?? '';
const port = Number(process.env['PORT'] ?? 8200);
if (token.length < 12) {
  console.error('Set FLEET_TOKEN to at least 12 characters. Dispatchers sign in to the map with it.');
  process.exit(1);
}
const db = open(process.env['DATABASE'] ?? 'fleet.db');
const app = createApp(db, token);
app.server.on('error', e => { console.error(e.message); process.exit(1); });
app.server.on('close', () => { db.close(); process.exit(0); });
app.server.listen(port, () => console.log(`fleet-tracker is at http://localhost:${port}`));
process.once('SIGTERM', app.stop).once('SIGINT', app.stop);
