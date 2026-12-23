import { DatabaseSync } from 'node:sqlite';

const STEPS = [
  `CREATE TABLE vehicles (
     id      INTEGER PRIMARY KEY,
     name    TEXT NOT NULL UNIQUE,
     plate   TEXT NOT NULL,
     key     TEXT NOT NULL UNIQUE, -- a hash
     speed_limit INTEGER NOT NULL,
     state   TEXT NOT NULL DEFAULT '{}' -- what Fleet has to remember between reports
   ) STRICT;
   CREATE TABLE points (
     vehicle INTEGER NOT NULL REFERENCES vehicles (id) ON DELETE CASCADE,
     at      INTEGER NOT NULL,
     lat     REAL NOT NULL,
     lon     REAL NOT NULL,
     speed   REAL NOT NULL,
     heading REAL NOT NULL,
     PRIMARY KEY (vehicle, at)
   ) STRICT, WITHOUT ROWID;
   CREATE TABLE trips (
     id      INTEGER PRIMARY KEY,
     vehicle INTEGER NOT NULL REFERENCES vehicles (id) ON DELETE CASCADE,
     started INTEGER NOT NULL,
     ended   INTEGER,
     metres  REAL NOT NULL DEFAULT 0,
     top     REAL NOT NULL DEFAULT 0
   ) STRICT;
   CREATE INDEX trips_by_start ON trips (vehicle, started);
   CREATE TABLE zones (
     id    INTEGER PRIMARY KEY,
     name  TEXT NOT NULL UNIQUE,
     shape TEXT NOT NULL
   ) STRICT;
   CREATE TABLE events (
     id      INTEGER PRIMARY KEY,
     vehicle INTEGER NOT NULL REFERENCES vehicles (id) ON DELETE CASCADE,
     at      INTEGER NOT NULL,
     kind    TEXT NOT NULL,
     detail  TEXT NOT NULL,
     lat     REAL NOT NULL,
     lon     REAL NOT NULL
   ) STRICT;
   CREATE INDEX events_by_vehicle ON events (vehicle, id);`,
];

export function open(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const { user_version: done } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (done > STEPS.length) throw new Error(`${path} was made by a newer version of fleet-tracker`);
  for (let i = done; i < STEPS.length; i++) transaction(db, () => db.exec(`${STEPS[i]}; PRAGMA user_version = ${i + 1};`));
  return db;
}

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
