// Runs deploy/oracle/backup.sh against a sample .data with a fake `oci` CLI
// that keeps the "bucket" in a local folder.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readdir, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

const script = new URL('../deploy/oracle/backup.sh', import.meta.url).pathname;

// `oci os object put|list|delete` over a folder; OCI_FAKE_FAIL=put makes put fail.
const fakeOci = `#!/usr/bin/env bash
set -euo pipefail
[ "$1 $2" = "os object" ] || { echo "unexpected: $*" >&2; exit 2; }
cmd=$3; shift 3
while [ $# -gt 0 ]; do
  case "$1" in
    --name|--object-name) name=$2; shift 2;;
    --file) file=$2; shift 2;;
    --prefix) prefix=$2; shift 2;;
    --bucket-name) bucket=$2; shift 2;;
    --auth|--query|--namespace-name) shift 2;;
    *) shift;;
  esac
done
[ "\${OCI_FAKE_FAIL:-}" = "$cmd" ] && { echo "ServiceError: 503 fake outage" >&2; exit 1; }
dir="$OCI_FAKE_DIR/$bucket"; mkdir -p "$dir"
case "$cmd" in
  put) mkdir -p "$(dirname "$dir/$name")"; cp "$file" "$dir/$name";;
  list) (cd "$dir" && find . -type f | sed 's|^\\./||' | grep "^$prefix" | sort) || true;;
  delete) rm "$dir/$name";;
esac
`;

function sqlite(db, sql) {
  const r = spawnSync('sqlite3', [db, sql], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const stamp = (daysAgo) =>
  new Date(Date.now() - daysAgo * 864e5).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'acp-backup-test-'));
  const data = join(root, '.data');
  await mkdir(join(data, 'whatsapp'), { recursive: true });
  await writeFile(join(data, 'whatsapp', 'creds.json'), '{"me":"session"}');
  sqlite(join(data, 'extensions.db'), "CREATE TABLE ext(name); INSERT INTO ext VALUES ('maps');");
  // SQLite under a name without .db: found by its header.
  sqlite(join(data, 'titles'), "CREATE TABLE titles(t); INSERT INTO titles VALUES ('hola');");
  await writeFile(join(root, 'oci'), fakeOci);
  await chmod(join(root, 'oci'), 0o755);
  const bucket = join(root, 'bucket', 'acp-backups', 'acp-data');
  await mkdir(bucket, { recursive: true });
  const oldName = `acp-data-${stamp(20)}.tgz`;
  const recentName = `acp-data-${stamp(5)}.tgz`;
  await writeFile(join(bucket, oldName), 'old');
  await writeFile(join(bucket, recentName), 'recent');
  await writeFile(join(bucket, 'notes.txt'), 'not a backup');
  const env = {
    PATH: process.env.PATH, TMPDIR: root,
    BACKUP_DATA_DIR: data, BACKUP_BUCKET: 'acp-backups', BACKUP_UID: String(process.getuid()),
    OCI_CLI: join(root, 'oci'), OCI_FAKE_DIR: join(root, 'bucket'),
  };
  return { root, data, bucket, env, oldName, recentName };
}

// Keeps pey.db open in WAL mode with its row only in the -wal file, as the
// running app does: copying the .db file alone would lose it.
async function openWriter(db) {
  const code = `import sqlite3,sys,time
c=sqlite3.connect(sys.argv[1])
c.execute('pragma journal_mode=WAL')
c.execute('pragma wal_autocheckpoint=0')
c.execute('create table t(v)')
c.execute("insert into t values ('pey-row')")
c.commit()
print('ready',flush=True)
time.sleep(60)`;
  const writer = spawn('python3', ['-u', '-c', code, db], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(writer.stdout, 'data');
  return writer;
}

const run = (env) => new Promise((resolve) => {
  const child = spawn('bash', [script], { env });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  child.on('close', (status) => resolve({ status, stdout, stderr }));
});

test('backs up valid SQLite copies and the session, uploads, and prunes copies past 14 days', async () => {
  const { root, data, bucket, env, oldName, recentName } = await setup();
  const writer = await openWriter(join(data, 'pey.db'));
  try {
    const wal = await readdir(data);
    assert.ok(wal.includes('pey.db-wal'), 'pey.db has a live -wal file during the backup');
    const r = await run(env);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /uploaded acp-data\/acp-data-\d{8}T\d{6}Z\.tgz \(3 databases/);
    const objects = (await readdir(bucket)).sort();
    assert.equal(objects.length, 3, objects.join());
    assert.ok(!objects.includes(oldName), 'copy older than 14 days deleted');
    assert.ok(objects.includes(recentName), 'copy within 14 days kept');
    assert.ok(objects.includes('notes.txt'), 'objects that are not backups are left alone');
    assert.match(r.stdout, /deleted 1 old copies/);

    const newest = objects.filter((o) => o.endsWith('.tgz') && o !== recentName).at(-1);
    const out = join(root, 'restore');
    await mkdir(out);
    const x = spawnSync('tar', ['-xzf', join(bucket, newest), '-C', out], { encoding: 'utf8' });
    assert.equal(x.status, 0, x.stderr);
    const restored = join(out, '.data');
    for (const db of ['pey.db', 'extensions.db']) {
      assert.equal(sqlite(join(restored, db), 'PRAGMA integrity_check;'), 'ok', db);
    }
    assert.equal(sqlite(join(restored, 'pey.db'), 'SELECT v FROM t;'), 'pey-row');
    assert.equal(sqlite(join(restored, 'extensions.db'), 'SELECT name FROM ext;'), 'maps');
    assert.equal(sqlite(join(restored, 'titles'), 'PRAGMA integrity_check;'), 'ok');
    assert.equal(sqlite(join(restored, 'titles'), 'SELECT t FROM titles;'), 'hola');
    const files = await readdir(restored, { recursive: true });
    assert.ok(files.includes(join('whatsapp', 'creds.json')), files.join());
    assert.ok(!files.some((f) => f.endsWith('-wal') || f.endsWith('-shm')), files.join());
  } finally {
    writer.kill();
    await rm(root, { recursive: true, force: true });
  }
});

test('a failed upload exits non-zero with the reason on stderr and prunes nothing', async () => {
  const { root, bucket, env } = await setup();
  try {
    const r = await run({ ...env, OCI_FAKE_FAIL: 'put' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /backup failed: upload of acp-data\/acp-data-.*\.tgz to bucket acp-backups failed/);
    assert.equal((await readdir(bucket)).length, 3, 'nothing uploaded or deleted');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a database that cannot be copied exits non-zero and uploads nothing', async () => {
  const { root, data, bucket, env } = await setup();
  try {
    // A SQLite header followed by garbage: a damaged database.
    await writeFile(join(data, 'broken.db'), 'SQLite format 3\0' + 'garbage '.repeat(200));
    const r = await run(env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /backup failed: (could not copy|could not check the copy of|copy of) broken\.db/);
    assert.equal((await readdir(bucket)).length, 3, 'nothing uploaded');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('refuses to run as another uid or without a bucket', async () => {
  const { root, env } = await setup();
  try {
    const wrongUid = await run({ ...env, BACKUP_UID: '4242' });
    assert.notEqual(wrongUid.status, 0);
    assert.match(wrongUid.stderr, /run as uid 4242/);
    const noBucket = await run({ ...env, BACKUP_BUCKET: '' });
    assert.notEqual(noBucket.status, 0);
    assert.match(noBucket.stderr, /BACKUP_BUCKET is not set/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('with BACKUP_GPG_KEY the archive is uploaded encrypted and decrypts to valid databases', async () => {
  const { root, bucket, env, recentName } = await setup();
  const gpg = (home, ...args) => {
    const r = spawnSync('gpg', ['--homedir', home, '--batch', '--yes', '--quiet', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  try {
    const home = join(root, 'keys');
    await mkdir(home, { mode: 0o700 });
    gpg(home, '--passphrase', '', '--quick-gen-key', 'backup-test@example.com', 'default', 'default', 'never');
    gpg(home, '--output', join(root, 'backup.pub.asc'), '--armor', '--export', 'backup-test@example.com');
    const r = await run({ ...env, BACKUP_GPG_KEY: join(root, 'backup.pub.asc') });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const encrypted = (await readdir(bucket)).filter((o) => o.endsWith('.tgz.gpg'));
    assert.equal(encrypted.length, 1, (await readdir(bucket)).join());
    assert.ok((await readdir(bucket)).includes(recentName));
    const out = join(root, 'restore');
    await mkdir(out);
    gpg(home, '--output', join(root, 'restored.tgz'), '--decrypt', join(bucket, encrypted[0]));
    const x = spawnSync('tar', ['-xzf', join(root, 'restored.tgz'), '-C', out], { encoding: 'utf8' });
    assert.equal(x.status, 0, x.stderr);
    assert.equal(sqlite(join(out, '.data', 'extensions.db'), 'PRAGMA integrity_check;'), 'ok');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
