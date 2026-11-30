// Render 등 일부 호스트는 외부 IPv6 라우팅이 안 돼, smtp.gmail.com이 IPv6 주소로
// 잡히면 메일 연결이 ENETUNREACH로 실패한다. IPv4 우선 조회로 강제해 해결한다.
const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') dns.setDefaultResultOrder('ipv4first');

const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const path = require('path');
const bodyParser = require('body-parser');
const { execSync } = require('child_process');

const db = require('./database');

if (process.env.AUTO_SEED === '1') {
  try {
    if (db.__cloudMode && db.__syncFailed) {
      // 클라우드 동기화가 실패하면 로컬이 비어 보일 수 있다. 이때 시드를 돌리면
      // 클라우드의 실제 데이터를 덮어쓸 위험이 있으므로 안전하게 건너뛴다.
      console.warn('[startup] 클라우드 동기화 실패 — 데이터 보호를 위해 시드를 건너뜁니다');
    } else {
      const ops = db.prepare('SELECT COUNT(*) AS n FROM operators').get();
      if (ops.n === 0) {
        console.log('[startup] DB empty — running seed...');
        execSync('node seed.js', { stdio: 'inherit' });
      } else {
        console.log(`[startup] DB has ${ops.n} operators — skipping seed`);
      }
    }
  } catch (e) { console.error('[startup] auto-seed failed:', e.message); }
}

if (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_BASE_URL) {
  const url = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL).replace(/\/+$/, '');
  try {
    db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('public_base_url', ?, CURRENT_TIMESTAMP)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`).run(url);
    console.log(`[startup] public_base_url set to ${url}`);
  } catch (e) { console.error('[startup] public_base_url save failed:', e.message); }
}

const { router: authRoutes } = require('./routes/auth');
const superAdminRoutes = require('./routes/super_admin');
const adminRoutes = require('./routes/admin');
const publicRoutes = require('./routes/public');
const { attachAdmin } = require('./middleware/auth');
const { startEscalationWorker } = require('./services/escalation');

const app = express();
const PORT = process.env.PORT || 3000;
app.set('trust proxy', 1);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(cookieParser());
app.use(bodyParser.urlencoded({ extended: true, limit: '10mb' }));
app.use(bodyParser.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const DbSessionStore = require('./services/session_store');
app.use(session({
  store: new DbSessionStore(),       // 세션을 DB에 저장 → 서버 재시작/배포해도 로그인 유지
  secret: process.env.SESSION_SECRET || 'committee-dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  rolling: true,                     // 활동할 때마다 만료 시간 자동 연장
  cookie: { maxAge: 1000 * 60 * 60 * 24 * 30, httpOnly: true, sameSite: 'lax' }, // 30일
}));

app.use(attachAdmin);

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/about', (req, res) => res.sendFile(path.join(__dirname, 'about.html')));

app.use('/admin', authRoutes);
app.use('/admin/users', superAdminRoutes);
app.use('/admin', adminRoutes);
app.use('/', publicRoutes);

app.use((req, res) => res.status(404).render('public/error', { message: '페이지를 찾을 수 없습니다.' }));
app.use((err, req, res, next) => {
  console.error(err);
  // 이미 응답 헤더/본문이 나간 뒤라면(예: 리다이렉트 후 세션 저장 실패) 다시 쓰지 않는다.
  // 여기서 또 render를 하면 ERR_HTTP_HEADERS_SENT가 나고, 그게 프로세스를 죽여(502) 전체 서비스가 내려간다.
  if (res.headersSent) return next(err);
  res.status(500).render('public/error', { message: '서버 오류가 발생했습니다: ' + err.message });
});

// 마지막 안전망: Express 바깥(백그라운드 워커·타이머·DB 콜백 등)에서 처리 안 된 에러가 나도
// 프로세스를 죽이지 않고 로그만 남긴다. (Turso 순간 끊김 같은 블립이 서버 전체를 내려 502가 되던 구조 방지)
// Render가 어차피 재시작하지만, 죽었다 켜지는 사이 사용자는 502를 본다 → 살아있게 유지하는 쪽이 낫다.
process.on('unhandledRejection', (reason) => {
  console.error('[safety] 처리되지 않은 Promise 거부(무시하고 계속):', reason && reason.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[safety] 처리되지 않은 예외(무시하고 계속):', err && err.stack || err);
});

app.listen(PORT, () => {
  console.log(`▶ 위원회 자동화 플랫폼이 http://localhost:${PORT} 에서 실행중`);
  startEscalationWorker(`http://localhost:${PORT}`);
});
