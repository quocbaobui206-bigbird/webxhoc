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
// Cột source: 'web' = bài ngẫu nhiên lấy từ Open Trivia DB
if (!db.prepare('PRAGMA table_info(lessons)').all().some(c => c.name === 'source')) db.exec('ALTER TABLE lessons ADD COLUMN source TEXT');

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

const qLessons = db.prepare("SELECT id,subject,name,level,description,source FROM lessons ORDER BY CASE WHEN source='sgk' THEN 0 ELSE 1 END, id");
const qQuestions = db.prepare('SELECT lesson_id,text,options,answer,explanation FROM questions ORDER BY lesson_id,position');
// Bài theo sách giáo khoa (data/sgk/*.json): luôn đồng bộ theo file, không bị thay sau khi làm xong
{
  const dir = path.join(__dirname, 'data', 'sgk');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort() : [];
  const selL = db.prepare('SELECT id FROM lessons WHERE id=?');
  const insL = db.prepare("INSERT INTO lessons(id,subject,name,level,description,source) VALUES(?,?,?,?,?,'sgk')");
  const updL = db.prepare("UPDATE lessons SET subject=?,name=?,level=?,description=?,source='sgk' WHERE id=?");
  const delQ = db.prepare('DELETE FROM questions WHERE lesson_id=?');
  const insQ = db.prepare('INSERT INTO questions(lesson_id,position,text,options,answer,explanation) VALUES(?,?,?,?,?,?)');
  let n = 0;
  db.exec('BEGIN');
  for (const f of files) {
    for (const l of JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) {
      const level = 'Học kì ' + l.term;
      if (selL.get(l.id)) updL.run(l.subject, l.name, level, l.desc, l.id); else insL.run(l.id, l.subject, l.name, level, l.desc);
      delQ.run(l.id);
      l.questions.forEach((q, i) => insQ.run(l.id, i, q.text, JSON.stringify(q.options), q.answer, q.explain ?? ''));
      n++;
    }
  }
  db.exec('COMMIT');
  if (n) console.log(`Đồng bộ ${n} bài sách giáo khoa`);
}

const qLesson = db.prepare('SELECT total FROM (SELECT COUNT(*) total FROM questions WHERE lesson_id=?) WHERE total>0');
const insAttempt = db.prepare('INSERT INTO attempts(lesson_id,score,total,pct) VALUES(?,?,?,?)');
const qStats = db.prepare('SELECT COUNT(*) attempts, COALESCE(MAX(pct),0) best FROM attempts');

function getLessons() {
  const byLesson = new Map();
  for (const q of qQuestions.all()) {
    if (!byLesson.has(q.lesson_id)) byLesson.set(q.lesson_id, []);
    byLesson.get(q.lesson_id).push([q.text, JSON.parse(q.options), q.answer, q.explanation]);
  }
  return qLessons.all().map(l => ({ id: l.id, sub: l.subject, name: l.name, level: l.level, desc: l.description, source: l.source, q: byLesson.get(l.id) || [] }));
}

// ---- Bài ngẫu nhiên từ Open Trivia DB (https://opentdb.com, CC BY-SA 4.0, tiếng Anh) ----
const CATEGORY = {
  'Toán': 19, 'Ngữ văn': 10, 'Tiếng Anh': 9, 'Khoa học': 17, 'Vật lý': 17, 'Hóa học': 17, 'Sinh học': 17,
  'Giáo dục công dân': 9, 'Lịch sử': 23, 'Địa lí': 22, 'Tin học': 18, 'Công nghệ': 30,
  'Giáo dục thể chất': 21, 'Âm nhạc': 12, 'Mĩ thuật': 25 };
// Kho câu hỏi đã dịch sẵn (data/bank.json): ưu tiên dùng, không cần mạng hay API key
let BANK = {};
try { BANK = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'bank.json'), 'utf8')); } catch (e) { console.warn('Không đọc được data/bank.json:', e.message); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
let chain = Promise.resolve(), lastCall = 0;
// Open Trivia DB giới hạn 1 yêu cầu / 5 giây / IP nên xếp hàng các yêu cầu
function fetchTrivia(cat, amount) {
  const p = chain.then(async () => {
    for (let i = 0; i < 2; i++) {
      const wait = lastCall + 5500 - Date.now();
      if (wait > 0) await sleep(wait);
      lastCall = Date.now();
      const r = await fetch(`https://opentdb.com/api.php?amount=${amount}&category=${cat}&type=multiple&encode=url3986`, { signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      if (j.response_code === 0) return j.results;
      if (j.response_code !== 5) throw new Error('opentdb code ' + j.response_code);
    }
    throw new Error('opentdb rate limit');
  });
  chain = p.catch(() => {});
  return p;
}
const dec = decodeURIComponent;
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const insWeb = db.prepare("INSERT INTO lessons(id,subject,name,level,description,source) VALUES((SELECT MAX(999,COALESCE(MAX(id),0))+1 FROM lessons),?,?,?,?,'web') RETURNING id");
const updWeb = db.prepare("UPDATE lessons SET name=?, description=?, level='Ngẫu nhiên', source='web' WHERE id=?");
const delQs = db.prepare('DELETE FROM questions WHERE lesson_id=?');
const qSource = db.prepare('SELECT subject,source FROM lessons WHERE id=?');
const iqWeb = db.prepare('INSERT INTO questions(lesson_id,position,text,options,answer,explanation) VALUES(?,?,?,?,?,?)');

// Dịch câu hỏi sang tiếng Việt: dùng Claude (ANTHROPIC_API_KEY) hoặc Gemini miễn phí (GEMINI_API_KEY).
// Giữ nguyên tên riêng, thuật ngữ, công thức; thứ tự đáp án không đổi nên chỉ số đáp án đúng vẫn đúng.
async function translateQuestions(items) {
  const claudeKey = process.env.ANTHROPIC_API_KEY, geminiKey = process.env.GEMINI_API_KEY;
  if (!claudeKey && !geminiKey) return null;
  const prompt = 'Dịch các câu hỏi trắc nghiệm sau sang tiếng Việt tự nhiên. Giữ nguyên tên riêng, thuật ngữ chuyên môn (có thể để tiếng Anh trong ngoặc), công thức, số liệu, ký hiệu. ' +
    'Giữ nguyên số lượng và thứ tự các đáp án. Chỉ trả về một mảng JSON [{"q":"...","options":["..."]}], không giải thích.\n\n' + JSON.stringify(items);
  let text;
  if (claudeKey) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { 'x-api-key': claudeKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.TRANSLATE_MODEL || 'claude-haiku-5-5', max_tokens: 4000, messages: [{ role: 'user', content: prompt }] }) });
    if (!r.ok) throw new Error('claude http ' + r.status);
    text = (await r.json()).content.map(c => c.text || '').join('');
  } else {
    const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { 'x-goog-api-key': geminiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } }) });
    if (!r.ok) throw new Error('gemini http ' + r.status);
    text = ((await r.json()).candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  }
  const out = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
  if (!Array.isArray(out) || out.length !== items.length || out.some((o, i) => !o.q || !Array.isArray(o.options) || o.options.length !== items[i].options.length)) throw new Error('translate bad shape');
  return out;
}

// Tạo bài ngẫu nhiên mới; nếu có lessonId thì xóa câu hỏi cũ và thay bằng bài khác (giữ id để không mất lịch sử điểm)
async function makeWebLesson(subject, lessonId) {
  let items, translated = false;
  const pool = Array.isArray(BANK[subject]) ? BANK[subject] : [];
  if (pool.length >= 5) {
    items = shuffle(pool.slice()).slice(0, 5).map(([q, c, w]) => {
      const options = shuffle([c, ...w]);
      return { q, options, answer: options.indexOf(c) };
    });
    translated = true;
  } else {
    const results = await fetchTrivia(CATEGORY[subject], 5);
    items = results.map(r => {
      const correct = dec(r.correct_answer);
      const options = shuffle([correct, ...r.incorrect_answers.map(dec)]);
      return { q: dec(r.question), options, answer: options.indexOf(correct) };
    });
    if (subject !== 'Tiếng Anh') {
      try {
        const vi = await translateQuestions(items.map(({ q, options }) => ({ q, options })));
        if (vi) { items = items.map((it, i) => ({ q: vi[i].q, options: vi[i].options, answer: it.answer })); translated = true; }
      } catch (e) { console.error('Dịch lỗi, giữ tiếng Anh:', e.message); }
    }
  }
  const name = 'Ngẫu nhiên: ' + subject;
  const desc = 'Câu hỏi lấy từ Open Trivia DB (CC BY-SA 4.0)' + (translated ? ', đã dịch sang tiếng Việt.' : ', bằng tiếng Anh.') + ' Làm xong bài này sẽ được thay bằng bài khác.';
  db.exec('BEGIN');
  try {
    if (lessonId) { delQs.run(lessonId); updWeb.run(name, desc, lessonId); }
    else lessonId = insWeb.get(subject, name, 'Ngẫu nhiên', desc).id;
    items.forEach((it, i) => iqWeb.run(lessonId, i, it.q, JSON.stringify(it.options), it.answer, 'Đáp án đúng: ' + it.options[it.answer]));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return getLessons().find(l => l.id === lessonId);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const json = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
const readBody = req => new Promise((ok, no) => { let s = ''; req.on('data', c => { s += c; if (s.length > 1e5) { no(new Error('too big')); req.destroy(); } }); req.on('end', () => ok(s)); req.on('error', no); });

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/lessons' && req.method === 'GET') return json(res, 200, getLessons());
    if (url.pathname === '/api/stats' && req.method === 'GET') return json(res, 200, qStats.get());
    if (url.pathname === '/api/random' && req.method === 'POST') {
      let b; try { b = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
      const subject = b.subject in CATEGORY ? b.subject : Object.keys(CATEGORY)[Math.floor(Math.random() * Object.keys(CATEGORY).length)];
      try { return json(res, 201, await makeWebLesson(subject)); } catch (e) { console.error(e.message); return json(res, 502, { error: 'Không lấy được bài từ web, thử lại sau vài giây.' }); }
    }
    const rep = url.pathname.match(/^\/api\/lessons\/(\d+)\/replace$/);
    if (rep && req.method === 'POST') {
      const row = qSource.get(+rep[1]);
      if (!row) return json(res, 404, { error: 'Không có bài này.' });
      if (row.source === 'sgk') return json(res, 400, { error: 'Bài sách giáo khoa không bị thay.' });
      try { return json(res, 200, await makeWebLesson(row.subject, +rep[1])); } catch (e) { console.error(e.message); return json(res, 502, { error: 'Không lấy được bài từ web, thử lại sau vài giây.' }); }
    }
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
