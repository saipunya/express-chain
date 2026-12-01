const bcrypt = require('bcryptjs');
const db = require('../config/db');
const { LearningError } = require('./learningService');

const usernamePattern = /^[a-z0-9._-]{3,60}$/;
const dummyHash = bcrypt.hashSync('learning-sign-in-placeholder', 12);
// Registry institutions use positive IDs. The provincial office is outside that registry.
const PROVINCIAL_OFFICE = { c_id: 0, c_name: 'สำนักงานสหกรณ์จังหวัดชัยภูมิ' };

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function affiliationGroup(row) {
  if (text(row.coop_group) === 'กลุ่มเกษตรกร') return 'farmers';
  const type = text(row.c_type).replace(/\s/g, '').replace(/^สหกรณ์/, '');
  const sector = text(row.in_out_group).replace(/\s/g, '');
  if (type === 'ออมทรัพย์') return 'savings';
  if (['ใน', 'ภาคการเกษตร', 'ในภาคเกษตร', 'ในภาคการเกษตร'].includes(sector)
    || (!sector && ['เกษตร', 'การเกษตร', 'นิคม', 'ประมง'].includes(type))) {
    return 'agriculture';
  }
  return 'other';
}

async function listAffiliations() {
  const [rows] = await db.execute(`SELECT c_id, c_name, coop_group, c_type, in_out_group FROM active_coop
    WHERE c_id > 0 AND c_status = 'ดำเนินการ' AND coop_group IN ('สหกรณ์', 'กลุ่มเกษตรกร')
    ORDER BY c_name, c_id`);
  const groups = {
    savings: { label: 'สหกรณ์ออมทรัพย์', institutions: [] },
    agriculture: { label: 'สหกรณ์ภาคการเกษตร', institutions: [] },
    farmers: { label: 'กลุ่มเกษตรกร', institutions: [] },
    office: { label: 'สำนักงานสหกรณ์จังหวัด', institutions: [PROVINCIAL_OFFICE] },
    other: { label: 'สหกรณ์ประเภทอื่น', institutions: [] }
  };
  for (const row of rows) groups[affiliationGroup(row)].institutions.push(row);
  return Object.values(groups).filter(({ institutions }) => institutions.length);
}

async function findAffiliation(id) {
  if (id === String(PROVINCIAL_OFFICE.c_id)) return PROVINCIAL_OFFICE;
  const [[institution]] = await db.execute(`SELECT c_id, c_name FROM active_coop
    WHERE c_id = ? AND c_status = 'ดำเนินการ' AND coop_group IN ('สหกรณ์', 'กลุ่มเกษตรกร') LIMIT 1`, [id]);
  return institution;
}

async function register(body) {
  const fullname = text(body.fullname).replace(/\s+/g, ' ');
  const username = text(body.username).toLowerCase();
  const password = body.password;
  const cooperativeId = text(body.cooperativeId);
  if (!fullname || fullname.length > 150 || !/^(?:0|[1-9]\d{0,14})$/.test(cooperativeId)) {
    throw new LearningError(400, 'กรุณาระบุชื่อและเลือกสังกัดให้ถูกต้อง');
  }
  if (!usernamePattern.test(username)) {
    throw new LearningError(400, 'ชื่อผู้ใช้ต้องมี 3–60 ตัว ใช้ตัวอักษรภาษาอังกฤษ ตัวเลข จุด ขีด และขีดล่างได้');
  }
  if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password) > 72 || password !== body.confirmPassword) {
    throw new LearningError(400, 'ใช้รหัสผ่านอย่างน้อย 8 ตัวอักษรและกรอกรหัสผ่านยืนยันให้ตรงกัน');
  }
  const institution = await findAffiliation(cooperativeId);
  if (!institution) throw new LearningError(400, 'กรุณาเลือกสังกัดจากรายการในจังหวัดชัยภูมิ');
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    // Keep the required legacy column empty for new accounts.
    await db.execute(`INSERT INTO learning_learners (username, password_hash, full_name,
      cooperative_id, cooperative_name, member_number) VALUES (?, ?, ?, ?, ?, '')`,
    [username, passwordHash, fullname, institution.c_id, institution.c_name]);
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') throw new LearningError(409, 'ชื่อผู้ใช้นี้ถูกใช้แล้ว กรุณาเลือกชื่อผู้ใช้อื่น');
    throw error;
  }
}

async function login(body) {
  const username = text(body.username).toLowerCase();
  const password = typeof body.password === 'string' && Buffer.byteLength(body.password) <= 72 ? body.password : '';
  const [[learner]] = await db.execute(`SELECT id, username, password_hash, full_name, status
    FROM learning_learners WHERE username = ? LIMIT 1`, [usernamePattern.test(username) ? username : '']);
  if (!(await bcrypt.compare(password, learner?.password_hash || dummyHash)) || !learner) {
    throw new LearningError(401, 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  if (learner.status === 'pending') throw new LearningError(403, 'บัญชีอยู่ระหว่างตรวจสอบ กรุณารอเจ้าหน้าที่อนุมัติ');
  if (learner.status === 'rejected') throw new LearningError(403, 'บัญชียังไม่ได้รับอนุมัติ กรุณาติดต่อสำนักงานสหกรณ์จังหวัดชัยภูมิ');
  return { id: learner.id, username: learner.username, fullname: learner.full_name, kind: 'learner' };
}

async function listPending() {
  const [rows] = await db.execute(`SELECT id, full_name, username, cooperative_name
    FROM learning_learners WHERE status = 'pending' ORDER BY id LIMIT 100`);
  return rows;
}

async function review(id, action, reviewerId) {
  if (!/^[1-9]\d{0,14}$/.test(id) || !['approve', 'reject'].includes(action)) {
    throw new LearningError(400, 'กรุณาเลือกรายการสมัครและผลการตรวจสอบ');
  }
  const [result] = await db.execute(`UPDATE learning_learners SET status = ?,
    reviewed_by = ?, reviewed_at = NOW() WHERE id = ? AND status = 'pending'`,
  [action === 'approve' ? 'active' : 'rejected', reviewerId, id]);
  if (!result.affectedRows) throw new LearningError(409, 'คำขอนี้ได้รับการตรวจสอบแล้ว');
}

module.exports = { listAffiliations, register, login, listPending, review };
