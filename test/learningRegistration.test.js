const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const session = require('express-session');
const { JSDOM } = require('jsdom');

process.env.DB_SKIP_STARTUP_CHECK = '1';
const db = require('../config/db');
const accounts = require('../services/learningAccountService');
const learningRoutes = require('../routes/learningRoutes');

test.after(() => db.end());

test('learner registration groups affiliations and approves accounts without membership identifiers', async (t) => {
  const registry = [
    { c_id: 4, c_name: 'สหกรณ์ออมทรัพย์ทดสอบ', coop_group: 'สหกรณ์', c_type: 'ออมทรัพย์', in_out_group: 'นอก' },
    { c_id: 8, c_name: 'สหกรณ์นิคมทดสอบ', coop_group: 'สหกรณ์', c_type: 'นิคม', in_out_group: 'ใน' },
    { c_id: 12, c_name: 'กลุ่มเกษตรกรทดสอบ', coop_group: 'กลุ่มเกษตรกร' },
    { c_id: 14, c_name: 'สหกรณ์บริการทดสอบ', coop_group: 'สหกรณ์', c_type: 'บริการ', in_out_group: 'นอก' }
  ];
  const records = [];
  t.mock.method(db, 'execute', async (sql, params) => {
    if (sql.includes('FROM active_coop')) {
      assert.match(sql, /c_status = 'ดำเนินการ'/);
      assert.match(sql, /coop_group IN \('สหกรณ์', 'กลุ่มเกษตรกร'\)/);
      return [params ? registry.filter(({ c_id }) => String(c_id) === params[0]) : registry];
    }
    if (sql.includes('INSERT INTO learning_learners')) {
      assert.equal(params.length, 5);
      assert.match(sql, /member_number\) VALUES \(\?, \?, \?, \?, \?, ''\)/);
      const [username, , full_name, cooperative_id, cooperative_name] = params;
      records.push({ id: records.length + 1, username, full_name, cooperative_id, cooperative_name, status: 'pending' });
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('UPDATE learning_learners')) {
      assert.doesNotMatch(sql, /member_number/);
      const [status, , id] = params;
      const record = records.find((row) => String(row.id) === id && row.status === 'pending');
      if (record) record.status = status;
      return [{ affectedRows: Number(Boolean(record)) }];
    }
    if (sql.includes('FROM learning_learners')) {
      assert.doesNotMatch(sql, /member_number/);
      return [records.filter(({ status }) => status === 'pending')
        .map(({ id, username, full_name, cooperative_name }) => ({ id, username, full_name, cooperative_name }))];
    }
    assert.fail(sql);
  });

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '../views'));
  app.use(express.urlencoded({ extended: false }));
  app.use(session({ secret: 'learning-registration-fixture', resave: false, saveUninitialized: false }));
  app.use('/learning', learningRoutes);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/learning/register`;
  const page = await fetch(url);
  assert.equal(page.status, 200);
  const cookie = page.headers.get('set-cookie').split(';', 1)[0];
  const doc = new JSDOM(await page.text()).window.document;
  assert.equal(doc.querySelector('[name="memberNumber"]'), null);
  const groups = [...doc.querySelectorAll('select optgroup')];
  assert.deepEqual(groups.map(({ label }) => label), [
    'สหกรณ์ออมทรัพย์', 'สหกรณ์ภาคการเกษตร', 'กลุ่มเกษตรกร', 'สำนักงานสหกรณ์จังหวัด', 'สหกรณ์ประเภทอื่น'
  ]);
  assert.deepEqual(groups.map((group) => group.firstElementChild.value), ['4', '8', '12', '0', '14']);

  const submit = (cooperativeId, username, overrides = {}) => fetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie },
    body: new URLSearchParams({
      token: doc.querySelector('[name="token"]').value, returnTo: '/learning',
      username, fullname: 'ชื่อ ทดสอบ', cooperativeId,
      password: 'fixture-password', confirmPassword: 'fixture-password', ...overrides
    })
  });
  assert.equal((await submit('999', 'unknown-fixture')).status, 400);
  const invalid = await submit('0', 'office-fixture', { confirmPassword: 'different-password' });
  assert.equal(invalid.status, 400);
  const errorDoc = new JSDOM(await invalid.text()).window.document;
  assert.equal(errorDoc.querySelector('[name="cooperativeId"]').value, '0');
  assert.equal(errorDoc.querySelector('[name="memberNumber"]'), null);
  assert.equal(records.length, 0);

  for (const [id, username] of [['0', 'office-fixture'], ['12', 'farmer-fixture'], ['4', 'member-fixture']]) {
    const response = await submit(id, username);
    assert.equal(response.status, 303);
    assert.match(response.headers.get('location'), /^\/learning\/login\?registered=1/);
  }
  const legacy = await submit('0', 'office-legacy-fixture', { memberNumber: 'OLD-INPUT' });
  assert.equal(legacy.status, 303);
  assert.deepEqual(records.map(({ cooperative_id }) => cooperative_id), [0, 12, 4, 0]);
  const pending = await accounts.listPending();
  assert.deepEqual(pending.map(({ cooperative_name }) => cooperative_name), [
    'สำนักงานสหกรณ์จังหวัดชัยภูมิ', 'กลุ่มเกษตรกรทดสอบ', 'สหกรณ์ออมทรัพย์ทดสอบ', 'สำนักงานสหกรณ์จังหวัดชัยภูมิ'
  ]);
  for (const row of pending) await accounts.review(String(row.id), 'approve', 1);
  assert.equal((await accounts.listPending()).length, 0);
});
