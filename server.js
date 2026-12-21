// PathZest: anonymous 1-on-1 text chat. No dependencies; messages are never stored.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
// load settings from .env (real environment variables win)
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {}
const PORT = process.env.PORT || 3000;
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const users = new Map();      // secret id -> user
const reports = new Map();    // ip -> Map(reporter key -> time)
const banned = new Map();     // ip -> ban expiry
const connections = new Map();// ip -> open count
let waiting = [];

// Reported chats and bans are the only things written to disk (kept 30 days).
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA = path.join(DATA_DIR, 'data.json');
const ADMIN = process.env.ADMIN_PASSWORD || '';
const CONTACT = process.env.CONTACT_EMAIL || '';
const KEEP = 30 * 864e5;
const fails = new Map();      // ip -> failed admin logins
let cases = [];
fs.mkdirSync(DATA_DIR, { recursive: true });
if (fs.existsSync(DATA)) {
  const d = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  cases = d.cases || [];
  for (const [ip, until] of d.bans || []) banned.set(ip, until);
}
function save() {
  cases = cases.filter(c => Date.now() - c.time < KEEP).slice(-1000);
  fs.writeFileSync(DATA + '.tmp', JSON.stringify({ cases, bans: [...banned] }), { mode: 0o600 });
  fs.renameSync(DATA + '.tmp', DATA);
}
save();
function ban(ip, hours) {
  banned.set(ip, Math.max(banned.get(ip) || 0, Date.now() + hours * 3600e3));
  for (const [id, u] of users) if (u.ip === ip) { leave(u); users.delete(id); send(u, { type: 'banned' }); u.res.end(); }
  save();
}
const record = (u, text) => { if (u.log) { u.log.push({ k: u.key, text }); if (u.log.length > 20) u.log.shift(); } };
const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const ICE = [
  ['আজকের দিনে ভালো কী ঘটল?', 'What was one good thing today?'],
  ['কোন খাবার কখনো একঘেয়ে লাগে না?', 'Which food never gets boring?'],
  ['হঠাৎ এক সপ্তাহ ছুটি পেলে কী করবে?', 'A surprise week off: what do you do?'],
  ['ছোটবেলার কোন খেলাটা মিস করো?', 'Which childhood game do you miss?'],
  ['পাহাড় না সমুদ্র, কেন?', 'Hills or sea, and why?']
];

const send = (u, data) => u && u.res.write(`data: ${JSON.stringify(data)}\n\n`);
// CLIENT_IP_HEADER: a header the host's edge overwrites (cf-connecting-ip behind Cloudflare).
const IP_HEADER = (process.env.CLIENT_IP_HEADER || '').toLowerCase();
const ipOf = req => (IP_HEADER && String(req.headers[IP_HEADER] || '').trim())
  || (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',').pop().trim())
  || req.socket.remoteAddress;

function blocked(text) {
  const t = text.replace(/[০-৯]/g, d => '০১২৩৪৫৬৭৮৯'.indexOf(d));
  return /(https?:\/\/|www\.)/i.test(t)
    || /[a-z0-9-]+\.(com|net|org|bd|io|me|social|xyz|co|app|info)\b/i.test(t)
    || /@[a-z0-9_.]{3,}/i.test(t)
    || /(\d[\s\-.()]*){8,}/.test(t);
}

function leave(u) {
  waiting = waiting.filter(w => w !== u);
  const p = u.partner;
  if (p) {
    u.last = { ip: p.ip, key: p.key, log: u.log };
    p.last = { ip: u.ip, key: u.key, log: p.log };
    p.partner = null; u.partner = null; send(p, { type: 'left' });
  }
}

function find(u) {
  leave(u);
  const ok = w => !u.blocks.has(w.key) && !w.blocks.has(u.key) && w.key !== u.key;
  let i = waiting.findIndex(w => ok(w) && w.topic === u.topic);
  if (i < 0) i = waiting.findIndex(ok);
  if (i < 0) { waiting.push(u); return send(u, { type: 'waiting' }); }
  const p = waiting.splice(i, 1)[0];
  u.partner = p; p.partner = u; u.answer = p.answer = null;
  u.log = p.log = []; u.last = p.last = null;
  const ice = ICE[crypto.randomInt(ICE.length)];
  send(u, { type: 'matched', ice }); send(p, { type: 'matched', ice });
}

function report(u) {
  const p = u.partner || u.last; if (!p) return; // also works right after they leave
  const list = reports.get(p.ip) || new Map();
  list.set(u.ip, Date.now());
  for (const [k, t] of list) if (Date.now() - t > 3600e3) list.delete(k);
  reports.set(p.ip, list);
  const messages = (u.partner ? u.log : p.log || []).map(x => ({ from: x.k === p.key ? 'reported' : 'reporter', text: x.text }));
  cases.push({ id: crypto.randomUUID(), time: Date.now(), ip: p.ip, by: u.ip, messages });
  u.blocks.add(p.key);
  leave(u);
  u.last = null;
  if (list.size >= 5) ban(p.ip, 1); else save();
  send(u, { type: 'reported' });
}

function handle(u, m) {
  if (m.type === 'find') { u.topic = ['chat', 'study', 'sport', 'calm'].includes(m.topic) ? m.topic : 'chat'; return find(u); }
  if (m.type === 'ask' && u.partner) {
    if (Date.now() - (u.asked || 0) < 3000) return send(u, { type: 'slow' });
    u.asked = Date.now();
    const ice = ICE[crypto.randomInt(ICE.length)];
    for (const x of [u, u.partner]) { x.answer = null; send(x, { type: 'question', ice }); }
    return;
  }
  if (m.type === 'answer' && u.partner) {
    const a = typeof m.text === 'string' ? m.text.trim().slice(0, 200) : '';
    const p = u.partner;
    if (!a) return;
    if (blocked(a)) return send(u, { type: 'filtered' });
    u.answer = a; record(u, a);
    if (!p.answer) { send(u, { type: 'sealed' }); return send(p, { type: 'theyAnswered' }); }
    send(u, { type: 'reveal', mine: a, theirs: p.answer });
    send(p, { type: 'reveal', mine: p.answer, theirs: a });
    u.answer = p.answer = null;
    return;
  }
  if (m.type === 'leave') return leave(u);
  if (m.type === 'report') return report(u);
  if (m.type === 'block' && u.partner) { u.blocks.add(u.partner.key); leave(u); return send(u, { type: 'reported' }); }
  if (m.type === 'typing') return send(u.partner, { type: 'typing' });
  if (m.type === 'msg' && u.partner) {
    const text = typeof m.text === 'string' ? m.text.trim().slice(0, 500) : '';
    if (!text) return;
    const now = Date.now();
    u.times = u.times.filter(t => now - t < 5000);
    if (u.times.length >= 6) return send(u, { type: 'slow' });
    u.times.push(now);
    if (blocked(text)) return send(u, { type: 'filtered' });
    record(u, text);
    send(u.partner, { type: 'msg', text }); send(u, { type: 'own', text });
  }
}

// drop expired reports and bans
setInterval(() => {
  const now = Date.now();
  for (const [ip, until] of banned) if (until < now) banned.delete(ip);
  fails.clear();
  for (const [ip, list] of reports) {
    for (const [k, t] of list) if (now - t > 3600e3) list.delete(k);
    if (!list.size) reports.delete(ip);
  }
  save();
}, 600e3).unref();

const esc = s => s.replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const contact = CONTACT ? `<p>যোগাযোগ / Contact: <a href="mailto:${esc(CONTACT)}">${esc(CONTACT)}</a></p>` : '';
const INFO = {
  '/about': ['আমাদের সম্পর্কে', '<p>PathZest-এ দুজন অচেনা মানুষ অ্যাকাউন্ট ছাড়াই গল্প করে।</p><p>প্রতিষ্ঠাতা: মো তামিম ইকবাল</p><p lang="en">PathZest lets two strangers talk without an account. Founder: Md Tamim Iqbal.</p>'],
  '/rules': ['নিয়ম', '<ul><li>শুধু ১৮ বছর বা তার বেশি বয়সীদের জন্য।</li><li>হয়রানি, হুমকি, ঘৃণামূলক বা যৌন বার্তা নিষেধ।</li><li>ব্যক্তিগত তথ্য, টাকা বা OTP চাওয়া ও দেওয়া নিষেধ।</li><li>নিয়ম ভাঙলে রিপোর্ট করো। অ্যাডমিন ব্যবহারকারীকে ব্লক করতে পারে।</li></ul><p lang="en">Adults only. No harassment, threats, hate or sexual messages. Never ask for or share personal details, money or OTPs.</p>'],
  '/privacy': ['গোপনীয়তা', '<p>সাধারণ চ্যাট ডিস্কে সেভ করা হয় না। শেষ ২০টি বার্তা চ্যাট চলাকালীন সার্ভারের মেমোরিতে থাকে।</p><p>কেউ রিপোর্ট করলে ওই চ্যাটের শেষ ২০টি পর্যন্ত বার্তা (প্রশ্নের উত্তরসহ) এবং দুজনের IP ঠিকানা ৩০ দিন পর্যন্ত সেভ থাকে, আর অ্যাডমিন তা দেখতে পারে। ব্লক করা IP ঠিকানা ব্লক শেষ হওয়া পর্যন্ত থাকে। হোস্টিং সেবার নিজস্ব লগ থাকতে পারে।</p><p lang="en">Chats are not saved to disk unless someone reports. A report stores up to the last 20 messages and both IP addresses for up to 30 days, for admin review.</p>']
};
const infoPage = ([title, body]) => `<!doctype html><html lang="bn"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | PathZest</title><body style="font-family:system-ui,'Noto Sans Bengali',sans-serif;max-width:640px;margin:auto;padding:16px;line-height:1.7;background:#f3f7f2;color:#14261d"><p><a href="/">← PathZest</a></p><h1>${title}</h1>${body}${contact}`;

const STATIC = {
  '/icon.svg': ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0f7a55"/><path d="M16 46C16 22 48 42 48 18" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round"/><circle cx="16" cy="46" r="6" fill="#ffd45c"/><circle cx="48" cy="18" r="6" fill="#ffd45c"/></svg>'],
  '/manifest.webmanifest': ['application/manifest+json', JSON.stringify({ name: 'PathZest', short_name: 'PathZest', start_url: '/', display: 'standalone', background_color: '#f3f7f2', theme_color: '#0f7a55', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] })],
  '/robots.txt': ['text/plain', 'User-agent: *\nDisallow: /admin\n']
};
const adminPage = fs.readFileSync(path.join(__dirname, 'public', 'admin.html'));

function admin(req, res, url, ip) {
  if (ADMIN.length < 10) { res.writeHead(404); return res.end('Not found'); }
  if (req.method === 'GET' && url.pathname === '/admin') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' });
    return res.end(adminPage);
  }
  if ((fails.get(ip) || 0) >= 10) { res.writeHead(429); return res.end(); }
  const hash = s => crypto.createHash('sha256').update(s).digest();
  if (!crypto.timingSafeEqual(hash(String(req.headers['x-admin-password'] || '')), hash(ADMIN))) {
    fails.set(ip, (fails.get(ip) || 0) + 1); res.writeHead(401); return res.end();
  }
  if (req.method === 'GET' && url.pathname === '/admin/data') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ online: users.size, cases: [...cases].reverse(), bans: [...banned].filter(b => b[1] > Date.now()) }));
  }
  if (req.method === 'POST' && url.pathname === '/admin/action') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 1000) req.destroy(); });
    req.on('end', () => {
      let m; try { m = JSON.parse(body); } catch { m = null; }
      const c = m && cases.find(x => x.id === m.id);
      if (m && m.action === 'ban' && c) { ban(c.ip, 24 * 7); cases = cases.filter(x => x !== c); }
      else if (m && m.action === 'dismiss' && c) cases = cases.filter(x => x !== c);
      else if (m && m.action === 'unban') banned.delete(m.ip);
      else { res.writeHead(400); return res.end(); }
      save(); res.writeHead(204); res.end();
    });
    return;
  }
  res.writeHead(404); res.end();
}

const online = () => { for (const u of users.values()) send(u, { type: 'online', n: users.size }); };

http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  const ip = ipOf(req);
  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return admin(req, res, url, ip);
  if (req.method === 'GET' && Object.hasOwn(INFO, url.pathname)) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(infoPage(INFO[url.pathname])); }
  if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) { res.writeHead(200, { 'Content-Type': STATIC[url.pathname][0] }); return res.end(STATIC[url.pathname][1]); }
  if (req.method === 'GET' && url.pathname === '/events') {
    if ((banned.get(ip) || 0) > Date.now()) { res.writeHead(403); return res.end(); }
    if ((connections.get(ip) || 0) >= 200) { res.writeHead(429); return res.end(); }
    connections.set(ip, (connections.get(ip) || 0) + 1);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    const id = crypto.randomUUID();
    const u = { res, ip, key: String(url.searchParams.get('k') || id).slice(0, 64), partner: null, blocks: new Set(), times: [] };
    users.set(id, u);
    send(u, { type: 'hello', id });
    online();
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(ping); leave(u); users.delete(id); online();
      const n = connections.get(ip) - 1; n ? connections.set(ip, n) : connections.delete(ip);
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let m; try { m = JSON.parse(body); } catch { m = null; }
      const u = m && users.get(m.id);
      if (!u) { res.writeHead(400); return res.end(); }
      handle(u, m); res.writeHead(204); res.end();
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
    return res.end(page);
  }
  res.writeHead(404); res.end('Not found');
}).listen(PORT, () => console.log('PathZest on port ' + PORT));
