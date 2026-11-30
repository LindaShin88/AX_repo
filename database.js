const Database = require('libsql');
const path = require('path');
const fs = require('fs');

const DB_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });

// startup 중 순간적 Turso 연결끊김에도 프로세스가 죽지 않도록 쓰는 동기 유틸.
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (e) {}
}
// 부팅 시 원격 쓰기(스키마/마이그레이션)를 감싼다: 실패해도 서버는 뜨게 하고, 순간 블립은 재시도로 자가치유.
// (읽기는 로컬 복제본이라 안전 — 원격 쓰기만 끊김 영향. '사소한 DB 블립이 프로세스를 죽이던 구조' 방지)
function safeStartup(label, fn, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try { fn(); return true; }
    catch (e) {
      const last = attempt === retries;
      console.error(`[db] startup '${label}' ${last ? '실패(계속 진행)' : '재시도 ' + (attempt + 1)}:`, e && e.message);
      if (last) return false;
      sleepSync(400 * (attempt + 1));
    }
  }
  return false;
}

const DB_FILE = path.join(DB_DIR, 'committee.db');
const TURSO_URL = process.env.TURSO_DATABASE_URL;
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN;

let db;
if (TURSO_URL) {
  // 클라우드(Turso) 임베디드 복제 모드.
  // 쓰기는 클라우드 원본 DB로 즉시 전송되어 영구 보존되고(재배포·재시작에도 안 사라짐),
  // 읽기는 로컬 복제본에서 처리한다. Render 무료 플랜의 임시 디스크 문제를 해결한다.
  db = new Database(DB_FILE, {
    syncUrl: TURSO_URL,
    authToken: TURSO_TOKEN,
    syncInterval: 60,
  });
  // 초기 동기화: 순간 끊김이면 몇 번 재시도(복제본을 최신으로 맞춰 이후 스키마 작업 실패 확률을 낮춤).
  db.__syncFailed = !safeStartup('sync', () => db.sync(), 3);
  db.__cloudMode = true;
  console.log('[db] Turso 클라우드 연결됨 (임베디드 복제) — 데이터가 영구 보존됩니다');
} else {
  // 로컬 파일 모드 (개발용 / 클라우드 미설정).
  db = new Database(DB_FILE);
  try { db.pragma('journal_mode = WAL'); } catch (e) {}
  db.__cloudMode = false;
  db.__syncFailed = false;
  console.log('[db] 로컬 SQLite 파일 사용 (TURSO_DATABASE_URL 미설정)');
}
try { db.pragma('foreign_keys = ON'); } catch (e) {}

const schema = `
CREATE TABLE IF NOT EXISTS operators (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    department TEXT,
    email TEXT UNIQUE,
    role TEXT DEFAULT 'operator' CHECK(role IN ('super_admin','operator')),
    status TEXT DEFAULT 'pending' CHECK(status IN ('pending','active','rejected','disabled')),
    approved_by INTEGER,
    approved_at DATETIME,
    rejection_reason TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS committees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT,
    operator_id INTEGER NOT NULL,
    quorum INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (operator_id) REFERENCES operators(id)
);

CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    committee_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    email TEXT,
    phone TEXT,
    type TEXT NOT NULL CHECK(type IN ('faculty','staff','student','external')),
    sabun TEXT,
    role TEXT,
    affiliation TEXT,
    timetable_cache TEXT,
    timetable_fetched_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (committee_id) REFERENCES committees(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS meetings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    committee_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    location TEXT,
    duration_minutes INTEGER DEFAULT 60,
    status TEXT DEFAULT 'scheduling' CHECK(status IN ('scheduling','confirmed','completed','cancelled')),
    confirmed_slot_id INTEGER,
    minutes_text TEXT,
    pdf_path TEXT,
    schedule_constraints TEXT,
    notify_channels TEXT DEFAULT 'email,sms',
    ars_after_minutes INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    confirmed_at DATETIME,
    completed_at DATETIME,
    FOREIGN KEY (committee_id) REFERENCES committees(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS meeting_slots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id INTEGER NOT NULL,
    start_time DATETIME NOT NULL,
    end_time DATETIME NOT NULL,
    suggested_score REAL DEFAULT 0,
    FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS slot_responses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slot_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    response TEXT NOT NULL CHECK(response IN ('available','unavailable','maybe')),
    auto_filled INTEGER DEFAULT 0,
    note TEXT,
    responded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (slot_id) REFERENCES meeting_slots(id) ON DELETE CASCADE,
    FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE CASCADE,
    UNIQUE(slot_id, member_id)
);

CREATE TABLE IF NOT EXISTS member_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id INTEGER NOT NULL,
    meeting_id INTEGER NOT NULL,
    token TEXT UNIQUE NOT NULL,
    purpose TEXT NOT NULL CHECK(purpose IN ('availability','signature')),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    used_at DATETIME,
    FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE CASCADE,
    FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS signatures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id INTEGER NOT NULL,
    member_id INTEGER NOT NULL,
    signature_data TEXT NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    signed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
    FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE CASCADE,
    UNIQUE(meeting_id, member_id)
);

CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id INTEGER NOT NULL,
    member_id INTEGER,
    type TEXT NOT NULL,
    channel TEXT DEFAULT 'email',
    subject TEXT,
    content TEXT,
    sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
    FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 교직원 주소록(엑셀 업로드). 위원 추가 시 이메일·소속 자동채움 / 동명이인(소속) 구분에 쓴다.
-- 한 번 올리면 전체를 교체(덮어쓰기)하는 "스냅샷" 테이블.
CREATE TABLE IF NOT EXISTS directory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    name_norm TEXT,           -- 공백 제거한 이름(조회용)
    email TEXT,               -- 기본이메일
    email_id TEXT,            -- 로그인 ID(사번 유사)
    gubun TEXT,               -- 교원/직원 구분
    jikgup TEXT,              -- 직급
    org TEXT,                 -- 조직 전체 경로
    dept TEXT,                -- 조직 마지막 칸(학과/트랙)
    tel TEXT,                 -- 사내 전화
    mobile TEXT,              -- 휴대폰
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_members_committee ON members(committee_id);
CREATE INDEX IF NOT EXISTS idx_meetings_committee ON meetings(committee_id);
CREATE INDEX IF NOT EXISTS idx_slots_meeting ON meeting_slots(meeting_id);
CREATE INDEX IF NOT EXISTS idx_responses_slot ON slot_responses(slot_id);
CREATE INDEX IF NOT EXISTS idx_tokens_token ON member_tokens(token);
CREATE INDEX IF NOT EXISTS idx_directory_name ON directory(name);
CREATE INDEX IF NOT EXISTS idx_directory_name_norm ON directory(name_norm);
`;

// 스키마는 전부 CREATE TABLE/INDEX IF NOT EXISTS라 몇 번 돌려도 안전 → 블립 시 재시도.
safeStartup('schema', () => db.exec(schema), 2);

function ensureColumn(table, column, def) {
  // Turso 임베디드 복제본: 읽기(PRAGMA)=로컬, 쓰기(ALTER)=원격.
  // 원격엔 이미 컬럼이 있는데 로컬 복제본이 아직 반영 못 하면 ALTER가 "duplicate column"으로
  // throw → startup에서 프로세스가 죽어 502 무한 재시작이 된다. 순간 연결끊김도 마찬가지.
  // 컬럼 추가 실패로 서버 전체가 죽지 않도록 반드시 감싼다(사소한 DB 블립이 프로세스를 죽이던 구조 방지).
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (cols.find(c => c.name === column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  } catch (e) {
    if (!/duplicate column/i.test(e && e.message || '')) {
      console.warn(`[db] ensureColumn(${table}.${column}) 건너뜀:`, e && e.message);
    }
  }
}
ensureColumn('meetings', 'schedule_constraints', 'TEXT');
ensureColumn('meetings', 'notify_channels', "TEXT DEFAULT 'email,sms'");
ensureColumn('meetings', 'ars_after_minutes', 'INTEGER DEFAULT 0');
ensureColumn('member_tokens', 'last_sms_at', 'DATETIME');
ensureColumn('member_tokens', 'ars_called_at', 'DATETIME');
ensureColumn('members', 'timetable_image_path', 'TEXT');
ensureColumn('members', 'timetable_source', "TEXT");
ensureColumn('operators', 'email', 'TEXT');
ensureColumn('operators', 'role', "TEXT DEFAULT 'operator'");
ensureColumn('operators', 'status', "TEXT DEFAULT 'active'");
ensureColumn('operators', 'approved_by', 'INTEGER');
ensureColumn('operators', 'approved_at', 'DATETIME');
ensureColumn('operators', 'rejection_reason', 'TEXT');
ensureColumn('operators', 'mail_sender_name', 'TEXT');
ensureColumn('operators', 'privacy_consent_at', 'DATETIME');      // 개인정보 수집·이용 동의 일시
ensureColumn('operators', 'privacy_consent_version', 'TEXT');     // 동의한 방침 버전

ensureColumn('members', 'timetable_meta', 'TEXT');

ensureColumn('meetings', 'uploaded_minutes_path', 'TEXT');
ensureColumn('meetings', 'uploaded_minutes_original_name', 'TEXT');
ensureColumn('meetings', 'uploaded_minutes_uploaded_at', 'DATETIME');
// 업로드한 회의록 파일 "원본 바이트"를 DB에 영구 보관한다.
// Render의 임시 디스크는 재배포/재시작 때 지워지지만, DB(Turso)는 영구 보존되므로
// 디스크가 비면 이 blob에서 파일을 다시 만들어낸다(= 미리보기/다운로드/최종 PDF 복구).
ensureColumn('meetings', 'uploaded_minutes_blob', 'BLOB');
ensureColumn('meetings', 'final_pdf_path', 'TEXT');
ensureColumn('meetings', 'final_pdf_generated_at', 'DATETIME');
ensureColumn('meetings', 'group_token', 'TEXT'); // 공유 투표 링크용 짧은 코드
ensureColumn('meetings', 'signature_targets', 'TEXT'); // 공통 서명 링크에 보일 대상(선택한 member id JSON 배열)
ensureColumn('directory', 'gubun', 'TEXT'); // 교원/직원 구분(엑셀 '구분' 열)
ensureColumn('meeting_slots', 'label', 'TEXT'); // 직접 입력 시 날짜별 메모(예: "교원인사위 종료 이후") — 투표 화면에 표시
ensureColumn('members', 'sort_order', 'INTEGER'); // 운영자가 지정하는 위원 표시 순서(작을수록 위). NULL이면 기존 기본순서

function migrateMemberTypes() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='members'").get();
  if (!row || !row.sql.includes("'internal'")) return;
  db.exec(`
    BEGIN;
    CREATE TABLE members_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      committee_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      type TEXT NOT NULL CHECK(type IN ('faculty','staff','student','external')),
      sabun TEXT,
      role TEXT,
      affiliation TEXT,
      timetable_cache TEXT,
      timetable_fetched_at DATETIME,
      timetable_image_path TEXT,
      timetable_source TEXT,
      timetable_meta TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (committee_id) REFERENCES committees(id) ON DELETE CASCADE
    );
    INSERT INTO members_new (id, committee_id, name, email, phone, type, sabun, role, affiliation,
                             timetable_cache, timetable_fetched_at, timetable_image_path, timetable_source, timetable_meta, created_at)
    SELECT id, committee_id, name, email, phone,
           CASE WHEN type = 'internal' AND sabun IS NOT NULL AND sabun != '' THEN 'faculty'
                WHEN type = 'internal' THEN 'staff'
                ELSE 'external' END,
           sabun, role, affiliation,
           timetable_cache, timetable_fetched_at, timetable_image_path, timetable_source, timetable_meta, created_at
    FROM members;
    DROP TABLE members;
    ALTER TABLE members_new RENAME TO members;
    CREATE INDEX IF NOT EXISTS idx_members_committee ON members(committee_id);
    COMMIT;
  `);
  console.log('[db migration] members.type CHECK constraint relaxed to (faculty/staff/student/external).');
}
// 이 마이그레이션은 보통 no-op(이미 완료)이지만, 혹시 실행 중 블립이 나도 부팅은 지켜준다.
safeStartup('migrateMemberTypes', migrateMemberTypes, 1);

module.exports = db;
