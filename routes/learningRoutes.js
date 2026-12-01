const express = require('express');
const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const [legacyCourse] = require('../config/learningCourses');
const courses = require('../services/learningCourseService');
const accounts = require('../services/learningAccountService');
const learning = require('../services/learningService');
const renderCertificate = require('../services/learningCertificate');
const { noCache, isLoginReturnPath, isLearningPath } = require('../middlewares/authMiddleware');
const { quizQuestions } = require('../utils/learningQuestions');
const { createQuizForm, readQuizForm } = require('../utils/learningQuizForm');

const router = express.Router();
const loginUrl = '/learning/login';
const registerUrl = '/learning/register';
const attempts = new Map();
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
let nextAttemptCleanup = 0;
const courseUrl = (course) => `/learning/${course.id}`;
const lessonUrl = (course, lesson) => `${courseUrl(course)}/lessons/${lesson.id}`;
const quizNames = { pre: 'แบบทดสอบก่อนเรียน', post: 'แบบทดสอบหลังเรียน' };
const wantsJson = (req) => req.is('application/json') || req.get('accept') === 'application/json';

function duration(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function catalogText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function catalogKey(value) {
  return value.normalize('NFC').toLocaleLowerCase('th');
}

function render(res, view, locals) {
  res.render('learning/layout', {
    view, duration, loginUrl, registerUrl, courseUrl, lessonUrl, courseCoverUrl: courses.coverUrl, quizNames, quizQuestions, ...locals
  });
}

function renderQuiz(res, kind, quizForm, answers = {}, error = null) {
  const questions = quizForm.questions.map(({ prompt, choices }) => ({ prompt, choices }));
  render(res, 'quiz', {
    title: quizNames[kind], kind, submissionId: quizForm.submissionId, orderProof: quizForm.proof, error, answers, questions
  });
}

function quizScope(req, { course, account }) {
  return JSON.stringify([req.sessionID, account.kind ?? 'coopchain', account.id, course.id, course.revision ?? null]);
}

function limitAttempts(key, limit) {
  const now = Date.now();
  if (now >= nextAttemptCleanup) {
    for (const [bucket, entry] of attempts) {
      if (entry.expires <= now) attempts.delete(bucket);
    }
    nextAttemptCleanup = now + 60000;
  }
  const stored = attempts.get(key);
  const entry = stored && stored.expires > now ? stored : { expires: now + ATTEMPT_WINDOW_MS, count: 0 };
  if (entry.count >= limit || (!stored && attempts.size >= 10000)) {
    throw new learning.LearningError(429, 'ลองหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่');
  }
  entry.count += 1;
  attempts.set(key, entry);
}

function memberReturnTo(value) {
  return isLoginReturnPath(value) && isLearningPath(value) ? value : '/learning';
}

async function openLearnerSession(req, learner) {
  const previous = req.session;
  await new Promise((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
  const { cookie, learningLearner, learningToken, ...existing } = previous;
  Object.assign(req.session, existing, { learningLearner: learner });
  req.session.cookie.maxAge = cookie.maxAge;
}

router.use(noCache, (req, res, next) => {
  res.locals.user = req.session.learningLearner || null;
  const isRead = ['GET', 'HEAD'].includes(req.method);
  if (isRead) {
    if (req.path !== '/' || req.session.learningLearner) req.session.learningToken ||= randomBytes(32).toString('hex');
  }
  res.locals.token = req.session.learningToken;
  if (!isRead) {
    const token = req.body?.token ?? req.get('x-learning-csrf-token');
    const expected = req.session.learningToken;
    if (!expected && wantsJson(req) && !req.session.learningLearner && !req.session.user) {
      return res.status(401).json({ message: 'กรุณาเข้าสู่ระบบอีกครั้ง' });
    }
    if (!expected || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)
      || !timingSafeEqual(Buffer.from(expected), Buffer.from(token))) {
      throw new learning.LearningError(403, 'กรุณาเปิดหน้าเรียนใหม่แล้วลองอีกครั้ง');
    }
  }
  next();
});

router.get('/', async (req, res) => {
  const learner = req.session.learningLearner;
  const coopchainUser = req.session.user;
  const published = await courses.listPublished(learner?.id ?? null);
  const legacyProgress = coopchainUser?.id && await learning.getProgress(coopchainUser, legacyCourse);
  if (legacyProgress?.enrollment) published.push(legacyCourse);

  const categories = new Map(published.map(({ category }) => [catalogKey(category), category]));
  const categoryOptions = [...categories.entries()].sort((a, b) => a[1].localeCompare(b[1], 'th'));
  const search = catalogText(req.query.q, 150);
  const requestedCategory = catalogKey(catalogText(req.query.category, courses.MAX_CATEGORY_LENGTH));
  const selectedCategory = categories.has(requestedCategory) ? requestedCategory : '';
  const searchTerms = catalogKey(search).split(/\s+/).filter(Boolean);
  const matchingCourses = published.filter((course) => {
    if (selectedCategory && catalogKey(course.category) !== selectedCategory) return false;
    const searchable = catalogKey(`${course.title} ${course.description} ${course.category}`);
    return searchTerms.every((term) => searchable.includes(term));
  });
  const catalog = await Promise.all(matchingCourses.map(async (course) => ({
    course,
    progress: course === legacyCourse ? legacyProgress : await learning.getProgress(learner, course)
  })));
  render(res, 'catalog', { title: 'ระบบเรียนรู้ออนไลน์', catalog, categoryOptions, selectedCategory, search });
});

router.get('/login', (req, res) => {
  const returnTo = memberReturnTo(req.query.returnTo);
  if (req.session.learningLearner) return res.redirect(returnTo === loginUrl ? '/learning' : returnTo);
  render(res, 'login', { title: 'เข้าสู่ระบบผู้เรียน', returnTo, username: '', error: null, registered: req.query.registered === '1' });
});

router.post('/login', async (req, res) => {
  const body = req.body || {};
  const returnTo = memberReturnTo(body.returnTo);
  const username = typeof body.username === 'string' ? body.username.trim().toLowerCase().slice(0, 60) : '';
  try {
    limitAttempts(`login:ip:${req.ip}`, 120);
    if (username) limitAttempts(`login:user:${username}`, 10);
    const learner = await accounts.login(body);
    await openLearnerSession(req, learner);
    res.redirect(303, returnTo);
  } catch (error) {
    if (!(error instanceof learning.LearningError)) throw error;
    res.status(error.status);
    render(res, 'login', { title: 'เข้าสู่ระบบผู้เรียน', returnTo, username, error: error.message, registered: false });
  }
});

router.get('/register', async (req, res) => {
  if (req.session.learningLearner) return res.redirect('/learning');
  const returnTo = memberReturnTo(req.query.returnTo);
  render(res, 'register', { title: 'สมัครบัญชีผู้เรียน', form: {}, error: null, returnTo, affiliations: await accounts.listAffiliations() });
});

router.post('/register', async (req, res) => {
  if (req.session.learningLearner) return res.redirect(303, '/learning');
  const returnTo = memberReturnTo(req.body?.returnTo);
  try {
    limitAttempts(`registration:ip:${req.ip}`, 30);
    await accounts.register(req.body || {});
    res.redirect(303, `${loginUrl}?registered=1&returnTo=${encodeURIComponent(returnTo)}`);
  } catch (error) {
    if (!(error instanceof learning.LearningError)) throw error;
    const form = {};
    for (const key of ['fullname', 'username', 'cooperativeId']) {
      if (typeof req.body?.[key] === 'string') form[key] = req.body[key].slice(0, 150);
    }
    res.status(error.status);
    render(res, 'register', {
      title: 'สมัครบัญชีผู้เรียน', form, returnTo,
      error: error.message, affiliations: await accounts.listAffiliations()
    });
  }
});

router.post('/logout', (req, res) => {
  delete req.session.learningLearner;
  delete req.session.learningToken;
  delete req.session.lastLearningQuiz;
  res.redirect(303, '/learning');
});

router.use('/admin', require('./learningAdmin')(render));

async function loadCourse(req, id) {
  const account = req.session.learningLearner;
  if (id === legacyCourse.id) {
    const legacyAccount = req.session.user;
    const progress = legacyAccount?.id && await learning.getProgress(legacyAccount, legacyCourse);
    return progress?.enrollment ? { course: legacyCourse, account: legacyAccount, progress } : null;
  }
  if (!learning.isUuid(id)) return null;
  const [course] = await courses.listPublished(account?.id ?? null, id);
  return course ? { course, account } : null;
}

router.get('/:overviewId', async (req, res) => {
  const loaded = await loadCourse(req, req.params.overviewId);
  if (!loaded) throw new learning.LearningError(404, 'ไม่พบรายวิชาที่คุณเลือก');
  const { course, account } = loaded;
  const progress = loaded.progress ?? await learning.getProgress(account, course);
  if (progress.enrollment) return render(res, 'course', { title: course.title, course, progress });
  const returnQuery = `?returnTo=${encodeURIComponent(courseUrl(course))}`;
  render(res, 'course-overview', { title: course.title, course, progress, returnQuery });
});

router.param('courseId', async (req, res, next, id) => {
  const learner = req.session.learningLearner;
  if (learner || (id === legacyCourse.id && req.session.user?.id)) {
    const loaded = await loadCourse(req, id);
    if (loaded) {
      res.locals.course = loaded.course;
      res.locals.account = loaded.account;
      return next();
    }
    if (learner) throw new learning.LearningError(404, 'ไม่พบรายวิชาที่คุณเลือก');
  }
  if (wantsJson(req)) return res.status(401).json({ message: 'กรุณาเข้าสู่ระบบอีกครั้ง' });
  return res.redirect(`${loginUrl}?returnTo=${encodeURIComponent(req.originalUrl)}`);
});

router.param('lessonId', (req, res, next, id) => {
  const lesson = res.locals.course.lessons.find((item) => item.id === id);
  if (!lesson) throw new learning.LearningError(404, 'ไม่พบบทเรียนที่คุณเลือก');
  next();
});

router.param('kind', (req, res, next, kind) => {
  if (kind !== 'pre' && kind !== 'post') throw new learning.LearningError(404, 'ไม่พบแบบทดสอบที่คุณเลือก');
  next();
});

router.post('/:courseId/enroll', async (req, res) => {
  const { course } = res.locals;
  await learning.enroll(res.locals.account, course);
  res.redirect(303, courseUrl(course));
});

router.get('/:courseId/lessons/:lessonId', async (req, res) => {
  const { course } = res.locals;
  const progress = await learning.getProgress(res.locals.account, course);
  const index = progress.lessons.findIndex((lesson) => lesson.id === req.params.lessonId);
  const lesson = progress.lessons[index];
  learning.assertLessonAvailable(progress, lesson);
  render(res, 'lesson', {
    title: lesson.title, progress, lesson, lessonNumber: index + 1, timerKey: randomUUID(),
    onwardUrl: progress.lessons[index + 1] ? lessonUrl(course, progress.lessons[index + 1]) : `${courseUrl(course)}/quizzes/post`,
    onwardLabel: progress.lessons[index + 1] ? 'เรียนบทถัดไป' : 'ทำแบบทดสอบหลังเรียน'
  });
});

router.post('/:courseId/lessons/:lessonId/heartbeat', async (req, res) => {
  const elapsedMs = await learning.recordHeartbeat(res.locals.account, res.locals.course,
    req.params.lessonId, req.body?.timerKey, req.body?.start);
  res.json({ elapsedMs });
});

router.get('/:courseId/quizzes/:kind', async (req, res) => {
  const { course } = res.locals;
  const { kind } = req.params;
  const progress = await learning.getProgress(res.locals.account, course);
  learning.assertQuizAvailable(kind, progress);
  const questions = quizQuestions(course, kind);
  if (!questions.length) throw new learning.LearningError(409, 'รายวิชานี้ยังไม่มีคำถามในแบบทดสอบ');
  const scope = quizScope(req, res.locals);
  const previous = req.session.lastLearningQuiz;
  const lastAttempt = progress.post ?? progress.pre;
  const lastId = previous?.scope === scope && previous.kind === kind ? previous.submissionId : lastAttempt?.submission_id;
  const quizForm = createQuizForm(questions, scope, kind, lastId);
  req.session.lastLearningQuiz = { scope, kind, submissionId: quizForm.submissionId };
  renderQuiz(res, kind, quizForm);
});

router.post('/:courseId/quizzes/:kind', async (req, res) => {
  const { course } = res.locals;
  const { kind } = req.params;
  const { submissionId, orderProof, answers } = req.body || {};
  const scope = quizScope(req, res.locals);
  const quizForm = readQuizForm(quizQuestions(course, kind), scope, kind, submissionId, orderProof);
  if (!quizForm) throw new learning.LearningError(400, 'กรุณาเปิดแบบทดสอบใหม่และส่งคำตอบอีกครั้ง');
  try {
    await learning.submitQuiz(res.locals.account, course, kind, quizForm, answers);
  } catch (error) {
    if (!(error instanceof learning.LearningError) || error.status !== 400) throw error;
    res.status(400);
    return renderQuiz(res, kind, quizForm, answers || {}, error.message);
  }
  req.session.lastLearningQuiz = { scope, kind, submissionId };
  res.redirect(303, `${courseUrl(course)}#results`);
});

router.get('/:courseId/certificate', async (req, res) => {
  const progress = await learning.getProgress(res.locals.account, res.locals.course);
  if (!progress.enrollment?.certificate_code || !progress.post?.passed) {
    throw new learning.LearningError(403, 'ใบรับรองจะเปิดให้ดาวน์โหลดเมื่อผ่านแบบทดสอบหลังเรียน');
  }
  renderCertificate(res, progress);
});

router.use((req, res, next) => next(new learning.LearningError(404, 'ไม่พบหน้าที่คุณเลือก')));
router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error instanceof learning.LearningError ? error.status : 500;
  if (status === 500) console.error(`[${req._rid || 'learning'}]`, error);
  const message = status === 500 ? 'ระบบเรียนรู้ออนไลน์ขัดข้องชั่วคราว กรุณาลองใหม่อีกครั้ง' : error.message;
  if (wantsJson(req)) return res.status(status).json({ message });
  res.status(status);
  render(res, 'error', { title: 'ระบบเรียนรู้ออนไลน์', message });
});

module.exports = router;
