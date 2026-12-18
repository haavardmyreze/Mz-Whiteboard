'use strict';

// Deletes for good what was only deleted out of sight, and the uploaded files nothing uses any more.
// Stop the server first (stop.bat), then:
//   node scripts/purge-deleted.js         says what would go, and changes nothing
//   node scripts/purge-deleted.js --yes   deletes it
//
// What goes:
//   - deleted boards, with everything on them, their history (snapshots), their activity and the comments
//     made on their pieces. A comment on a version stays with the version.
//   - deleted versions, with what was said about them
//   - deleted comments
//   - every file in uploads/ that nothing left in the database mentions: no board, no board's history, no
//     version, playlist or setting. A video's phone copy goes with the video.
// None of it can be brought back afterwards, by restore-board.js or by undo. The copies of the database in
// data/backups still list what went, but the files they name are gone.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..');

// The settings the server reads: real environment variables, then the .env file.
function readEnvFile(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
    }
  } catch {
    // no .env file
  }
  return out;
}
const env = { ...readEnvFile(process.env.WIPBOARD_ENV_FILE || path.join(root, '.env')), ...process.env };
const dataDir = path.resolve(env.WIPBOARD_DATA || path.join(root, 'data'));
const uploadDir = path.join(dataDir, 'uploads');
const port = Number(env.PORT) || 4680;
const really = process.argv.includes('--yes');

// The server keeps open boards in memory and writes them back, so it must not be running meanwhile.
async function serverRunning() {
  try {
    return (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

const UPLOAD_REF = /\/uploads\/([\w-]+\.[a-z0-9]+)/gi;
const UPLOAD_FILE = /^[\w-]+\.[a-z0-9]+$/i;
const megabytes = (n) => `${(n / 1048576).toFixed(1)} MB`;

function purge(db) {
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const run = (sql) => db.prepare(sql).run().changes;
  const GONE_BOARDS = 'SELECT id FROM boards WHERE deleted_at IS NOT NULL';
  const GONE_VERSIONS = 'SELECT id FROM versions WHERE deleted_at IS NOT NULL';

  const boards = all('SELECT name FROM boards WHERE deleted_at IS NOT NULL ORDER BY deleted_at');
  const counts = {
    comments: run(`DELETE FROM comments WHERE deleted_at IS NOT NULL OR version_id IN (${GONE_VERSIONS})
      OR (version_id IS NULL AND board_id IN (${GONE_BOARDS}))`),
    items: run(`DELETE FROM items WHERE board_id IN (${GONE_BOARDS})`),
    snapshots: run(`DELETE FROM snapshots WHERE board_id IN (${GONE_BOARDS})`),
  };
  run(`DELETE FROM activity WHERE board_id IN (${GONE_BOARDS})`);
  run(`DELETE FROM grants WHERE target_type = 'board' AND target_id IN (${GONE_BOARDS})`);
  counts.versions = run('DELETE FROM versions WHERE deleted_at IS NOT NULL');
  counts.boards = run('DELETE FROM boards WHERE deleted_at IS NOT NULL');

  // The files still in use: every one that any row left names, read from every table but the list of
  // uploads itself, a board's history included (it is kept packed).
  const files = new Map();
  for (const name of fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : []) {
    if (!UPLOAD_FILE.test(name)) continue; // pieces of unfinished uploads: the server sweeps those up
    const stat = fs.statSync(path.join(uploadDir, name));
    if (stat.isFile()) files.set(name, stat.size);
  }
  const used = new Set();
  const mention = (text) => {
    if (files.has(text)) used.add(text);
    for (const m of text.matchAll(UPLOAD_REF)) used.add(m[1]);
  };
  const tables = all("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  const virtual = tables.filter((t) => /^CREATE VIRTUAL/i.test(t.sql)).map((t) => t.name);
  for (const { name } of tables) {
    if (name === 'media' || virtual.some((v) => name === v || name.startsWith(`${v}_`))) continue;
    for (const row of db.prepare(`SELECT * FROM "${name}"`).iterate()) {
      for (const value of Object.values(row)) {
        if (typeof value === 'string') mention(value);
        else if (value instanceof Uint8Array) {
          const bytes = Buffer.from(value);
          mention((bytes[0] === 0x1f && bytes[1] === 0x8b ? zlib.gunzipSync(bytes) : bytes).toString('utf8'));
        }
      }
    }
  }
  for (const m of all('SELECT name, phone FROM media WHERE phone IS NOT NULL')) if (used.has(m.name)) mention(m.phone);

  // A file a board or version on show names must be among those kept; if one is not, this script has
  // misread how files are named, and deletes nothing.
  for (const { name } of all("SELECT media AS name FROM items WHERE media IS NOT NULL UNION SELECT media FROM versions WHERE media IS NOT NULL AND deleted_at IS NULL")) {
    if (files.has(name) && !used.has(name)) throw new Error(`${name} is in use but was not found as such; nothing was deleted`);
  }

  const unused = [...files.keys()].filter((name) => !used.has(name));
  const dropMedia = db.prepare('DELETE FROM media WHERE name = ?');
  for (const name of unused) dropMedia.run(name);
  return { boards, counts, unused, bytes: unused.reduce((n, name) => n + files.get(name), 0) };
}

async function main() {
  if (await serverRunning()) {
    console.error(`The server is running on port ${port}. Stop it first (stop.bat), then run this again.`);
    process.exitCode = 1;
    return;
  }
  const db = new DatabaseSync(path.join(dataDir, 'wipboard.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    // All in one go, worked out on the real data: kept when asked to, otherwise undone.
    db.exec('BEGIN IMMEDIATE');
    let result;
    try {
      result = purge(db);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    const { boards, counts, unused, bytes } = result;
    const nothing = !boards.length && !counts.versions && !counts.comments && !unused.length;
    if (nothing || !really) db.exec('ROLLBACK');
    else db.exec('COMMIT');
    if (nothing) {
      console.log('Nothing deleted is left to purge.');
      return;
    }

    console.log(really ? 'Deleted for good:' : 'Would delete for good:');
    console.log(`  ${counts.boards} deleted board(s)${boards.length ? `: ${boards.map((b) => b.name).join(', ')}` : ''}`);
    if (counts.boards) console.log(`    with ${counts.items} item(s) on them and ${counts.snapshots} point(s) in their history`);
    console.log(`  ${counts.versions} deleted version(s)`);
    console.log(`  ${counts.comments} comment(s)`);
    console.log(`  ${unused.length} uploaded file(s) nothing uses, ${megabytes(bytes)}`);

    if (!really) {
      console.log('\nNothing was changed. Run it again with --yes to delete these.');
      return;
    }
    for (const name of unused) fs.rmSync(path.join(uploadDir, name), { force: true });
    db.exec('VACUUM'); // give the space the rows took back to the disk
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
