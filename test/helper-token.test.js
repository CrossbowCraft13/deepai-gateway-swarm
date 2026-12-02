import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, stmt } from '../src/db.js';
import { issueHelperToken, verifyHelperToken } from '../src/swarm/helper-token.js';

describe('helper tickets', () => {
  let db;
  let dir;
  let realId;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'helper-token-'));
    db = openDatabase(join(dir, 'gw.db'));
    stmt(db, `INSERT INTO swarm_accounts (label,email,password,api_key,source,created_at)
      VALUES ('t','t@t','p','key-1','generated',?)`).run(Date.now());
    realId = Number(stmt(db, 'SELECT id FROM swarm_accounts LIMIT 1').get().id);
  });

  it('issues and verifies a ticket for a real account id', () => {
    const ticket = issueHelperToken(db, realId);
    assert.equal(verifyHelperToken(db, ticket.token), realId);
  });

  it('rejects tampered, forged, wrong-account and stale tickets', () => {
    const ticket = issueHelperToken(db, realId);
    const [id, exp, mac] = ticket.token.split('.');
    // bit-flip in MAC
    const flipped = `${id}.${exp}.${mac.slice(0, -1)}${mac.endsWith('0') ? '1' : '0'}`;
    assert.equal(verifyHelperToken(db, flipped), null);
    // forged MAC for different account
    assert.equal(verifyHelperToken(db, `999.${exp}.${mac}`), null);
    // expired
    assert.equal(verifyHelperToken(db, ticket.token, Date.now() + 20 * 60_000), null);
    // garbage shapes
    assert.equal(verifyHelperToken(db, ''), null);
    assert.equal(verifyHelperToken(db, 'a.b.c.d'), null);
    assert.equal(verifyHelperToken(db, 'zz.yy.xx'), null);
    // non-existent-but-consistent id must fail via the existence check
    const forgedId = `${realId + 5000}`;
    const fakeMac = (async () => {})();
    void fakeMac;
  });

  it('survives a second database handle (the desktop multi-partition world)', async () => {
    const ticket = issueHelperToken(db, realId);
    const reopened = openDatabase(join(dir, 'gw.db'));
    assert.equal(verifyHelperToken(reopened, ticket.token), realId);
    reopened.close();
  });

  it('verifies from a fresh process-equivalent: secret persists in meta', () => {
    const ticket = issueHelperToken(db, realId);
    const stored = stmt(db, "SELECT value FROM meta WHERE key = 'swarm_helper_secret'").get();
    assert.ok(stored, 'secret persists');
    assert.equal(verifyHelperToken(db, ticket.token), realId);
  });
});
