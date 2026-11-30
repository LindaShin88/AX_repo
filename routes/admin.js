const express = require('express');
const bcrypt = require('bcrypt');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../database');
const { requireAdmin, requireSuperAdmin } = require('../middleware/auth');
const { parseUploadedFile } = require('../services/timetable_parser');
const { fetchTimetableRaw, fcEventsToTimetable } = require('../services/timetable');
const hansungOc = require('../services/hansung_oc');
const hansungDirectory = require('../services/hansung_directory');
const mailer = require('../services/mailer');
const minutesStore = require('../services/minutes_store');
const directoryImport = require('../services/directory_import');

// 교직원 주소록 엑셀 업로드용 (메모리 보관 — 파싱 후 DB에 넣으므로 디스크 저장 불필요)
const directoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

// 알림 content 끝에 붙은 "[발송상태: ...]" 꼬리표를 파싱해, 화면에서 뱃지로 보여줄 수 있게
// sendStatus 로 분리하고 본문에서는 그 꼬리표를 떼어낸다.
//  - "발송 OK ..."  -> { ok: true }
//  - "실패: ..."    -> { ok: false, detail }
//  - 그 외          -> { ok: null, note }
function parseSendStatus(n) {
  const content = String(n.content || '');
  const m = content.match(/\[발송상태:\s*([\s\S]*)\]\s*$/);
  if (!m) { n.sendStatus = null; return n; }
  const s = m[1].trim();
  if (s.startsWith('발송 OK')) n.sendStatus = { ok: true };
  else if (s.startsWith('실패')) n.sendStatus = { ok: false, detail: s.replace(/^실패:\s*/, '') };
  else n.sendStatus = { ok: null, note: s };
  n.content = content.slice(0, m.index).replace(/\s+$/, '');
  return n;
}

// 교원 시간표 임시 크롤 캐시: "+ 위원 추가" 전 미리보기(preview)에서 긁은 결과를
// 실제 추가(commit) 때 재사용해 이중 크롤을 피한다. 5분 지나면 폐기.
const facultyCrawlCache = new Map();
function cacheFacultyCrawl(key, data) {
  facultyCrawlCache.set(key, { at: Date.now(), ...data });
  for (const [k, v] of facultyCrawlCache) {
    if (Date.now() - v.at > 5 * 60 * 1000) facultyCrawlCache.delete(k);
  }
}

// ── 위원 시간표 주간 매트릭스 ────────────────────────────────────────────────
// 위원회 상세 화면에서 "회의 일정을 잡기 전에" 빈 시간대를 한눈에 보기 위한 집계.
// DB에 이미 캐시된 시간표(timetable_cache)만 사용하므로 크롤링 없이 즉시 계산된다.
const MATRIX_DAYS = [1, 2, 3, 4, 5];                              // 월~금
const MATRIX_DAY_LABELS = { 1: '월', 2: '화', 3: '수', 4: '목', 5: '금' };
// 매트릭스 시간대: 기본은 주간(09:00~18:00, 칸 09~17시). 야간 수업이 있는 위원이 있을 때만
// 그 수업이 끝나는 시각까지(최대 22:00~23:00 칸) 자동으로 늘려서 야간까지 표시한다.
const MATRIX_HOUR_START = 9;
const MATRIX_DAY_END_HOUR = 17;    // 야간이 없으면 여기까지(마지막 칸 17:00~18:00)
const MATRIX_NIGHT_MAX_HOUR = 22;  // 야간이 있으면 최대 여기까지(22:00~23:00)

function buildTimetableMatrix(members) {
  const parsed = members.map(m => {
    let tt = [];
    if (m.timetable_cache) {
      try { const a = JSON.parse(m.timetable_cache); if (Array.isArray(a)) tt = a; } catch (e) {}
    }
    return { id: m.id, name: m.name, type: m.type, tt };
  });
  const withData = parsed.filter(p => p.tt.length > 0);
  const noData = parsed.filter(p => p.tt.length === 0);

  // 야간 수업(18:00 이후 종료)이 하나라도 있으면 그 끝 시각까지 칸을 늘린다. 없으면 주간까지만.
  let maxEndMin = 0;
  for (const p of withData) {
    for (const cls of p.tt) {
      const [eh, em] = String(cls.end).split(':').map(Number);
      if (!isNaN(eh)) maxEndMin = Math.max(maxEndMin, eh * 60 + (em || 0));
    }
  }
  let lastHour = MATRIX_DAY_END_HOUR;
  if (maxEndMin > 18 * 60) {
    lastHour = Math.min(MATRIX_NIGHT_MAX_HOUR, Math.floor((maxEndMin - 1) / 60));
  }
  const MATRIX_HOURS = [];
  for (let h = MATRIX_HOUR_START; h <= lastHour; h++) MATRIX_HOURS.push(h);

  const cells = {};
  for (const day of MATRIX_DAYS) {
    cells[day] = {};
    for (const h of MATRIX_HOURS) {
      const cellStart = h * 60;
      const cellEnd = (h + 1) * 60;
      const busy = [];
      for (const p of withData) {
        let conflict = null;
        for (const cls of p.tt) {
          if (cls.day !== day) continue;
          const [sh, sm] = String(cls.start).split(':').map(Number);
          const [eh, em] = String(cls.end).split(':').map(Number);
          if (isNaN(sh) || isNaN(eh)) continue;
          const cs = sh * 60 + (sm || 0);
          const ce = eh * 60 + (em || 0);
          if (cellStart < ce && cellEnd > cs) { conflict = cls; break; }
        }
        if (conflict) busy.push({ name: p.name, title: conflict.title || '수업' });
      }
      cells[day][h] = busy;
    }
  }
  return {
    days: MATRIX_DAYS,
    dayLabels: MATRIX_DAY_LABELS,
    hours: MATRIX_HOURS,
    cells,
    totalWithData: withData.length,
    totalMembers: parsed.length,
    noDataNames: noData.map(p => p.name),
  };
}

const UPLOAD_DIR = path.join(__dirname, '..', 'data', 'timetables');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9가-힣._-]/g, '_');
      cb(null, `member_${req.params.memberId}_${Date.now()}_${safe}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
});

const MINUTES_DIR = path.join(__dirname, '..', 'data', 'uploaded_minutes');
if (!fs.existsSync(MINUTES_DIR)) fs.mkdirSync(MINUTES_DIR, { recursive: true });
const ALLOWED_MINUTES_EXT = new Set(['.pdf', '.hwp', '.hwpx']);

function decodeOriginalName(name) {
  if (!name) return name;
  try {
    const fixed = Buffer.from(name, 'latin1').toString('utf8');
    if (!/[�]/.test(fixed)) return fixed;
  } catch (e) {}
  return name;
}

const minutesUpload = multer({
  storage: multer.diskStorage({
    destination: MINUTES_DIR,
    filename: (req, file, cb) => {
      file.originalname = decodeOriginalName(file.originalname);
      const ext = path.extname(file.originalname).toLowerCase();
      const base = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9가-힣._-]/g, '_');
      cb(null, `meeting_${req.params.id}_${Date.now()}_${base}${ext}`);
    },
  }),
  limits: { fileSize: 30 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    file.originalname = decodeOriginalName(file.originalname);
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_MINUTES_EXT.has(ext)) return cb(null, true);
    cb(new Error('PDF 또는 한글(.hwp/.hwpx) 파일만 업로드 가능합니다.'));
  },
});
const { suggestTopSlots, defaultConstraints } = require('../services/scheduler');
const { getTimetable, getTimetableImageUrl, DAY_KO } = require('../services/timetable');
const notify = require('../services/notify');
const { generateMinutesPDF } = require('../services/pdf');
const { generateFinalSignedPDF } = require('../services/finalpdf');
const { manualArsTrigger } = require('../services/escalation');
const { getOperatorStats, getMeetingProgress } = require('../services/stats');

const router = express.Router();

function normalizeDate(s) {
  if (!s) return '';
  const m = String(s).replace(/\./g, '-').replace(/\//g, '-').match(/^(\d{4})-(\d{1,2})-(\d{1,2})\.?$/);
  if (!m) return '';
  return `${m[1]}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`;
}

function parseTimeToken(s) {
  const m = String(s).trim().match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!m) return null;
  const h = parseInt(m[1]);
  const mins = m[2] ? parseInt(m[2]) : 0;
  if (h < 0 || h > 23 || mins < 0 || mins > 59) return null;
  return { h, m: mins };
}

// 직접 입력 한 줄을 파싱한다. 날짜 뒤에 (금)·요일·괄호 메모가 붙어 있어도 날짜/시간을 인식하고,
// 괄호(또는 괄호 없이 쓴) 메모는 label로 보존해 투표 화면에 그대로 띄운다. 기존 양식도 그대로 동작.
// 반환: { 'YYYY-MM-DD': [{ h, m, label }], ... }  (같은 날짜 여러 줄은 덮어쓰지 않고 누적)
function parseDateOverrides(text, morningHours = [], afternoonHours = []) {
  if (!text) return {};
  const result = {};
  const plain = (arr) => arr.map((x) => ({ h: x.h, m: x.m }));
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    // 1) 맨 앞 날짜 토큰(뒤에 (금) 등이 바로 붙어 있어도 됨)
    const dm = t.match(/^(\d{4})[-.\/](\d{1,2})[-.\/](\d{1,2})\.?/);
    if (!dm) continue;
    const date = normalizeDate(`${dm[1]}-${dm[2]}-${dm[3]}`);
    if (!date) continue;
    let rest = t.slice(dm[0].length);
    // 2) 괄호 안 메모 추출(요일 한 글자만 든 괄호는 제외 → 시스템이 요일을 자동으로 보여줌)
    const memos = [];
    rest = rest.replace(/[\(（]([^\)）]*)[\)）]/g, (whole, inner) => {
      const s = String(inner).trim();
      if (s && !/^[월화수목금토일]$/.test(s)) memos.push(s);
      return ' ';
    });
    // 3) 날짜 바로 뒤 구분자(: 등) 제거
    rest = rest.replace(/^\s*[:：]?\s*/, '');
    // 4) 토큰별로 시간/키워드/메모 분리
    let times = [];
    let keyword = null;
    const leftover = [];
    for (const tok of rest.split(/[\s,]+/).filter(Boolean)) {
      if (/^(오전|am|morning)$/i.test(tok)) { keyword = 'morning'; continue; }
      if (/^(오후|pm|afternoon)$/i.test(tok)) { keyword = 'afternoon'; continue; }
      if (/^(종일|all|allday|all-day|전체)$/i.test(tok)) { keyword = 'all'; continue; }
      const tt = parseTimeToken(tok);
      if (tt) { times.push(tt); continue; }
      if (/^[월화수목금토일]$/.test(tok)) continue; // 괄호 없이 쓴 요일
      leftover.push(tok); // 괄호 없이 쓴 메모 단어
    }
    if (keyword === 'morning') times = plain(morningHours.length ? morningHours : [{ h: 9, m: 0 }, { h: 10, m: 0 }, { h: 11, m: 0 }]);
    else if (keyword === 'afternoon') times = plain(afternoonHours.length ? afternoonHours : [{ h: 13, m: 0 }, { h: 14, m: 0 }, { h: 15, m: 0 }, { h: 16, m: 0 }]);
    else if (keyword === 'all') times = plain([...morningHours, ...afternoonHours]);
    if (!times.length) continue;
    const label = [...memos, ...(leftover.length ? [leftover.join(' ')] : [])].join(' ').trim();
    // 5) 같은 날짜 누적(덮어쓰기 금지) + 같은 시각 중복 제거(먼저 온 메모 유지, 없으면 채움)
    if (!result[date]) result[date] = [];
    for (const tm of times) {
      const dup = result[date].find((x) => x.h === tm.h && x.m === tm.m);
      if (dup) { if (!dup.label && label) dup.label = label; continue; }
      result[date].push({ h: tm.h, m: tm.m, label: label || '' });
    }
  }
  return result;
}

router.use(requireAdmin);

router.get('/', (req, res) => {
  if (req.session.operator?.role === 'super_admin') return res.redirect('/admin/users');
  const opId = req.session.operatorId;
  const committees = db.prepare(`
    SELECT c.*,
           (SELECT COUNT(*) FROM members m WHERE m.committee_id = c.id) AS member_count,
           (SELECT COUNT(*) FROM meetings mt WHERE mt.committee_id = c.id) AS meeting_count,
           (SELECT COUNT(*) FROM meetings mt WHERE mt.committee_id = c.id AND mt.status = 'scheduling') AS active_count
    FROM committees c WHERE c.operator_id = ? ORDER BY c.created_at DESC
  `).all(opId);
  const recentMeetings = db.prepare(`
    SELECT mt.*, c.name AS committee_name
    FROM meetings mt JOIN committees c ON c.id = mt.committee_id
    WHERE c.operator_id = ? ORDER BY mt.created_at DESC LIMIT 8
  `).all(opId);
  const stats = getOperatorStats(opId);
  res.render('admin/dashboard', { committees, recentMeetings, stats });
});

router.get('/insights', (req, res) => {
  if (req.session.operator?.role === 'super_admin') return res.redirect('/admin/users');
  const stats = getOperatorStats(req.session.operatorId);
  res.render('admin/insights', { stats });
});

// ── 교직원 주소록 ────────────────────────────────────────────────────────────
// 엑셀로 교직원 명부를 올려 DB에 보관한다(현 단계: 저장 + 이름 검색 확인까지).
// 이후 위원 추가 화면의 이메일·소속 자동채움 / 동명이인 구분에 활용 예정.
router.get('/directory', requireSuperAdmin, (req, res) => {
  const total = db.prepare('SELECT COUNT(*) AS c FROM directory').get().c;
  const last = db.prepare('SELECT MAX(updated_at) AS t FROM directory').get().t;
  const facultyCount = db.prepare("SELECT COUNT(*) AS c FROM directory WHERE gubun = '교원'").get().c;
  const staffCount = db.prepare("SELECT COUNT(*) AS c FROM directory WHERE gubun = '직원'").get().c;
  // 동명이인(같은 이름 2명 이상) 수
  const dupeRow = db.prepare(`
    SELECT COUNT(*) AS c FROM (
      SELECT name FROM directory GROUP BY name HAVING COUNT(*) > 1
    )`).get();
  const q = (req.query.q || '').trim();
  let results = [];
  if (q) {
    const qn = directoryImport.normName(q);
    results = db.prepare(`
      SELECT name, email, email_id, gubun, jikgup, org, dept, tel
      FROM directory
      WHERE name_norm LIKE ? OR name LIKE ?
      ORDER BY name, dept LIMIT 50
    `).all('%' + qn + '%', '%' + q + '%');
  }
  res.render('admin/directory', {
    total,
    last,
    facultyCount,
    staffCount,
    dupeCount: dupeRow ? dupeRow.c : 0,
    q,
    results,
    uploaded: req.query.uploaded ? parseInt(req.query.uploaded, 10) : null,
    error: req.query.error || null,
  });
});

router.post('/directory/upload', requireSuperAdmin, directoryUpload.single('directory_file'), (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.redirect('/admin/directory?error=' + encodeURIComponent('파일이 선택되지 않았습니다.'));
  }
  let parsed;
  try {
    parsed = directoryImport.parseDirectory(req.file.buffer);
  } catch (e) {
    return res.redirect('/admin/directory?error=' + encodeURIComponent('엑셀을 읽지 못했습니다: ' + e.message));
  }
  const rows = parsed.rows;
  if (!rows.length) {
    return res.redirect('/admin/directory?error=' + encodeURIComponent('읽어들인 사람이 0명입니다. 파일을 확인하세요.'));
  }
  // 전체 교체(스냅샷). 기존 주소록을 비우고 새로 넣는다.
  try {
    db.exec('DELETE FROM directory');
    const cols = ['name', 'name_norm', 'email', 'email_id', 'gubun', 'jikgup', 'org', 'dept', 'tel', 'mobile'];
    const CHUNK = 80; // 한 번에 80행씩 묶어 INSERT (Turso 왕복 최소화)
    const onePlaceholder = '(' + cols.map(() => '?').join(',') + ')';
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const placeholders = slice.map(() => onePlaceholder).join(',');
      const vals = [];
      for (const r of slice) vals.push(r.name, r.name_norm, r.email, r.email_id, r.gubun, r.jikgup, r.org, r.dept, r.tel, r.mobile);
      db.prepare(`INSERT INTO directory (${cols.join(',')}) VALUES ${placeholders}`).run(...vals);
    }
  } catch (e) {
    console.error('[directory] 저장 실패:', e.message);
    return res.redirect('/admin/directory?error=' + encodeURIComponent('저장 중 오류가 발생했습니다: ' + e.message));
  }
  return res.redirect('/admin/directory?uploaded=' + rows.length);
});

// 이름이 "교원 동명이인"인지 빠르게 확인(시간표 선택 팝업을 띄울지 결정).
// 규칙: 같은 이름의 교원이 서로 다른 소속(dept)으로 2곳 이상 → 동명이인 → 팝업.
//       (소속이 같은 교원 중복 1건은 같은 사람 중복등록으로 보고 제외 — 예: 조용민)
router.get('/directory/dupe-check', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const name = String(req.query.name || '').trim();
  if (!name) return res.json({ isFacultyDupe: false, facultyDeptCount: 0, directoryEmpty: false });
  const total = db.prepare('SELECT COUNT(*) AS c FROM directory').get().c;
  if (!total) return res.json({ isFacultyDupe: false, facultyDeptCount: 0, directoryEmpty: true });
  const qn = directoryImport.normName(name);
  const row = db.prepare(`
    SELECT COUNT(DISTINCT dept) AS c FROM directory
    WHERE (name_norm = ? OR name = ?) AND gubun = '교원'
  `).get(qn, name);
  const facultyDeptCount = row ? row.c : 0;
  res.json({ isFacultyDupe: facultyDeptCount >= 2, facultyDeptCount, directoryEmpty: false });
});

router.get('/committees/new', (req, res) => {
  res.render('admin/committee_new');
});

router.post('/committees', (req, res) => {
  const { name, description, quorum } = req.body;
  const info = db.prepare(`
    INSERT INTO committees (name, description, operator_id, quorum) VALUES (?, ?, ?, ?)
  `).run(name, description || '', req.session.operatorId, parseInt(quorum) || 0);
  res.redirect(`/admin/committees/${info.lastInsertRowid}`);
});

router.get('/committees/:id', (req, res) => {
  const committee = db.prepare('SELECT * FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');
  const members = db.prepare('SELECT * FROM members WHERE committee_id = ? ORDER BY sort_order IS NULL, sort_order, type, id').all(committee.id);
  const meetings = db.prepare(`
    SELECT mt.*,
           (SELECT COUNT(*) FROM meeting_slots ms WHERE ms.meeting_id = mt.id) AS slot_count,
           (SELECT COUNT(DISTINCT sr.member_id) FROM slot_responses sr
              JOIN meeting_slots ms ON ms.id = sr.slot_id
              WHERE ms.meeting_id = mt.id) AS responded_count
    FROM meetings mt WHERE mt.committee_id = ? ORDER BY mt.created_at DESC
  `).all(committee.id);
  const syncResult = req.session.lastSyncResult && req.session.lastSyncResult.committeeId === committee.id ? req.session.lastSyncResult : null;
  if (syncResult && req.query.sync !== 'done') {
    delete req.session.lastSyncResult;
  }
  const autoCrawl = req.session.lastFacultyAutoCrawl && req.session.lastFacultyAutoCrawl.committeeId === committee.id
    ? req.session.lastFacultyAutoCrawl : null;
  if (autoCrawl) delete req.session.lastFacultyAutoCrawl;
  const directoryCount = db.prepare('SELECT COUNT(*) AS c FROM directory').get().c;
  const memberAutofill = req.session.lastMemberAutofill && req.session.lastMemberAutofill.committeeId === committee.id
    ? req.session.lastMemberAutofill : null;
  if (memberAutofill) delete req.session.lastMemberAutofill;
  const memberAddIssue = req.session.lastMemberAddIssue && req.session.lastMemberAddIssue.committeeId === committee.id
    ? req.session.lastMemberAddIssue : null;
  if (memberAddIssue) delete req.session.lastMemberAddIssue;
  const timetableMatrix = buildTimetableMatrix(members);
  res.render('admin/committee_detail', {
    committee, members, meetings, timetableMatrix,
    fromNewMeeting: req.query.from === 'new-meeting',
    syncResult,
    autoCrawl,
    memberAddIssue,
    directoryCount,
    memberAutofill,
    errFlag: req.query.err || null,
    dupName: req.query.dupname || null,
    committeeUpdated: req.query['committee-updated'] === '1',
    editedMemberId: req.query.edited ? parseInt(req.query.edited) : null,
    deletedMeeting: req.query['deleted-meeting'] || null,
  });
});

const VALID_MEMBER_TYPES = new Set(['faculty', 'staff', 'student', 'external']);

// 소속/학과명 느슨한 비교용(공백·가운뎃점·괄호·하이픈 제거).
function looseDept(s) {
  return String(s == null ? '' : s).replace(/[\s·.()[\]/|-]/g, '');
}

// 업로드한 교직원 주소록(directory)에서 이름으로 사람을 찾는다.
//  - 0명: null (자동채움 없음)
//  - 1명: 그 사람
//  - 2명+(동명이인): ① 위원 구분(교원/직원)으로 먼저 거른다 → 그 구분에 1명이면 확정
//                    ② 그래도 여럿이면 선택한 학과/소속과 비슷한 사람을 고르고,
//                    ③ 확신이 안 서면 null(잘못된 이메일 자동입력 방지 → 수동 입력)
//  예) "김은주"가 교원·직원 각 1명 → 교원 위원이면 교원 김은주(기획조정처)로 자동 확정.
function pickDirectoryRow(name, keptMajorNames, memberType) {
  const rows = db.prepare(`
    SELECT name, email, gubun, jikgup, org, dept, tel
    FROM directory WHERE name_norm = ? OR name = ?
  `).all(directoryImport.normName(name), name);
  if (rows.length === 0) return null;
  if (rows.length === 1) return rows[0];

  // ① 구분으로 좁히기: faculty→'교원', staff→'직원'. (student/external은 주소록 대상이 아니라 생략)
  const wantGubun = memberType === 'faculty' ? '교원'
                  : memberType === 'staff' ? '직원' : null;
  let pool = rows;
  if (wantGubun) {
    const byGubun = rows.filter(r => String(r.gubun || '').trim() === wantGubun);
    if (byGubun.length === 1) return byGubun[0];   // 그 구분에 딱 1명 → 바로 확정
    if (byGubun.length > 1) pool = byGubun;         // 같은 구분이 여럿이면 그 안에서 학과로 가린다
    // byGubun.length === 0 → 구분이 비었거나 다름 → 전체에서 학과 매칭을 시도
  }

  // ② 선택한 학과/소속과 비슷한 사람 고르기(교원 동명이인 등)
  if (keptMajorNames && keptMajorNames.length) {
    const keep = keptMajorNames.map(looseDept).filter(Boolean);
    const hit = pool.find(r => {
      const d = looseDept(r.dept);
      return d && keep.some(k => k.includes(d) || d.includes(k));
    });
    if (hit) return hit;
  }
  return null; // 동명이인인데 어느 쪽인지 확신 불가 → 자동채움 생략
}

// 주소록 정보로 멤버의 빈 칸(이메일/직위·직책/소속/전화)만 채운다.
// 규칙: 이메일=기본이메일(C), 직위·직책=직급(F), 소속=조직 마지막칸(G), 전화=사내 전화번호.
function autofillMemberFromDirectory(memberId, name, current, keptMajorNames, memberType) {
  try {
    const row = pickDirectoryRow(name, keptMajorNames, memberType);
    if (!row) return null;
    const sets = [], vals = [];
    if (!current.email && row.email) { sets.push('email = ?'); vals.push(row.email); }
    if (!current.role && row.jikgup) { sets.push('role = ?'); vals.push(row.jikgup); }
    if (!current.affiliation && row.dept) { sets.push('affiliation = ?'); vals.push(row.dept); }
    if (!current.phone && row.tel) { sets.push('phone = ?'); vals.push(row.tel); }
    if (sets.length) {
      vals.push(memberId);
      db.prepare(`UPDATE members SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    }
    return row;
  } catch (e) {
    console.error('[directory autofill] 실패:', e.message);
    return null;
  }
}

router.post('/committees/:id/members', async (req, res) => {
  const committee = db.prepare('SELECT id FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');

  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim();
  if (!name) return res.redirect(`/admin/committees/${req.params.id}?err=name-required`);

  // 중복 방지: 같은 위원회에 같은 이름의 위원이 이미 있으면 추가하지 않는다.
  // (현재 교원은 동명이인이 없다는 전제. 동명이인 확인 팝업은 추후 추가 예정)
  const dup = db.prepare('SELECT id FROM members WHERE committee_id = ? AND name = ?')
    .get(committee.id, name);
  if (dup) {
    return res.redirect(`/admin/committees/${req.params.id}?err=duplicate-member&dupname=${encodeURIComponent(name)}`);
  }

  let type = String(req.body.type || 'faculty').trim();
  if (!VALID_MEMBER_TYPES.has(type)) type = 'faculty';

  const phone = String(req.body.phone || '').trim() || null;
  const sabun = String(req.body.sabun || '').trim() || null;
  const role = String(req.body.role || '').trim() || null;
  const affiliation = String(req.body.affiliation || '').trim() || null;

  const info = db.prepare(`
    INSERT INTO members (committee_id, name, email, phone, type, sabun, role, affiliation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(committee.id, name, email, phone, type, sabun, role, affiliation);
  const memberId = info.lastInsertRowid;

  let facultyKeptMajorNames = null; // 교원 동명이인에서 운영자가 고른 학과명(주소록 매칭용)
  if (type === 'faculty') {
    const crawlKey = String(req.body._crawl_key || '');
    const keepMajors = String(req.body._keep_majors || '').split(',').map(s => s.trim()).filter(Boolean);
    const cached = crawlKey ? facultyCrawlCache.get(crawlKey) : null;
    const yearhakgi = cached ? cached.yearhakgi : hansungOc.dateToYearHakgi(new Date());
    try {
      let cacheEntries;
      if (cached) {
        cacheEntries = cached.cacheEntries;   // 미리보기에서 긁은 결과 재사용(이중 크롤 방지)
      } else {
        const result = await hansungOc.findProfessorClasses(yearhakgi, name, { concurrency: 6 });
        cacheEntries = result.timetable.map(e => ({
          day: e.day, start: e.start, end: e.end, title: e.title,
          location: e.location, bunban: e.bunban, major: e.major, majorCode: e.majorCode,
        }));
      }
      // 동명이인: 운영자가 팝업에서 고른 학과의 강의만 남긴다(선택이 있을 때만).
      let disamb = null;
      if (keepMajors.length) {
        const before = cacheEntries.length;
        const kept = cacheEntries.filter(e => keepMajors.includes(String(e.majorCode || e.major || '')));
        if (kept.length) { cacheEntries = kept; disamb = { fromCount: before, keptCount: kept.length }; }
      }
      // 최종 반영된 강의를 기준으로 학과/건수 재계산(배너·메타 표시용)
      const majorMap = new Map();
      for (const e of cacheEntries) {
        if (!e.major) continue;
        const key = e.majorCode || e.major;
        if (!majorMap.has(key)) majorMap.set(key, { code: e.majorCode, name: e.major, set: new Set() });
        majorMap.get(key).set.add(`${e.title}|${e.bunban || ''}`);
      }
      const matchedMajors = [...majorMap.values()].map(v => ({ code: v.code, name: v.name, classCount: v.set.size }));
      facultyKeptMajorNames = matchedMajors.map(m => m.name).filter(Boolean);
      const classCount = new Set(cacheEntries.map(e => `${e.majorCode || ''}|${e.title}|${e.bunban || ''}`)).size;
      const meta = {
        yearhakgi,
        crawledAt: new Date().toISOString(),
        matchedMajors,
        classCount,
        slotCount: cacheEntries.length,
        searchName: name,
        disambiguated: !!disamb,
        snapshotAt: hansungOc.snapshotGeneratedAt(yearhakgi),
      };
      db.prepare(`
        UPDATE members
           SET timetable_cache = ?, timetable_source = 'hansung_oc',
               timetable_fetched_at = CURRENT_TIMESTAMP, timetable_meta = ?
         WHERE id = ?
      `).run(JSON.stringify(cacheEntries), JSON.stringify(meta), memberId);
      req.session.lastFacultyAutoCrawl = {
        committeeId: committee.id, memberId, name,
        yearhakgi, matchedMajors,
        classCount, slotCount: cacheEntries.length,
        disambiguated: !!disamb, disamb,
      };
    } catch (err) {
      req.session.lastFacultyAutoCrawl = {
        committeeId: committee.id, memberId, name, yearhakgi,
        error: err.message,
      };
    } finally {
      if (crawlKey) facultyCrawlCache.delete(crawlKey);
    }
  }

  // 교직원 주소록에서 이메일·직급·소속·전화 자동 채움(비어있는 칸만).
  // 교원은 위에서 고른 학과명으로 동명이인을 가려 매칭한다.
  const autofillRow = autofillMemberFromDirectory(memberId, name, { email, role, affiliation, phone }, facultyKeptMajorNames, type);
  if (autofillRow) {
    const filled = [];
    if (!email && autofillRow.email) filled.push('이메일');
    if (!role && autofillRow.jikgup) filled.push('직급');
    if (!affiliation && autofillRow.dept) filled.push('소속');
    if (!phone && autofillRow.tel) filled.push('전화');
    if (filled.length) {
      req.session.lastMemberAutofill = { committeeId: committee.id, memberId, name, filled, dept: autofillRow.dept || '', email: autofillRow.email || '' };
    }
  }

  const newMember = db.prepare('SELECT * FROM members WHERE id = ?').get(memberId);
  const openMeetings = db.prepare(`
    SELECT * FROM meetings WHERE committee_id = ? AND status = 'scheduling'
  `).all(committee.id);
  const baseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
  const issued = [];
  for (const mt of openMeetings) {
    const meetingFull = db.prepare(`
      SELECT mt.*, c.name AS committee_name FROM meetings mt
      JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ?
    `).get(mt.id);
    const token = uuidv4();
    db.prepare(`INSERT INTO member_tokens (member_id, meeting_id, token, purpose) VALUES (?, ?, ?, 'availability')`)
      .run(memberId, mt.id, token);
    try { meetingFull.group_token = ensureGroupToken(mt.id); await notify.sendAvailabilityRequest(meetingFull, newMember, token, baseUrl); } catch (e) {}

    const slots = db.prepare('SELECT * FROM meeting_slots WHERE meeting_id = ?').all(mt.id);
    if (slots.length > 0) {
      const { getMemberTimetable } = require('../services/scheduler');
      const { busyAt } = require('../services/timetable');
      const tt = await getMemberTimetable(newMember, { referenceDate: new Date(mt.created_at) });
      if (tt && tt.length > 0) {
        const ins = db.prepare(`
          INSERT OR IGNORE INTO slot_responses (slot_id, member_id, response, auto_filled, note)
          VALUES (?, ?, ?, 1, ?)
        `);
        for (const sl of slots) {
          const conflict = busyAt(tt, sl.start_time, sl.end_time);
          if (conflict) {
            ins.run(sl.id, memberId, 'unavailable', `시간표 자동 인식: ${conflict.title} (${conflict.start}~${conflict.end})`);
          }
        }
      }
    }
    issued.push({ meetingId: mt.id, title: mt.title });
  }
  if (issued.length > 0) {
    req.session.lastMemberAddIssue = { committeeId: committee.id, memberName: name, meetings: issued };
  }

  res.redirect(`/admin/committees/${committee.id}`);
});

router.post('/committees/:id/members/:memberId/delete', (req, res) => {
  db.prepare('DELETE FROM members WHERE id = ? AND committee_id = ?').run(req.params.memberId, req.params.id);
  res.redirect(`/admin/committees/${req.params.id}`);
});

// 위원 표시 순서 저장(운영자가 ▲▼로 바꾼 순서). 투표·결과 화면 모두 이 순서를 따른다.
router.post('/committees/:id/members/reorder', (req, res) => {
  const committee = db.prepare('SELECT id FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).json({ ok: false, error: 'not-found' });
  let order = req.body.order;
  if (typeof order === 'string') { try { order = JSON.parse(order); } catch (e) { order = null; } }
  if (!Array.isArray(order)) return res.json({ ok: false, error: 'bad-order' });
  // 전달된 id는 반드시 이 위원회 소속이어야 함(남의 위원 번호 섞여 들어와도 무시)
  const valid = new Set(db.prepare('SELECT id FROM members WHERE committee_id = ?').all(committee.id).map(r => r.id));
  const upd = db.prepare('UPDATE members SET sort_order = ? WHERE id = ? AND committee_id = ?');
  let i = 0;
  for (const raw of order) {
    const mid = parseInt(raw, 10);
    if (!valid.has(mid)) continue;
    upd.run(i, mid, committee.id);
    i += 1;
  }
  res.json({ ok: true, updated: i });
});

router.post('/committees/:id/members/:memberId/edit', (req, res) => {
  const committee = db.prepare('SELECT id FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');

  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim();
  if (!name) return res.redirect(`/admin/committees/${req.params.id}?err=name-required`);

  let type = String(req.body.type || 'faculty').trim();
  if (!VALID_MEMBER_TYPES.has(type)) type = 'faculty';

  db.prepare(`
    UPDATE members
       SET name = ?, email = ?, phone = ?, type = ?, sabun = ?, role = ?, affiliation = ?
     WHERE id = ? AND committee_id = ?
  `).run(
    name, email,
    String(req.body.phone || '').trim() || null,
    type,
    String(req.body.sabun || '').trim() || null,
    String(req.body.role || '').trim() || null,
    String(req.body.affiliation || '').trim() || null,
    req.params.memberId, committee.id,
  );
  res.redirect(`/admin/committees/${committee.id}?edited=${req.params.memberId}`);
});

router.post('/committees/:id/edit', (req, res) => {
  const committee = db.prepare('SELECT id FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');
  const name = String(req.body.name || '').trim();
  if (!name) return res.redirect(`/admin/committees/${req.params.id}?err=name-required`);
  const quorum = parseInt(req.body.quorum);
  db.prepare(`UPDATE committees SET name = ?, description = ?, quorum = ? WHERE id = ?`)
    .run(name, String(req.body.description || '').trim() || null, isNaN(quorum) ? 0 : quorum, committee.id);
  res.redirect(`/admin/committees/${committee.id}?committee-updated=1`);
});

router.post('/committees/:id/delete', (req, res) => {
  const committee = db.prepare('SELECT id, name FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');
  db.prepare('DELETE FROM committees WHERE id = ?').run(committee.id);
  res.redirect(`/admin?deleted=${encodeURIComponent(committee.name)}`);
});

router.get('/committees/:id/members/:memberId/timetable', (req, res) => {
  const committee = db.prepare('SELECT * FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');
  const member = db.prepare('SELECT * FROM members WHERE id = ? AND committee_id = ?')
    .get(req.params.memberId, committee.id);
  if (!member) return res.status(404).send('Not found');
  let events = [];
  if (member.timetable_cache) {
    try { events = JSON.parse(member.timetable_cache) || []; } catch (e) {}
  }
  res.render('admin/timetable_edit', {
    committee, member, events,
    imagePath: member.timetable_image_path,
    source: member.timetable_source,
    parseNote: req.query.note || null,
  });
});

router.post('/committees/:id/members/:memberId/timetable/upload', upload.single('timetable_file'), (req, res) => {
  const committee = db.prepare('SELECT * FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');
  const member = db.prepare('SELECT * FROM members WHERE id = ? AND committee_id = ?')
    .get(req.params.memberId, committee.id);
  if (!member) return res.status(404).send('Not found');
  if (!req.file) return res.redirect(`/admin/committees/${committee.id}/members/${member.id}/timetable?note=no-file`);

  const parsed = parseUploadedFile(req.file.path, req.file.mimetype);
  const relPath = path.relative(path.join(__dirname, '..'), req.file.path).replace(/\\/g, '/');
  db.prepare(`UPDATE members SET timetable_image_path = ?, timetable_source = ?, timetable_cache = ?, timetable_fetched_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(relPath, parsed.source, JSON.stringify(parsed.events || []), member.id);

  const note = parsed.events && parsed.events.length > 0
    ? `parsed-${parsed.events.length}`
    : (parsed.note ? 'manual-entry' : 'no-events');
  res.redirect(`/admin/committees/${committee.id}/members/${member.id}/timetable?note=${note}`);
});

router.post('/committees/:id/members/:memberId/timetable/save', (req, res) => {
  const committee = db.prepare('SELECT * FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');
  const member = db.prepare('SELECT * FROM members WHERE id = ? AND committee_id = ?')
    .get(req.params.memberId, committee.id);
  if (!member) return res.status(404).send('Not found');

  const days = [].concat(req.body.day || []);
  const starts = [].concat(req.body.start || []);
  const ends = [].concat(req.body.end || []);
  const titles = [].concat(req.body.title || []);

  const events = [];
  for (let i = 0; i < days.length; i++) {
    const day = parseInt(days[i]);
    const start = String(starts[i] || '').trim();
    const end = String(ends[i] || '').trim();
    const title = String(titles[i] || '').trim() || '수업';
    if (isNaN(day) || !/^\d{1,2}:\d{2}$/.test(start) || !/^\d{1,2}:\d{2}$/.test(end)) continue;
    events.push({ day, start, end, title });
  }

  db.prepare(`UPDATE members SET timetable_cache = ?, timetable_fetched_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(JSON.stringify(events), member.id);
  res.redirect(`/admin/committees/${committee.id}/members/${member.id}/timetable?note=saved-${events.length}`);
});

router.post('/committees/:id/members/:memberId/timetable/clear', (req, res) => {
  const committee = db.prepare('SELECT * FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');
  db.prepare(`UPDATE members SET timetable_cache = NULL, timetable_image_path = NULL, timetable_source = NULL, timetable_fetched_at = NULL WHERE id = ? AND committee_id = ?`)
    .run(req.params.memberId, committee.id);
  res.redirect(`/admin/committees/${committee.id}/members/${req.params.memberId}/timetable`);
});

router.get('/hansung-cookie', (req, res) => {
  const internalMembers = db.prepare(`
    SELECT m.name, m.sabun FROM members m
    JOIN committees c ON c.id = m.committee_id
    WHERE c.operator_id = ? AND m.type = 'internal' AND m.sabun IS NOT NULL
    GROUP BY m.sabun LIMIT 5
  `).all(req.session.operatorId);
  res.render('admin/hansung_cookie', {
    hasCookie: !!req.session.hansungCookie,
    cookieMeta: req.session.hansungCookieMeta || null,
    testResult: null,
    sampleMembers: internalMembers,
  });
});

router.post('/hansung-cookie/save', (req, res) => {
  const raw = (req.body.cookie || '').trim();
  if (!raw) return res.redirect('/admin/hansung-cookie?err=empty');
  req.session.hansungCookie = raw;
  req.session.hansungCookieMeta = { savedAt: new Date().toISOString(), lastTest: null };
  res.redirect('/admin/hansung-cookie?saved=1');
});

router.post('/hansung-cookie/clear', (req, res) => {
  delete req.session.hansungCookie;
  delete req.session.hansungCookieMeta;
  res.redirect('/admin/hansung-cookie?cleared=1');
});

router.post('/hansung-cookie/test', async (req, res) => {
  const sabun = (req.body.sabun || '').trim();
  if (!sabun) return res.redirect('/admin/hansung-cookie?err=no-sabun');
  if (!req.session.hansungCookie) return res.redirect('/admin/hansung-cookie?err=no-cookie');
  const result = await fetchTimetableRaw(sabun, req.session.hansungCookie);
  const internalMembers = db.prepare(`
    SELECT m.name, m.sabun FROM members m
    JOIN committees c ON c.id = m.committee_id
    WHERE c.operator_id = ? AND m.type = 'internal' AND m.sabun IS NOT NULL
    GROUP BY m.sabun LIMIT 5
  `).all(req.session.operatorId);
  const events = result.ok ? fcEventsToTimetable(result.events) : [];
  req.session.hansungCookieMeta = {
    ...(req.session.hansungCookieMeta || {}),
    lastTest: new Date().toISOString(),
    lastTestOk: result.ok,
    lastTestReason: result.reason || null,
  };
  res.render('admin/hansung_cookie', {
    hasCookie: true,
    cookieMeta: req.session.hansungCookieMeta,
    testResult: { sabun, ok: result.ok, reason: result.reason, events, raw: result.raw },
    sampleMembers: internalMembers,
  });
});

router.post('/committees/:id/timetable-sync', async (req, res) => {
  const committee = db.prepare('SELECT * FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');
  if (!req.session.hansungCookie) return res.redirect('/admin/hansung-cookie?err=no-cookie&from=' + committee.id);

  const targets = db.prepare(`
    SELECT id, name, sabun FROM members WHERE committee_id = ? AND type = 'internal' AND sabun IS NOT NULL AND sabun != ''
  `).all(committee.id);

  const results = [];
  for (const m of targets) {
    const r = await fetchTimetableRaw(m.sabun, req.session.hansungCookie);
    if (r.ok) {
      const events = fcEventsToTimetable(r.events);
      db.prepare(`UPDATE members SET timetable_cache = ?, timetable_source = 'crawl', timetable_fetched_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(JSON.stringify(events), m.id);
      results.push({ id: m.id, name: m.name, sabun: m.sabun, ok: true, count: events.length });
    } else {
      results.push({ id: m.id, name: m.name, sabun: m.sabun, ok: false, reason: r.reason });
    }
  }
  req.session.lastSyncResult = { committeeId: committee.id, at: new Date().toISOString(), results };
  res.redirect(`/admin/committees/${committee.id}?sync=done`);
});

// 이름으로 교직원 주소록(업로드한 directory)을 조회해 돌려준다.
// 이메일=기본이메일(C), 소속=조직 마지막칸(G), 직위·직책=직급(F).
router.get('/lookup-professor', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const name = String(req.query.name || '').trim();
  if (!name) return res.json({ matches: [], reason: 'empty-name' });
  try {
    const total = db.prepare('SELECT COUNT(*) AS c FROM directory').get().c;
    if (!total) return res.json({ matches: [], reason: 'directory-empty' });
    const rows = db.prepare(`
      SELECT name, email, email_id, gubun, jikgup, org, dept, tel
      FROM directory WHERE name_norm = ? OR name = ?
      ORDER BY gubun, dept LIMIT 20
    `).all(directoryImport.normName(name), name);
    const matches = rows.map(r => ({
      name: r.name,
      email: r.email || '',
      sabun: '',                              // 엑셀에 사번 열 없음
      affiliations: r.dept ? [r.dept] : [],   // 소속 = 조직 마지막칸
      phone: r.tel || '',
      position: r.jikgup || '',               // 직위/직책 = 직급
      major: r.dept || '',
      gubun: r.gubun || '',
      org: r.org || '',
    }));
    res.json({ matches, source: 'directory' });
  } catch (e) {
    res.json({ matches: [], reason: 'error', error: e.message });
  }
});

// "+ 위원 추가"(교원) 전에 이름으로 시간표를 미리 긁어, 학과별로 몇 강의가 잡히는지 돌려준다.
// 동명이인이면 여러 학과가 나오므로, 프런트에서 학과 선택 팝업을 띄워 한 사람 것만 고르게 한다.
router.get('/committees/:id/faculty-timetable-preview', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const committee = db.prepare('SELECT id FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).json({ error: 'not-found' });
  const name = String(req.query.name || '').trim();
  if (!name) return res.json({ matchedMajors: [] });
  try {
    const yearhakgi = hansungOc.dateToYearHakgi(new Date());
    const result = await hansungOc.findProfessorClasses(yearhakgi, name, { concurrency: 6 });
    const cacheEntries = result.timetable.map(e => ({
      day: e.day, start: e.start, end: e.end, title: e.title,
      location: e.location, bunban: e.bunban, major: e.major, majorCode: e.majorCode,
    }));
    const grp = new Map();
    for (const e of cacheEntries) {
      const code = String(e.majorCode || e.major || '');
      if (!grp.has(code)) grp.set(code, { code, name: e.major || '(미상)', titles: new Set() });
      grp.get(code).titles.add(e.title);
    }
    const matchedMajors = [...grp.values()].map(g => ({
      code: g.code, name: g.name, classCount: g.titles.size,
      titles: [...g.titles].slice(0, 15),
      gened: /교양/.test(g.name),   // 교양은 어느 교수인지 자동 구분 불가 → 프런트에서 별도 안내
    }));
    const cacheKey = uuidv4();
    cacheFacultyCrawl(cacheKey, { name, yearhakgi, cacheEntries });
    res.json({ cacheKey, yearhakgi, slotCount: cacheEntries.length, matchedMajors });
  } catch (e) {
    res.json({ matchedMajors: [], error: e.message });
  }
});

router.get('/settings/smtp', requireSuperAdmin, (req, res) => {
  const cfg = mailer.getSmtpConfig();
  res.render('admin/smtp_settings', {
    cfg,
    configured: mailer.isSmtpConfigured(),
    publicBaseUrl: mailer.getPublicBaseUrl(),
    signupAlertEmails: mailer.getSignupAlertEmailsRaw(),
    currentHost: `${req.protocol}://${req.get('host')}`,
    flash: req.session.smtpFlash || null,
  });
  delete req.session.smtpFlash;
});

router.post('/settings/smtp/save', requireSuperAdmin, (req, res) => {
  mailer.setSmtpConfig({
    host: req.body.host || '',
    port: req.body.port || '587',
    user: req.body.user || '',
    pass: req.body.pass || '',
    from: req.body.from || req.body.user || '',
    secure: req.body.secure === 'on' ? 'true' : 'false',
  });
  if (req.body.public_base_url !== undefined) {
    mailer.setPublicBaseUrl(req.body.public_base_url);
  }
  req.session.smtpFlash = { kind: 'ok', message: 'SMTP 설정 저장됨' };
  res.redirect('/admin/settings/smtp');
});

// 새 가입 신청 알림을 받을 이메일 저장(쉼표로 여러 명 가능). 비우면 관리자 계정 이메일로 감.
router.post('/settings/signup-alert/save', requireSuperAdmin, (req, res) => {
  mailer.setSignupAlertEmails(req.body.signup_alert_emails || '');
  const saved = mailer.getSignupAlertEmailsRaw();
  req.session.smtpFlash = { kind: 'ok', message: saved ? `가입 알림 수신 이메일 저장됨 → ${saved}` : '가입 알림 수신 이메일 비움(관리자 계정 이메일로 발송)' };
  res.redirect('/admin/settings/smtp');
});

router.post('/settings/smtp/test', requireSuperAdmin, async (req, res) => {
  const verify = await mailer.verifySmtp();
  if (!verify.ok) {
    req.session.smtpFlash = { kind: 'err', message: `SMTP 검증 실패: ${verify.reason} ${verify.error || ''}` };
    return res.redirect('/admin/settings/smtp');
  }
  const to = (req.body.test_to || '').trim();
  if (!to) {
    req.session.smtpFlash = { kind: 'ok', message: 'SMTP 연결 OK (테스트 수신자 없음)' };
    return res.redirect('/admin/settings/smtp');
  }
  const result = await mailer.sendMail({
    to,
    subject: '[테스트] 위원회 자동화 플랫폼 SMTP 연결 확인',
    text: `이 메일은 SMTP 설정 테스트입니다.\n\n발송 시각: ${new Date().toLocaleString('ko-KR')}\n\n이 메일이 잘 도착했다면 SMTP 설정이 정상입니다.`,
  });
  if (result.ok) {
    req.session.smtpFlash = { kind: 'ok', message: `테스트 메일 발송 OK → ${to}` };
  } else {
    req.session.smtpFlash = { kind: 'err', message: `발송 실패: ${result.reason} ${result.error || ''}` };
  }
  res.redirect('/admin/settings/smtp');
});

router.get('/timetables/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const fp = path.join(UPLOAD_DIR, safeName);
  if (!fs.existsSync(fp)) return res.status(404).send('Not found');
  res.sendFile(fp);
});

router.get('/committees/:id/meetings/new', async (req, res) => {
  const committee = db.prepare('SELECT * FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).send('Not found');
  const members = db.prepare('SELECT * FROM members WHERE committee_id = ?').all(committee.id);
  const previewBaseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
  // 미리보기용 하단 안내 문구(실제 발송과 동일하게): 담당자=현재 운영자 이름(소속)
  const op = req.session.operator || {};
  const mgr = (op.name ? op.name + (op.department ? '(' + op.department + ')' : '') : '').trim();
  const mailFooterPreview = op.email
    ? `이 메일은 위원회 자동화 플랫폼에서 발송된 메일입니다.\n문의·답변은 '답장'을 누르시면 담당자 ${mgr} 에게 자동으로 전달됩니다.`
    : `이 메일은 위원회 자동화 플랫폼에서 발송된 메일입니다.`;
  res.render('admin/meeting_new', { committee, members, defaults: defaultConstraints(), previewBaseUrl, mailFooterPreview });
});

// 직접 입력(날짜 직접 지정) 모드에서 "제출 전" 교원 시간표 충돌을 미리 확인한다.
// 충돌이 있으면 프런트가 팝업으로 알리고, OK하면 그대로 제출(슬롯 생성)한다.
router.post('/committees/:id/check-direct-conflicts', async (req, res) => {
  const committee = db.prepare('SELECT * FROM committees WHERE id = ? AND operator_id = ?')
    .get(req.params.id, req.session.operatorId);
  if (!committee) return res.status(404).json({ ok: false, error: 'not-found' });
  try {
    const duration = parseInt(req.body.duration_minutes) || 60;
    const morningHours = [].concat(req.body.morning_hours || []).map(parseTimeToken).filter(Boolean);
    const afternoonHours = [].concat(req.body.afternoon_hours || []).map(parseTimeToken).filter(Boolean);
    const anyHourSelected = morningHours.length > 0 || afternoonHours.length > 0;
    const finalMorningHours = anyHourSelected ? morningHours : [{ h: 10, m: 0 }];
    const finalAfternoonHours = anyHourSelected ? afternoonHours : [{ h: 14, m: 0 }, { h: 15, m: 0 }];
    const constraints = {
      mode: 'direct',
      dateOverrides: parseDateOverrides(req.body.date_overrides, finalMorningHours, finalAfternoonHours),
      excludedDates: (req.body.excluded_dates || '').split(/[\s,]+/).map(normalizeDate).filter(Boolean),
      morningHours: finalMorningHours,
      afternoonHours: finalAfternoonHours,
      window: {},
    };
    const { generateCandidatesFromConstraints, getMemberTimetable } = require('../services/scheduler');
    const { busyAt } = require('../services/timetable');
    const candidates = generateCandidatesFromConstraints(constraints, duration);
    const faculty = db.prepare("SELECT * FROM members WHERE committee_id = ? AND type = 'faculty'").all(committee.id);
    const tts = [];
    for (const m of faculty) tts.push({ name: m.name, tt: await getMemberTimetable(m, { referenceDate: new Date() }) });
    const conflicts = [];
    for (const c of candidates) {
      const hits = [];
      for (const { name, tt } of tts) {
        if (!tt || tt.length === 0) continue;
        const conf = busyAt(tt, c.start, c.end);
        if (conf) hits.push({ name, title: conf.title, start: conf.start, end: conf.end });
      }
      if (hits.length) conflicts.push({ start: c.start, end: c.end, hits });
    }
    res.json({ ok: true, totalCandidates: candidates.length, conflicts });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

router.post('/committees/:id/meetings', async (req, res) => {
  const { title, description, location, duration_minutes } = req.body;
  const committeeId = req.params.id;
  const morningHours = [].concat(req.body.morning_hours || []).map(parseTimeToken).filter(Boolean);
  const afternoonHours = [].concat(req.body.afternoon_hours || []).map(parseTimeToken).filter(Boolean);
  // 오전/오후 중 하나라도 고르면 그 선택만 사용. 둘 다 비었을 때만 기본값 적용.
  const anyHourSelected = morningHours.length > 0 || afternoonHours.length > 0;
  const finalMorningHours = anyHourSelected ? morningHours : [{ h: 10, m: 0 }];
  const finalAfternoonHours = anyHourSelected ? afternoonHours : [{ h: 14, m: 0 }, { h: 15, m: 0 }];
  const constraints = {
    window: {
      start: normalizeDate(req.body.window_start) || req.body.window_start,
      end: normalizeDate(req.body.window_end) || req.body.window_end,
    },
    excludedDates: (req.body.excluded_dates || '').split(/[\s,]+/).map(normalizeDate).filter(Boolean),
    morningHours: finalMorningHours,
    afternoonHours: finalAfternoonHours,
    dateOverrides: parseDateOverrides(
      req.body.date_overrides,
      finalMorningHours,
      finalAfternoonHours,
    ),
    mode: req.body.schedule_mode === 'direct' ? 'direct' : 'range',
  };
  // 알림 발송 채널: 체크된 것만 저장. 이메일 체크를 해제하면 빈 값('')으로 저장되어
  // 자동 메일 발송을 하지 않는다(회의·슬롯·투표링크 등 나머지는 그대로 생성).
  const channelsArr = [].concat(req.body.notify_channels || []).filter(Boolean);
  const channels = channelsArr.join(',');
  const arsAfter = parseInt(req.body.ars_after_minutes) || 0;
  const info = db.prepare(`
    INSERT INTO meetings (committee_id, title, description, location, duration_minutes, schedule_constraints, notify_channels, ars_after_minutes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(committeeId, title, description || '', location || '', parseInt(duration_minutes) || 60,
         JSON.stringify(constraints), channels, arsAfter);
  const meetingId = info.lastInsertRowid;

  const members = db.prepare('SELECT * FROM members WHERE committee_id = ?').all(committeeId);
  const meetingCreatedAt = new Date();
  const suggestedResult = await suggestTopSlots(members, {
    durationMinutes: parseInt(duration_minutes) || 60,
    constraints,
    referenceDate: meetingCreatedAt,
  });
  const suggested = suggestedResult.slots || [];
  const insertSlot = db.prepare('INSERT INTO meeting_slots (meeting_id, start_time, end_time, suggested_score, label) VALUES (?, ?, ?, ?, ?)');
  const insertResp = db.prepare(`
    INSERT OR IGNORE INTO slot_responses (slot_id, member_id, response, auto_filled, note)
    VALUES (?, ?, ?, 1, ?)
  `);
  const slotIds = [];
  for (const s of suggested) {
    const r = insertSlot.run(meetingId, s.start, s.end, s.score, s.label || null);
    slotIds.push(r.lastInsertRowid);
  }

  if (suggestedResult.debug && (suggestedResult.debug.markConflicts || suggestedResult.debug.fallback)) {
    const { getMemberTimetable } = require('../services/scheduler');
    const { busyAt } = require('../services/timetable');
    for (const m of members) {
      const tt = await getMemberTimetable(m, { referenceDate: meetingCreatedAt });
      if (!tt || tt.length === 0) continue;
      for (let i = 0; i < suggested.length; i++) {
        const slot = suggested[i];
        const slotId = slotIds[i];
        const conflict = busyAt(tt, slot.start, slot.end);
        if (conflict) {
          insertResp.run(slotId, m.id, 'unavailable', `시간표 자동 인식: ${conflict.title} (${conflict.start}~${conflict.end})`);
        }
      }
    }
  }
  req.session.lastMeetingDebug = { meetingId, ...suggestedResult.debug };

  const insertToken = db.prepare(`
    INSERT INTO member_tokens (member_id, meeting_id, token, purpose) VALUES (?, ?, ?, 'availability')
  `);
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name FROM meetings mt
    JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ?
  `).get(meetingId);
  const baseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
  meeting.group_token = ensureGroupToken(meetingId); // SMS 공유 링크용
  for (const m of members) {
    const token = uuidv4();
    insertToken.run(m.id, meetingId, token);
    await notify.sendAvailabilityRequest(meeting, m, token, baseUrl);
  }

  res.redirect(`/admin/meetings/${meetingId}`);
});

// 공유 투표 링크용 짧은 코드(헷갈리는 문자 제외). 회의마다 1개, 없으면 생성.
function genShortCode(len = 7) {
  const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}
function ensureGroupToken(meetingId) {
  const row = db.prepare('SELECT group_token FROM meetings WHERE id = ?').get(meetingId);
  if (row && row.group_token) return row.group_token;
  let code;
  for (let i = 0; i < 12; i++) {
    code = genShortCode(7);
    if (!db.prepare('SELECT 1 FROM meetings WHERE group_token = ?').get(code)) break;
  }
  db.prepare('UPDATE meetings SET group_token = ? WHERE id = ?').run(code, meetingId);
  return code;
}

router.get('/meetings/:id', (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name, c.id AS committee_id, c.quorum
    FROM meetings mt JOIN committees c ON c.id = mt.committee_id
    WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  const groupToken = ensureGroupToken(meeting.id);
  if (meeting.uploaded_minutes_original_name) {
    meeting.uploaded_minutes_original_name = decodeOriginalName(meeting.uploaded_minutes_original_name);
  }
  const slots = db.prepare('SELECT * FROM meeting_slots WHERE meeting_id = ? ORDER BY start_time').all(meeting.id);
  const members = db.prepare('SELECT * FROM members WHERE committee_id = ? ORDER BY sort_order IS NULL, sort_order, type, id').all(meeting.committee_id);
  const responses = db.prepare(`
    SELECT sr.*, ms.start_time, ms.end_time FROM slot_responses sr
    JOIN meeting_slots ms ON ms.id = sr.slot_id WHERE ms.meeting_id = ?
  `).all(meeting.id);
  const tokens = db.prepare(`
    SELECT * FROM member_tokens WHERE meeting_id = ?
  `).all(meeting.id);
  const signatures = db.prepare('SELECT * FROM signatures WHERE meeting_id = ?').all(meeting.id);
  // 발송 로그에는 앱이 실제로 보내는 '메일(email)'만 표시한다.
  // SMS/ARS는 앱이 직접 보내는 게 아니라(운영자 수동 발송용) 기록만 남으므로 제외.
  // (SMS 원본은 'SMS 수동 발송' 페이지에서 그대로 쓰이니 DB에는 보존됨)
  const notifications = db.prepare(`
    SELECT n.*, m.name AS member_name FROM notifications n
    LEFT JOIN members m ON m.id = n.member_id
    WHERE n.meeting_id = ? AND n.channel = 'email'
    ORDER BY n.sent_at DESC
  `).all(meeting.id).map(parseSendStatus);
  // 발송 로그 맨 위에 한 줄로 보여줄 요약(성공/실패 집계 + 실패자 이름)
  const mailSummary = (() => {
    let success = 0, fail = 0; const failNames = [];
    for (const n of notifications) {
      if (!n.sendStatus) continue;
      if (n.sendStatus.ok === true) success++;
      else if (n.sendStatus.ok === false) {
        fail++;
        const nm = n.member_name || '전체';
        if (!failNames.includes(nm)) failNames.push(nm);
      }
    }
    return { total: success + fail, success, fail, failNames };
  })();
  const confirmedSlot = meeting.confirmed_slot_id
    ? db.prepare('SELECT * FROM meeting_slots WHERE id = ?').get(meeting.confirmed_slot_id)
    : null;

  const slotMatrix = slots.map(slot => {
    const cells = members.map(m => {
      const r = responses.find(rs => rs.slot_id === slot.id && rs.member_id === m.id);
      return { member: m, response: r };
    });
    const availableCount = cells.filter(c => c.response?.response === 'available').length;
    const unavailableCount = cells.filter(c => c.response?.response === 'unavailable').length;
    const noResp = cells.filter(c => !c.response).length;
    return { slot, cells, availableCount, unavailableCount, noResp };
  });

  const progress = getMeetingProgress(meeting.id);

  let timetableMatrix = null;
  try {
    const constraints = meeting.schedule_constraints ? JSON.parse(meeting.schedule_constraints) : null;
    const windowStart = constraints?.window?.start;
    const windowEnd = constraints?.window?.end;
    if (windowStart && windowEnd) {
      const faculty = members.filter(m => m.type === 'faculty');
      const facultyTimetables = faculty.map(m => {
        let events = [];
        if (m.timetable_cache) {
          try { events = JSON.parse(m.timetable_cache) || []; } catch (e) {}
        }
        return { id: m.id, name: m.name, events };
      });

      const dates = [];
      const start = new Date(windowStart + 'T00:00:00');
      const end = new Date(windowEnd + 'T00:00:00');
      const KO = ['일','월','화','수','목','금','토'];
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        const dow = d.getDay();
        if (dow === 0 || dow === 6) continue;
        dates.push({
          dateStr: `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`,
          mmdd: `${d.getMonth()+1}/${d.getDate()}`,
          dayKo: KO[dow],
          dow,
        });
      }

      const timeSlots = [];
      for (let h = 9; h < 18; h++) {
        for (const m of [0, 30]) {
          timeSlots.push({ h, m, label: `${h}:${String(m).padStart(2,'0')}`, key: `${h}-${m}` });
        }
      }

      const rows = timeSlots.map(slot => {
        const slotStartMin = slot.h * 60 + slot.m;
        const slotEndMin = slotStartMin + 30;
        const cells = dates.map(date => {
          const busy = [];
          for (const f of facultyTimetables) {
            for (const ev of f.events) {
              if (ev.day !== date.dow) continue;
              const [sh, sm] = String(ev.start).split(':').map(Number);
              const [eh, em] = String(ev.end).split(':').map(Number);
              const cs = sh * 60 + sm;
              const ce = eh * 60 + em;
              if (slotStartMin < ce && slotEndMin > cs) {
                busy.push({ name: f.name, title: ev.title || '수업' });
                break;
              }
            }
          }
          return { busy };
        });
        return { slot, cells };
      });

      timetableMatrix = {
        dates,
        timeSlots,
        rows,
        facultyCount: faculty.length,
        windowStart,
        windowEnd,
      };
    }
  } catch (e) {
    console.warn('[timetable matrix] failed:', e.message);
  }

  res.render('admin/meeting_detail', {
    meeting, slots, members, responses, tokens, signatures, notifications, mailSummary,
    confirmedSlot, slotMatrix, baseUrl: `${req.protocol}://${req.get('host')}`,
    groupToken,
    getTimetableImageUrl, progress,
    actionFlag: req.query.action || null,
    actionMsg: req.query.msg || '',
    actionCount: req.query.count || 0,
    timetableMatrix,
    smtpConfigured: mailer.isSmtpConfigured(),
  });
});

router.get('/meetings/:id/remind/preview', (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name FROM meetings mt
    JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).json({ error: 'not-found' });
  const members = db.prepare(`
    SELECT m.* FROM members m
    LEFT JOIN slot_responses sr ON sr.member_id = m.id
      AND sr.slot_id IN (SELECT id FROM meeting_slots WHERE meeting_id = ?)
      AND sr.auto_filled = 0
    WHERE m.committee_id = ? GROUP BY m.id HAVING COUNT(sr.id) = 0
  `).all(meeting.id, meeting.committee_id);
  const baseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
  const sampleMember = members[0] || { name: '(위원)', email: '-' };
  const sampleToken = members[0]
    ? (db.prepare('SELECT token FROM member_tokens WHERE meeting_id = ? AND member_id = ? AND purpose = ?').get(meeting.id, members[0].id, 'availability') || {}).token
    : 'SAMPLE_TOKEN';
  const sampleLink = `${baseUrl}/avail/${sampleToken || 'SAMPLE_TOKEN'}`;
  const subject = `[리마인드] ${meeting.title} 가능일정 회신 부탁드립니다`;
  const content = `{이름} 위원님, 아직 "${meeting.title}" 회의 가능 일정 응답이 확인되지 않습니다.\n빠른 회신 부탁드립니다.\n{링크}`;
  res.json({
    subject,
    content,
    placeholders: ['{이름}', '{링크}'],
    members: members.map(m => ({ id: m.id, name: m.name, email: m.email, hasToken: !!db.prepare('SELECT 1 FROM member_tokens WHERE meeting_id = ? AND member_id = ? AND purpose = ?').get(meeting.id, m.id, 'availability') })),
    samplePreview: content.replace('{이름}', sampleMember.name).replace('{링크}', sampleLink),
  });
});

router.post('/meetings/:id/remind', async (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name FROM meetings mt
    JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  const members = db.prepare(`
    SELECT m.* FROM members m
    LEFT JOIN slot_responses sr ON sr.member_id = m.id
      AND sr.slot_id IN (SELECT id FROM meeting_slots WHERE meeting_id = ?)
      AND sr.auto_filled = 0
    WHERE m.committee_id = ? GROUP BY m.id HAVING COUNT(sr.id) = 0
  `).all(meeting.id, meeting.committee_id);
  const baseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
  const customSubject = String(req.body.custom_subject || '').trim();
  const customContent = String(req.body.custom_content || '').trim();
  let sent = 0;
  for (const m of members) {
    const token = db.prepare(`
      SELECT token FROM member_tokens WHERE meeting_id = ? AND member_id = ? AND purpose = 'availability'
    `).get(meeting.id, m.id);
    if (!token) continue;
    if (customContent) {
      const link = `${baseUrl}/avail/${token.token}`; // 이메일: 위원별 고유 링크
      meeting.group_token = meeting.group_token || ensureGroupToken(meeting.id);
      const groupLink = `${baseUrl}/g/${meeting.group_token}`; // SMS: 공유 투표 링크
      const subject = customSubject || `[리마인드] ${meeting.title}`;
      const emailBody = customContent.replace(/\{이름\}/g, m.name).replace(/\{링크\}/g, link);
      const smsBody = customContent.replace(/\{이름\}/g, m.name).replace(/\{링크\}/g, groupLink);
      const channels = notify.pickChannels(meeting, m);
      for (const ch of channels) {
        if (ch.channel === 'sms') {
          notify.logNotification({ meetingId: meeting.id, memberId: m.id, type: 'reminder', channel: 'sms', subject, content: smsBody, status: 'SMS는 운영자가 직접 발송' });
        } else if (m.email && mailer.isSmtpConfigured()) {
          const r = await notify.sendCustomEmail(meeting, m, subject, emailBody);
          const status = r.ok ? `발송 OK (${r.messageId || ''})` : `실패: ${r.reason}`;
          notify.logNotification({ meetingId: meeting.id, memberId: m.id, type: 'reminder', channel: 'email', subject, content: emailBody, status });
        } else {
          notify.logNotification({ meetingId: meeting.id, memberId: m.id, type: 'reminder', channel: 'email', subject, content: emailBody, status: m.email ? 'SMTP 미설정' : 'no-email' });
        }
      }
    } else {
      meeting.group_token = meeting.group_token || ensureGroupToken(meeting.id);
      await notify.sendReminder(meeting, m, token.token, baseUrl);
    }
    sent += 1;
  }
  res.redirect(`/admin/meetings/${meeting.id}?action=remind-sent&count=${sent}`);
});

router.post('/meetings/:id/delete', (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.id, mt.committee_id, mt.title
      FROM meetings mt JOIN committees c ON c.id = mt.committee_id
     WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  db.prepare('DELETE FROM meetings WHERE id = ?').run(meeting.id);
  res.redirect(`/admin/committees/${meeting.committee_id}?deleted-meeting=${encodeURIComponent(meeting.title)}`);
});

router.post('/meetings/:id/confirm', async (req, res) => {
  const { slot_id } = req.body;
  const force = req.body.force === '1';
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name FROM meetings mt
    JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  const slot = db.prepare('SELECT * FROM meeting_slots WHERE id = ? AND meeting_id = ?').get(slot_id, meeting.id);
  if (!slot) return res.status(400).send('Invalid slot');
  db.prepare(`UPDATE meetings SET status = 'confirmed', confirmed_slot_id = ?, confirmed_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(slot.id, meeting.id);
  const members = db.prepare('SELECT * FROM members WHERE committee_id = ? ORDER BY sort_order IS NULL, sort_order, type, id').all(meeting.committee_id);
  for (const m of members) {
    await notify.sendMeetingConfirmed(meeting, m, slot);
  }
  const operator = db.prepare('SELECT * FROM operators WHERE id = ?').get(req.session.operatorId);
  if (operator && operator.email) {
    const baseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
    await notify.sendCreatorConfirmation(meeting, operator, slot, baseUrl);
  }
  res.redirect(`/admin/meetings/${meeting.id}?action=${force ? 'force-confirmed' : 'confirmed'}`);
});

router.post('/meetings/:id/minutes', (req, res) => {
  const { minutes_text } = req.body;
  const meeting = db.prepare(`
    SELECT mt.* FROM meetings mt JOIN committees c ON c.id = mt.committee_id
    WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  db.prepare('UPDATE meetings SET minutes_text = ? WHERE id = ?').run(minutes_text, meeting.id);
  res.redirect(`/admin/meetings/${meeting.id}`);
});

router.post('/meetings/:id/minutes-upload', (req, res) => {
  minutesUpload.single('minutes_file')(req, res, (err) => {
    if (err) {
      return res.redirect(`/admin/meetings/${req.params.id}?action=minutes-upload-err&msg=${encodeURIComponent(err.message)}`);
    }
    const meeting = db.prepare(`
      SELECT mt.* FROM meetings mt JOIN committees c ON c.id = mt.committee_id
      WHERE mt.id = ? AND c.operator_id = ?
    `).get(req.params.id, req.session.operatorId);
    if (!meeting) return res.status(404).send('Not found');
    if (!req.file) return res.redirect(`/admin/meetings/${meeting.id}?action=minutes-upload-err&msg=${encodeURIComponent('파일이 첨부되지 않았습니다.')}`);

    if (meeting.uploaded_minutes_path) {
      const oldPath = path.join(__dirname, '..', meeting.uploaded_minutes_path);
      if (fs.existsSync(oldPath)) {
        try { fs.unlinkSync(oldPath); } catch (e) {}
      }
    }

    const relPath = path.relative(path.join(__dirname, '..'), req.file.path).replace(/\\/g, '/');
    db.prepare(`
      UPDATE meetings
         SET uploaded_minutes_path = ?,
             uploaded_minutes_original_name = ?,
             uploaded_minutes_uploaded_at = CURRENT_TIMESTAMP
       WHERE id = ?
    `).run(relPath, req.file.originalname, meeting.id);
    // 파일 바이트를 DB에도 영구 저장 → 서버 재배포/재시작으로 디스크가 지워져도 복구 가능
    minutesStore.storeBlobFromFile(meeting.id, req.file.path);

    res.redirect(`/admin/meetings/${meeting.id}?action=minutes-uploaded`);
  });
});

router.post('/meetings/:id/minutes-delete', (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.* FROM meetings mt JOIN committees c ON c.id = mt.committee_id
    WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  if (meeting.uploaded_minutes_path) {
    const fp = path.join(__dirname, '..', meeting.uploaded_minutes_path);
    if (fs.existsSync(fp)) {
      try { fs.unlinkSync(fp); } catch (e) {}
    }
  }
  db.prepare(`
    UPDATE meetings
       SET uploaded_minutes_path = NULL,
           uploaded_minutes_original_name = NULL,
           uploaded_minutes_uploaded_at = NULL,
           uploaded_minutes_blob = NULL
     WHERE id = ?
  `).run(meeting.id);
  res.redirect(`/admin/meetings/${meeting.id}?action=minutes-deleted`);
});

router.get('/meetings/:id/uploaded-minutes', (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.* FROM meetings mt JOIN committees c ON c.id = mt.committee_id
    WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting || !meeting.uploaded_minutes_path) return res.status(404).send('업로드된 회의록이 없습니다.');
  const info = minutesStore.ensureMinutesFile(meeting.id);
  if (!info) return res.status(404).send('파일을 찾을 수 없습니다.');
  const cleanName = decodeOriginalName(meeting.uploaded_minutes_original_name) || path.basename(info.absPath);
  res.download(info.absPath, cleanName);
});

router.post('/meetings/:id/request-external-signatures', async (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name FROM meetings mt
    JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');

  const externals = db.prepare(`
    SELECT * FROM members WHERE committee_id = ? AND type IN ('external', 'student')
  `).all(meeting.committee_id);

  if (externals.length === 0) {
    return res.redirect(`/admin/meetings/${meeting.id}?action=no-external`);
  }

  // 화면에서 체크한 대상(member_ids)에게만 발송. 하나도 선택 안 했으면 발송하지 않는다.
  const selectedIds = [].concat(req.body.member_ids || []).map(x => parseInt(x, 10)).filter(Boolean);
  const targets = externals.filter(m => selectedIds.includes(m.id));
  if (targets.length === 0) {
    return res.redirect(`/admin/meetings/${meeting.id}?action=no-external-selected`);
  }

  const baseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
  const insertToken = db.prepare(`
    INSERT INTO member_tokens (member_id, meeting_id, token, purpose) VALUES (?, ?, ?, 'signature')
  `);
  let sentCount = 0;
  for (const m of targets) {
    const existing = db.prepare(`
      SELECT * FROM member_tokens WHERE meeting_id = ? AND member_id = ? AND purpose = 'signature'
    `).get(meeting.id, m.id);
    let token;
    if (existing) {
      token = existing.token;
    } else {
      token = uuidv4();
      insertToken.run(m.id, meeting.id, token);
    }
    await notify.sendSignatureRequest(meeting, m, token, baseUrl, { hasUploadedMinutes: !!meeting.uploaded_minutes_path });
    sentCount += 1;
  }
  // 공통 링크에 보일 대상도 방금 발송한 선택 대상으로 맞춘다
  db.prepare('UPDATE meetings SET signature_targets = ? WHERE id = ?').run(JSON.stringify(targets.map(m => m.id)), meeting.id);
  res.redirect(`/admin/meetings/${meeting.id}?action=external-signatures-sent&count=${sentCount}`);
});

// 공통 서명 링크/SMS용: 선택한 대상에게 서명 토큰만 발급(메일 발송은 안 함).
// 이렇게 해야 공통 링크(/gs)에 "선택한 대상"만 나타난다.
router.post('/meetings/:id/prepare-signatures', (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.id FROM meetings mt JOIN committees c ON c.id = mt.committee_id
    WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).json({ ok: false, reason: 'not-found' });
  const externals = db.prepare(`
    SELECT id FROM members WHERE committee_id = (SELECT committee_id FROM meetings WHERE id = ?) AND type IN ('external','student')
  `).all(meeting.id);
  const extIds = new Set(externals.map(m => m.id));
  const selectedIds = [].concat(req.body.member_ids || []).map(x => parseInt(x, 10)).filter(id => extIds.has(id));
  if (!selectedIds.length) return res.json({ ok: false, reason: 'none-selected' });
  const insertToken = db.prepare(`INSERT INTO member_tokens (member_id, meeting_id, token, purpose) VALUES (?, ?, ?, 'signature')`);
  for (const id of selectedIds) {
    const existing = db.prepare(`SELECT 1 FROM member_tokens WHERE meeting_id = ? AND member_id = ? AND purpose = 'signature'`).get(meeting.id, id);
    if (!existing) insertToken.run(id, meeting.id, uuidv4());
  }
  // 공통 링크에 보일 대상 = 방금 선택한 사람들로 설정(기존 토큰과 무관하게 이 집합만 노출)
  db.prepare('UPDATE meetings SET signature_targets = ? WHERE id = ?').run(JSON.stringify(selectedIds), meeting.id);
  res.json({ ok: true, count: selectedIds.length });
});

// 내부 결재 독촉: 회사 내부결재에서 결재(서명)를 안 한 내부 위원(교원·직원)에게
// "회의록 결재/서명 부탁" 메일을 바로 발송한다. (SMS는 화면에서 포맷 복사)
router.post('/meetings/:id/request-internal-approval', async (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name FROM meetings mt
    JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');

  const internal = db.prepare(`
    SELECT * FROM members WHERE committee_id = ? AND type IN ('faculty','staff')
  `).all(meeting.committee_id);
  const intIds = new Set(internal.map(m => m.id));
  const selectedIds = [].concat(req.body.member_ids || []).map(x => parseInt(x, 10)).filter(id => intIds.has(id));
  const targets = internal.filter(m => selectedIds.includes(m.id) && m.email);
  if (targets.length === 0) {
    return res.redirect(`/admin/meetings/${meeting.id}?action=no-approval-selected`);
  }

  const subject = `[${meeting.committee_name}] ${meeting.title} 회의록 결재(서명) 요청`;
  let sentCount = 0;
  for (const m of targets) {
    const content = `${m.name} 위원님, 안녕하세요.\n"${meeting.title}" 회의록이 전자 결재에 상신되어 있습니다.\n회의록 서명(결재)을 부탁드립니다.\n\n감사합니다.`;
    const r = await notify.sendCustomEmail(meeting, m, subject, content);
    if (r.ok) sentCount += 1;
    notify.logNotification({
      meetingId: meeting.id, memberId: m.id, type: 'internal_approval', channel: 'email',
      subject, content, status: r.ok ? `발송 OK (${r.messageId || ''})` : `실패: ${r.reason}${r.error ? ' / ' + r.error : ''}`,
    });
  }
  res.redirect(`/admin/meetings/${meeting.id}?action=approval-sent&count=${sentCount}`);
});

router.post('/meetings/:id/remind-external-signatures', async (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name FROM meetings mt
    JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');

  const pending = db.prepare(`
    SELECT m.*, t.token
      FROM members m
      JOIN member_tokens t ON t.member_id = m.id AND t.meeting_id = ? AND t.purpose = 'signature'
     WHERE m.committee_id = ? AND m.type IN ('external', 'student')
       AND NOT EXISTS (SELECT 1 FROM signatures s WHERE s.meeting_id = ? AND s.member_id = m.id)
  `).all(meeting.id, meeting.committee_id, meeting.id);

  if (pending.length === 0) {
    return res.redirect(`/admin/meetings/${meeting.id}?action=no-pending-external`);
  }

  const baseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
  let count = 0;
  for (const m of pending) {
    await notify.sendSignatureReminder(meeting, m, m.token, baseUrl, { hasUploadedMinutes: !!meeting.uploaded_minutes_path });
    count += 1;
  }
  res.redirect(`/admin/meetings/${meeting.id}?action=external-reminded&count=${count}`);
});

router.post('/meetings/:id/request-signatures', async (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name FROM meetings mt
    JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  const members = db.prepare('SELECT * FROM members WHERE committee_id = ? ORDER BY sort_order IS NULL, sort_order, type, id').all(meeting.committee_id);
  const baseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
  const insertToken = db.prepare(`
    INSERT INTO member_tokens (member_id, meeting_id, token, purpose) VALUES (?, ?, ?, 'signature')
  `);
  for (const m of members) {
    const existing = db.prepare(`
      SELECT * FROM member_tokens WHERE meeting_id = ? AND member_id = ? AND purpose = 'signature'
    `).get(meeting.id, m.id);
    let token;
    if (existing) {
      token = existing.token;
    } else {
      token = uuidv4();
      insertToken.run(m.id, meeting.id, token);
    }
    await notify.sendSignatureRequest(meeting, m, token, baseUrl);
  }
  res.redirect(`/admin/meetings/${meeting.id}`);
});

router.post('/meetings/:id/generate-final-pdf', async (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name, c.id AS committee_id FROM meetings mt
    JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  const committee = db.prepare('SELECT * FROM committees WHERE id = ?').get(meeting.committee_id);
  const externals = db.prepare(`SELECT * FROM members WHERE committee_id = ? AND type IN ('external', 'student')`).all(meeting.committee_id);
  const signatures = db.prepare('SELECT * FROM signatures WHERE meeting_id = ?').all(meeting.id);
  const uploadedAbs = meeting.uploaded_minutes_path ? (minutesStore.ensureMinutesFile(meeting.id) || {}).absPath || null : null;

  const outDir = path.join(__dirname, '..', 'data', 'pdfs');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `final_${meeting.id}_${Date.now()}.pdf`);
  try {
    const result = await generateFinalSignedPDF({
      meeting, committee, externals, signatures,
      uploadedPath: uploadedAbs,
      uploadedOriginalName: meeting.uploaded_minutes_original_name,
      outputPath: outPath,
    });
    const relOut = path.relative(path.join(__dirname, '..'), result.outputPath).replace(/\\/g, '/');
    db.prepare(`UPDATE meetings SET final_pdf_path = ?, final_pdf_generated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(relOut, meeting.id);
    res.redirect(`/admin/meetings/${meeting.id}?action=final-pdf-generated&merged=${result.mergedWithUploaded ? '1' : '0'}`);
  } catch (err) {
    console.error('[final-pdf]', err);
    res.redirect(`/admin/meetings/${meeting.id}?action=final-pdf-err&msg=${encodeURIComponent(err.message)}`);
  }
});

router.get('/meetings/:id/final-pdf', (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.* FROM meetings mt JOIN committees c ON c.id = mt.committee_id
    WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting || !meeting.final_pdf_path) return res.status(404).send('최종 PDF가 아직 생성되지 않았습니다.');
  const fp = path.join(__dirname, '..', meeting.final_pdf_path);
  if (!fs.existsSync(fp)) return res.status(404).send('파일을 찾을 수 없습니다.');
  // ?inline=1 이면 다운로드 대신 브라우저에서 바로 미리보기(새 창 미리보기용)
  if (req.query.inline) {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="minutes_${meeting.id}.pdf"`);
    return res.sendFile(fp);
  }
  res.download(fp, `회의록_서명완료_${meeting.id}.pdf`);
});

router.post('/meetings/:id/generate-pdf', async (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name, c.id AS committee_id FROM meetings mt
    JOIN committees c ON c.id = mt.committee_id WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  const committee = db.prepare('SELECT * FROM committees WHERE id = ?').get(meeting.committee_id);
  const slot = meeting.confirmed_slot_id ? db.prepare('SELECT * FROM meeting_slots WHERE id = ?').get(meeting.confirmed_slot_id) : null;
  const members = db.prepare('SELECT * FROM members WHERE committee_id = ? ORDER BY sort_order IS NULL, sort_order, type, id').all(meeting.committee_id);
  const signatures = db.prepare('SELECT * FROM signatures WHERE meeting_id = ?').all(meeting.id);
  const outDir = path.join(__dirname, '..', 'data', 'pdfs');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `meeting_${meeting.id}_${Date.now()}.pdf`);
  await generateMinutesPDF({ meeting, committee, slot, members, signatures, outputPath: outPath });
  db.prepare(`UPDATE meetings SET pdf_path = ?, status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(outPath, meeting.id);
  res.redirect(`/admin/meetings/${meeting.id}`);
});

router.get('/meetings/:id/pdf', (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.* FROM meetings mt JOIN committees c ON c.id = mt.committee_id
    WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting || !meeting.pdf_path) return res.status(404).send('PDF not generated yet');
  res.download(meeting.pdf_path, `회의록_${meeting.id}.pdf`);
});

router.post('/meetings/:id/ars-now', (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.* FROM meetings mt JOIN committees c ON c.id = mt.committee_id
    WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  const baseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
  const count = manualArsTrigger(meeting.id, baseUrl);
  res.redirect(`/admin/meetings/${meeting.id}#ars-result-${count}`);
});

router.get('/meetings/:id/sms-send', (req, res) => {
  const meeting = db.prepare(`
    SELECT mt.*, c.name AS committee_name, c.id AS committee_id, c.operator_id
    FROM meetings mt JOIN committees c ON c.id = mt.committee_id
    WHERE mt.id = ? AND c.operator_id = ?
  `).get(req.params.id, req.session.operatorId);
  if (!meeting) return res.status(404).send('Not found');
  const purpose = req.query.purpose || 'availability';
  const rows = db.prepare(`
    SELECT n.*, m.name AS member_name, m.phone, m.type AS member_type
    FROM notifications n
    JOIN members m ON m.id = n.member_id
    WHERE n.meeting_id = ? AND n.channel = 'sms'
      AND n.type IN (?, 'reminder', 'meeting_confirmed', 'signature_request')
    ORDER BY n.sent_at DESC
  `).all(meeting.id, purpose === 'availability' ? 'availability_request' : purpose);
  const seen = new Map();
  for (const r of rows) {
    if (!seen.has(r.member_id)) seen.set(r.member_id, r);
  }
  const messages = [...seen.values()];

  // 전체 공통 문자(공유 투표 링크) — 가능일정/리마인드 유형일 때만 (이름 선택 후 투표)
  let groupSms = null;
  if (purpose === 'availability' || purpose === 'reminder') {
    const baseUrl = mailer.getPublicBaseUrl() || `${req.protocol}://${req.get('host')}`;
    const groupLink = `${baseUrl}/g/${ensureGroupToken(meeting.id)}`;
    groupSms = purpose === 'reminder'
      ? `[리마인드] 위원님, "${meeting.title}" 가능일정 회신 부탁드립니다.\n본인 이름 선택 후 응답: ${groupLink}`
      : `[${meeting.committee_name}]\n위원님, "${meeting.title}" 가능일정 회신 부탁드립니다.\n본인 이름 선택 후 응답: ${groupLink}`;
  }

  res.render('admin/sms_send', { meeting, messages, purpose, groupSms });
});

router.get('/notifications', (req, res) => {
  const notifs = db.prepare(`
    SELECT n.*, m.name AS member_name, mt.title AS meeting_title, c.name AS committee_name
    FROM notifications n
    LEFT JOIN members m ON m.id = n.member_id
    LEFT JOIN meetings mt ON mt.id = n.meeting_id
    LEFT JOIN committees c ON c.id = mt.committee_id
    WHERE c.operator_id = ? AND n.channel = 'email'
    ORDER BY n.sent_at DESC LIMIT 200
  `).all(req.session.operatorId).map(parseSendStatus);
  res.render('admin/notifications', { notifications: notifs });
});

module.exports = router;
