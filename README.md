# fleet-tracker

A live map of your vehicles. Each one reports its position over HTTP, and everyone with the map open sees it move, over a WebSocket. It works out trips, notices speeding, says when a vehicle enters or leaves a zone, and tells you when one goes quiet. Pick a trip and you can play it back.

It's TypeScript on Node 22 with an SQLite file. The map is Leaflet with OpenStreetMap, and that's the only package it uses: the WebSocket side is written here.

![The map, with six simulated vehicles around Nairobi](docs/map.png)

## Try it

```bash
npm install
export FLEET_TOKEN=choose-a-long-one
npm start
```

In another terminal, with the same `FLEET_TOKEN`:

```bash
npm run simulate        # six made-up vehicles, with half an hour already behind them
```

Open http://localhost:8200 and sign in with the token.

Playing back a trip:

![Van 2's trip along Thika Road, half way through](docs/replay.png)

## Connecting a real vehicle

Add it, and give the key to its device:

```bash
curl localhost:8200/api/vehicles -H "Authorization: Bearer $FLEET_TOKEN" -d '{"name": "Van 7", "plate": "KDA 707G", "speedLimit": 80}'
# {"vehicle": {"id": 7, ...}, "key": "fl_4kq..."}

curl localhost:8200/api/report -H "Authorization: Bearer fl_4kq..." -d '{"lat": -1.2190, "lon": 36.8890, "speed": 42, "heading": 220}'
```

A device that was out of reach can send up to 1,000 points at once as `{"points": [{"lat": ..., "lon": ..., "at": "2027-01-10T08:00:00+03:00"}, ...]}`. Speed and direction are worked out if it doesn't send them.

## The API

| | |
| --- | --- |
| `POST /api/report` | with a vehicle's key; everything else takes the dispatcher's token |
| `GET`, `POST /api/vehicles`, `GET`, `DELETE /api/vehicles/{id}` | |
| `GET /api/vehicles/{id}/trips?from=&to=` | start, end, distance, top speed |
| `GET /api/vehicles/{id}/track?from=&to=&tolerance=` | the line it drove; points that change it by less than `tolerance` metres are left out |
| `GET`, `POST /api/zones`, `DELETE /api/zones/{id}` | circles, or polygons through the API |
| `GET /api/events?vehicle=&limit=&before=` | what happened, newest first |
| `/live` | the WebSocket: send `{"token": "..."}` first |

## The awkward parts

GPS and mobile networks misbehave, and most of the work here is about that.

- **A parked vehicle wanders.** Below 5 km/h counts as standing still, so a night in the yard isn't a trip. A trip ends after five minutes without moving, so traffic lights don't cut it in two, and it ends at the last movement, not five minutes later.
- **A position can jump** 80 km and back. A point that would have needed more than 250 km/h is dropped, unless three in a row agree, because then it was the earlier one that was wrong.
- **Reports get sent twice**, when the answer was lost on the way. The second one changes nothing.
- **Old points come after new ones.** They fill in the track but don't move the vehicle back.
- **Zones have a soft edge.** Going in counts at the line and going out counts 30 metres past it. A vehicle parked on the line would otherwise come and go all night.
- **Speeding has to last ten seconds**, and each time is reported once.

## The live map

Changes are gathered and sent twice a second, so many vehicles don't mean many messages. If someone's connection is slow, their updates aren't queued up behind each other: once there's room again they get each vehicle's newest position, once. If it stays blocked they're disconnected, and the page comes back by itself and starts afresh.

`src/websocket.ts` handles frames, masking, messages in pieces, pings and closing. The tests feed it messages one byte at a time and break each of the rules it checks.

## What it doesn't do

- One dispatcher's token opens everything. There are no separate users.
- It doesn't speak the binary protocols of ready-made trackers. The device has to send JSON.
- The simulator's routes are a few points on real roads joined by straight lines, so its vehicles cut some corners.
- The background map comes from OpenStreetMap's public server, which is fine for trying this out. For a busy service, use a map provider of your own: the address is in `public/app.js`, and in the security header in `src/server.ts`.
- Following vehicles means following people. Tell drivers, and keep only what you need: history is thrown away after 90 days.

## Settings

`FLEET_TOKEN` (needed), `PORT` (8200), `DATABASE` (`fleet.db`). The limits above are in `USUAL` in `src/fleet.ts`. Put it behind a proxy with HTTPS before using it on the internet.

## Tests

```bash
npm run check
npm test
node ci/smoke.ts
```

The last one, which CI runs too, starts the real program, drives six vehicles for an hour of made-up time while a map watches, restarts it, and checks that everything is as it was.

## Licence

MIT. Map data is © OpenStreetMap contributors. Leaflet has its own BSD licence.
