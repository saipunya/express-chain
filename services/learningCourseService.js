const { randomUUID } = require('node:crypto');
const db = require('../config/db');
const { LearningError, isUuid } = require('./learningService');
const { MAX_ITEMS, isValidQuestion } = require('../utils/learningQuestions');

const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const MAX_CATEGORY_LENGTH = 60;
const MAX_LESSON_TEXT_LENGTH = 2500;
const courseCovers = Object.freeze({
  basics: 'พื้นฐานการสหกรณ์',
  accounting: 'การเงินและบัญชี',
  meetings: 'การประชุมและคณะกรรมการ',
  excel: 'ทักษะ Excel',
  controls: 'การควบคุมภายใน'
});

function youtubeId(input) {
  if (typeof input !== 'string' || input.length > 2000) return null;
  try {
    const url = new URL(input.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password) return null;
    const path = url.pathname.split('/').filter(Boolean);
    let id;
    if (url.hostname === 'youtu.be' && path.length === 1) id = path[0];
    if (youtubeHosts.has(url.hostname)) {
      if (url.pathname === '/watch') id = url.searchParams.get('v');
      if (path.length === 2 && ['embed', 'shorts', 'live'].includes(path[0])) id = path[1];
    }
    return typeof id === 'string' && videoIdPattern.test(id) ? id : null;
  } catch {
    return null;
  }
}

const videoUrl = (id) => `https://www.youtube.com/watch?v=${id}`;
const parseJson = (content) => typeof content === 'string' ? JSON.parse(content) : content;
const trim = (value) => typeof value === 'string' ? value.trim() : '';
const items = (value) => value && typeof value === 'object' ? Object.values(value) : [];
const coverUrl = (cover) => typeof cover === 'string' && Object.hasOwn(courseCovers, cover) ? `/images/learning/${cover}.webp` : null;

function formValues(body) {
  return {
    title: trim(body.title), description: trim(body.description), category: trim(body.category),
    cover: trim(body.cover), passPercent: trim(body.passPercent),
    lessons: items(body.lessons).slice(0, MAX_ITEMS + 1).map((row) => ({
      title: trim(row?.title), videoUrl: trim(row?.videoUrl),
      bodyText: trim(row?.bodyText), requiredSeconds: trim(row?.requiredSeconds)
    })),
    questions: items(body.questions).slice(0, MAX_ITEMS + 1).map((row) => ({
      prompt: trim(row?.prompt), choices: [0, 1, 2].map((index) => trim(row?.choices?.[index])), correct: trim(row?.correct)
    }))
  };
}

function toForm(course, requestedSource) {
  const previousPre = course.quizzes?.pre ?? [];
  const previousPost = course.quizzes?.post ?? [];
  const source = previousPost.length && (!previousPre.length || requestedSource === 'post') ? 'post' : 'pre';
  const questions = course.questions ?? (source === 'post' ? previousPost : previousPre);
  const canChooseSource = !course.questions && previousPre.length && previousPost.length
    && JSON.stringify(previousPre) !== JSON.stringify(previousPost);
  return {
    title: course.title, description: course.description, category: course.category ?? '',
    cover: course.cover ?? '', passPercent: String(course.passPercent),
    lessons: course.lessons.map((lesson) => ({
      ...lesson,
      videoUrl: lesson.videoId ? videoUrl(lesson.videoId) : '',
      bodyText: (lesson.sections ?? []).map(([heading, text]) => [heading, text].filter(Boolean).join('\n')).join('\n\n')
    })),
    questions: questions.map((question) => ({ ...question, correct: String(question.correct) })),
    previousQuizSource: canChooseSource ? source : null
  };
}

function validate(form, publish) {
  if (!form.title || form.title.length > 150 || form.description.length > 2000) {
    throw new LearningError(400, 'กรุณากรอกชื่อรายวิชาและตรวจความยาวของชื่อและคำอธิบาย');
  }
  if (form.category.length > MAX_CATEGORY_LENGTH) {
    throw new LearningError(400, `ชื่อหมวดหมู่ต้องไม่เกิน ${MAX_CATEGORY_LENGTH} ตัวอักษร`);
  }
  if (form.cover && !coverUrl(form.cover)) throw new LearningError(400, 'กรุณาเลือกภาพปกจากรายการ');
  if (!/^(?:[1-9]\d?|100)$/.test(form.passPercent)) throw new LearningError(400, 'เกณฑ์ผ่านต้องเป็นจำนวนเต็มระหว่าง 1 ถึง 100');
  const lessonRows = form.lessons.filter((row) => row.title || row.videoUrl || row.bodyText);
  if (form.lessons.length > MAX_ITEMS || form.questions.length > MAX_ITEMS) {
    throw new LearningError(400, `เพิ่มบทเรียนและคำถามได้อย่างละไม่เกิน ${MAX_ITEMS} รายการ`);
  }
  const lessons = lessonRows.map((row, index) => {
    const videoId = youtubeId(row.videoUrl);
    const requiredSeconds = Number(row.requiredSeconds);
    if (!row.title || row.title.length > 150 || (!row.bodyText && !videoId) || (row.videoUrl && !videoId)
      || !/^\d{1,4}$/.test(row.requiredSeconds) || requiredSeconds < 1 || requiredSeconds > 7200) {
      throw new LearningError(400, `บทที่ ${index + 1} ต้องมีชื่อ บทอ่านหรือลิงก์ YouTube ที่ถูกต้อง และเวลาเรียน 1–7,200 วินาที`);
    }
    if (row.bodyText.length > MAX_LESSON_TEXT_LENGTH) {
      throw new LearningError(400, `บทอ่านบทที่ ${index + 1} ต้องไม่เกิน ${MAX_LESSON_TEXT_LENGTH} ตัวอักษร`);
    }
    const lesson = { id: String(index + 1), title: row.title, requiredSeconds };
    if (videoId) lesson.videoId = videoId;
    if (row.bodyText) lesson.sections = row.bodyText.replace(/\r\n/g, '\n').split(/\n\s*\n/).map((text) => ['', text]);
    return lesson;
  });
  const questions = form.questions.filter((row) => row.prompt || row.choices.some(Boolean)).map((row, index) => {
    if (!isValidQuestion(row)) {
      throw new LearningError(400, `ข้อที่ ${index + 1} ต้องมีคำถาม ตัวเลือกต่างกัน 3 ตัว และคำตอบที่ถูก`);
    }
    return { ...row, correct: Number(row.correct) };
  });
  if (publish && (!lessons.length || !questions.length)) {
    throw new LearningError(400, 'ก่อนเผยแพร่ให้เพิ่มอย่างน้อย 1 บทเรียน และ 1 คำถามในชุดข้อสอบ');
  }
  return {
    title: form.title, description: form.description, category: form.category, cover: form.cover,
    passPercent: Number(form.passPercent), lessons, questions
  };
}

async function listPublished(learnerId, courseId = null) {
  const [rows] = await db.execute(`SELECT c.id, v.revision, v.content
    FROM learning_courses c
    LEFT JOIN learning_enrollments e ON e.course_id = c.id AND e.learner_id = ?
    JOIN learning_course_versions v ON v.course_id = c.id AND v.revision = COALESCE(e.course_revision, c.published_revision)
    ${courseId ? 'WHERE c.id = ?' : ''} ORDER BY c.updated_at DESC, c.id`, courseId ? [learnerId, courseId] : [learnerId]);
  return rows.map((row) => {
    const course = parseJson(row.content);
    return { ...course, category: course.category || 'ทั่วไป', id: row.id, revision: row.revision };
  });
}

async function listDrafts() {
  const [rows] = await db.query('SELECT id, draft, revision, published_revision FROM learning_courses ORDER BY updated_at DESC, id');
  return rows.map((row) => ({ ...row, draft: parseJson(row.draft) }));
}

async function getDraft(id) {
  if (!isUuid(id)) throw new LearningError(404, 'ไม่พบรายวิชาที่คุณเลือก');
  const [[row]] = await db.execute('SELECT id, draft, revision, published_revision FROM learning_courses WHERE id = ?', [id]);
  if (!row) throw new LearningError(404, 'ไม่พบรายวิชาที่คุณเลือก');
  return { ...row, draft: parseJson(row.draft) };
}

async function insertCourse(connection, id, json, publish) {
  await connection.execute('INSERT INTO learning_courses (id, draft, published_revision) VALUES (?, ?, ?)',
    [id, json, publish ? 1 : null]);
}

async function seedPublishedCourses(entries) {
  const prepared = entries.map(({ id, ...body }) => {
    if (!isUuid(id)) throw new LearningError(400, 'รหัสรายวิชาตัวอย่างไม่ถูกต้อง');
    return { id, json: JSON.stringify(validate(formValues(body), true)) };
  });
  const connection = await db.getConnection();
  const added = [];
  try {
    await connection.beginTransaction();
    for (const { id, json } of prepared) {
      try {
        await insertCourse(connection, id, json, true);
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') continue;
        throw error;
      }
      await connection.execute('INSERT INTO learning_course_versions VALUES (?, 1, ?)', [id, json]);
      added.push(id);
    }
    await connection.commit();
    return added;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function save(id, expectedRevision, form, intent) {
  if (!['save', 'publish'].includes(intent)) throw new LearningError(400, 'กรุณาเลือกบันทึกร่างหรือเผยแพร่');
  if (id && !isUuid(id)) throw new LearningError(404, 'ไม่พบรายวิชาที่คุณเลือก');
  if (id && !/^[1-9]\d{0,9}$/.test(expectedRevision)) throw new LearningError(400, 'กรุณาเปิดหน้าแก้ไขอีกครั้ง');
  const publish = intent === 'publish';
  const json = JSON.stringify(validate(form, publish));
  const courseId = id || randomUUID();
  const revision = id ? Number(expectedRevision) + 1 : 1;
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    if (id) {
      const [result] = await connection.execute(`UPDATE learning_courses SET draft = ?, revision = ?,
        published_revision = COALESCE(?, published_revision) WHERE id = ? AND revision = ?`,
      [json, revision, publish ? revision : null, courseId, expectedRevision]);
      if (!result.affectedRows) throw new LearningError(409, 'รายวิชานี้ถูกแก้ไขแล้ว กรุณาเปิดฉบับล่าสุดก่อนบันทึก');
    } else {
      await insertCourse(connection, courseId, json, publish);
    }
    if (publish) await connection.execute('INSERT INTO learning_course_versions VALUES (?, ?, ?)', [courseId, revision, json]);
    await connection.commit();
    return courseId;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = {
  MAX_CATEGORY_LENGTH, MAX_LESSON_TEXT_LENGTH, courseCovers, coverUrl,
  formValues, toForm, youtubeId, listPublished, listDrafts, getDraft, save, seedPublishedCourses
};
