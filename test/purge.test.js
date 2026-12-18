'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openStore } = require('../store');

const script = path.join(__dirname, '..', 'scripts', 'purge-deleted.js');

// A data folder with a board that is kept and one that was deleted, and files used by each, by nothing, by
// the kept board's history only, and the phone copy of a video on the kept board.
function makeData() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipboard-purge-'));
  const uploads = path.join(dir, 'uploads');
  fs.mkdirSync(uploads);
  for (const name of ['kept.mp4', 'phone.mp4', 'history.png', 'gone.png', 'loose.png']) fs.writeFileSync(path.join(uploads, name), name);
  fs.mkdirSync(path.join(uploads, '.parts-abc')); // an upload still coming in: not the script's to touch
  const store = openStore(dir);
  const now = Date.now();
  const board = (id, name) => ({ id, name, workspace: 'shared', createdAt: now, updatedAt: now });
  store.saveBoard(board('keep', 'Kept'), [{ id: 'v', type: 'video', src: '/uploads/kept.mp4', x: 0, y: 0 }]);
  store.addSnapshot('keep', [{ id: 'old', type: 'image', src: '/uploads/history.png' }], 'Ann', 1);
  store.saveBoard(board('drop', 'Thrown away'), [{ id: 'i', type: 'image', src: '/uploads/gone.png', x: 0, y: 0 }]);
  store.addComment({ id: 'c', boardId: 'drop', itemId: 'i', data: { text: 'hm' } });
  store.deleteBoard('drop');
  for (const name of ['kept.mp4', 'phone.mp4', 'history.png', 'gone.png', 'loose.png']) store.addMedia({ name, size: 1 });
  store.setMediaPhone('kept.mp4', '/uploads/phone.mp4');
  store.close();
  return dir;
}

// Run on a port nothing listens on, so it does not mistake another server for this one.
const purge = (dir, ...args) => spawnSync(process.execPath, [script, ...args], {
  env: { ...process.env, WIPBOARD_DATA: dir, WIPBOARD_ENV_FILE: path.join(dir, 'no.env'), PORT: '4899' }, encoding: 'utf8',
});
const files = (dir) => fs.readdirSync(path.join(dir, 'uploads')).sort();

test('purge: without --yes it only says what would go', (t) => {
  const dir = makeData();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const out = purge(dir);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Would delete for good:[\s\S]*1 deleted board\(s\): Thrown away[\s\S]*2 uploaded file\(s\)/);
  assert.deepEqual(files(dir), ['.parts-abc', 'gone.png', 'history.png', 'kept.mp4', 'loose.png', 'phone.mp4']);
  const store = openStore(dir);
  try {
    assert.equal(store.deletedBoards().length, 1);
  } finally {
    store.close();
  }
});

test('purge: with --yes deleted boards and unused files are gone, everything in use stays', (t) => {
  const dir = makeData();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const out = purge(dir, '--yes');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Deleted for good:/);
  assert.deepEqual(files(dir), ['.parts-abc', 'history.png', 'kept.mp4', 'phone.mp4']);
  const store = openStore(dir);
  try {
    assert.deepEqual(store.deletedBoards(), []);
    assert.deepEqual(store.boards().map((b) => b.id), ['keep']);
    assert.equal(store.comment('c'), null);
    assert.equal(store.media('gone.png'), null);
    assert.ok(store.media('kept.mp4'));
  } finally {
    store.close();
  }
  assert.match(purge(dir).stdout, /Nothing deleted is left to purge/);
});
