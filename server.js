// Xhamhoc: Node thuần + node:sqlite (không phụ thuộc thư viện ngoài)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'xhamhoc.db');
const PUBLIC = path.join(__dirname, 'public');

const db = new DatabaseSync(DB_FILE);
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS lessons(
  id INTEGER PRIMARY KEY, subject TEXT NOT NULL, name TEXT NOT NULL,
  level TEXT NOT NULL, description TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS questions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  position INTEGER NOT NULL, text TEXT NOT NULL,
  options TEXT NOT NULL, answer INTEGER NOT NULL, explanation TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_q_lesson ON questions(lesson_id, position);
CREATE TABLE IF NOT EXISTS attempts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  score INTEGER NOT NULL, total INTEGER NOT NULL, pct INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
`);

// Seed lần đầu từ data/seed.json
// Bài học mới thêm vào seed.json (id chưa có trong DB) cũng được nạp ở các lần chạy sau
{
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'seed.json'), 'utf8'));
  const existing = new Set(db.prepare('SELECT id FROM lessons').all().map(r => r.id));
  const fresh = seed.filter(l => !existing.has(l.id));
  if (fresh.length) {
    const il = db.prepare('INSERT INTO lessons(id,subject,name,level,description) VALUES(?,?,?,?,?)');
    const iq = db.prepare('INSERT INTO questions(lesson_id,position,text,options,answer,explanation) VALUES(?,?,?,?,?,?)');
    db.exec('BEGIN');
    for (const l of fresh) {
      il.run(l.id, l.subject, l.name, l.level, l.desc);
      l.questions.forEach((q, i) => iq.run(l.id, i, q.text, JSON.stringify(q.options), q.answer, q.explain ?? ""));
    }
    db.exec('COMMIT');
    console.log(`Seeded ${fresh.length} lessons`);
  }
}

const qLessons = db.prepare('SELECT id,subject,name,level,description FROM lessons ORDER BY id');
const qQuestions = db.prepare('SELECT lesson_id,text,options,answer,explanation FROM questions ORDER BY lesson_id,position');
const qLesson = db.prepare('SELECT total FROM (SELECT COUNT(*) total FROM questions WHERE lesson_id=?) WHERE total>0');
const insAttempt = db.prepare('INSERT INTO attempts(lesson_id,score,total,pct) VALUES(?,?,?,?)');
const qStats = db.prepare('SELECT COUNT(*) attempts, COALESCE(MAX(pct),0) best FROM attempts');

function getLessons() {
  const byLesson = new Map();
  for (const q of qQuestions.all()) {
    if (!byLesson.has(q.lesson_id)) byLesson.set(q.lesson_id, []);
    byLesson.get(q.lesson_id).push([q.text, JSON.parse(q.options), q.answer, q.explanation]);
  }
  return qLessons.all().map(l => ({ id: l.id, sub: l.subject, name: l.name, level: l.level, desc: l.description, q: byLesson.get(l.id) || [] }));
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const json = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
const readBody = req => new Promise((ok, no) => { let s = ''; req.on('data', c => { s += c; if (s.length > 1e5) { no(new Error('too big')); req.destroy(); } }); req.on('end', () => ok(s)); req.on('error', no); });

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/lessons' && req.method === 'GET') return json(res, 200, getLessons());
    if (url.pathname === '/api/stats' && req.method === 'GET') return json(res, 200, qStats.get());
    if (url.pathname === '/api/attempts' && req.method === 'POST') {
      let b; try { b = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
      const lid = +b.lesson_id, score = +b.score;
      const row = qLesson.get(lid);
      if (!row || !Number.isInteger(score) || score < 0 || score > row.total) return json(res, 400, { error: 'invalid' });
      insAttempt.run(lid, score, row.total, Math.round(score / row.total * 100));
      return json(res, 201, qStats.get());
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });
    let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[\/\\])+/, '');
    if (p.endsWith(path.sep)) p += 'index.html';
    const file = path.join(PUBLIC, p);
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) { console.error(e); json(res, 500, { error: 'server' }); }
}).listen(PORT, () => console.log(`Xhamhoc chạy tại http://localhost:${PORT}`));
