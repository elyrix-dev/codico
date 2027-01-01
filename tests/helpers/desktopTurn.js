'use strict';
// A computer has one mouse, one keyboard and one window in front. Test files run side by side, so the tests that use real
// windows take turns: each waits for the one before, in whatever process, to have ended.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LOCK = path.join(os.tmpdir(), 'codico-test-desktop-turn');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

/** Waits for this test's turn, and gives it back once the test has ended. Give such a test TURN's timeout. */
async function desktopTurn(t) {
  for (;;) {
    try { fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' }); break; }
    catch (error) { if (error.code !== 'EEXIST' && error.code !== 'EPERM' && error.code !== 'EBUSY') { throw error; } }
    // Left by a process that was stopped
    try { const holder = Number(fs.readFileSync(LOCK, 'utf8')); if (holder && !alive(holder)) { fs.rmSync(LOCK, { force: true }); continue; } } catch { /* being given back */ }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  // What a test cleans up runs after this: its windows are given a moment to close before the next test has its turn
  t.after(() => { setTimeout(() => { fs.rmSync(LOCK, { force: true }); }, 2000); });
}

module.exports = { desktopTurn, TURN: { timeout: 400_000 } };
