const test = require('node:test'), assert = require('node:assert');
const { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
const B = 'http://127.0.0.1:3998', wait = ms => new Promise(r => setTimeout(r, ms));

async function user(key, ip) {
  const res = await fetch(`${B}/events?k=${key}`, { headers: { 'cf-connecting-ip': ip } });
  const reader = res.body.getReader(), got = [];
  let buf = '';
  (async () => {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += Buffer.from(value).toString();
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) { const c = buf.slice(0, i); buf = buf.slice(i + 2); if (c.startsWith('data: ')) got.push(JSON.parse(c.slice(6))); }
    }
  })().catch(() => {});
  await wait(150);
  const id = got[0].id;
  return { got, say: async (type, text) => { await fetch(`${B}/api`, { method: 'POST', body: JSON.stringify({ id, type, text }) }); await wait(150); } };
}

test('match, filter, report and client IP', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pz-'));
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: '3998', DATA_DIR: dir, ADMIN_PASSWORD: 'only-for-testing', CLIENT_IP_HEADER: 'cf-connecting-ip' }
  });
  t.after(() => { server.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await wait(700);
  const a = await user('a', '203.0.113.1'), b = await user('b', '203.0.113.2');
  await a.say('find'); await b.say('find');
  assert.ok(b.got.some(m => m.type === 'matched'));
  await a.say('msg', 'hello'); await a.say('msg', '01712345678');
  assert.deepStrictEqual(b.got.filter(m => m.type === 'msg').map(m => m.text), ['hello']);
  await b.say('report');
  const data = await (await fetch(`${B}/admin/data`, { headers: { 'x-admin-password': 'only-for-testing' } })).json();
  assert.strictEqual(data.cases[0].ip, '203.0.113.1');
  server.kill();
});
