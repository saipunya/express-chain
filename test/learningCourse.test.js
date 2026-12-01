const test = require('node:test');
const assert = require('node:assert/strict');

process.env.DB_SKIP_STARTUP_CHECK = '1';
const { coverUrl, formValues, save, toForm, youtubeId } = require('../services/learningCourseService');
const db = require('../config/db');

test.after(() => db.end());

const id = 'M7lc1UVf-VE';

test('learning lessons normalize the common YouTube video link formats', () => {
  for (const url of [
    `https://www.youtube.com/watch?v=${id}&list=unused`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}?si=shared`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/live/${id}`,
    `https://youtube.com/embed/${id}`
  ]) {
    assert.equal(youtubeId(url), id, url);
  }
});

test('learning lessons reject lookalike hosts, playlists without a video and invalid IDs', () => {
  for (const url of [
    `https://youtube.com.example.com/watch?v=${id}`,
    `https://www.youtube.com@example.com/watch?v=${id}`,
    `https://www.youtube.com:1234/watch?v=${id}`,
    'https://www.youtube.com/playlist?list=PL123',
    'https://youtu.be/short',
    `https://youtu.be/${id}/extra`,
    'javascript:alert(1)'
  ]) {
    assert.equal(youtubeId(url), null, url);
  }
});

test('a published course preserves its cover, reading paragraphs and YouTube lessons in the editor', async (t) => {
  let published;
  t.mock.method(db, 'getConnection', async () => ({
    beginTransaction: async () => {},
    execute: async (sql, values) => {
      if (sql.includes('learning_course_versions')) published = JSON.parse(values[2]);
    },
    commit: async () => {},
    release: () => {}
  }));
  const form = formValues({
    title: 'วิชาทดสอบ',
    cover: 'basics',
    passPercent: '80',
    lessons: [
      { title: 'บทอ่าน', bodyText: 'ย่อหน้าแรก\r\n\r\nย่อหน้าที่สอง', requiredSeconds: '20' },
      { title: 'วิดีโอ', videoUrl: `https://youtu.be/${id}`, requiredSeconds: '45' }
    ],
    questions: [{ prompt: 'ข้อใดถูก', choices: ['คำตอบหนึ่ง', 'คำตอบสอง', 'คำตอบสาม'], correct: '0' }]
  });
  await save(null, null, form, 'publish');
  assert.equal(coverUrl(published.cover), '/images/learning/basics.webp');
  assert.equal(coverUrl('../basics'), null);
  assert.deepEqual(published.lessons[0].sections, [['', 'ย่อหน้าแรก'], ['', 'ย่อหน้าที่สอง']]);
  assert.equal(published.lessons[0].videoId, undefined);
  const reopened = toForm(published);
  assert.equal(reopened.cover, 'basics');
  assert.equal(reopened.lessons[0].bodyText, 'ย่อหน้าแรก\n\nย่อหน้าที่สอง');
  assert.equal(reopened.lessons[0].videoUrl, '');
  assert.equal(reopened.lessons[1].videoUrl, `https://www.youtube.com/watch?v=${id}`);
});
