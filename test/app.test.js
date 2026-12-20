'use strict';
// End-to-end tests of every main workflow using the in-memory database.
// Run with: npm test
process.env.DB_DRIVER = 'memory';
process.env.MEMORY_DB_FILE = '';
process.env.SESSION_SECRET = 'test-secret';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin-password-123';
process.env.LOGIN_MAX_FAILURES = '5';
process.env.UPLOAD_DIR = require('path').join(require('os').tmpdir(), `kdla-test-${process.pid}`);

const test = require('node:test');
const assert = require('node:assert');
const { getDb } = require('../src/db');
const { createApp } = require('../src/app');
const { runMigrations } = require('../src/migrations');
const { ensureBootstrapAdmin, createUser } = require('../scripts/lib');
const totp = require('../src/totp');

let server; let base;
const ADMIN_PW = 'Kitwe-office-2026';

class Client {
  constructor() { this.jar = {}; }

  get cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }

  async req(path, opts = {}) {
    const res = await fetch(base + path, {
      redirect: 'manual', ...opts, headers: { ...(opts.headers || {}), cookie: this.cookie },
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const [k, ...v] = pair.split('=');
      if (/expires=Thu, 01 Jan 1970/i.test(c)) delete this.jar[k];
      else this.jar[k] = v.join('=');
    }
    const text = await res.text();
    return { status: res.status, location: res.headers.get('location'), text, headers: res.headers };
  }

  async csrf(path) {
    const r = await this.req(path);
    const m = r.text.match(/name="_csrf" value="([^"]+)"/);
    assert.ok(m, `no csrf token on ${path} (status ${r.status} ${r.location || ''})`);
    return m[1];
  }

  async post(path, fields, formPath) {
    const token = await this.csrf(formPath || path);
    const body = new URLSearchParams();
    body.append('_csrf', token);
    for (const [k, v] of Object.entries(fields)) {
      for (const item of (Array.isArray(v) ? v : [v])) body.append(k, item);
    }
    return this.req(path, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  }

  async postMultipart(path, fields, files, formPath) {
    const token = await this.csrf(formPath);
    const fd = new FormData();
    fd.append('_csrf', token);
    for (const [k, v] of Object.entries(fields)) for (const item of (Array.isArray(v) ? v : [v])) fd.append(k, item);
    for (const f of files) fd.append(f.field || 'attachments', new Blob([f.content], { type: f.type }), f.name);
    return this.req(path, { method: 'POST', body: fd });
  }

  async login(username, password, expect = 302) {
    const r = await this.post('/login', { username, password }, '/login');
    assert.strictEqual(r.status, expect, `login ${username}: ${r.status} ${r.text.slice(0, 200)}`);
    return r;
  }
}

const idFrom = (loc) => loc.split('#')[0].split('?')[0].split('/').pop();
const db = () => getDb();
const userId = async (username) => (await db().find('users', { where: { username } }))[0].id;
const { today } = require('../src/helpers');

const ctx = {};

test.before(async () => {
  await db().init();
  await runMigrations(db());
  await ensureBootstrapAdmin(db());
  { const [adm] = await db().find('users', { where: { role: 'admin' } }); if (adm) await db().replace('users', { ...adm, office: 'Kitwe Main Office' }); }
  await createUser(db(), { username: 'officer1', password: 'officer-password-1', fullName: 'Mwila Banda', office: 'Fisenge Office' });
  await createUser(db(), { username: 'officer2', password: 'officer-password-2', fullName: 'Chanda Phiri', office: 'Fisenge Office' });
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server && server.close());


/** Approves the attendance of every report (the administrator's check, done directly for tests about counting). */
async function approveAttendance() {
  for (const r of await db().find('reports', {})) {
    if (r.attendanceStatus && r.attendanceStatus !== 'Approved') await db().replace('reports', { ...r, attendanceStatus: 'Approved' });
  }
}

test('public endpoints and anonymous visitors', async () => {
  const c = new Client();
  let r = await c.req('/healthz');
  assert.strictEqual(r.status, 200);
  r = await c.req('/robots.txt');
  assert.match(r.text, /Disallow: \//);
  r = await c.req('/favicon.ico');
  assert.strictEqual(r.status, 200);
  r = await c.req('/cases');
  assert.strictEqual(r.status, 302);
  assert.match(r.location, /^\/login\?next=/);
  assert.ok(!c.jar['kdla.sid'], 'redirecting an anonymous visitor must not create a session');
  r = await c.req('/login?next=%2Fcases');
  assert.match(r.text, /Please log in to continue/);
  assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex, nofollow');
});

test('first administrator must change the bootstrap password', async () => {
  const c = new Client();
  await c.login('admin', 'admin-password-123');
  let r = await c.req('/');
  assert.strictEqual(r.status, 302);
  assert.strictEqual(r.location, '/account/password');
  r = await c.post('/account/password', { current: 'admin-password-123', password: 'short', confirm: 'short' }, '/account/password');
  assert.strictEqual(r.status, 400);
  r = await c.post('/account/password', { current: 'admin-password-123', password: 'admin-password-456', confirm: 'admin-password-456' }, '/account/password');
  assert.strictEqual(r.status, 400, 'password containing the username is refused');
  r = await c.post('/account/password', { current: 'admin-password-123', password: ADMIN_PW, confirm: ADMIN_PW }, '/account/password');
  assert.strictEqual(r.status, 302);
  r = await c.req('/');
  assert.strictEqual(r.status, 200);
});

test('rejects form posts without a CSRF token and anonymous uploads', async () => {
  const c = new Client();
  await c.login('admin', ADMIN_PW);
  let r = await c.req('/stakeholders', { method: 'POST', body: 'name=X', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.strictEqual(r.status, 403);
  const anon = new Client();
  const fd = new FormData();
  fd.append('attachments', new Blob(['x'.repeat(1000)], { type: 'application/pdf' }), 'a.pdf');
  r = await anon.req('/cases', { method: 'POST', body: fd });
  assert.ok([302, 403].includes(r.status), `anonymous upload status ${r.status}`);
});

test('wrong passwords lock the account; admin can unlock', async () => {
  await createUser(db(), { username: 'locktest', password: 'locktest-password-1', fullName: 'Lock Test' });
  const c = new Client();
  for (let i = 0; i < 5; i += 1) await c.login('locktest', 'wrong-password', 401);
  await c.login('locktest', 'locktest-password-1', 423);
  const a = new Client();
  await a.login('admin', ADMIN_PW);
  const id = await userId('locktest');
  const r = await a.post(`/admin/users/${id}`, { fullName: 'Lock Test', role: 'officer', active: 'on', unlock: 'on' }, `/admin/users/${id}/edit`);
  assert.strictEqual(r.status, 302);
  await c.login('locktest', 'locktest-password-1', 302);
});

test('full workflow: client, conflict checks, case, diary, tasks, referral, report, chat, statistics', async () => {
  const a = new Client();
  await a.login('admin', ADMIN_PW);
  ctx.admin = a;

  let r = await a.post('/admin/projects', {
    title: 'Access to Justice', donor: 'DIHR', startDate: '2026-01-01', endDate: '2027-12-31', budget: '600000', currency: 'DKK',
  }, '/admin/projects/new');
  assert.strictEqual(r.status, 302);
  const projectId = (await db().find('projects', {}))[0].id;

  // Validation
  r = await a.post('/people/clients', { firstName: '', lastName: 'X', ageCategory: '' }, '/people/clients/new');
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Enter a first name/);
  r = await a.post('/people/clients', { firstName: 'Old', lastName: 'Girl', age: '40', ageCategory: 'Girl' }, '/people/clients/new');
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Girl is for people under 18/);

  r = await a.post('/people/clients', {
    firstName: 'Mary', lastName: 'Sampa', nrc: '123456781', age: '42', ageCategory: 'Woman', civilStatus: 'Widow or Widower',
    disability: 'Not Disabled', contact: '0977000000', projectId, caseNumber: 'FIS-001', referralSource: 'Community Meeting',
    consentRecord: 'yes', consentShare: 'yes',
  }, '/people/clients/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  const clientId = idFrom(r.location);
  const client = await db().get('people', clientId);
  assert.strictEqual(client.nrc, '123456/78/1');
  assert.strictEqual(client.nameKey, 'mary sampa');
  assert.strictEqual(client.consentDate, today());

  r = await a.post('/people/clients', { firstName: 'Dup', lastName: 'Licate', nrc: '123456/78/1', ageCategory: 'Man' }, '/people/clients/new');
  assert.strictEqual(r.status, 400, 'duplicate NRC rejected');

  // Duplicate name needs confirmation
  r = await a.post('/people/clients', { firstName: 'MARY', lastName: ' sampa ', ageCategory: 'Woman' }, '/people/clients/new');
  assert.strictEqual(r.status, 409);
  assert.match(r.text, /may already be registered/);

  r = await a.post('/people/defendants', { firstName: 'John', lastName: 'Mansa', ageCategory: 'Man', versusClientId: clientId }, '/people/defendants/new');
  assert.strictEqual(r.status, 302);
  const defendantId = idFrom(r.location);

  // Registering the opponent as a client triggers the conflict check
  r = await a.post('/people/clients', { firstName: 'John', lastName: 'Mansa', ageCategory: 'Man' }, '/people/clients/new');
  assert.strictEqual(r.status, 409);
  assert.match(r.text, /Possible conflict of interest/);
  r = await a.req('/conflicts?name=john+mansa');
  assert.match(r.text, /Other party \(opponent\)/);

  const officerId = await userId('officer1');
  r = await a.postMultipart('/cases', {
    heading: 'Mary Sampa vs John Mansa', openedOn: '2026-03-02', caseTypes: ['Land and Property'], services: ['Legal Advice', 'Mediation'],
    complaint: 'Land grabbed after husband died.', status: 'Open Active Case', officerId,
    clientIds: [clientId], defendantIds: [defendantId], office: 'Fisenge Office',
  }, [{ name: 'statement.pdf', type: 'application/pdf', content: '%PDF-1.4 test' }], '/cases/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  const caseId = idFrom(r.location);
  ctx.caseId = caseId;
  const kase = await db().get('cases', caseId);
  assert.strictEqual(kase.caseNumber, 'KDLA/2026/0001');
  assert.strictEqual(kase.attachments.length, 1);

  r = await a.req(`/cases/${caseId}`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Mary Sampa vs John Mansa/);
  assert.match(r.text, /statement\.pdf/);

  r = await a.req(`/files/cases/${caseId}/${kase.attachments[0].id}`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.text, '%PDF-1.4 test');
  assert.strictEqual(r.headers.get('content-security-policy'), null, 'no page CSP on file downloads');

  // Case diary
  r = await a.post(`/cases/${caseId}/notes`, { type: 'Mediation session', date: today(), minutes: '90', text: 'Met both parties with the headman.' }, `/cases/${caseId}`);
  assert.strictEqual(r.status, 302);
  r = await a.post(`/cases/${caseId}/notes`, { type: 'Phone call', date: '2999-01-01', text: 'future' }, `/cases/${caseId}`);
  assert.strictEqual(r.status, 302);
  const notes = await db().find('caseNotes', { where: { caseId } });
  assert.strictEqual(notes.length, 1, 'future-dated note rejected');
  r = await a.req(`/cases/${caseId}`);
  assert.match(r.text, /Met both parties with the headman/);
  assert.match(r.text, /1\.5 hours/);

  // Tasks and hearings
  r = await a.post('/tasks', {
    title: 'Hearing at Kitwe Local Court', type: 'Court hearing', dueDate: today(3), dueTime: '09:30', assigneeId: officerId,
    location: 'Kitwe', caseId, returnTo: `/cases/${caseId}#tasks`,
  }, `/cases/${caseId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual(r.location, `/cases/${caseId}#tasks`);
  const task = (await db().find('tasks', { where: { caseId } }))[0];
  r = await a.req(`/tasks/${task.id}/calendar.ics`);
  assert.match(r.headers.get('content-type'), /text\/calendar/);
  assert.match(r.text, /DTSTART:\d{8}T073000Z/, 'Lusaka 09:30 is 07:30 UTC');
  await a.post('/tasks', { title: 'Overdue letter', type: 'Deadline', dueDate: today(-2), assigneeId: await userId('admin') }, '/tasks/new');
  r = await a.req('/tasks');
  assert.match(r.text, /Overdue \(1\)/);
  assert.match(r.text, /badge rounded-pill text-bg-danger/, 'overdue badge in navigation');
  const overdue = (await db().find('tasks', { where: { title: 'Overdue letter' } }))[0];
  await a.post(`/tasks/${overdue.id}/done`, { done: 'true' }, '/tasks');
  assert.strictEqual((await db().get('tasks', overdue.id)).done, true);

  // Edit with stale etag is rejected, fresh one works
  r = await a.post(`/cases/${caseId}`, {
    heading: 'Mary Sampa vs John Mansa', openedOn: '2026-03-02', caseTypes: ['Land and Property'], services: ['Legal Advice'], status: 'Open Inactive Case',
    officerId, clientIds: [clientId], _etag: 'stale',
  }, `/cases/${caseId}/edit`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db().get('cases', caseId)).status, 'Open Active Case', 'stale edit must not save');

  // Concluding requires an outcome
  const etagOf = async () => (await a.req(`/cases/${caseId}/edit`)).text.match(/name="_etag" value="([^"]+)"/)[1];
  const caseFields = {
    heading: 'Mary Sampa vs John Mansa', openedOn: '2026-03-02', caseTypes: ['Land and Property'], services: ['Legal Advice'],
    officerId, clientIds: [clientId], defendantIds: [defendantId],
  };
  r = await a.post(`/cases/${caseId}`, { ...caseFields, status: 'Concluded Closed Case', _etag: await etagOf() }, `/cases/${caseId}/edit`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Select the outcome of the case/);

  r = await a.post('/stakeholders', { name: 'Legal Aid Board', contactPerson: 'Ms Phiri', phone: '0212 000000', address: 'Kitwe' }, '/stakeholders/new');
  assert.strictEqual(r.status, 302);
  const orgId = idFrom(r.location);

  r = await a.post('/referrals', { caseId, organizationId: orgId, followUp: 'Needs follow up', reason: 'Court representation', markReferred: 'on' }, '/referrals/new');
  assert.strictEqual(r.status, 302);
  const refId = idFrom(r.location);
  ctx.refId = refId;
  assert.strictEqual((await db().get('cases', caseId)).status, 'Open Referred');
  r = await a.req(`/referrals/${refId}/letter`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Dear Ms Phiri/);
  assert.match(r.text, /Yours sincerely/);
  assert.match(r.text, /123456\/78\/1/);

  r = await a.post(`/referrals/${refId}/follow-ups`, { description: 'Called LAB, hearing set.', status: 'Open Active Case', followUp: 'Does not need follow up' }, `/referrals/${refId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db().get('cases', caseId)).status, 'Open Active Case');

  r = await a.post(`/cases/${caseId}`, {
    ...caseFields, status: 'Concluded Closed Case', outcome: 'Resolved through mediation', closedOn: today(),
    outcomeNotes: 'Land returned to the widow.', _etag: await etagOf(),
  }, `/cases/${caseId}/edit`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 400));
  const closed = await db().get('cases', caseId);
  assert.strictEqual(closed.outcome, 'Resolved through mediation');
  assert.ok(closed.history.some((x) => x.action === 'Outcome recorded'));

  // Report with attendance register
  r = await a.post('/reports', {
    activityType: 'Community Meeting', heading: 'Land rights meeting, Fisenge', date: today(-1), district: 'Kitwe District', location: 'Fisenge hall',
    introduction: 'Intro', objectives: 'Objectives', implementation: 'Implementation', otherParticipants: '30', projectId,
    compiledById: await userId('admin'),
  }, '/reports/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 500));
  const reportId = idFrom(r.location);
  r = await a.post(`/reports/${reportId}/attendees`, {
    'rows[0][firstName]': 'Ruth', 'rows[0][lastName]': 'Chanda', 'rows[0][ageCategory]': 'Girl', 'rows[0][age]': '15',
    'rows[1][firstName]': 'Peter', 'rows[1][lastName]': 'Mulenga', 'rows[1][ageCategory]': 'Man', 'rows[1][disability]': 'Disabled',
    // Blank rows still send the disability drop-down's default value; they must be ignored.
    'rows[2][firstName]': '', 'rows[2][lastName]': '', 'rows[2][disability]': 'Not Disabled',
    'rows[3][firstName]': '', 'rows[3][lastName]': '', 'rows[3][ageCategory]': '', 'rows[3][disability]': 'Not Disabled',
    consentRecord: 'yes',
  }, `/reports/${reportId}/attendees`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 500));
  const rep = await db().get('reports', reportId);
  assert.strictEqual(rep.attendeeIds.length, 2);
  r = await a.post(`/reports/${reportId}/attendees`, { 'rows[0][firstName]': 'Bad', 'rows[0][lastName]': 'Row', 'rows[0][ageCategory]': 'Boy', 'rows[0][age]': '30' }, `/reports/${reportId}/attendees`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Row 1:/);
  // Formatted text and the photo gallery
  r = await a.req(`/reports/${reportId}/edit`);
  assert.match(r.text, /\/vendor\/quill\/quill\.js/);
  assert.match(r.text, /data-rich/);
  r = await a.postMultipart(`/reports/${reportId}`, {
    activityType: 'Community Meeting', heading: 'Land rights meeting, Fisenge', date: today(-1), district: 'Kitwe District', location: 'Fisenge hall',
    introduction: '<p>Intro with <strong>bold</strong> and <span class="ql-size-large">large</span> text<script>x()</script></p>',
    objectives: 'Objectives', implementation: '<p>Implementation</p>', compiledById: await userId('admin'), attendeeIds: (await db().get('reports', reportId)).attendeeIds,
  }, [{ name: 'meeting-photo.png', type: 'image/png', content: Buffer.from('89504e470d0a1a0a', 'hex') }], `/reports/${reportId}/edit`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  r = await a.req(`/reports/${reportId}`);
  assert.match(r.text, /<strong>bold<\/strong>/);
  assert.match(r.text, /class="ql-size-large"/);
  assert.ok(!r.text.includes('x()</script>'));
  assert.match(r.text, /<span class="photo-no">Photo 1\.<\/span> <span class="text-body-secondary fst-italic">No caption yet<\/span>/);
  assert.match(r.text, /<img src="\/files\/reports\//);
  assert.match(r.text, /Ruth Chanda/);
  assert.match(r.text, /With a disability/);

  // Chat: officer cannot see a room until added
  const o = new Client();
  await o.login('officer1', 'officer-password-1');
  ctx.officer = o;
  r = await a.post('/rooms', { kind: 'case', name: 'No case chosen' }, '/rooms/new');
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Select the case you want to consult on/);
  r = await a.post('/rooms', { kind: 'case', name: 'Advice on customary land', caseId }, '/rooms/new');
  const roomId = idFrom(r.location);
  r = await a.post('/rooms', { kind: 'management', name: 'Vehicle schedule', caseId }, '/rooms/new?kind=management');
  const mgmtId = idFrom(r.location);
  r = await a.req(`/rooms/${mgmtId}`);
  assert.match(r.text, /Management issue/);
  r = await a.req('/rooms?kind=case');
  assert.match(r.text, /Advice on customary land/);
  assert.doesNotMatch(r.text, /Vehicle schedule/);
  r = await a.req(`/cases/${caseId}`);
  assert.match(r.text, /Consultation rooms/);
  assert.match(r.text, new RegExp(`/rooms/${roomId}"`));
  assert.doesNotMatch(r.text, /Vehicle schedule/);
  r = await o.req(`/rooms/${roomId}`);
  assert.strictEqual(r.status, 403);
  await a.post(`/rooms/${roomId}/members`, { userId: officerId }, `/rooms/${roomId}`);
  await o.post(`/rooms/${roomId}/messages`, { content: 'Suggest mediation with the headman first.' }, `/rooms/${roomId}`);
  r = await a.req(`/rooms/${roomId}/messages.json`, { headers: { accept: 'application/json' } });
  const msgs = JSON.parse(r.text);
  assert.strictEqual(msgs.length, 1);
  assert.strictEqual(msgs[0].sender, 'Mwila Banda');

  // Officers cannot delete
  r = await o.post(`/cases/${caseId}/delete`, {}, `/cases/${caseId}`);
  assert.strictEqual(r.status, 403);

  // Pages render
  for (const p of ['/', '/cases', '/cases?status=concluded&outcome=Resolved+through+mediation', '/people', '/people/clients',
    `/people/clients/${clientId}`, `/people/defendants/${defendantId}`, '/people/attendees', '/reports', `/reports/${reportId}`,
    `/reports/${reportId}/attendees`, '/stakeholders', `/stakeholders/${orgId}`, '/referrals', `/referrals/${refId}`, '/rooms',
    `/rooms/${roomId}`, '/search?q=sampa', '/admin/users', '/admin/projects', '/admin/audit', '/admin/export', '/account/password',
    '/account/security', '/account/appearance', '/tasks?who=all', '/tasks/new', `/tasks/${task.id}/edit`, '/conflicts',
    '/statistics', '/statistics?from=2026-01-01&to=2026-12-31&office=Fisenge+Office']) {
    r = await a.req(p);
    assert.strictEqual(r.status, 200, `${p} -> ${r.status} ${r.location || ''} ${r.text.slice(0, 300)}`);
  }
  r = await a.req('/search?q=123456');
  assert.match(r.text, /Mary Sampa/);
  r = await a.req(`/people/clients/${clientId}`);
  assert.match(r.text, /Record and store/);

  // Statistics
  r = await a.req(`/statistics?from=${today().slice(0, 4)}-01-01&to=${today()}`);
  assert.match(r.text, /Resolved through mediation/);
  assert.match(r.text, /100%/);
  r = await a.req(`/statistics/export.csv?from=${today().slice(0, 4)}-01-01&to=${today()}`);
  assert.match(r.text, /Cases concluded by outcome,Resolved through mediation,1/);

  // CSV exports
  r = await a.req('/cases/export.csv');
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.text, /KDLA\/2026\/0001/);
  assert.match(r.text, /Resolved through mediation/);
  r = await a.req('/people/clients/export.csv');
  assert.match(r.text, /Sampa/);
  r = await a.req('/reports/export.csv');
  assert.match(r.text, /Attendees: Girl/);

  // Data subject access export and full export exclude secrets
  r = await a.req(`/people/clients/${clientId}/data.json`);
  const subject = JSON.parse(r.text);
  assert.strictEqual(subject.person.lastName, 'Sampa');
  assert.strictEqual(subject.cases.length, 1);
  assert.strictEqual(subject.caseNotes.length, 1);
  r = await a.post('/admin/export', {}, '/admin/export');
  const dump = JSON.parse(r.text);
  assert.ok(dump.cases.length >= 1);
  assert.ok(dump.users.every((u) => !('passwordHash' in u)), 'password hashes never exported');

  // Audit trail recorded the work
  const auditRows = await db().find('audit', {});
  for (const action of ['login', 'login_failed', 'create', 'update', 'export', 'download']) {
    assert.ok(auditRows.some((x) => x.action === action), `audit has ${action}`);
  }
  r = await a.req(`/admin/audit?entityId=${caseId}`);
  assert.match(r.text, /Opened case KDLA\/2026\/0001/);
});

test('confidential cases are hidden from staff outside the case team', async () => {
  const a = ctx.admin;
  const o1 = ctx.officer;
  const o2 = new Client();
  await o2.login('officer2', 'officer-password-2');
  const officer1 = await userId('officer1');
  const officer2 = await userId('officer2');

  let r = await a.post('/people/clients', { firstName: 'Code', lastName: 'Name A', ageCategory: 'Woman', consentRecord: 'yes' }, '/people/clients/new');
  const clientId = idFrom(r.location);
  r = await a.postMultipart('/cases', {
    heading: 'GBV matter CN-A', openedOn: today(), caseTypes: ['Gender-Based Violence (GBV) related'], services: ['Legal Advice'],
    complaint: 'Sensitive details', status: 'Open Active Case', officerId: officer1, clientIds: [clientId], restricted: 'on',
  }, [{ name: 'medical.pdf', type: 'application/pdf', content: '%PDF secret' }], '/cases/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  const caseId = idFrom(r.location);
  const kase = await db().get('cases', caseId);
  assert.strictEqual(kase.restricted, true);

  // Officer 1 (responsible) can open it; officer 2 cannot
  r = await o1.req(`/cases/${caseId}`);
  assert.strictEqual(r.status, 200);
  r = await o2.req(`/cases/${caseId}`);
  assert.strictEqual(r.status, 403);
  assert.doesNotMatch(r.text, /Sensitive details/);
  r = await o2.req(`/files/cases/${caseId}/${kase.attachments[0].id}`);
  assert.strictEqual(r.status, 403);
  r = await o2.req('/cases');
  assert.doesNotMatch(r.text, /GBV matter CN-A/);
  r = await o2.req('/search?q=GBV');
  assert.doesNotMatch(r.text, /GBV matter CN-A/);
  r = await o2.req('/cases/export.csv');
  assert.doesNotMatch(r.text, /GBV matter/);
  r = await o2.req(`/people/clients/${clientId}`);
  assert.match(r.text, /Confidential case/);
  assert.doesNotMatch(r.text, /GBV matter CN-A/);
  r = await o2.req('/');
  assert.doesNotMatch(r.text, /GBV matter CN-A/);

  // Adding officer 2 to the case team gives access
  const etag = (await o1.req(`/cases/${caseId}/edit`)).text.match(/name="_etag" value="([^"]+)"/)[1];
  r = await o1.post(`/cases/${caseId}`, {
    heading: 'GBV matter CN-A', openedOn: today(), caseTypes: ['Gender-Based Violence (GBV) related'], services: ['Legal Advice'],
    complaint: 'Sensitive details', status: 'Open Active Case', officerId: officer1, clientIds: [clientId], restricted: 'on', teamIds: [officer2], _etag: etag,
  }, `/cases/${caseId}/edit`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  r = await o2.req(`/cases/${caseId}`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Sensitive details/);

  // Blocked and allowed views are in the audit trail
  const entries = await db().find('audit', { where: { entityId: caseId } });
  assert.ok(entries.some((e) => /Blocked: confidential case/.test(e.summary)));
  assert.ok(entries.some((e) => /Viewed confidential case/.test(e.summary)));
});

test('password change signs out other devices; appearance is saved', async () => {
  const d1 = new Client(); const d2 = new Client();
  await d1.login('officer2', 'officer-password-2');
  await d2.login('officer2', 'officer-password-2');
  let r = await d1.post('/account/password', { current: 'officer-password-2', password: 'new-pass-for-chanda', confirm: 'new-pass-for-chanda' }, '/account/password');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  r = await d1.req('/');
  assert.strictEqual(r.status, 200, 'this device stays signed in');
  r = await d2.req('/');
  assert.strictEqual(r.status, 302, 'other device is signed out');
  assert.match(r.location, /\/login\?expired=1/);

  const token = await d1.csrf('/account/appearance');
  r = await d1.req('/account/appearance', {
    method: 'POST', body: 'mode=dark&accent=blue&textSize=large',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-csrf-token': token },
  });
  assert.strictEqual(r.status, 200);
  r = await d1.req('/');
  assert.match(r.text, /data-theme-mode="dark" data-bs-theme="dark" data-accent="blue" data-text-size="large"/);
});

test('two-step verification with authenticator code and recovery code', async () => {
  const c = new Client();
  await c.login('officer1', 'officer-password-1');
  let r = await c.req('/account/security');
  const secret = r.text.match(/user-select-all">([A-Z2-7 ]+)</)[1].replace(/\s/g, '');
  r = await c.post('/account/security/enable', { code: '000000' }, '/account/security');
  assert.strictEqual(r.status, 400);
  const code = totp.hotp(totp.base32Decode(secret), totp.currentStep());
  r = await c.post('/account/security/enable', { code }, '/account/security');
  assert.strictEqual(r.status, 200);
  const codes = [...r.text.matchAll(/<li>([a-z2-7]{4}-[a-z2-7]{4})<\/li>/g)].map((m) => m[1]);
  assert.strictEqual(codes.length, 8);

  const fresh = new Client();
  r = await fresh.login('officer1', 'officer-password-1');
  assert.strictEqual(r.location, '/login/verify');
  r = await fresh.req('/cases');
  assert.strictEqual(r.status, 302, 'not logged in until verified');
  r = await fresh.post('/login/verify', { code: '111111' }, '/login/verify');
  assert.strictEqual(r.status, 401);
  r = await fresh.post('/login/verify', { code: codes[0].toUpperCase() }, '/login/verify');
  assert.strictEqual(r.status, 302);
  r = await fresh.req('/cases');
  assert.strictEqual(r.status, 200);
  const u = (await db().find('users', { where: { username: 'officer1' } }))[0];
  assert.strictEqual(u.recoveryCodes.length, 7, 'used recovery code is removed');

  // Admin can reset it for a lost phone
  r = await ctx.admin.post(`/admin/users/${u.id}`, { fullName: 'Mwila Banda', role: 'officer', active: 'on', reset2fa: 'on' }, `/admin/users/${u.id}/edit`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db().get('users', u.id)).totpEnabled, false);
  r = await fresh.req('/cases');
  assert.strictEqual(r.status, 302, 'reset signs the user out');
});

test('admin deletes a case with its diary, tasks and referrals', async () => {
  const r = await ctx.admin.post(`/cases/${ctx.caseId}/delete`, {}, `/cases/${ctx.caseId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual(await db().get('cases', ctx.caseId), null);
  assert.strictEqual(await db().get('referrals', ctx.refId), null);
  assert.strictEqual((await db().find('caseNotes', { where: { caseId: ctx.caseId } })).length, 0);
  assert.strictEqual((await db().find('tasks', { where: { caseId: ctx.caseId } })).length, 0);
});

test('administrators manage the districts and offices lists', async () => {
  const choices = require('../src/choices');
  const { loadLists } = require('../src/lists');
  const before = [...choices.districts];
  let r = await ctx.admin.req('/admin/lists');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Kitwe District/);
  r = await ctx.admin.post('/admin/lists/districts', { values: '   \n' }, '/admin/lists');
  assert.strictEqual(r.status, 400, 'an empty list is refused');
  r = await ctx.admin.post('/admin/lists/districts', { values: 'Kitwe District\nMufulira District\nkitwe district\n' }, '/admin/lists');
  assert.strictEqual(r.status, 302);
  assert.deepStrictEqual(choices.districts, ['Kitwe District', 'Mufulira District'], 'repeats are dropped');
  // The saved list survives a restart.
  choices.districts.splice(0, choices.districts.length, ...before);
  await loadLists(db());
  assert.deepStrictEqual(choices.districts, ['Kitwe District', 'Mufulira District']);
  r = await ctx.admin.req('/reports/new');
  assert.match(r.text, /Mufulira District/);
  assert.ok(!r.text.includes('<option value="Lufwanyama District"'), 'removed districts are no longer offered');
  await createUser(db(), { username: 'officer3', password: 'officer-password-3', fullName: 'List Tester', office: 'Fisenge Office' });
  const o = new Client();
  await o.login('officer3', 'officer-password-3');
  r = await o.req('/admin/lists');
  assert.strictEqual(r.status, 403, 'officers cannot change the lists');
  r = await ctx.admin.post('/admin/lists/offices', { values: [...choices.offices, 'Luanshya Office'].join('\n') }, '/admin/lists');
  assert.strictEqual(r.status, 302);
  assert.ok(choices.offices.includes('Luanshya Office'));
});

test('infographic page draws the period summary', async () => {
  let r = await ctx.admin.req(`/statistics/infographic?from=${today().slice(0, 4)}-01-01&to=${today()}`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /in numbers/);
  assert.match(r.text, /<svg class="viz"/);
  assert.match(r.text, /Cases opened each month/);
  r = await ctx.admin.req('/statistics/infographic?from=2026-12-31&to=2026-01-01');
  assert.match(r.text, /start date must be before/);
  r = await ctx.admin.req('/statistics');
  assert.match(r.text, /\/statistics\/infographic\?/);
});

test('phone app: manifest, service worker and offline page work without login', async () => {
  let r = await fetch(`${base}/sw.js`);
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
  assert.strictEqual(r.headers.get('cache-control'), 'no-cache');
  const sw = await r.text();
  assert.doesNotMatch(sw, /__ASSET_VERSION__/);
  assert.match(sw, /request\.mode === 'navigate'/);
  r = await fetch(`${base}/offline`);
  assert.strictEqual(r.status, 200);
  assert.match(await r.text(), /No internet connection/);
  r = await fetch(`${base}/static/manifest.webmanifest`);
  const m = JSON.parse(await r.text());
  assert.strictEqual(m.display, 'standalone');
  assert.ok(m.icons.some((i) => i.purpose === 'maskable'));
  for (const i of m.icons) assert.strictEqual((await fetch(base + i.src)).status, 200);
  r = await ctx.admin.req('/account/app');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Add to Home Screen/);
  assert.match(r.text, /rel="manifest"/);
  assert.match(r.text, /On a computer/);
  assert.match(r.text, /Install this site as an app/, 'Edge steps');
  assert.match(r.text, /Add to Dock/, 'Mac steps');
  assert.match(r.text, /<svg[^>]*viewBox/, 'a QR code to open the site on a phone');
  assert.match(r.text, /data-install-app hidden/, 'the top bar offers installation when the browser allows it');
  assert.strictEqual(m.launch_handler.client_mode, 'focus-existing');
  r = await fetch(`${base}/login`);
  assert.match(await r.text(), /data-install-offer hidden/);
});

test('work plans: draft, planned activities, approval, linked reports and progress', async () => {
  const a = ctx.admin;
  const o = new Client();
  await o.login('officer3', 'officer-password-3');
  const officerId = await userId('officer3');
  const start = today(-60); const end = today(60);
  const planOf = (id) => db().get('workplans', id);

  // An officer starts a draft plan
  let r = await o.post('/workplans', { title: '', periodStart: start, periodEnd: end }, '/workplans/new');
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Enter a title/);
  r = await o.post('/workplans', { title: 'Kitwe outreach plan', periodStart: end, periodEnd: start }, '/workplans/new');
  assert.match(r.text, /The end must be on or after the start/);
  r = await o.post('/workplans', {
    title: 'Kitwe outreach plan', periodStart: start, periodEnd: end, office: 'Fisenge Office', currency: 'ZMW', notes: 'Land rights outreach',
  }, '/workplans/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  const planId = idFrom(r.location);
  assert.strictEqual((await planOf(planId)).status, 'Draft');
  assert.strictEqual((await planOf(planId)).preparedById, officerId);

  // Planned activities: numbered automatically, unique numbers, dates inside the period
  r = await o.post(`/workplans/${planId}/activities`, {
    number: '', title: 'Community sensitisation on customary land', activityType: 'Community Meeting', district: 'Kitwe District',
    responsibleId: officerId, startDate: today(-30), endDate: today(-1), targetEvents: '2', targetPeople: '100', budget: '1,500.50',
    output: '100 people know how to register customary land', status: 'Not started', next: 'another',
  }, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  assert.strictEqual(r.location, `/workplans/${planId}/activities/new`, '"Add and add another" opens a new form');
  let plan = await planOf(planId);
  const first = plan.items[0];
  assert.strictEqual(first.number, 1);
  assert.strictEqual(first.budget, 1500.5);
  r = await o.post(`/workplans/${planId}/activities`, { number: '1', title: 'Radio programme', status: 'Not started' }, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Activity number 1 is already used/);
  r = await o.post(`/workplans/${planId}/activities`, { title: 'Radio programme', endDate: today(90), status: 'Not started' }, `/workplans/${planId}/activities/new`);
  assert.match(r.text, /within the plan period/);
  r = await o.post(`/workplans/${planId}/activities`, {
    number: '5', title: 'Radio programme on land rights', activityType: 'Radio or TV Program', responsibleId: officerId,
    startDate: today(1), endDate: today(10), targetEvents: '1', status: 'Not started',
  }, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  plan = await planOf(planId);
  const second = plan.items.find((it) => it.number === 5);
  assert.deepStrictEqual(plan.items.map((it) => it.number), [1, 5]);

  r = await o.req(`/workplans/${planId}`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Community sensitisation on customary land/);
  assert.match(r.text, /<span class="tag tag-danger">Overdue<\/span>/);
  assert.match(r.text, new RegExp(`/reports/new\\?workplanItem=${planId}:${first.id}`));

  // Only administrators approve; then only they change the activities, but anyone updates progress
  r = await o.post(`/workplans/${planId}/status`, { status: 'Approved' }, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await planOf(planId)).status, 'Draft');
  r = await a.post(`/workplans/${planId}/status`, { status: 'Approved' }, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  plan = await planOf(planId);
  assert.strictEqual(plan.status, 'Approved');
  assert.strictEqual(plan.approvedById, await userId('admin'));
  r = await o.req(`/workplans/${planId}/activities/${first.id}/edit`);
  assert.strictEqual(r.status, 302, 'approved plan: no edit form for officers');
  r = await o.post(`/workplans/${planId}/activities/${first.id}`, { title: 'Changed', status: 'Not started' }, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await planOf(planId)).items[0].title, 'Community sensitisation on customary land');
  r = await o.post(`/workplans/${planId}/activities/${first.id}/progress`, { status: 'In progress' }, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await planOf(planId)).items[0].status, 'In progress');

  // Two colleagues updating different activities at the same moment do not overwrite each other
  const wp = require('../src/services/workplans');
  const stale = await planOf(planId);
  const adminUser = (await db().find('users', { where: { username: 'admin' } }))[0];
  const fakeReq = { db: db(), user: adminUser, ip: '127.0.0.1' };
  await wp.setActivityStatus(fakeReq, stale, first.id, 'Postponed');
  await wp.setActivityStatus(fakeReq, stale, second.id, 'In progress');
  plan = await planOf(planId);
  assert.deepStrictEqual(plan.items.map((it) => it.status), ['Postponed', 'In progress'], 'the second change was applied to the latest version');
  await wp.setActivityStatus(fakeReq, plan, first.id, 'In progress');

  // An activity report written from the plan is linked to the planned activity
  r = await o.req(`/reports/new?workplanItem=${planId}:${first.id}`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, new RegExp(`value="${planId}:${first.id}" selected`));
  assert.match(r.text, /value="Community sensitisation on customary land"/);
  const reportFields = {
    activityType: 'Community Meeting', heading: 'Sensitisation in Chamboli', date: today(-2), district: 'Kitwe District',
    introduction: 'Intro', objectives: 'Objectives', implementation: 'Implementation', otherParticipants: '40', compiledById: officerId,
  };
  r = await o.post('/reports', { ...reportFields, workplanItem: `${planId}:not-an-activity` }, '/reports/new');
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Select a valid work plan activity/);
  r = await o.post('/reports', { ...reportFields, workplanItem: `${planId}:${first.id}`, activityNumber: '' }, '/reports/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  const reportId = idFrom(r.location);
  const report = await db().get('reports', reportId);
  assert.strictEqual(report.workplanId, planId);
  assert.strictEqual(report.workplanItemId, first.id);
  assert.strictEqual(report.activityNumber, 1, 'activity number taken from the plan');
  r = await o.req(`/reports/${reportId}`);
  assert.match(r.text, new RegExp(`/workplans/${planId}#act-${first.id}`));
  r = await o.req(`/reports/${reportId}/edit`);
  assert.match(r.text, new RegExp(`value="${planId}:${first.id}" selected`), 'edit form keeps the link');

  // Planned against delivered
  await approveAttendance();
  const { items, totals } = await wp.progress(db(), await planOf(planId));
  assert.strictEqual(items[0].delivered, 1);
  assert.strictEqual(items[0].reached, 40);
  assert.strictEqual(items[0].eventsPct, 50);
  assert.strictEqual(items[0].overdue, true);
  assert.strictEqual(totals.delivered, 1);
  assert.strictEqual(totals.targetEvents, 3);
  r = await o.req(`/workplans/${planId}`);
  assert.match(r.text, new RegExp(`/reports/${reportId}"`));
  r = await o.req(`/workplans/${planId}/export.csv`);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.text, /Delivered \(activity reports\)/);
  assert.match(r.text, /1,Community sensitisation on customary land,Community Meeting,Kitwe District,,List Tester/);
  r = await o.req('/');
  assert.match(r.text, /My work plan activities/);
  assert.match(r.text, /Radio programme on land rights/);
  r = await o.req('/workplans?status=Approved');
  assert.match(r.text, /Kitwe outreach plan/);
  r = await o.req('/workplans?status=Closed');
  assert.doesNotMatch(r.text, /Kitwe outreach plan/);

  // Copy for the next period: the activities move with the start of the plan
  r = await o.post(`/workplans/${planId}/copy`, {}, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.match(r.location, /\/edit$/);
  const copyId = r.location.split('/')[2];
  let copy = await planOf(copyId);
  assert.strictEqual(copy.status, 'Draft');
  assert.ok(copy.items.every((it) => it.status === 'Not started'));
  assert.ok(copy.items.every((it) => !plan.items.some((x) => x.id === it.id)), 'activities get new ids');
  r = await o.req(`/workplans/${copyId}/edit`);
  assert.match(r.text, /Move the activity dates with the plan/);
  const moved = { title: 'Kitwe outreach plan, next period', periodStart: today(-20), periodEnd: today(100), office: 'Fisenge Office', currency: 'ZMW' };
  r = await o.post(`/workplans/${copyId}`, { ...moved, _etag: copy._etag }, `/workplans/${copyId}/edit`);
  assert.strictEqual(r.status, 400, 'without moving, the first activity would start before the plan');
  assert.match(r.text, /dates outside this period/);
  r = await o.post(`/workplans/${copyId}`, { ...moved, moveActivities: 'on', _etag: copy._etag }, `/workplans/${copyId}/edit`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 400));
  copy = await planOf(copyId);
  assert.deepStrictEqual(copy.items.map((it) => [it.startDate, it.endDate]), [[today(10), today(39)], [today(41), today(50)]], 'moved 40 days with the start');

  // Closed plans cannot change until an administrator reopens them; reopening keeps the approval
  const approvedAt = (await planOf(planId)).approvedAt;
  r = await a.post(`/workplans/${planId}/status`, { status: 'Closed' }, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await planOf(planId)).status, 'Closed');
  r = await o.post(`/workplans/${planId}/activities/${first.id}/progress`, { status: 'Completed' }, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await planOf(planId)).items[0].status, 'In progress');
  r = await a.req(`/workplans/${planId}`);
  assert.doesNotMatch(r.text, new RegExp(`/workplans/${planId}/activities/new`), 'no editing a closed plan, even for administrators');
  r = await a.post(`/workplans/${planId}/status`, { status: 'Approved' }, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  plan = await planOf(planId);
  assert.strictEqual(plan.status, 'Approved');
  assert.strictEqual(plan.approvedAt, approvedAt);

  // Removing an activity or a plan keeps the reports and unlinks them
  r = await o.post(`/workplans/${planId}/delete`, {}, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.ok(await planOf(planId), 'officers cannot delete a plan');
  r = await a.post(`/workplans/${planId}/activities/${first.id}/delete`, {}, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await planOf(planId)).items.length, 1);
  assert.strictEqual((await db().get('reports', reportId)).workplanId, '');
  r = await a.post(`/workplans/${planId}/delete`, {}, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual(await planOf(planId), null);
  assert.ok(await db().get('reports', reportId), 'the report is kept');

  for (const p of ['/workplans', '/workplans/new', `/workplans/${copyId}`, `/workplans/${copyId}/edit`, `/workplans/${copyId}/activities/new`,
    `/workplans/${copyId}/activities/${copy.items[0].id}/edit`, '/reports/new']) {
    r = await o.req(p);
    assert.strictEqual(r.status, 200, `${p} -> ${r.status} ${r.location || ''}`);
  }
});

test('M&E: logframe import, planned activities linked to it, automatic and recorded indicators', async () => {
  const a = ctx.admin;
  const o = new Client();
  await o.login('officer3', 'officer-password-3');
  const lf = require('../src/services/logframes');
  let r = await a.post('/admin/projects', {
    title: 'Copperbelt Access to Justice', donor: 'DIHR', startDate: today(-100), endDate: today(265), budget: '600000', currency: 'DKK',
  }, '/admin/projects/new');
  assert.strictEqual(r.status, 302);
  const pid = (await db().find('projects', { where: { title: 'Copperbelt Access to Justice' } }))[0].id;
  const fwOf = () => db().get('logframes', pid);

  // Only administrators set up and change the logframe
  r = await o.req('/logframes');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Copperbelt Access to Justice/);
  assert.match(r.text, /Not set up/);
  r = await o.post(`/logframes/${pid}`, {}, '/logframes');
  assert.strictEqual(r.status, 302);
  assert.strictEqual(await fwOf(), null);
  r = await a.post(`/logframes/${pid}`, {}, '/logframes');
  assert.strictEqual(r.status, 302);
  assert.ok(await fwOf());

  // Import from spreadsheet rows: nothing is saved while a row has a problem
  r = await a.post(`/logframes/${pid}/import`, { outline: 'Level,Code,Text\nOutput,,An output without its objective\nPlanet,,x' }, `/logframes/${pid}/import`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Row 2: put this output under an intermediate objective/);
  assert.match(r.text, /Row 3: &#34;Planet&#34; is not a level|Row 3: &quot;Planet&quot; is not a level/);
  assert.strictEqual((await fwOf()).results.length, 0);
  const outline = [
    'Level,Code,Text,Unit,Baseline,Target,Means of verification,Source',
    'Overall objective,,To expand legal empowerment and access to justice',
    'Intermediate objective,,Improved understanding and awareness of rights',
    'Output,,"At least 100 community members (60% women) are reached through awareness raising"',
    'Indicator,,Community members reached,Number,0,100,Attendance registers,People reached',
    'Indicator,,Share of women and girls,Percent,0,60,Attendance registers,Women and girls (%)',
    'Activity,,Community awareness-raising by paralegals',
    'Intermediate objective,,Strengthened paralegal legal desks',
    'Output,,5 community legal desks are operational',
    'Indicator,,Legal desks operational,Number,0,5,Supervision reports,',
    'Activity,,Support community legal desks financially',
  ].join('\n');
  r = await a.post(`/logframes/${pid}/import`, { outline }, `/logframes/${pid}/import`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 400));
  let fw = await fwOf();
  assert.strictEqual(fw.results.length, 7);
  assert.strictEqual(fw.indicators.length, 3);
  r = await a.post(`/logframes/${pid}/import`, { outline }, `/logframes/${pid}/import`);
  assert.strictEqual(r.status, 400, 'import works on an empty logframe only');
  assert.match(r.text, /already has entries/);
  const awareness = fw.results.find((x) => x.text === 'Community awareness-raising by paralegals');
  const desks = fw.results.find((x) => x.text === '5 community legal desks are operational');
  r = await o.req(`/logframes/${pid}`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Output 1\.1/);
  assert.match(r.text, /Activity 2\.1\.1/);
  assert.match(r.text, /No planned activities linked yet/);
  r = await o.req(`/logframes/${pid}/results/new?level=output&parent=${fw.results[1].id}`);
  assert.strictEqual(r.status, 302, 'officers cannot add results');

  // A planned activity of a work plan for the project links to the logframe activity
  r = await a.post('/workplans', { title: 'Copperbelt plan', periodStart: today(-30), periodEnd: today(60), projectId: pid, currency: 'ZMW' }, '/workplans/new');
  assert.match(r.location, /\/from-logframe$/, 'a plan for a project with a logframe starts by drawing from it');
  const planId = r.location.split('/')[2];
  r = await a.req(`/workplans/${planId}/activities/new`);
  assert.match(r.text, /<label class="form-label" for="logframeResult">Logframe activity \*<\/label>/);
  assert.match(r.text, new RegExp(`value="${pid}:${awareness.id}"`));
  r = await a.post(`/workplans/${planId}/activities`, { title: 'Wrong link', status: 'Not started', logframeResult: `${pid}:${fw.results[0].id}` }, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Choose an activity of this project&#39;s logframe/);
  r = await a.post(`/workplans/${planId}/activities`, {
    title: 'Awareness meetings in Mufulira', status: 'In progress', targetEvents: '2', targetPeople: '100', logframeResult: `${pid}:${awareness.id}`,
  }, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  r = await a.post(`/workplans/${planId}/activities`, { title: 'Office planning meeting', status: 'Not started' }, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 400, 'activities of this plan must come from the logframe');
  // One added before the logframe existed (written straight to the database) stays unlinked
  let plan = await db().get('workplans', planId);
  await db().replace('workplans', { ...plan, items: [...plan.items, { id: 'office-meeting', number: 5, title: 'Office planning meeting', status: 'Not started' }] });
  plan = await db().get('workplans', planId);
  const linkedItem = plan.items.find((it) => it.title === 'Awareness meetings in Mufulira');
  assert.strictEqual(linkedItem.logframeResultId, awareness.id);
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, /Activity 1\.1\.1/);

  // Its activity report, with an attendance register, feeds the automatic indicators
  r = await a.post('/reports', {
    activityType: 'Community Meeting', heading: 'Awareness meeting, Kantanshi', date: today(-3), district: 'Kitwe District',
    introduction: 'Intro', objectives: 'Objectives', implementation: 'Implementation', otherParticipants: '10', compiledById: await userId('admin'),
    workplanItem: `${planId}:${linkedItem.id}`,
  }, '/reports/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  const reportId = idFrom(r.location);
  r = await a.post(`/reports/${reportId}/attendees`, {
    'rows[0][firstName]': 'Ruth', 'rows[0][lastName]': 'Bwalya', 'rows[0][ageCategory]': 'Girl', 'rows[0][age]': '14',
    'rows[1][firstName]': 'Mary', 'rows[1][lastName]': 'Zulu', 'rows[1][ageCategory]': 'Woman',
    'rows[2][firstName]': 'Peter', 'rows[2][lastName]': 'Banda', 'rows[2][ageCategory]': 'Man', 'rows[2][disability]': 'Disabled',
    consentRecord: 'yes',
  }, `/reports/${reportId}/attendees`);
  assert.strictEqual(r.status, 302);
  r = await a.req(`/reports/${reportId}`);
  assert.match(r.text, /Logframe: <a href="\/logframes\//);

  const project = await db().get('projects', pid);
  await approveAttendance();
  let prog = await lf.progress(db(), await fwOf(), project);
  const ind = (name) => prog.results.flatMap((x) => x.indicators).find((i) => i.name === name);
  assert.strictEqual(ind('Community members reached').actual, 13, '3 registered attendees plus 10 counted');
  assert.strictEqual(ind('Community members reached').status, 'Behind', '13% of the target with about 27% of the time gone');
  assert.strictEqual(ind('Share of women and girls').actual, 66.7);
  assert.strictEqual(ind('Share of women and girls').status, 'Achieved');
  assert.strictEqual(ind('Legal desks operational').status, 'No data');
  const out = prog.results.find((x) => x.level === 'output' && x.text.startsWith('At least 100'));
  assert.strictEqual(out.rollup.planned, 1);
  assert.strictEqual(out.rollup.delivered, 1);
  assert.strictEqual(prog.results[0].rollup.reach, 13, 'the overall objective counts everything');
  assert.strictEqual(prog.totals.unlinked, 1, 'the office planning meeting is not linked');
  r = await o.req(`/logframes/${pid}`);
  assert.match(r.text, /Office planning meeting/);

  // Everyone records values of indicators measured by staff; automatic ones take none
  const deskInd = ind('Legal desks operational');
  r = await o.req(`/logframes/${pid}/indicators/${deskInd.id}`);
  assert.strictEqual(r.status, 200);
  r = await o.post(`/logframes/${pid}/indicators/${deskInd.id}/values`, { date: today(5), value: '2' }, `/logframes/${pid}/indicators/${deskInd.id}`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /cannot be in the future/);
  r = await o.post(`/logframes/${pid}/indicators/${deskInd.id}/values`, { date: today(), value: '2', note: 'Kitwe and Kalulushi desks' }, `/logframes/${pid}/indicators/${deskInd.id}`);
  assert.strictEqual(r.status, 302);
  r = await o.post(`/logframes/${pid}/indicators/${ind('Community members reached').id}/values`, { date: today(), value: '50' }, `/logframes/${pid}`);
  assert.strictEqual(r.status, 302);
  prog = await lf.progress(db(), await fwOf(), project);
  assert.strictEqual(ind('Legal desks operational').actual, 2);
  assert.strictEqual(ind('Legal desks operational').status, 'On track');
  assert.strictEqual(ind('Community members reached').actual, 13, 'automatic values cannot be overwritten');

  // Administrators add, change and remove indicators and results
  fw = await fwOf();
  r = await a.post(`/logframes/${pid}/indicators`, {
    resultId: fw.results[0].id, name: 'Cases opened with legal aid', source: 'casesOpened', target: '200', baseline: '0',
  }, `/logframes/${pid}/indicators/new`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  r = await a.post(`/logframes/${pid}/results/${desks.id}/delete`, {}, `/logframes/${pid}`);
  assert.strictEqual(r.status, 302);
  assert.ok((await fwOf()).results.some((x) => x.id === desks.id), 'an output with activities under it is kept');
  r = await a.post(`/logframes/${pid}/settings`, { name_objective: 'Goal', name_outcome: 'Outcome', name_output: 'Output', name_activity: 'Activity', notes: 'Full results framework in the project document' }, `/logframes/${pid}/settings`);
  assert.strictEqual(r.status, 302);
  r = await a.req(`/logframes/${pid}`);
  assert.match(r.text, /Outcome 2/);
  assert.match(r.text, /Cases opened with legal aid/);

  r = await a.req(`/logframes/${pid}/export.csv`);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.text, /Indicator,,Community members reached,Number,0,100,Attendance registers,People reached,13/);
  assert.match(r.text, /Achieved/);
  r = await a.req('/logframes/template.csv');
  assert.match(r.text, /^\uFEFF?Level,Code,Text/, 'the template opens in Excel (fetch drops the byte order mark)');

  // A project with a logframe cannot be deleted; deleting the logframe unlinks the planned activities
  r = await a.post(`/admin/projects/${pid}/delete`, {}, '/admin/projects');
  assert.strictEqual(r.status, 302);
  assert.ok(await db().get('projects', pid), 'refused while the logframe exists');
  r = await a.post(`/logframes/${pid}/delete`, {}, `/logframes/${pid}/settings`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual(await fwOf(), null);
  plan = await db().get('workplans', planId);
  assert.strictEqual(plan.items.find((it) => it.id === linkedItem.id).logframeId, '');

  for (const p of ['/logframes', `/logframes/${pid}`]) {
    r = await o.req(p);
    assert.strictEqual(r.status, 200, `${p} -> ${r.status}`);
  }
});

test('work plans draw their activities from the logframe; the logframe shows charts and an infographic', async () => {
  const a = ctx.admin;
  let r = await a.post('/admin/projects', {
    title: 'Legal desks project', donor: 'DIHR', startDate: today(-30), endDate: today(330), budget: '1000', currency: 'ZMW',
  }, '/admin/projects/new');
  const pid = (await db().find('projects', { where: { title: 'Legal desks project' } }))[0].id;
  await a.post(`/logframes/${pid}`, {}, '/logframes');
  r = await a.post(`/logframes/${pid}/import`, {
    outline: [
      'Overall objective,,Access to justice expanded',
      'Intermediate objective,,Strengthened paralegal legal desks',
      'Output,,5 community legal desks are operational',
      'Indicator,,Legal desks operational,Number,0,5,Supervision reports,',
      'Activity,,Support community legal desks financially',
      'Activity,,Train paralegals in managing cases from women and children',
      'Output,,Community members reached',
      'Indicator,,People reached,Number,0,200,Registers,People reached',
    ].join('\n'),
  }, `/logframes/${pid}/import`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  const fw = await db().get('logframes', pid);
  const support = fw.results.find((x) => x.text.startsWith('Support community'));
  const reachOutput = fw.results.find((x) => x.text === 'Community members reached');

  r = await a.post('/workplans', { title: 'Desks plan', periodStart: today(-10), periodEnd: today(80), projectId: pid, currency: 'ZMW' }, '/workplans/new');
  const planId = r.location.split('/')[2];
  r = await a.req(`/workplans/${planId}/from-logframe`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Activity 1\.1\.1/);
  assert.match(r.text, /Activity 1\.1\.2/);
  assert.match(r.text, /Output 1\.2/, 'an output without activities can be planned too');
  const rowOf = (resultId) => [...r.text.matchAll(/name="rows\[(\d+)\]\[resultId\]" value="([^"]+)"/g)].find((m) => m[2] === resultId)[1];
  const iSupport = rowOf(support.id);
  const iReach = rowOf(reachOutput.id);
  const form = await a.req(`/workplans/${planId}/from-logframe`);
  assert.ok(form.text.includes('data-autotick'));
  r = await a.post(`/workplans/${planId}/from-logframe`, { [`rows[${iSupport}][resultId]`]: support.id }, `/workplans/${planId}/from-logframe`);
  assert.strictEqual(r.status, 302, 'nothing ticked');
  assert.strictEqual((await db().get('workplans', planId)).items.length, 0);
  const row = (i, resultId, extra) => Object.fromEntries(Object.entries({
    resultId, add: 'on', title: '', startDate: today(-10), endDate: today(80), targetEvents: '1', ...extra,
  }).map(([k, v]) => [`rows[${i}][${k}]`, v]));
  r = await a.post(`/workplans/${planId}/from-logframe`, { ...row(iSupport, support.id, { title: 'Monthly support to the Kitwe desk', endDate: today(200), targetEvents: '3' }) }, `/workplans/${planId}/from-logframe`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /within the plan period/);
  r = await a.post(`/workplans/${planId}/from-logframe`, {
    ...row(iSupport, support.id, { title: 'Monthly support to the Kitwe desk', targetEvents: '3', budget: '4500', responsibleId: await userId('officer3') }),
    ...row(iReach, reachOutput.id, { title: 'Radio programme on legal aid', targetPeople: '200', venue: 'Radio Icengelo studio, Kitwe' }),
  }, `/workplans/${planId}/from-logframe`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 400));
  const plan = await db().get('workplans', planId);
  assert.deepStrictEqual(plan.items.map((it) => [it.number, it.title, it.logframeResultId]), [
    [1, 'Monthly support to the Kitwe desk', support.id], [2, 'Radio programme on legal aid', reachOutput.id],
  ]);
  assert.strictEqual(plan.items[0].budget, 4500);
  assert.strictEqual(plan.items[1].venue, 'Radio Icengelo studio, Kitwe');
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, /bi-geo-alt[^<]*<\/i> Radio Icengelo studio, Kitwe/);
  r = await a.req(`/workplans/${planId}/export.csv`);
  assert.match(r.text, /Venue/);
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, new RegExp(`href="/workplans/${planId}/print"`));
  r = await a.req(`/workplans/${planId}/print`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /<body class="print-landscape">/);
  for (const part of ['Radio programme on legal aid', 'Radio Icengelo studio, Kitwe', 'Activity 1.1.1', 'Prepared by:', 'Approved by:', 'Signature and date', '4,500']) {
    assert.ok(r.text.includes(part), `printed plan shows ${part}`);
  }
  r = await a.req(`/reports/new?workplanItem=${planId}:${plan.items[1].id}`);
  assert.match(r.text, /data-venue="Radio Icengelo studio, Kitwe"/);
  r = await a.req(`/workplans/${planId}/from-logframe`);
  assert.match(r.text, /already once in this plan/);
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, /Add from the logframe/);
  r = await a.req(`/workplans/${planId}/activities/new`);
  assert.match(r.text, /data-fill-title/);

  // A report for the first activity, then the visual logframe
  r = await a.post('/reports', {
    activityType: 'Community Meeting', heading: 'Desk support visit', date: today(-2), introduction: 'Intro', objectives: 'Objectives',
    implementation: 'Implementation', otherParticipants: '12', compiledById: await userId('admin'), workplanItem: `${planId}:${plan.items[0].id}`,
  }, '/reports/new');
  assert.strictEqual(r.status, 302);
  r = await a.req(`/logframes/${pid}`);
  assert.strictEqual(r.status, 200);
  for (const part of ['Results chain', 'class="rc-objective"', 'How the activities contribute to the results', 'Who the activities reached', 'Activities held, by output', 'class="viz viz-bullet"', 'Progress towards the targets']) {
    assert.ok(r.text.includes(part), `logframe page shows ${part}`);
  }
  assert.match(r.text, /1 of 3 held/);
  r = await a.req(`/logframes/${pid}/infographic`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Legal desks project: results so far/);
  assert.match(r.text, /class="viz viz-bullet"/);
  const o = new Client();
  await o.login('officer3', 'officer-password-3');
  r = await o.req(`/logframes/${pid}/infographic`);
  assert.strictEqual(r.status, 200, 'everyone can open the infographic');
  r = await o.req(`/logframes/${pid}/matrix`);
  assert.strictEqual(r.status, 200, 'everyone can open the logframe matrix');
  assert.match(r.text, /<body class="print-landscape">/);
  assert.match(r.text, /Means of verification/);
  assert.match(r.text, /Legal desks operational/);
  r = await o.req(`/logframes/${pid}`);
  assert.match(r.text, /Print logframe/);
  assert.match(r.text, /<body class="print-landscape">/, 'the logframe page prints on landscape too');
  r = await o.req(`/reports/new`);
  assert.match(r.text, /<body>/, 'forms and single records keep portrait');
  r = await o.req('/workplans');
  assert.match(r.text, /<body class="print-landscape">/, 'lists print on landscape');
  assert.match(r.text, /data-print/);
  assert.match(r.text, /class="print-head"/, 'printouts carry the KDLA letterhead');
  await a.post(`/workplans/${planId}/status`, { status: 'Approved' }, `/workplans/${planId}`);
  r = await o.req(`/workplans/${planId}/from-logframe`);
  assert.strictEqual(r.status, 302, 'officers cannot add activities to an approved plan');

  // Activities in a plan for a project with a logframe must come from that logframe
  await a.post(`/workplans/${planId}/status`, { status: 'Draft' }, `/workplans/${planId}`);
  r = await a.req(`/workplans/${planId}/activities/new`);
  assert.match(r.text, /Choose the logframe activity/);
  assert.match(r.text, /<select[^>]+id="logframeResult"[^>]+required/);
  const deskOutput = fw.results.find((x) => x.text.startsWith('5 community legal desks'));
  assert.ok(!r.text.includes(`value="${pid}:${deskOutput.id}"`), 'an output with activities is not offered');
  const base = { title: 'Extra desk visit', startDate: today(-5), endDate: today(5), status: 'Not started' };
  r = await a.post(`/workplans/${planId}/activities`, base, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Activities in work plans for this project come from its logframe/);
  r = await a.post(`/workplans/${planId}/activities`, { ...base, logframeResult: `${pid}:${deskOutput.id}` }, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Choose an activity of this project&#39;s logframe/);
  r = await a.post(`/workplans/${planId}/activities`, { ...base, logframeResult: `${pid}:${support.id}` }, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db().get('workplans', planId)).items.length, 3);
  // An activity added before the rule (here written straight to the database) is flagged on the plan
  const cur = await db().get('workplans', planId);
  await db().replace('workplans', { ...cur, items: [...cur.items, { id: 'old-one', number: 9, title: 'Older activity', status: 'Not started' }] });
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, /1 planned activity does not come from the project logframe/);
  assert.match(r.text, /Not from the logframe/);
});

test('a combined work plan brings together the plans of all offices, with their budgets', async () => {
  const a = ctx.admin;
  const [o1, o2] = require('../src/choices').offices;
  const mk = async (title, office) => {
    const r = await a.post('/workplans', { title, periodStart: '2031-01-01', periodEnd: '2031-03-31', office, currency: 'ZMW' }, '/workplans/new');
    return r.location.split('/')[2];
  };
  const p1 = await mk('Combined test plan one', o1);
  const p2 = await mk('Combined test plan two', o2);
  const p3 = await mk('Combined test draft', o2);
  const add = (id, title, budget, extra = {}) => a.post(`/workplans/${id}/activities`, {
    title, status: 'Not started', startDate: '2031-02-01', endDate: '2031-02-10', targetEvents: '2', targetPeople: '50', budget, venue: 'Combined hall', ...extra,
  }, `/workplans/${id}/activities/new`);
  await add(p1, 'Combined meeting A', '1000');
  await add(p1, 'Combined meeting cancelled', '9999', { status: 'Cancelled' });
  await add(p2, 'Combined meeting B', '3000');
  await add(p3, 'Combined draft meeting', '500');
  for (const id of [p1, p2]) await a.post(`/workplans/${id}/status`, { status: 'Approved' }, `/workplans/${id}`);
  let r = await a.req('/workplans');
  assert.match(r.text, /href="\/workplans\/combined"/);
  r = await a.req('/workplans/combined?from=2031-01-01&to=2031-03-31');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /<body class="print-landscape">/);
  for (const part of ['Combined meeting A', 'Combined meeting B', 'Combined hall', 'Activities by office', 'Activities by project', `${o1} total`, `${o2} total`, 'Approved by', 'leaves out all budget amounts']) {
    assert.ok(r.text.includes(part), `combined plan shows ${part}`);
  }
  // Shared with external people by default: no budget amount anywhere in the page
  for (const amount of ['1,000', '3,000', '4,000', 'Budget (ZMW)', 'Total budget', 'Budget by office']) {
    assert.ok(!r.text.includes(amount), `the version for external people leaves out ${amount}`);
  }
  r = await a.req('/workplans/combined?from=2031-01-01&to=2031-03-31&budget=1');
  for (const part of ['Budget by office', 'Budget by project', 'ZMW 4,000', 'ZMW 1,000', 'Internal: includes budget', 'budget=1']) {
    assert.ok(r.text.includes(part), `the internal version shows ${part}`);
  }
  assert.ok(!r.text.includes('Combined draft meeting'), 'drafts are left out by default');
  assert.ok(!r.text.includes('Combined meeting cancelled'), 'cancelled activities are left out');
  r = await a.req('/workplans/combined?from=2031-01-01&to=2031-03-31&drafts=1&budget=1');
  assert.ok(r.text.includes('Combined draft meeting'));
  assert.ok(r.text.includes('ZMW 4,500'));
  r = await a.req('/workplans/combined?from=2031-03-01&to=2031-03-31');
  assert.ok(!r.text.includes('Combined meeting A'), 'activities dated outside the period are left out');
  r = await a.req('/workplans/combined.csv?from=2031-01-01&to=2031-03-31');
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.text, /^\uFEFF?Office,Work plan,Project/);
  assert.match(r.text, /Combined meeting B/);
  assert.ok(!/Budget|3000/.test(r.text), 'the CSV for external people has no budget');
  r = await a.req('/workplans/combined.csv?from=2031-01-01&to=2031-03-31&budget=1');
  assert.match(r.text, /,ZMW,3000,/);
  // A single plan's printout can leave the budget out too
  r = await a.req(`/workplans/${p2}/print`);
  assert.ok(r.text.includes('3,000') && r.text.includes('Without the budget'));
  r = await a.req(`/workplans/${p2}/print?budget=0`);
  assert.ok(!r.text.includes('3,000') && !r.text.includes('Planned budget'), 'no budget on the printout for external people');
  const o = new Client();
  await o.login('officer3', 'officer-password-3');
  r = await o.req('/workplans/combined?from=2031-01-01&to=2031-03-31');
  assert.strictEqual(r.status, 200, 'every colleague can open the combined plan');
});

test('an activity can be marked Completed only once its activity report is written; the plan lists its reports', async () => {
  const a = ctx.admin;
  let r = await a.post('/workplans', { title: 'Evidence plan', periodStart: '2032-01-01', periodEnd: '2032-12-31', currency: 'ZMW' }, '/workplans/new');
  const planId = r.location.split('/')[2];
  r = await a.post(`/workplans/${planId}/activities`, { title: 'Evidence meeting', status: 'Completed' }, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 400, 'a new activity cannot start as Completed');
  assert.match(r.text, /Write the activity report first/);
  r = await a.post(`/workplans/${planId}/activities`, { title: 'Evidence meeting', status: 'In progress' }, `/workplans/${planId}/activities/new`);
  assert.strictEqual(r.status, 302);
  const itemId = (await db().get('workplans', planId)).items[0].id;
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, /<option value="Completed" disabled>Completed \(write the report first\)<\/option>/);
  assert.match(r.text, /Activity reports for this plan \(0\)/);
  r = await a.post(`/workplans/${planId}/activities/${itemId}/progress`, { status: 'Completed' }, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db().get('workplans', planId)).items[0].status, 'In progress', 'no report, so it stays In progress');
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, /Write the activity report first/);
  r = await a.post(`/workplans/${planId}/activities/${itemId}`, { title: 'Evidence meeting', status: 'Completed', _version: (await db().get('workplans', planId)).items[0].updatedAt }, `/workplans/${planId}/activities/${itemId}/edit`);
  assert.strictEqual(r.status, 400, 'nor through the edit form');

  // The report is written, so the activity can be completed
  r = await a.post('/reports', {
    activityType: 'Community Meeting', heading: 'Evidence meeting at Ndeke hall', date: '2032-02-02', introduction: 'Intro', objectives: 'Objectives',
    implementation: 'Implementation', otherParticipants: '20', compiledById: await userId('admin'), workplanItem: `${planId}:${itemId}`,
  }, '/reports/new');
  assert.strictEqual(r.status, 302);
  const reportId = r.location.split('/')[2];
  await a.post(`/workplans/${planId}/activities/${itemId}/progress`, { status: 'Completed' }, `/workplans/${planId}`);
  assert.strictEqual((await db().get('workplans', planId)).items[0].status, 'Completed');
  r = await a.req(`/workplans/${planId}`);
  assert.ok(r.text.includes(`href="/reports/${reportId}"`), 'the report opens from the activity');
  assert.match(r.text, /Activity reports for this plan \(1\)/);
  assert.match(r.text, new RegExp(`href="/reports\\?workplanId=${planId}"`));
  r = await a.req(`/reports?workplanId=${planId}`);
  assert.match(r.text, /Evidence meeting at Ndeke hall/);

  // An activity completed before the rule, without a report, is flagged
  const cur = await db().get('workplans', planId);
  await db().replace('workplans', { ...cur, items: [...cur.items, { id: 'old-done', number: 2, title: 'Older completed activity', status: 'Completed' }] });
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, /Completed without an activity report/);
});

test('staff write activity reports only for their own office', async () => {
  const a = ctx.admin;
  await createUser(db(), { username: 'kakolo1', password: 'kakolo-password-1', fullName: 'Kakolo Officer', office: 'Kakolo Office' });
  await createUser(db(), { username: 'fisenge1', password: 'fisenge-password-1', fullName: 'Fisenge Officer', office: 'Fisenge Office' });
  await createUser(db(), { username: 'nooffice', password: 'nooffice-password-1', fullName: 'No Office' });
  const k = new Client();
  await k.login('kakolo1', 'kakolo-password-1');
  const f = new Client();
  await f.login('fisenge1', 'fisenge-password-1');
  let r = await a.post('/workplans', { title: 'Fisenge office plan', periodStart: '2033-01-01', periodEnd: '2033-12-31', office: 'Fisenge Office', currency: 'ZMW' }, '/workplans/new');
  const planId = r.location.split('/')[2];
  await a.post(`/workplans/${planId}/activities`, { title: 'Fisenge meeting', status: 'Not started' }, `/workplans/${planId}/activities/new`);
  const itemId = (await db().get('workplans', planId)).items[0].id;
  const base = {
    activityType: 'Community Meeting', heading: 'Office rule meeting', date: '2033-02-02', introduction: 'Intro', objectives: 'Objectives', implementation: 'Implementation',
  };

  // Kakolo staff cannot write for the Fisenge plan
  r = await k.req(`/workplans/${planId}`);
  assert.ok(!r.text.includes(`/reports/new?workplanItem=${planId}:${itemId}`), 'no Write report button for another office');
  assert.match(r.text, /Only staff of Fisenge Office write the activity reports of this plan; you are in Kakolo Office/);
  r = await k.req(`/reports/new?workplanItem=${planId}:${itemId}`);
  assert.strictEqual(r.status, 302);
  r = await k.req(`/workplans/${planId}`);
  assert.match(r.text, /Only staff of Fisenge Office can write or change its activity reports/);
  r = await k.post('/reports', { ...base, compiledById: await userId('kakolo1'), workplanItem: `${planId}:${itemId}` }, '/reports/new');
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db().find('reports', { where: { heading: 'Office rule meeting' } })).length, 0, 'nothing saved');
  r = await k.req('/reports/new');
  assert.ok(!r.text.includes(`value="${planId}:${itemId}"`), 'other offices\' activities are not offered');
  assert.match(r.text, /Office:<\/span> <strong>Kakolo Office<\/strong>/);

  // Fisenge staff can; the report belongs to Fisenge Office, whatever office is sent
  r = await f.req(`/workplans/${planId}`);
  assert.ok(r.text.includes(`/reports/new?workplanItem=${planId}:${itemId}`));
  r = await f.post('/reports', { ...base, office: 'Kakolo Office', compiledById: await userId('fisenge1'), workplanItem: `${planId}:${itemId}` }, '/reports/new');
  assert.strictEqual(r.status, 302);
  const reportId = r.location.split('/')[2];
  assert.strictEqual((await db().get('reports', reportId)).office, 'Fisenge Office');

  // Kakolo staff can read it but not change it or add its register
  r = await k.req(`/reports/${reportId}`);
  assert.strictEqual(r.status, 200);
  assert.ok(!r.text.includes(`/reports/${reportId}/edit`));
  for (const path of [`/reports/${reportId}/edit`, `/reports/${reportId}/attendees`]) {
    r = await k.req(path);
    assert.strictEqual(r.status, 302, `${path} is refused`);
  }
  r = await k.post(`/reports/${reportId}`, { ...base, heading: 'Changed by Kakolo', compiledById: await userId('kakolo1') }, '/reports/new');
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db().get('reports', reportId)).heading, 'Office rule meeting', 'not changed');

  // Staff without an office write no reports; administrators write for any office
  const n = new Client();
  await n.login('nooffice', 'nooffice-password-1');
  r = await n.req('/reports/new');
  assert.strictEqual(r.status, 302);
  r = await a.req('/reports/new');
  assert.match(r.text, /<select[^>]+id="office"/);
  r = await a.post('/reports', { ...base, heading: 'Admin for Kakolo', office: 'Kakolo Office', compiledById: await userId('admin') }, '/reports/new');
  assert.strictEqual(r.status, 302);
  r = await a.req('/reports?office=Kakolo+Office');
  assert.match(r.text, /Admin for Kakolo/);
  assert.ok(!r.text.includes('Office rule meeting'), 'the office filter works');
});

test('beneficiary statistics: everyone registered by type, age and sex, printable and exportable', async () => {
  const a = ctx.admin;
  const all = await db().find('people', {});
  const women = all.filter((p) => ['Woman', 'Girl'].includes(p.ageCategory)).length;
  let r = await a.req('/statistics/beneficiaries');
  assert.strictEqual(r.status, 200);
  for (const part of ['Beneficiary statistics', 'Beneficiaries by type, age and sex', 'All beneficiaries', 'Persons with disabilities', 'Print or save as PDF', 'all registered to date']) {
    assert.ok(r.text.includes(part), `the page shows ${part}`);
  }
  assert.ok(r.text.includes(`<div class="value">${all.length.toLocaleString('en-GB')}</div>`), 'the total counts everyone registered');
  r = await a.req('/statistics/beneficiaries?kind=client&from=2020-01-01&to=2099-12-31');
  assert.match(r.text, /Clients · registered from/);
  assert.ok(!r.text.includes('<th scope="row">Activity attendees</th>'), 'the type filter works');
  r = await a.req('/statistics/beneficiaries.csv');
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.text, new RegExp(`Totals,Beneficiaries,${all.length}`));
  if (all.length) assert.match(r.text, new RegExp(`Totals,Women and girls \\(%\\),${Math.round((women / all.length) * 100)}`));
  r = await a.req('/statistics');
  assert.match(r.text, /href="\/statistics\/beneficiaries/);
  r = await a.req('/people');
  assert.match(r.text, /href="\/statistics\/beneficiaries"/);
});

test('attendance registers for signing print for each planned activity and activity report', async () => {
  const a = ctx.admin;
  let r = await a.post('/workplans', { title: 'Register plan', periodStart: '2034-01-01', periodEnd: '2034-12-31', office: 'Fisenge Office', currency: 'ZMW' }, '/workplans/new');
  const planId = r.location.split('/')[2];
  await a.post(`/workplans/${planId}/activities`, {
    title: 'Chiefs dialogue on land', status: 'Not started', startDate: '2034-03-05', endDate: '2034-03-05', venue: 'Chiwempala hall', targetPeople: '120', targetEvents: '4',
  }, `/workplans/${planId}/activities/new`);
  const itemId = (await db().get('workplans', planId)).items[0].id;
  r = await a.req(`/workplans/${planId}`);
  assert.ok(r.text.includes(`/workplans/${planId}/activities/${itemId}/register`), 'each planned activity has a Register button');
  r = await a.req(`/workplans/${planId}/activities/${itemId}/register`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /<body class="print-landscape">/);
  for (const part of ['Attendance register', 'Chiefs dialogue on land', 'Chiwempala hall', '05 Mar 2034', 'Fisenge Office', 'Signature or thumbprint', 'Agrees to share', 'By signing, I confirm', "Facilitator's name"]) {
    assert.ok(r.text.includes(part), `the register shows ${part}`);
  }
  assert.strictEqual((r.text.match(/class="reg-sheet"/g) || []).length, 3, '30 people per session: 40 lines on 3 pages');
  assert.match(r.text, /Page 3 of 3/);
  r = await a.req(`/workplans/${planId}/activities/${itemId}/register?rows=60`);
  assert.strictEqual((r.text.match(/class="reg-sheet"/g) || []).length, 5);
  r = await a.req(`/workplans/${planId}/activities/nope/register`);
  assert.strictEqual(r.status, 404);

  // From an activity report, with the people already registered
  const [rep] = await db().find('reports', { where: { attendeeIds: { $ne: null } } });
  const withPeople = (await db().find('reports', {})).find((x) => (x.attendeeIds || []).length);
  const target = withPeople || rep;
  r = await a.req(`/reports/${target.id}`);
  assert.ok(r.text.includes(`/reports/${target.id}/register`));
  r = await a.req(`/reports/${target.id}/register?names=1`);
  assert.strictEqual(r.status, 200);
  if (withPeople) {
    const person = await db().get('people', withPeople.attendeeIds[0]);
    assert.ok(r.text.includes(`<td>${person.lastName}</td>`), 'registered names are printed');
  }
  const o = new Client();
  await o.login('officer3', 'officer-password-3');
  r = await o.req(`/workplans/${planId}/activities/${itemId}/register`);
  assert.strictEqual(r.status, 200, 'every colleague can print a register');
});

test('attendance: invite list by area before the activity, correction, signed registers and approval', async () => {
  const a = ctx.admin;
  const mk = (firstName, lastName, location, ageCategory = 'Woman') => db().create('people', {
    id: `att-${firstName}`.toLowerCase(), kind: 'attendee', firstName, lastName, location, ageCategory, disability: 'Not Disabled', createdAt: '2035-01-01T00:00:00Z', updatedAt: '2035-01-01T00:00:00Z',
  });
  await mk('Chileshe', 'Mumba', 'Kantanshi');
  await mk('Bwalya', 'Zulu', 'kantanshi ');
  await mk('Mutale', 'Lungu', 'Kantanshi', 'Man');
  await mk('Natasha', 'Phiri', 'Mindolo');
  await createUser(db(), { username: 'fisenge2', password: 'fisenge-password-2', fullName: 'Fisenge Two', office: 'Fisenge Office' });
  await createUser(db(), { username: 'kakolo2', password: 'kakolo-password-2', fullName: 'Kakolo Two', office: 'Kakolo Office' });
  const f = new Client(); await f.login('fisenge2', 'fisenge-password-2');
  const k = new Client(); await k.login('kakolo2', 'kakolo-password-2');
  let r = await a.post('/workplans', { title: 'Attendance plan', periodStart: '2035-01-01', periodEnd: '2035-12-31', office: 'Fisenge Office', currency: 'ZMW' }, '/workplans/new');
  const planId = r.location.split('/')[2];
  await a.post(`/workplans/${planId}/activities`, { title: 'Kantanshi land meeting', status: 'Not started', venue: 'Kantanshi', targetPeople: '30' }, `/workplans/${planId}/activities/new`);
  const itemId = (await db().get('workplans', planId)).items[0].id;
  const sl = `/workplans/${planId}/activities/${itemId}/shortlist`;
  const itemOf = async () => (await db().get('workplans', planId)).items[0];

  // 1. The invite list: a whole area, then one more person; another office cannot change it
  r = await f.req(sl);
  assert.match(r.text, /Kantanshi <span class="text-body-secondary small">\(3\)<\/span>/, 'areas group spelling and spacing');
  assert.match(r.text, /data-tick-all="areas"/, 'a Tick all button for the areas');
  await f.post(`${sl}/import`, { areas: 'Kantanshi' }, sl);
  assert.strictEqual((await itemOf()).shortlist.length, 3);
  await k.post(`${sl}/import`, { areas: 'Mindolo' }, '/workplans');
  assert.strictEqual((await itemOf()).shortlist.length, 3, 'another office cannot change the invite list');
  r = await f.req(`${sl}?q=Natasha`);
  assert.match(r.text, /value="att-natasha"/);
  await f.post(`${sl}/add`, { personIds: 'att-natasha' }, sl);
  await f.post(`${sl}/remove`, { personIds: 'att-mutale' }, sl);
  assert.deepStrictEqual((await itemOf()).shortlist.sort(), ['att-bwalya', 'att-chileshe', 'att-natasha']);
  r = await f.req(sl);
  assert.strictEqual((r.text.match(/data-tick-all="personIds"/g) || []).length, 1, 'a Tick all button for the invited people');
  r = await f.req(`/workplans/${planId}`);
  assert.match(r.text, /Invite list \(3\)/);

  // 2. The register prints the invited names
  r = await f.req(`/workplans/${planId}/activities/${itemId}/register`);
  for (const n of ['Chileshe', 'Bwalya', 'Natasha']) assert.ok(r.text.includes(`<td>${n}</td>`), `register prints ${n}`);
  await db().replace('people', { ...(await db().get('people', 'att-chileshe')), nrc: '123456/65/1', contact: '0977123456', disability: 'Disabled' });
  r = await f.req(`/workplans/${planId}/activities/${itemId}/register`);
  assert.ok(r.text.includes('<td class="reg-id">123456/65/1</td><td class="reg-id">0977123456</td>'), 'the register prints the NRC and phone');
  assert.match(r.text, /<td class="text-center">Y<\/td>/, 'and disability');
  await db().replace('people', { ...(await db().get('people', 'att-chileshe')), consentShare: 'yes' });
  await db().replace('people', { ...(await db().get('people', 'att-bwalya')), consentShare: 'no' });
  r = await f.req(`/workplans/${planId}/activities/${itemId}/register`);
  assert.match(r.text, /<span class="reg-box yes" aria-label="Agrees to share">✓<\/span>/, 'agreed to share is ticked');
  assert.match(r.text, /<span class="reg-box no" aria-label="Does not agree to share">✗<\/span>/, 'declined is crossed');
  r = await f.req(`/workplans/${planId}/activities/${itemId}/register?names=0`);
  assert.ok(!r.text.includes('<td>Chileshe</td>'), 'a blank register on request');

  // 3. After the activity: the report, who came, and the signed register
  r = await f.post('/reports', {
    activityType: 'Community Meeting', heading: 'Kantanshi meeting held', date: '2035-02-02', introduction: 'I', objectives: 'O', implementation: 'Im',
    compiledById: await userId('fisenge2'), workplanItem: `${planId}:${itemId}`,
  }, '/reports/new');
  const reportId = r.location.split('/')[2];
  const att = `/reports/${reportId}/attendance`;
  assert.strictEqual((await db().get('reports', reportId)).attendanceStatus, 'Draft');
  r = await f.req(att);
  assert.match(r.text, /Who attended \(0 of 3\)/);
  await f.post(att, { attended: ['att-chileshe', 'att-natasha', 'att-mutale'] }, att);
  assert.deepStrictEqual((await db().get('reports', reportId)).attendeeIds.sort(), ['att-chileshe', 'att-natasha'], 'only invited or recorded people can be ticked');
  const reachedNow = async () => (await require('../src/services/workplans').progress(db(), await db().get('workplans', planId))).items[0].reached;
  assert.strictEqual(await reachedNow(), 0, 'attendance does not count before approval');
  await f.post(`${att}/submit`, {}, att);
  assert.strictEqual((await db().get('reports', reportId)).attendanceStatus, 'Draft', 'no submission without the signed register');
  r = await f.req(att);
  assert.match(r.text, /Upload at least one scan or photo of the signed register/);
  r = await f.postMultipart(`${att}/registers`, {}, [{ name: 'register-page-1.jpg', type: 'image/jpeg', content: 'fake image' }], att);
  assert.strictEqual(r.status, 302);
  const scan = (await db().get('reports', reportId)).attachments.find((x) => x.register);
  assert.match(scan.name, /^REG-FIS-3501-A01 (\d{4}-\d{2}-\d{2} )?signed register 1\.jpg$/, 'scans are named after the register');
  assert.strictEqual(scan.originalName, 'register-page-1.jpg');
  r = await f.req(att);
  assert.match(r.text, /Register <strong>REG-FIS-3501-A01<\/strong>/);
  r = await f.req(`/workplans/${planId}/activities/${itemId}/register`);
  assert.match(r.text, /<title>REG-FIS-3501-A01 Attendance register/);
  assert.match(r.text, /<div class="reg-code">REG-FIS-3501-A01<\/div>/);
  await f.post(`${att}/submit`, {}, att);
  assert.strictEqual((await db().get('reports', reportId)).attendanceStatus, 'Submitted');

  // Locked while waiting: no ticking, no walk-ins
  await f.post(att, { attended: ['att-chileshe'] }, '/reports/new');
  assert.strictEqual((await db().get('reports', reportId)).attendeeIds.length, 2, 'locked while waiting for approval');
  r = await f.req(`/reports/${reportId}/attendees`);
  assert.strictEqual(r.status, 302);

  // 4. The administrator: returning needs a reason; approval makes it count
  r = await a.req('/');
  assert.match(r.text, /wait(s)? for you to check the attendance/);
  r = await a.req('/reports?attendance=Submitted');
  assert.match(r.text, /Kantanshi meeting held/);
  await f.post(`${att}/decide`, { decision: 'approve' }, '/reports/new');
  assert.strictEqual((await db().get('reports', reportId)).attendanceStatus, 'Submitted', 'only administrators approve');
  await a.post(`${att}/decide`, { decision: 'return', note: '' }, att);
  assert.strictEqual((await db().get('reports', reportId)).attendanceStatus, 'Submitted', 'a return needs a reason');
  await a.post(`${att}/decide`, { decision: 'return', note: 'Natasha did not sign page 1' }, att);
  assert.strictEqual((await db().get('reports', reportId)).attendanceStatus, 'Returned');
  r = await f.req(att);
  assert.match(r.text, /Natasha did not sign page 1/);
  await f.post(att, { attended: ['att-chileshe', 'att-bwalya'] }, att);
  await f.post(`${att}/submit`, {}, att);

  // The administrator ticks each person the signed registers confirm; only they stay and count
  r = await a.req(att);
  assert.match(r.text, /Administrator's check/);
  assert.match(r.text, /name="verified" value="att-chileshe" checked/, 'the office\'s ticks are the starting point');
  await a.post(`${att}/decide`, { decision: 'approve' }, att);
  assert.strictEqual((await db().get('reports', reportId)).attendanceStatus, 'Submitted', 'approval needs ticked people');
  await a.post(`${att}/decide`, { decision: 'approve', verified: ['att-chileshe'] }, att);
  let done = await db().get('reports', reportId);
  assert.strictEqual(done.attendanceStatus, 'Approved');
  assert.deepStrictEqual(done.attendeeIds, ['att-chileshe'], 'only verified people stay on the register');
  assert.deepStrictEqual(done.claimedIds.sort(), ['att-bwalya', 'att-chileshe'], 'what the office ticked is kept');
  assert.strictEqual(await reachedNow(), 1, 'only verified attendance counts');
  r = await f.req(att);
  assert.match(r.text, /not confirmed by the administrator/);
  // Nobody but an administrator changes the approved register
  await f.post(att, { attended: ['att-chileshe', 'att-bwalya'] }, '/reports/new');
  await f.post(`${att}/decide`, { decision: 'verify', verified: ['att-chileshe', 'att-bwalya'] }, '/reports/new');
  assert.deepStrictEqual((await db().get('reports', reportId)).attendeeIds, ['att-chileshe']);
  await a.post(`${att}/decide`, { decision: 'verify', verified: ['att-chileshe', 'att-bwalya'] }, att);
  done = await db().get('reports', reportId);
  assert.strictEqual(done.attendeeIds.length, 2);
  assert.strictEqual(await reachedNow(), 2, 'the administrator can verify more people later');
  const reg = done.attachments.find((x) => x.register);
  await f.post(`/files/reports/${reportId}/${reg.id}/delete`, {}, `/reports/${reportId}`);
  assert.ok((await db().get('reports', reportId)).attachments.some((x) => x.id === reg.id), 'signed registers of approved attendance stay');
});

test('a person is recorded on one register per planned activity, but can attend other activities', async () => {
  const a = ctx.admin;
  const mk = (firstName, location, nrc = '') => db().create('people', {
    id: `once-${firstName}`.toLowerCase(), kind: 'attendee', firstName, lastName: 'Once', location, nrc, ageCategory: 'Woman', disability: 'Not Disabled', createdAt: '2036-01-01T00:00:00Z', updatedAt: '2036-01-01T00:00:00Z',
  });
  await mk('Ruth', 'Chamboli', '111111/11/1');
  await mk('Grace', 'Chamboli');
  await mk('Joyce', 'Chamboli');
  let r = await a.post('/workplans', { title: 'Once plan', periodStart: '2036-01-01', periodEnd: '2036-12-31', office: 'Kitwe Main Office', currency: 'ZMW' }, '/workplans/new');
  const planId = r.location.split('/')[2];
  for (const title of ['Chamboli land meetings', 'Chamboli paralegal clinic']) {
    await a.post(`/workplans/${planId}/activities`, { title, status: 'Not started', targetEvents: '2' }, `/workplans/${planId}/activities/new`);
  }
  const [meet, clinic] = (await db().get('workplans', planId)).items;
  const newReport = async (item, date, extra = {}) => {
    const res = await a.post('/reports', {
      activityType: 'Community Meeting', heading: `${item.title} ${date}`, date, introduction: 'I', objectives: 'O', implementation: 'Im',
      compiledById: await userId('admin'), workplanItem: `${planId}:${item.id}`, ...extra,
    }, '/reports/new');
    return res;
  };
  const sl = (item) => `/workplans/${planId}/activities/${item.id}/shortlist`;
  await a.post(`${sl(meet)}/import`, { areas: 'Chamboli' }, sl(meet));

  // Session 1: Ruth and Grace attend
  r = await newReport(meet, '2036-02-01');
  const s1 = r.location.split('/')[2];
  await a.post(`/reports/${s1}/attendance`, { attended: ['once-ruth', 'once-grace'] }, `/reports/${s1}/attendance`);
  assert.strictEqual((await db().get('reports', s1)).attendeeIds.length, 2);

  // Session 2 of the same activity: they cannot be ticked, printed or invited again
  r = await newReport(meet, '2036-03-01');
  const s2 = r.location.split('/')[2];
  r = await a.req(`/reports/${s2}/attendance`);
  assert.match(r.text, /already on the register of 01 Feb 2036/);
  await a.post(`/reports/${s2}/attendance`, { attended: ['once-ruth', 'once-joyce'] }, `/reports/${s2}/attendance`);
  assert.deepStrictEqual((await db().get('reports', s2)).attendeeIds, ['once-joyce'], 'Ruth is already on the first register');
  r = await a.req(`/reports/${s2}/attendance`);
  assert.match(r.text, /1 not recorded, because they are already on another register of this planned activity/);
  r = await a.req(`/workplans/${planId}/activities/${meet.id}/register`);
  assert.ok(!r.text.includes('<td>Ruth</td>') && !r.text.includes('<td>Grace</td>'), 'people who attended are not printed again');
  r = await a.req(`/reports/${s2}/register`);
  assert.ok(!r.text.includes('<td>Ruth</td>'));
  r = await a.req(sl(meet));
  assert.match(r.text, /Attended 01 Feb 2036/);

  // The report form and the walk-in register refuse them too
  r = await a.post(`/reports/${s2}`, {
    activityType: 'Community Meeting', heading: 'Edited', date: '2036-03-01', introduction: 'I', objectives: 'O', implementation: 'Im', office: 'Kitwe Main Office',
    compiledById: await userId('admin'), workplanItem: `${planId}:${meet.id}`, attendeeIds: ['once-joyce', 'once-grace'],
  }, `/reports/${s2}/edit`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Grace Once is already on the register of 2036-02-01 for this planned activity/);
  await a.post(`/reports/${s2}/attendees`, { 'rows[0][firstName]': 'Ruth', 'rows[0][lastName]': 'Once', 'rows[0][ageCategory]': 'Woman', 'rows[0][nrc]': '111111/11/1' }, `/reports/${s2}/attendees`);
  assert.ok(!(await db().get('reports', s2)).attendeeIds.includes('once-ruth'), 'the NRC match is not linked a second time');

  // A different activity of the same work plan: Ruth and Grace can be invited and recorded
  await a.post(`${sl(clinic)}/import`, { areas: 'Chamboli' }, sl(clinic));
  const clinicItem = (await db().get('workplans', planId)).items.find((x) => x.id === clinic.id);
  assert.ok(clinicItem.shortlist.includes('once-ruth') && clinicItem.shortlist.includes('once-grace'));
  r = await newReport(clinic, '2036-02-15');
  const c1 = r.location.split('/')[2];
  await a.post(`/reports/${c1}/attendance`, { attended: ['once-ruth', 'once-grace'] }, `/reports/${c1}/attendance`);
  assert.strictEqual((await db().get('reports', c1)).attendeeIds.length, 2, 'another activity records them again');
});

test('activity attendees import from a Word or CSV attendance register, for an office', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  await db().create('people', {
    id: 'imp-known', kind: 'attendee', firstName: 'Test', lastName: 'Known', nrc: '900006/65/1', ageCategory: 'Man', createdAt: '2036-01-01T00:00:00Z', updatedAt: '2036-01-01T00:00:00Z',
  });
  await createUser(db(), { username: 'nkana1', password: 'nkana-password-1', fullName: 'Nkana Officer', office: 'Chief Nkana' });
  const o = new Client();
  await o.login('nkana1', 'nkana-password-1');
  let r = await o.req('/people/attendees');
  assert.match(r.text, /href="\/people\/attendees\/import"/);
  r = await o.req('/people/attendees/import');
  assert.match(r.text, /Chief Nkana/);
  const docxFile = fs.readFileSync(path.join(__dirname, 'fixtures', 'register-sample.docx'));
  r = await o.postMultipart('/people/attendees/import', { office: 'Fisenge Office', adults: '1' }, [{
    name: 'register-sample.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', content: docxFile,
  }], '/people/attendees/import');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Preview: register-sample.docx for Chief Nkana/, 'staff import for their own office only');
  for (const part of ['3 new', '1 already registered', '1 repeated', '1 absent', 'NRC &#34;900003/656/1&#34; looks mistyped', 'same NRC as line 1']) {
    assert.ok(r.text.includes(part), `the preview shows ${part}`);
  }
  r = await o.post('/people/attendees/import/save', {}, '/people/attendees/import');
  assert.strictEqual(r.status, 302);
  const mine = await db().find('people', { where: { office: 'Chief Nkana' } });
  assert.strictEqual(mine.length, 4, '3 new and 1 already registered now carry the office');
  const first = mine.find((p) => p.nrc === '900001/65/1');
  assert.deepStrictEqual([first.firstName, first.lastName, first.ageCategory, first.location, first.contact, first.kind], ['Test', 'Mwansa Sample', 'Woman', 'Sample Section', '0970000001', 'attendee']);
  assert.strictEqual(mine.find((p) => p.lastName === 'Banda').location, 'Sample Section', 'area spelling and spacing are tidied');
  assert.strictEqual(mine.find((p) => p.lastName === 'Phiri').nrc, '', 'a mistyped NRC is left out');
  assert.strictEqual((await db().get('people', 'imp-known')).office, 'Chief Nkana');
  r = await o.req('/people/attendees?office=Chief+Nkana');
  assert.match(r.text, /Mwansa Sample/);
  await o.post('/people/attendees/import/save', {}, '/people/attendees/import');
  assert.strictEqual((await db().find('people', { where: { office: 'Chief Nkana' } })).length, 4, 'a preview is saved once');

  // A CSV register, imported by an administrator for a chosen office
  const csv = 'S/N,Full name,NRC,Sex,Community,Present,Phone\n1,Csv Tembo,900101/65/1,F,Kafue Section,yes,0970000101\n';
  r = await ctx.admin.postMultipart('/people/attendees/import', { office: 'Kakolo Office', adults: '1' }, [{ name: 'reg.csv', type: 'text/csv', content: csv }], '/people/attendees/import');
  assert.match(r.text, /1 new/);
  await ctx.admin.post('/people/attendees/import/save', {}, '/people/attendees/import');
  const tembo = (await db().find('people', { where: { nrc: '900101/65/1' } }))[0];
  assert.deepStrictEqual([tembo.office, tembo.location, tembo.ageCategory], ['Kakolo Office', 'Kafue Section', 'Woman']);
});

test('beneficiaries filter by community, whatever the spelling of capitals and spaces', async () => {
  const a = ctx.admin;
  const mk = (id, kind, firstName, location) => db().create('people', {
    id, kind, firstName, lastName: 'Community', location, ageCategory: 'Woman', createdAt: '2037-01-01T00:00:00Z', updatedAt: '2037-01-01T00:00:00Z',
  });
  await mk('com-1', 'attendee', 'Alpha', 'Zambezi Section');
  await mk('com-2', 'attendee', 'Beta', ' zambezi  section');
  await mk('com-3', 'client', 'Gamma', 'Zambezi Section');
  await mk('com-4', 'attendee', 'Delta', 'Kafue Flats');
  let r = await a.req('/people/attendees');
  assert.match(r.text, /<option value="Zambezi Section">Zambezi Section \(2\)<\/option>/, 'one community, counted across spellings');
  r = await a.req('/people/attendees?community=Zambezi+Section');
  assert.ok(r.text.includes('Alpha') && r.text.includes('Beta'), 'both spellings match');
  assert.ok(!r.text.includes('Delta'), 'other communities are left out');
  assert.match(r.text, /<option value="Zambezi Section" selected>/);
  r = await a.req('/people?community=zambezi%20section');
  assert.ok(r.text.includes('Alpha') && r.text.includes('Gamma'), 'all beneficiaries: attendees and clients');
  assert.ok(!r.text.includes('Delta'));
  r = await a.req('/people/attendees/export.csv?community=Zambezi+Section');
  assert.ok(r.text.includes('Alpha') && !r.text.includes('Delta'), 'the CSV export follows the filter');
  r = await a.req('/statistics/beneficiaries?community=Zambezi+Section');
  assert.match(r.text, /in Zambezi Section/);
  assert.ok(r.text.includes('<div class="value">3</div>'), 'statistics count the community only');
  r = await a.req('/people/attendees?community=Nowhere');
  assert.ok(!r.text.includes('Alpha'), 'an unknown community shows nobody');
});

test('administrators add types of activity, which every form and filter then offers', async () => {
  const a = ctx.admin;
  const choices = require('../src/choices');
  const before = [...choices.activities];
  let r = await a.req('/admin/lists');
  assert.match(r.text, /Types of activity/);
  assert.match(r.text, /planned activities/);
  await a.post('/admin/lists/activities', { values: [...before, 'Mobile legal aid clinic'].join('\n') }, '/admin/lists');
  assert.ok(choices.activities.includes('Mobile legal aid clinic'));
  for (const page of ['/reports/new', '/people/attendees/new', '/reports']) {
    r = await a.req(page);
    assert.ok(r.text.includes('Mobile legal aid clinic'), `${page} offers the new type`);
  }
  r = await a.post('/reports', {
    activityType: 'Mobile legal aid clinic', heading: 'Clinic at Ndeke', date: '2037-02-01', introduction: 'I', objectives: 'O', implementation: 'Im', office: 'Kitwe Main Office', compiledById: await userId('admin'),
  }, '/reports/new');
  assert.strictEqual(r.status, 302, 'reports accept the new type');
  r = await a.req('/admin/lists');
  assert.match(r.text, /Mobile legal aid clinic: 1/);
  // Put the list back as it was for the other tests
  await a.post('/admin/lists/activities', { values: before.join('\n') }, '/admin/lists');
  assert.deepStrictEqual(choices.activities, before);
});

test('payment acquittal: eligible attendees get transport, incidental and accommodation, printed for signing', async () => {
  const a = ctx.admin;
  const mk = (id, firstName, nrc) => db().create('people', {
    id, kind: 'attendee', firstName, lastName: 'Payee', nrc, contact: '0970001111', location: 'Ndeke', ageCategory: 'Woman', createdAt: '2038-01-01T00:00:00Z', updatedAt: '2038-01-01T00:00:00Z',
  });
  await mk('pay-1', 'Agnes', '800001/65/1');
  await mk('pay-2', 'Bupe', '800002/65/1');
  await mk('pay-3', 'Chola', '800003/65/1');
  let r = await a.post('/reports', {
    activityType: 'Training Program', heading: 'Paralegal training Ndeke', date: '2038-02-01', introduction: 'I', objectives: 'O', implementation: 'Im', office: 'Kitwe Main Office',
    compiledById: await userId('admin'), attendeeIds: ['pay-1', 'pay-2', 'pay-3'],
  }, '/reports/new');
  const id = r.location.split('/')[2];
  const page = `/reports/${id}/payments`;
  r = await a.req(`/reports/${id}`);
  assert.ok(r.text.includes(`href="${page}"`), 'the report links to its payment acquittal');
  r = await a.req(page);
  assert.match(r.text, /data-tick-all="transport"/);
  // A ticked allowance needs its rate
  await a.post(page, { currency: 'ZMW', cost_transport: '1', transport: ['pay-1'] }, page);
  r = await a.req(page);
  assert.match(r.text, /Set the transport rate/);
  await a.post(page, { currency: 'ZMW', cost_other1: '1', rate_other1: '50' }, page);
  r = await a.req(page);
  assert.match(r.text, /Name the other cost 1/);
  assert.strictEqual((await db().get('reports', id)).acquittal, undefined, 'nothing saved');
  await a.post(page, {
    currency: 'ZMW', cost_transport: '1', rate_transport: '150', cost_incidental: '1', rate_incidental: '100', cost_accommodation: '1', rate_accommodation: '400',
    cost_lunch: '1', rate_lunch: '60', cost_airtime: '1', rate_airtime: '20', cost_other1: '1', label_other1: 'Stationery', rate_other1: '15',
    rate_dinner: '80', dinner: ['pay-1'],
    transport: ['pay-1', 'pay-2'], incidental: ['pay-1', 'pay-2', 'pay-3'], accommodation: ['pay-2'], 'nights_pay-2': '2', 'nights_pay-1': '3',
    lunch: ['pay-3'], airtime: ['pay-1'], other1: ['pay-1', 'pay-3'],
  }, page);
  const acq = (await db().get('reports', id)).acquittal;
  assert.strictEqual(acq.rows.length, 3);
  assert.deepStrictEqual(acq.costs.map((c) => c.key), ['transport', 'lunch', 'incidental', 'accommodation', 'airtime', 'other1'], 'only the ticked costs apply; dinner was not ticked');
  const { totals, of } = require('../src/services/acquittal');
  const t = totals(of({ acquittal: acq }));
  assert.deepStrictEqual(t.sums, {
    transport: 300, lunch: 60, incidental: 300, accommodation: 800, airtime: 20, other1: 30, total: 1510,
  });
  assert.strictEqual(t.lines.find((l) => l.personId === 'pay-2').total, 1050, '150 + 100 + 2 nights at 400');
  r = await a.req(`${page}/print`);
  assert.match(r.text, /<body class="print-landscape">/);
  assert.ok(!r.text.includes('>Dinner<'), 'costs that do not apply are not on the form');
  for (const part of ['Payment acquittal form', 'Paralegal training Ndeke', 'Agnes Payee', '800002/65/1', '1,050.00', 'ZMW 1,510.00', '>Stationery<', '>Lunch<', '>Airtime<', 'Signature or thumbprint', 'Paid by', 'By signing, I confirm that I received']) {
    assert.ok(r.text.includes(part), `the form shows ${part}`);
  }
  // Another office reads it but cannot change it; after approval only an administrator can
  await createUser(db(), { username: 'payk', password: 'payk-password-1', fullName: 'Pay Kakolo', office: 'Kakolo Office' });
  const k = new Client();
  await k.login('payk', 'payk-password-1');
  r = await k.req(page);
  assert.match(r.text, /You can view this acquittal/);
  await k.post(page, { currency: 'ZMW', cost_transport: '1', rate_transport: '999', transport: ['pay-3'] }, `/reports/${id}`);
  assert.strictEqual((await db().get('reports', id)).acquittal.costs[0].rate, 150, 'not changed by another office');
});

test('payments are prepared on the work plan for the invite list, then carried to the activity report', async () => {
  const a = ctx.admin;
  for (const [id, firstName] of [['wpay-1', 'Ireen'], ['wpay-2', 'Joseph']]) {
    await db().create('people', {
      id, kind: 'attendee', firstName, lastName: 'Planpay', nrc: '', contact: '0970002222', location: 'Wusakile', ageCategory: 'Woman', createdAt: '2039-01-01T00:00:00Z', updatedAt: '2039-01-01T00:00:00Z',
    });
  }
  let r = await a.post('/workplans', { title: 'Payments plan', periodStart: '2039-01-01', periodEnd: '2039-12-31', office: 'Kitwe Main Office', currency: 'ZMW' }, '/workplans/new');
  const planId = r.location.split('/')[2];
  await a.post(`/workplans/${planId}/activities`, { title: 'Wusakile land forum', status: 'Not started', venue: 'Wusakile hall' }, `/workplans/${planId}/activities/new`);
  const itemId = (await db().get('workplans', planId)).items[0].id;
  const base = `/workplans/${planId}/activities/${itemId}`;
  await a.post(`${base}/shortlist/import`, { areas: 'Wusakile' }, `${base}/shortlist`);
  r = await a.req(`/workplans/${planId}`);
  assert.ok(r.text.includes(`${base}/payments`), 'each planned activity has Payments');
  r = await a.req(`${base}/payments`);
  assert.match(r.text, /Ireen Planpay/);
  await a.post(`${base}/payments`, {
    currency: 'ZMW', cost_transport: '1', rate_transport: '120', cost_incidental: '1', rate_incidental: '80', transport: ['wpay-1', 'wpay-2'], incidental: ['wpay-1'],
  }, `${base}/payments`);
  const item = (await db().get('workplans', planId)).items[0];
  assert.strictEqual(item.acquittal.rows.length, 2);
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, /2 to be paid, ZMW 320/);
  assert.match(r.text, /Payments \(2\)/);
  r = await a.req(`${base}/payments/print`);
  for (const part of ['Payment acquittal form', 'Wusakile land forum', 'Ireen Planpay', 'Joseph Planpay', 'ZMW 320.00', 'Work plan activity']) {
    assert.ok(r.text.includes(part), `the form shows ${part}`);
  }

  // The activity report starts from the plan's acquittal
  r = await a.post('/reports', {
    activityType: 'Community Meeting', heading: 'Wusakile land forum held', date: '2039-03-01', introduction: 'I', objectives: 'O', implementation: 'Im', office: 'Kitwe Main Office',
    compiledById: await userId('admin'), workplanItem: `${planId}:${itemId}`,
  }, '/reports/new');
  const reportId = r.location.split('/')[2];
  r = await a.req(`/reports/${reportId}/payments`);
  assert.match(r.text, /prepared on the work plan before the activity/);
  assert.match(r.text, /name="rate_transport" value="120"/);
  assert.match(r.text, /name="transport" value="wpay-1" checked/);
  await a.post(`/reports/${reportId}/payments`, {
    currency: 'ZMW', cost_transport: '1', rate_transport: '120', cost_incidental: '1', rate_incidental: '80', transport: ['wpay-1'],
  }, `/reports/${reportId}/payments`);
  assert.strictEqual((await db().get('reports', reportId)).acquittal.rows.length, 1, 'the report keeps who was actually paid');
  assert.strictEqual((await db().get('workplans', planId)).items[0].acquittal.rows.length, 2, 'the plan keeps what was prepared');
});

test('invited people confirm whether they are coming, and acquittal costs are paid for a number of days', async () => {
  const a = ctx.admin;
  for (const [id, firstName] of [['conf-1', 'Mercy'], ['conf-2', 'Davies'], ['conf-3', 'Ruth']]) {
    await db().create('people', {
      id, kind: 'attendee', firstName, lastName: 'Confirm', nrc: '', contact: '', location: 'Confirmville', ageCategory: 'Woman', createdAt: '2039-01-01T00:00:00Z', updatedAt: '2039-01-01T00:00:00Z',
    });
  }
  let r = await a.post('/workplans', { title: 'Confirm plan', periodStart: '2039-01-01', periodEnd: '2039-12-31', office: 'Kitwe Main Office', currency: 'ZMW' }, '/workplans/new');
  const planId = r.location.split('/')[2];
  await a.post(`/workplans/${planId}/activities`, { title: 'Confirmville workshop', status: 'Not started' }, `/workplans/${planId}/activities/new`);
  const itemId = (await db().get('workplans', planId)).items[0].id;
  const base = `/workplans/${planId}/activities/${itemId}`;
  await a.post(`${base}/shortlist/import`, { areas: 'Confirmville' }, `${base}/shortlist`);
  await a.post(`${base}/shortlist/confirm`, { answer: 'yes', personIds: ['conf-1', 'conf-2'] }, `${base}/shortlist`);
  await a.post(`${base}/shortlist/confirm`, { answer: 'no', personIds: ['conf-2'] }, `${base}/shortlist`);
  await a.post(`${base}/shortlist/confirm`, { answer: 'yes', personIds: ['not-invited'] }, `${base}/shortlist`);
  const item = (await db().get('workplans', planId)).items[0];
  assert.deepStrictEqual(item.confirmations, { 'conf-1': 'yes', 'conf-2': 'no' }, 'only invited people are recorded');
  r = await a.req(`${base}/shortlist`);
  assert.match(r.text, /1 confirmed coming/);
  assert.match(r.text, /1 not coming/);
  assert.match(r.text, /1 not yet confirmed/);
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, /3 invited, 1 confirmed/);
  r = await a.req(`${base}/register`);
  assert.match(r.text, /Confirmed coming/);
  assert.match(r.text, /<td>Mercy<\/td><td>Confirm<\/td>\s*<td class="text-center reg-conf">Y<\/td>/);
  assert.match(r.text, /<td>Davies<\/td><td>Confirm<\/td>\s*<td class="text-center reg-conf">N<\/td>/);
  assert.match(r.text, /<td>Ruth<\/td><td>Confirm<\/td>\s*<td class="text-center reg-conf"><\/td>/);
  await a.post(`${base}/shortlist/confirm`, { answer: '', personIds: ['conf-2'] }, `${base}/shortlist`);
  assert.deepStrictEqual((await db().get('workplans', planId)).items[0].confirmations, { 'conf-1': 'yes' });

  // Lunch for each of three days; transport once
  await a.post(`${base}/payments`, {
    currency: 'ZMW', cost_lunch: '1', rate_lunch: '100', days_lunch: '3', cost_transport: '1', rate_transport: '50', lunch: ['conf-1', 'conf-3'], transport: ['conf-1'],
  }, `${base}/payments`);
  const acq = (await db().get('workplans', planId)).items[0].acquittal;
  assert.strictEqual(acq.costs.find((c) => c.key === 'lunch').days, 3);
  const { totals, of } = require('../src/services/acquittal');
  const t = totals(of({ acquittal: acq }));
  assert.deepStrictEqual(t.sums, { transport: 50, lunch: 600, total: 650 });
  r = await a.req(`${base}/payments`);
  assert.match(r.text, /name="days_lunch" value="3"/);
  r = await a.req(`${base}/payments/print`);
  assert.ok(r.text.includes('Lunch 100.00 a day × 3 days = 300.00'), 'the rates show the days');
  assert.ok(r.text.includes('Lunch (3 days)'));
});

test('read-only users can view and print records but cannot change anything', async () => {
  const a = ctx.admin;
  let r = await a.req('/admin/users/new');
  assert.match(r.text, /<option value="viewer"[^>]*>Read only<\/option>/);
  await createUser(db(), { username: 'viewer1', password: 'viewer-password-1', fullName: 'Board Member', role: 'viewer' });
  const v = new Client();
  await v.login('viewer1', 'viewer-password-1');
  for (const page of ['/', '/cases', '/people', '/workplans', '/reports', '/logframes', '/statistics', '/stakeholders']) {
    r = await v.req(page);
    assert.strictEqual(r.status, 200, `${page} opens`);
  }
  assert.match(r.text, /<body class="[^"]*read-only/);
  assert.match(r.text, /Read-only access: you can view and print records/);
  const before = await db().count('people');
  r = await v.post('/people', { kind: 'client', firstName: 'Not', lastName: 'Saved' }, '/people/new');
  assert.strictEqual(r.status, 403);
  assert.match(r.text, /Read-only access/);
  assert.strictEqual(await db().count('people'), before, 'nothing was added');
  r = await v.post('/workplans', { title: 'No plan', periodStart: '2039-01-01', periodEnd: '2039-12-31', office: 'Kitwe Main Office', currency: 'ZMW' }, '/workplans/new');
  assert.strictEqual(r.status, 403);
  r = await v.req('/admin/users');
  assert.strictEqual(r.status, 403, 'no administration');
  // Their own account still works
  r = await v.req('/account/password');
  assert.strictEqual(r.status, 200);
  assert.doesNotMatch(r.text, /<body class="[^"]*read-only/);
  // Not offered as a responsible officer or report compiler
  r = await a.req('/reports/new');
  assert.ok(!r.text.includes('Board Member'), 'read-only users are not in staff pick lists');
});

test('everyone can comment on reports, work plans and logframes, including read-only users', async () => {
  const a = ctx.admin;
  let r = await a.post('/workplans', { title: 'Comment plan', periodStart: '2039-01-01', periodEnd: '2039-12-31', office: 'Kitwe Main Office', currency: 'ZMW' }, '/workplans/new');
  const planId = r.location.split('/')[2];
  const v = new Client();
  await v.login('viewer1', 'viewer-password-1');
  r = await v.req(`/workplans/${planId}`);
  assert.match(r.text, /<form method="post" action="\/comments\/workplans\/[^"]+" data-comment>/);
  r = await v.post(`/comments/workplans/${planId}`, { text: 'Please add the venue for activity 2.\nThanks <b>' }, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual(r.location, `/workplans/${planId}#comments`);
  r = await a.req(`/workplans/${planId}`);
  assert.match(r.text, /Comments \(1\)/);
  assert.ok(r.text.includes('Please add the venue for activity 2.\nThanks &lt;b&gt;'), 'text is escaped');
  assert.ok(r.text.includes('Board Member'));
  const [c] = await db().find('comments', { where: { targetId: planId } });
  // Others cannot delete it; the author and administrators can
  const o = new Client();
  await o.login('officer1', 'officer-password-1');
  r = await o.post(`/comments/workplans/${planId}/${c.id}/delete`, {}, `/workplans/${planId}`);
  assert.strictEqual(r.status, 403);
  r = await v.post(`/comments/workplans/${planId}/${c.id}/delete`, {}, `/workplans/${planId}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db().find('comments', { where: { targetId: planId } })).length, 0);
  // Empty comments are refused; unknown records are not found
  await o.post(`/comments/workplans/${planId}`, { text: '   ' }, `/workplans/${planId}`);
  assert.strictEqual((await db().find('comments', { where: { targetId: planId } })).length, 0);
  r = await o.post('/comments/cases/x', { text: 'hi' }, `/workplans/${planId}`);
  assert.strictEqual(r.status, 404);
  // Reports and logframes
  const [rep] = await db().find('reports', { limit: 1 });
  await o.post(`/comments/reports/${rep.id}`, { text: 'Good turnout.' }, `/reports/${rep.id}`);
  r = await v.req(`/reports/${rep.id}`);
  assert.match(r.text, /Good turnout\./);
  const [lf] = await db().find('logframes', { limit: 1 });
  if (lf) {
    await v.post(`/comments/logframes/${lf.id}`, { text: 'Targets look ambitious.' }, `/logframes/${lf.id}`);
    r = await a.req(`/logframes/${lf.id}`);
    assert.match(r.text, /Targets look ambitious\./);
  }
});

test('programme staff, indicator results from reports, funding link and activity costs', async () => {
  const a = ctx.admin;
  // Programme staff work for every office
  await createUser(db(), { username: 'prog1', password: 'prog1-password-1', fullName: 'Programme Officer', office: 'Kitwe Main Office' });
  const pu = (await db().find('users', { where: { username: 'prog1' } }))[0];
  let r = await a.post(`/admin/users/${pu.id}`, { fullName: 'Programme Officer', role: 'officer', office: 'Kitwe Main Office', allOffices: 'on', active: 'on' }, `/admin/users/${pu.id}/edit`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db().get('users', pu.id)).allOffices, true);
  r = await a.req('/admin/users');
  assert.match(r.text, /Officer · all offices/);
  const p = new Client();
  await p.login('prog1', 'prog1-password-1');
  r = await p.req('/reports/new');
  assert.match(r.text, /<select[^>]*name="office"/, 'programme staff choose the office');
  r = await p.post('/reports', {
    activityType: 'Community Meeting', heading: 'Kakolo meeting by programme staff', date: '2039-02-01', introduction: 'I', objectives: 'O', implementation: 'Im', office: 'Kakolo Office',
    compiledById: pu.id,
  }, '/reports/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  const kakolo = await db().get('reports', r.location.split('/')[2]);
  assert.strictEqual(kakolo.office, 'Kakolo Office');

  // A logframe indicator reported on activity reports
  const pid = 'proj-ind';
  await db().create('projects', { id: pid, title: 'Indicator project', startDate: '2039-01-01', endDate: '2039-12-31', currency: 'ZMW' });
  await db().create('logframes', {
    id: pid, projectId: pid, names: {}, notes: '',
    results: [
      { id: 'ro', level: 'objective', parentId: '', text: 'Objective' },
      { id: 'rc', level: 'outcome', parentId: 'ro', text: 'Outcome' },
      { id: 'rp', level: 'output', parentId: 'rc', text: 'Land disputes resolved' },
      { id: 'ra', level: 'activity', parentId: 'rp', text: 'Mediation sessions' },
    ],
    indicators: [
      { id: 'ind-res', resultId: 'rp', name: 'Land disputes resolved', unit: 'number', baseline: 0, target: 40, source: 'reported', means: '', frequency: '' },
      { id: 'ind-man', resultId: 'rp', name: 'Manual one', unit: 'number', baseline: 0, target: 5, source: 'manual', means: '', frequency: '' },
    ],
  });
  await db().create('workplans', {
    id: 'plan-ind', title: 'Indicator plan', periodStart: '2039-01-01', periodEnd: '2039-12-31', office: 'Kitwe Main Office', currency: 'ZMW', status: 'Approved', projectId: pid,
    items: [{ id: 'item-ind', number: 1, title: 'Mediation in Chamboli', status: 'In progress', logframeId: pid, logframeResultId: 'ra', responsibleId: pu.id }],
  });
  r = await a.post('/reports', {
    activityType: 'Community Meeting', heading: 'Mediation held', date: '2039-03-01', introduction: 'I', objectives: 'O', implementation: 'Im', office: 'Kitwe Main Office',
    compiledById: await userId('admin'), workplanItem: 'plan-ind:item-ind',
  }, '/reports/new');
  const repId = r.location.split('/')[2];
  r = await a.req(`/reports/${repId}`);
  assert.match(r.text, /Indicator results/);
  assert.match(r.text, /name="ind_ind-res"/);
  assert.ok(!r.text.includes('name="ind_ind-man"'), 'only indicators reported on activity reports are asked for');
  await a.post(`/reports/${repId}/indicators`, { 'ind_ind-res': 'x' }, `/reports/${repId}`);
  assert.strictEqual((await db().get('reports', repId)).indicatorValues, undefined, 'a non-number is refused');
  await a.post(`/reports/${repId}/indicators`, { 'ind_ind-res': '7' }, `/reports/${repId}`);
  assert.deepStrictEqual((await db().get('reports', repId)).indicatorValues, { 'ind-res': 7 });
  const lf = require('../src/services/logframes');
  const valueNow = async () => {
    const fw = await db().get('logframes', pid);
    const prog = await lf.progress(db(), fw, await db().get('projects', pid));
    return prog.results.find((x) => x.id === 'rp').indicators.find((i) => i.id === 'ind-res');
  };
  assert.strictEqual((await valueNow()).actual, null, 'not counted before the report is submitted');
  await db().replace('reports', { ...(await db().get('reports', repId)), attendanceStatus: 'Submitted' });
  const ind = await valueNow();
  assert.strictEqual(ind.actual, 7, 'pulled into the logframe once submitted');
  assert.strictEqual(ind.fromReports, 1);
  r = await a.req(`/logframes/${pid}`);
  assert.match(r.text, /Reported on activity reports · 1 submitted report/);
  // After submission, office staff cannot change the figure
  await createUser(db(), { username: 'kitwe9', password: 'kitwe9-password-1', fullName: 'Kitwe Nine', office: 'Kitwe Main Office' });
  const k = new Client();
  await k.login('kitwe9', 'kitwe9-password-1');
  await k.post(`/reports/${repId}/indicators`, { 'ind_ind-res': '70' }, `/reports/${repId}`);
  assert.strictEqual((await db().get('reports', repId)).indicatorValues['ind-res'], 7);

  // Request funding link
  r = await a.req('/workplans/plan-ind');
  assert.ok(r.text.includes('href="https://black-mushroom-0286a020f.6.azurestaticapps.net/" target="_blank" rel="noopener"'));

  // Activity costs for the person responsible, kept off the acquittal form
  const base = '/workplans/plan-ind/activities/item-ind';
  r = await a.req(`${base}/payments`);
  assert.match(r.text, new RegExp(`<option value="${pu.id}" selected>Programme Officer</option>`), 'the activity\'s responsible person is suggested');
  await a.post(`${base}/payments`, { currency: 'ZMW', act_venue: '1500', act_note_venue: 'Hall, 2 days', act_stationery: '300' }, `${base}/payments`);
  assert.strictEqual((await db().get('workplans', 'plan-ind')).items[0].acquittal, undefined, 'a person responsible is required');
  await a.post(`${base}/payments`, {
    currency: 'ZMW', act_responsible: pu.id, act_venue: '1500', act_note_venue: 'Hall, 2 days', act_stationery: '300', act_conference: '',
  }, `${base}/payments`);
  const acqSvc = require('../src/services/acquittal');
  const a2 = acqSvc.of((await db().get('workplans', 'plan-ind')).items[0]);
  assert.strictEqual(a2.activityCosts.total, 1800);
  assert.strictEqual(a2.activityCosts.responsibleId, pu.id);
  r = await a.req('/workplans/plan-ind');
  assert.match(r.text, /activity costs ZMW 1,800/);
  r = await a.req(`${base}/payments/print`);
  assert.ok(!r.text.includes('Hall, 2 days') && !r.text.includes('1,800') && !r.text.includes('Stationery'), 'activity costs are not on the form attendees sign');

  // ...they print on a form of their own, which the person responsible signs
  r = await a.req(`${base}/payments`);
  assert.strictEqual(r.text.split(`href="${base}/payments/activity-costs/print"`).length - 1, 2, 'printed from the top of the page and under the costs');
  r = await a.req(`${base}/payments/activity-costs/print`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /<h2>Activity costs form<\/h2>/);
  assert.match(r.text, /<td>Venue<\/td><td>Hall, 2 days<\/td><td class="text-end nowrap">1,500\.00<\/td>/);
  assert.match(r.text, /<td>Stationery<\/td><td><\/td><td class="text-end nowrap">300\.00<\/td>/);
  assert.match(r.text, /Total<\/th><th class="text-end nowrap">1,800\.00<\/th>/);
  assert.match(r.text, /Received by: Programme Officer/);
  assert.ok(!r.text.includes('Conference package'), 'costs left blank are not printed');
  // A read-only user can print it too
  await createUser(db(), { username: 'viewer2', password: 'viewer2-password-1', fullName: 'Board Member', office: 'Kitwe Main Office', role: 'viewer' });
  const v = new Client();
  await v.login('viewer2', 'viewer2-password-1');
  r = await v.req(`${base}/payments/activity-costs/print`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /1,800\.00/);
  // A report on the planned activity prints the costs prepared on the plan until it saves its own
  r = await a.req(`/reports/${repId}/payments`);
  assert.ok(r.text.includes(`href="/reports/${repId}/payments/activity-costs/print"`));
  r = await a.req(`/reports/${repId}/payments/activity-costs/print`);
  assert.match(r.text, /Hall, 2 days/);
  assert.match(r.text, /Received by: Programme Officer/);
  // Without activity costs there is no button, and the form says where to enter them
  r = await a.req(`/reports/${kakolo.id}/payments`);
  assert.ok(!r.text.includes('/payments/activity-costs/print'), 'nothing to print yet');
  r = await a.req(`/reports/${kakolo.id}/payments/activity-costs/print`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /No activity costs are recorded for this activity yet/);
  assert.ok(!r.text.includes('data-print'), 'no print button on an empty form');
});

test('the person responsible writes how the activity contributes to the logframe', async () => {
  const a = ctx.admin;
  let r = await a.req('/reports/new');
  assert.match(r.text, /Contribution to the logframe/);
  r = await a.post('/reports', {
    activityType: 'Community Meeting', heading: 'Second mediation held', date: '2039-04-01', introduction: 'I', objectives: 'O', implementation: 'Im', office: 'Kitwe Main Office',
    compiledById: await userId('admin'), workplanItem: 'plan-ind:item-ind',
    contribution: '<p>Seven disputes were settled, moving <strong>Output 1.1</strong> towards its target.</p>',
  }, '/reports/new');
  const id = r.location.split('/')[2];
  assert.match((await db().get('reports', id)).contribution, /Seven disputes were settled/);
  r = await a.req(`/reports/${id}`);
  assert.match(r.text, /<h2 class="panel-title">Contribution to the logframe<\/h2>/);
  r = await a.req('/logframes/proj-ind');
  assert.match(r.text, /Contributions \(1\)/);
  assert.match(r.text, /Seven disputes were settled, moving <strong>Output 1\.1<\/strong>/);
  assert.ok(r.text.includes(`href="/reports/${id}">Second mediation held</a>`));
  r = await a.req('/reports/export.csv');
  assert.match(r.text, /Contribution to the logframe/);
});

test('work plan activities explain their contribution to the logframe before approval', async () => {
  const a = ctx.admin;
  let r = await a.req('/workplans/plan-ind/activities/item-ind/edit');
  assert.match(r.text, /How this activity will contribute to the logframe/);
  r = await a.post('/workplans/plan-ind/activities/item-ind', {
    number: '1', title: 'Mediation in Chamboli', status: 'In progress', logframeResult: 'proj-ind:ra', responsibleId: (await db().find('users', { where: { username: 'prog1' } }))[0].id,
    contribution: 'Mediation sessions settle disputes, so Output 1.1 moves towards 40 resolved.',
  }, '/workplans/plan-ind/activities/item-ind/edit');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  assert.match((await db().get('workplans', 'plan-ind')).items[0].contribution, /Mediation sessions settle disputes/);
  r = await a.req('/workplans/plan-ind');
  assert.match(r.text, /1 of 1 activities explained/);
  assert.match(r.text, /Mediation sessions settle disputes/);
  r = await a.req('/workplans/plan-ind/print');
  assert.match(r.text, /Contribution to the logframe: Mediation sessions settle disputes/);
  r = await a.req('/logframes/proj-ind');
  assert.match(r.text, /Contributions \(2\)/);
  assert.match(r.text, /<span class="tag tag-muted">Planned<\/span>/);
});

test('a register file imported while writing a report adds its people to the report', async () => {
  const a = ctx.admin;
  let r = await a.req('/reports/new');
  assert.match(r.text, /Import from a register/);
  assert.match(r.text, /name="registerFile"/);
  assert.match(r.text, /data-invited="/);
  const csv = 'S/N,Full name,NRC,Sex,Community,Present,Phone\n'
    + '1,Csv Tembo,900101/65/1,F,Kafue Section,yes,0970000101\n'
    + '2,Report Newperson,900202/65/1,M,Kafue Section,yes,0970000202\n'
    + '3,Onename,,F,Kafue Section,yes,\n';
  const fields = {
    activityType: 'Community Meeting', heading: 'Kafue meeting with imported register', date: '2039-05-01', introduction: 'I', objectives: 'O', implementation: 'Im', office: 'Kakolo Office',
    compiledById: await userId('admin'), registerAdults: '1',
  };
  r = await a.postMultipart('/reports', fields, [{ field: 'registerFile', name: 'kafue.csv', type: 'text/csv', content: csv }], '/reports/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  const rep = await db().get('reports', r.location.split('/')[2]);
  const tembo = (await db().find('people', { where: { nrc: '900101/65/1' } }))[0];
  const fresh = (await db().find('people', { where: { nrc: '900202/65/1' } }))[0];
  assert.ok(fresh, 'the new person is registered');
  assert.deepStrictEqual([fresh.office, fresh.ageCategory, fresh.location], ['Kakolo Office', 'Man', 'Kafue Section']);
  assert.deepStrictEqual(rep.attendeeIds.sort(), [tembo.id, fresh.id].sort());
  assert.strictEqual((rep.attachments || []).length, 0, 'the register file is not kept as an attachment');
  r = await a.req(`/reports/${rep.id}`);
  assert.match(r.text, /Register imported: 2 attendees added to this report \(1 newly registered\), 1 line could not be imported/);
  // A file that is not a register is refused and nothing is saved
  const count = await db().count('reports');
  r = await a.postMultipart('/reports', { ...fields, heading: 'Bad file' }, [{ field: 'registerFile', name: 'x.csv', type: 'text/csv', content: 'hello' }], '/reports/new');
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /No one on this register could be imported \(1 line read\)/);
  assert.strictEqual(await db().count('reports'), count);
});

test('the Registers page lists each register with what is still to do', async () => {
  const a = ctx.admin;
  for (const [id, firstName] of [['regp-1', 'Alice'], ['regp-2', 'Bwalya']]) {
    await db().create('people', {
      id, kind: 'attendee', firstName, lastName: 'Regpage', nrc: '', contact: '', location: 'Regpageville', ageCategory: 'Woman', createdAt: '2039-01-01T00:00:00Z', updatedAt: '2039-01-01T00:00:00Z',
    });
  }
  let r = await a.post('/workplans', { title: 'Registers plan', periodStart: '2039-07-01', periodEnd: '2039-09-30', office: 'Kakolo Office', currency: 'ZMW' }, '/workplans/new');
  const planId = r.location.split('/')[2];
  await a.post(`/workplans/${planId}/activities`, { title: 'Regpage forum', status: 'Not started' }, `/workplans/${planId}/activities/new`);
  const itemId = (await db().get('workplans', planId)).items[0].id;
  await a.post(`/workplans/${planId}/activities/${itemId}/shortlist/import`, { areas: 'Regpageville' }, `/workplans/${planId}/activities/${itemId}/shortlist`);
  r = await a.req('/');
  assert.match(r.text, /href="\/registers"/, 'Registers is in the menu');
  r = await a.req('/registers?office=Kakolo+Office');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /REG-KAK-3907-A01/);
  assert.match(r.text, /2 invited/);
  assert.match(r.text, /Report not written/);
  assert.ok(r.text.includes(`/reports/new?workplanItem=${planId}:${itemId}&amp;names=invited`));
  r = await a.req(`/reports/new?workplanItem=${planId}:${itemId}&names=invited`);
  assert.match(r.text, /value="regp-1" id="attendeeIds-\d+" checked/);
  assert.match(r.text, /value="regp-2" id="attendeeIds-\d+" checked/);
  r = await a.post('/reports', {
    activityType: 'Community Meeting', heading: 'Regpage forum held', date: '2039-07-15', introduction: 'I', objectives: 'O', implementation: 'Im', office: 'Kakolo Office',
    compiledById: await userId('admin'), workplanItem: `${planId}:${itemId}`, attendeeIds: ['regp-1', 'regp-2'],
  }, '/reports/new');
  const repId = r.location.split('/')[2];
  r = await a.req('/registers?office=Kakolo+Office&q=regpage');
  assert.match(r.text, /Names to confirm and scans to upload/);
  assert.match(r.text, /2 attended · 0 scans/);
  assert.ok(r.text.includes(`/reports/${repId}/attendance">`));
  r = await a.req('/registers?office=Kakolo+Office&step=Approved&q=regpage');
  assert.match(r.text, /No registers match/);
});

test('look and feel: the typeface, the login screen and drawing activities for a plan without a project', async () => {
  const c = new Client();
  // The typeface is served by the system itself, without logging in
  let r = await c.req('/vendor/fonts/source-sans-3/source-sans-3-latin-wght-normal.woff2');
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /font\/woff2/);
  r = await c.req('/static/images/zambia.svg');
  assert.strictEqual(r.status, 200);
  // The login screen shows the map of Zambia beside the form
  r = await c.req('/login');
  assert.match(r.text, /class="auth-brand"/);
  assert.match(r.text, /Land is Life/);
  assert.match(r.text, /name="username"/);
  const a = ctx.admin;
  r = await a.req('/');
  assert.match(r.text, /class="avatar"/, 'the account menu shows initials');
  assert.match(r.text, /class="stat-icon"/, 'dashboard figures carry icons');
  // A plan for no particular project offers the projects whose logframe it can draw from (it used to fail)
  await db().create('workplans', {
    id: 'plan-noproj', title: 'Plan without a project', periodStart: '2039-01-01', periodEnd: '2039-12-31', office: 'Kitwe Main Office', currency: 'ZMW', status: 'Draft', items: [],
  });
  r = await a.req('/workplans/plan-noproj/from-logframe');
  assert.ok([200, 302].includes(r.status), `from-logframe answered ${r.status}`);
  if (r.status === 200) assert.match(r.text, /Add activities from the logframe/);
});

test('live screens (Vue): compiled ahead of time, served with versions, and fed by data the user may see', async () => {
  const a = ctx.admin;
  const json = (r) => JSON.parse(r.text);
  // Pages keep the version the server draws and mark the parts the live screens take over
  let r = await a.req('/cases');
  assert.match(r.text, /data-vue="cases" data-src="\/cases\/data"/);
  assert.match(r.text, /<table class="table/, 'the server still draws the list (it works without JavaScript)');
  const main = r.text.match(/<script type="module" src="(\/static\/vue\/main\.js\?v=([0-9a-f]{10}))"><\/script>/);
  assert.ok(main, 'logged-in pages load the live screens');
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'(;|$)/, 'scripts only from this site');
  assert.doesNotMatch(r.headers.get('content-security-policy'), /unsafe-eval/, 'no eval: templates are compiled on the server');
  r = await a.req('/tasks');
  assert.match(r.text, /data-vue="tasks" data-src="\/tasks\/data\?who=me&amp;show=open"/);
  r = await a.req('/reports');
  assert.match(r.text, /data-vue="reports" data-src="\/reports\/data"/);
  r = await a.req('/');
  for (const part of ['dash-stats', 'dash-tasks', 'dash-recent', 'dash-hearings']) assert.match(r.text, new RegExp(`data-vue="${part}" data-src="/dashboard/data"`));

  // Every module is served as plain JavaScript; imports point at versioned files of this site only
  const { build } = require('../src/vue-screens');
  const built = build();
  assert.strictEqual(main[2], built.hash);
  for (const [path, code] of built.modules) {
    assert.doesNotMatch(code, /\bfrom\s*["']vue["']|new Function|\beval\(/, `${path} is ready for the browser`);
    const imports = [
      ...code.matchAll(/^\s*(?:import|export)\s[^'"]*?\bfrom\s*["']([^"']+)["']/gm),
      ...code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
    ].map((m) => m[1]);
    for (const url of imports) {
      assert.ok(url === built.runtime || (url.startsWith('/static/vue/') && url.endsWith(`?v=${built.hash}`)), `${path} imports ${url}`);
    }
    if (path.endsWith('/main.js')) assert.ok(imports.includes(built.runtime) && imports.some((u) => u.includes('/screens/cases-list.js?v=')), 'main.js loads Vue and the screens');
    r = await a.req(`${path}?v=${built.hash}`);
    assert.strictEqual(r.status, 200, path);
    assert.match(r.headers.get('content-type'), /text\/javascript/);
  }
  r = await a.req(built.runtime);
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
  r = await a.req('/static/vue/screens/nothing.js');
  assert.strictEqual(r.status, 404);

  // Case data: light, limited to cases the person may see; the search reads the complaint on the server
  const officer1 = await userId('officer1');
  r = await a.post('/people/clients', { firstName: 'Live', lastName: 'Screen', ageCategory: 'Woman', consentRecord: 'yes' }, '/people/clients/new');
  const clientId = idFrom(r.location);
  r = await a.postMultipart('/cases', {
    heading: 'Live list confidential matter', openedOn: today(), caseTypes: ['Land and Property'], services: ['Legal Advice'],
    complaint: 'The kingfisher boundary stone was moved', status: 'Open Active Case', officerId: officer1, clientIds: [clientId], restricted: 'on',
  }, [], '/cases/new');
  const secretId = idFrom(r.location);
  r = await a.req('/cases/data');
  assert.strictEqual(r.status, 200);
  let data = json(r);
  const row = data.cases.find((c) => c.id === secretId);
  assert.ok(row, 'administrators see every case');
  assert.deepStrictEqual(row.clients, [[clientId, 'Live Screen']]);
  assert.strictEqual(row.restricted, true);
  assert.ok(!('complaint' in row) && !r.text.includes('kingfisher'), 'long case text stays on the server');
  assert.ok(data.lists.statuses.length && data.officers.length && data.pageSize > 0);
  r = await a.req('/cases/data?q=KINGFISHER');
  assert.deepStrictEqual(json(r).ids, [secretId], 'the search matches the complaint, whatever the capitals');
  const o2 = new Client();
  await o2.login('officer2', 'new-pass-for-chanda');
  r = await o2.req('/cases/data');
  assert.ok(!json(r).cases.some((c) => c.id === secretId), 'staff outside the case do not get it');
  assert.ok(!r.text.includes('Live list confidential matter'));
  r = await o2.req('/cases/data?q=kingfisher');
  assert.deepStrictEqual(json(r).ids, [], 'nor find it by searching');
  const viewer = new Client();
  await viewer.login('viewer1', 'viewer-password-1');
  r = await viewer.req('/cases/data');
  assert.strictEqual(r.status, 200, 'read-only users see the live list too');
  r = await new Client().req('/cases/data');
  assert.strictEqual(r.status, 302, 'no data without logging in');
  assert.match(r.location, /^\/login/);

  // Tasks: ticked off without reloading, with the overdue count for the menu
  const adminId = await userId('admin');
  await a.post('/tasks', { title: 'Live tick test', type: 'Task', dueDate: today(-2), assigneeId: adminId }, '/tasks/new');
  const task = (await db().find('tasks', { where: { title: 'Live tick test' } }))[0];
  r = await a.req('/tasks/data?who=me&show=open');
  data = json(r);
  const t = data.tasks.find((x) => x.id === task.id);
  assert.ok(t, 'the task is listed');
  assert.strictEqual(t.done, false);
  assert.ok(t.dueLabel && data.today === today() && data.types.length);
  r = await a.req('/dashboard/data');
  data = json(r);
  const overdue = data.stats.overdue;
  assert.ok(overdue >= 1);
  assert.ok(data.myTasks.some((x) => x.id === task.id && x.overdue), 'the dashboard lists it as overdue');
  assert.ok(['mine', 'open', 'openReferrals'].every((k) => Number.isInteger(data.stats[k])));
  const token = (await a.req('/tasks')).text.match(/name="csrf-token" content="([^"]+)"/)[1];
  const tick = (client, done, csrf = token) => client.req(`/tasks/${task.id}/done`, {
    method: 'POST',
    body: new URLSearchParams({ done }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'x-csrf-token': csrf },
  });
  r = await tick(a, 'true');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(json(r), { ok: true, id: task.id, done: true, overdue: overdue - 1 });
  assert.strictEqual((await db().get('tasks', task.id)).done, true);
  r = await tick(a, 'false');
  assert.deepStrictEqual(json(r), { ok: true, id: task.id, done: false, overdue });
  const viewerToken = (await viewer.req('/tasks')).text.match(/name="csrf-token" content="([^"]+)"/)[1];
  r = await tick(viewer, 'true', viewerToken);
  assert.strictEqual(r.status, 403, 'read-only users cannot tick tasks');
  assert.strictEqual((await db().get('tasks', task.id)).done, false);

  // Reports: attendance status and payments, counted as on each payment acquittal page
  r = await a.req('/reports/data');
  data = json(r);
  const ndeke = data.reports.find((x) => x.heading === 'Paralegal training Ndeke');
  assert.deepStrictEqual(
    { total: ndeke.pay.total, people: ndeke.pay.people, currency: ndeke.pay.currency, fromPlan: ndeke.pay.fromPlan },
    { total: 1510, people: 3, currency: 'ZMW', fromPlan: false },
  );
  const forum = data.reports.find((x) => x.heading === 'Wusakile land forum held');
  assert.strictEqual(forum.pay.total, 120, 'the report keeps who was actually paid');
  assert.ok(data.reports.some((x) => x.pay === null), 'reports without payments say so');
  assert.ok(data.lists.attendance.some(([v, l]) => v === 'Submitted' && l === 'Waiting for approval'));
  r = await a.post('/reports', {
    activityType: 'Community Meeting', heading: 'Live search report', date: '2039-05-01', introduction: 'The hornbill gathering', objectives: 'O', implementation: 'Im',
    office: 'Kitwe Main Office', compiledById: adminId,
  }, '/reports/new');
  const liveReport = r.location.split('/')[2];
  r = await a.req('/reports/data?q=hornbill');
  assert.deepStrictEqual(json(r).ids, [liveReport], 'the search reads the text of the reports on the server');
  // Reports from before attendance approval count as approved, in the list, the export and the live screen alike
  await db().create('reports', {
    id: 'legacy-report', heading: 'Legacy outreach before approvals', activityType: 'Community Meeting', date: '2030-01-01', office: 'Kitwe Main Office', attendeeIds: [],
    createdAt: '2030-01-01T00:00:00Z', updatedAt: '2030-01-01T00:00:00Z',
  });
  r = await a.req('/reports?attendance=Approved&print=1');
  assert.ok(r.text.includes('Legacy outreach before approvals'));
  r = await a.req('/reports/data');
  assert.strictEqual(json(r).reports.find((x) => x.id === 'legacy-report').attendance, 'Approved');
  // Export CSV follows the payments filter and carries the payments
  r = await a.req('/reports/export.csv?pay=yes');
  assert.match(r.text, /Payments total/);
  assert.match(r.text, /Paralegal training Ndeke[^\r\n]*,ZMW,1510,3,0,1510,No/);
  assert.ok(!r.text.includes('Legacy outreach'));
  r = await a.req('/reports/export.csv?pay=none');
  assert.ok(r.text.includes('Legacy outreach') && !r.text.includes('Paralegal training Ndeke'));
});

test('payments prepared on a planned activity count once across its sessions in the totals', async () => {
  const { summaries } = require('../src/services/acquittal');
  await db().create('workplans', {
    id: 'plan-sessions', title: 'Two-session forum', periodStart: '2040-01-01', periodEnd: '2040-12-31', office: 'Kitwe Main Office', currency: 'ZMW', status: 'Approved',
    items: [{
      id: 'forum', title: 'Forum in two sessions', shortlist: ['s-1', 's-2', 's-3'],
      acquittal: {
        currency: 'ZMW', costs: [{ key: 'transport', label: 'Transport', rate: 100, days: 1 }],
        rows: [{ personId: 's-1', items: { transport: true } }, { personId: 's-2', items: { transport: true } }, { personId: 's-3', items: { transport: true } }],
        activityCosts: { responsibleId: 'x', items: [{ key: 'venue', amount: 500, note: '' }] },
      },
    }],
  });
  const first = {
    id: 'session-1', date: '2040-02-01', workplanId: 'plan-sessions', workplanItemId: 'forum', attendeeIds: ['s-1'],
  };
  const second = {
    id: 'session-2', date: '2040-03-01', workplanId: 'plan-sessions', workplanItemId: 'forum', attendeeIds: ['s-2'],
  };
  const sums = await summaries(db(), [second, first]);
  // Each session shows what its payment acquittal page shows: its own attendee, the invited person who came to
  // neither session, and the venue.
  assert.deepStrictEqual([sums['session-1'].total, sums['session-2'].total], [700, 700]);
  assert.ok(sums['session-1'].fromPlan && sums['session-2'].fromPlan);
  // Added up, the venue and the person who came to neither are counted once, on the first session.
  assert.deepStrictEqual([sums['session-1'].unique, sums['session-2'].unique], [700, 100]);
});

test('security floor: the file upload and form readers are versions without known weaknesses', async () => {
  const path = require('path');
  const newer = (have, need) => {
    const [a, b] = [have, need].map((v) => v.split('.').map(Number));
    const i = a.findIndex((n, k) => n !== b[k]);
    return i === -1 || a[i] > b[i];
  };
  // npm audit flagged earlier versions of these (denial of service); 2.33.1 updated them
  for (const [name, fixed] of [['multer', '2.5.0'], ['body-parser', '2.4.0']]) {
    const { version } = require(path.join(__dirname, '..', 'node_modules', name, 'package.json'));
    assert.ok(newer(version, fixed), `${name} ${version} is ${fixed} or later`);
  }
  // A compressed form is read; one with bytes added after the compressed data is refused at once
  const zlib = require('zlib');
  const a = ctx.admin;
  const task = (await db().find('tasks', { where: { title: 'Live tick test' } }))[0];
  const token = (await a.req('/tasks')).text.match(/name="csrf-token" content="([^"]+)"/)[1];
  const send = (body) => a.req(`/tasks/${task.id}/done`, {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/x-www-form-urlencoded', 'content-encoding': 'gzip', accept: 'application/json', 'x-csrf-token': token,
    },
  });
  const packed = zlib.gzipSync('done=false');
  let r = await send(packed);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(JSON.parse(r.text).done, false);
  r = await send(Buffer.concat([packed, Buffer.from('bytes after the compressed data')]));
  assert.strictEqual(r.status, 400);
  assert.strictEqual((await db().get('tasks', task.id)).done, false, 'nothing changed');
});

test('offline drafts: the drafts page holds no records, and drafts sent later are saved once', async () => {
  const a = ctx.admin;
  let r = await a.req('/drafts');
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('cache-control'), /no-store/);
  assert.match(r.text, /Use offline drafts on this computer/);
  assert.match(r.text, /\/static\/js\/drafts\.js/);
  r = await a.req('/drafts/token');
  const { csrf, userId: me } = JSON.parse(r.text);
  assert.ok(csrf && me);
  const send = (body, token = csrf) => a.req('/drafts/sync', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': token }, body: JSON.stringify(body) });

  // An activity report written offline, with the names of those who attended
  const report = {
    kind: 'report', offlineId: 'draft-0001-abcdef',
    data: {
      heading: 'Offline drafted meeting', date: '2039-06-01', activityType: 'Community Meeting', office: 'Kitwe Main Office', location: 'Ndeke',
      introduction: 'First paragraph.\n\nSecond <paragraph>.', objectives: 'O', implementation: 'Im',
      attendees: 'Offline Mumba, 900401/65/1, F, 0970000401, Ndeke\nOffline Chanda, , M, , Ndeke\nNoname', adults: true, otherParticipants: '3',
    },
  };
  r = await send(report, 'wrong-token');
  assert.strictEqual(r.status, 403, 'the form token is checked');
  r = await send(report);
  assert.strictEqual(r.status, 200, r.text);
  let out = JSON.parse(r.text);
  assert.ok(out.ok);
  assert.match(out.message, /Report "Offline drafted meeting" saved\. Register imported: 2 attendees added/);
  const saved = await db().get('reports', out.url.split('/')[2]);
  assert.strictEqual(saved.introduction, '<p>First paragraph.</p><p>Second &lt;paragraph&gt;.</p>');
  assert.strictEqual(saved.attendeeIds.length, 2);
  assert.strictEqual(saved.compiledById, me);
  r = await send(report);
  out = JSON.parse(r.text);
  assert.match(out.message, /Already sent/, 'sending again does not make a second report');
  assert.strictEqual((await db().find('reports', { where: { offlineId: 'draft-0001-abcdef' } })).length, 1);

  // A draft the server cannot accept comes back with the reason, to correct offline
  r = await send({ kind: 'report', offlineId: 'draft-0002-abcdef', data: { heading: 'No date', activityType: 'Community Meeting', office: 'Kitwe Main Office' } });
  assert.strictEqual(r.status, 422);
  assert.ok(JSON.parse(r.text).error);

  // A case note, matched by case number
  const c = await db().create('cases', {
    id: 'case-offline', caseNumber: 'KDLA/2039/0777', heading: 'Offline note case', status: 'Open', restricted: false, openedOn: '2026-01-01', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  });
  const note = { kind: 'note', offlineId: 'draft-0003-abcdef', data: { caseNumber: c.caseNumber.toLowerCase(), type: 'Field visit', date: '2026-01-05', minutes: '30', text: 'Visited the plot offline.' } };
  r = await send(note);
  assert.strictEqual(r.status, 200, r.text);
  assert.match(JSON.parse(r.text).message, new RegExp(`Note added to the diary of ${c.caseNumber.replace(/\//g, '\\/')}`));
  await send(note);
  assert.strictEqual((await db().find('caseNotes', { where: { caseId: c.id, offlineId: 'draft-0003-abcdef' } })).length, 1);
  r = await send({ kind: 'note', offlineId: 'draft-0004-abcdef', data: { caseNumber: 'KDLA/1999/9999', type: 'Field visit', date: '2026-01-05', text: 'x' } });
  assert.strictEqual(r.status, 422);
  assert.match(JSON.parse(r.text).error, /No case has the number KDLA\/1999\/9999/);

  // Signed out: the token is refused, so the drafts wait on the computer
  r = await new Client().req('/drafts/token');
  assert.notStrictEqual(r.status, 200);

  // The service worker keeps the drafts page only when asked, and never other pages
  const sw = await (await fetch(`${base}/sw.js`)).text();
  assert.match(sw, /drafts-on/);
  assert.match(sw, /k !== SHELL/);
});

test('the case title is made from the client and the other party', async () => {
  const a = ctx.admin;
  const { caseTitle } = require('../src/services/cases');
  const p = (firstName, lastName) => ({ firstName, lastName });
  assert.strictEqual(caseTitle([p('Mary', 'Sampa')], [p('John', 'Mansa')]), 'Mary Sampa vs John Mansa');
  assert.strictEqual(caseTitle([p('Mary', 'Sampa'), p('Ruth', 'Banda')], [p('John', 'Mansa')]), 'Mary Sampa and Ruth Banda vs John Mansa');
  assert.strictEqual(caseTitle([p('Mary', 'Sampa'), p('Ruth', 'Banda'), p('Ann', 'Phiri')], []), 'Mary Sampa and 2 others');

  let r = await a.req('/cases/new');
  assert.ok(r.text.indexOf('name="clientIds"') < r.text.indexOf('id="heading"'), 'the parties come first');
  assert.match(r.text, /Case title/);
  const [mary] = await db().find('people', { where: { firstName: 'Mary', lastName: 'Sampa' } });
  const [john] = await db().find('people', { where: { firstName: 'John', lastName: 'Mansa' } });
  r = await a.postMultipart('/cases', {
    heading: '', openedOn: '2026-03-03', caseTypes: ['Land and Property'], services: ['Legal Advice'], status: 'Open Active Case',
    officerId: await userId('officer1'), clientIds: [mary.id], defendantIds: [john.id], office: 'Fisenge Office',
  }, [], '/cases/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 300));
  assert.strictEqual((await db().get('cases', idFrom(r.location))).heading, 'Mary Sampa vs John Mansa');
  // A title typed by hand is kept
  r = await a.postMultipart('/cases', {
    heading: 'Sampa family land dispute', openedOn: '2026-03-03', caseTypes: ['Land and Property'], services: ['Legal Advice'], status: 'Open Active Case',
    officerId: await userId('officer1'), clientIds: [mary.id], defendantIds: [john.id], office: 'Fisenge Office',
  }, [], '/cases/new');
  assert.strictEqual((await db().get('cases', idFrom(r.location))).heading, 'Sampa family land dispute');
});

test('push notifications tell staff about new cases, without names', async () => {
  const webpush = require('web-push');
  const real = webpush.sendNotification;
  const sent = [];
  webpush.sendNotification = async (sub, payload) => {
    if (sub.endpoint.includes('gone')) { const e = new Error('Gone'); e.statusCode = 410; throw e; }
    sent.push({ endpoint: sub.endpoint, message: JSON.parse(payload) });
    return { statusCode: 201 };
  };
  try {
    const a = ctx.admin;
    await createUser(db(), { username: 'pushfis', password: 'pushfis-password-1', fullName: 'Push Fisenge', office: 'Fisenge Office' });
    await createUser(db(), { username: 'pushkak', password: 'pushkak-password-1', fullName: 'Push Kakolo', office: 'Kakolo Office' });
    const fis = new Client(); await fis.login('pushfis', 'pushfis-password-1');
    const kak = new Client(); await kak.login('pushkak', 'pushkak-password-1');
    let r = await fis.req('/account/notifications');
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /data-key="[A-Za-z0-9_-]{40,}"/);
    const csrf = /data-csrf="([^"]+)"/.exec(r.text)[1];
    const sub = (c, token, endpoint) => c.req('/account/push/subscribe', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': token },
      body: JSON.stringify({ subscription: { endpoint, keys: { p256dh: 'BPk', auth: 'au' } }, device: 'Windows computer, Edge' }),
    });
    r = await sub(fis, csrf, 'https://push.example/fis-1');
    assert.strictEqual(r.status, 200, r.text);
    r = await sub(fis, csrf, 'https://push.example/gone-1');
    r = await sub(fis, csrf, 'http://not-https');
    assert.strictEqual(r.status, 400);
    const kcsrf = /data-csrf="([^"]+)"/.exec((await kak.req('/account/notifications')).text)[1];
    await sub(kak, kcsrf, 'https://push.example/kak-1');
    r = await fis.req('/account/notifications');
    assert.match(r.text, /Devices receiving notifications \(2\)/);
    assert.match(r.text, /Windows computer, Edge/);

    const [mary] = await db().find('people', { where: { firstName: 'Mary', lastName: 'Sampa' } });
    const openCase = async (fields) => {
      const res = await a.postMultipart('/cases', {
        heading: '', openedOn: '2026-03-04', caseTypes: ['Land and Property'], services: ['Legal Advice'], status: 'Open Active Case',
        officerId: await userId('officer1'), clientIds: [mary.id], defendantIds: [], ...fields,
      }, [], '/cases/new');
      assert.strictEqual(res.status, 302, res.text.slice(0, 300));
      await new Promise((ok) => { setTimeout(ok, 50); });
      return db().get('cases', idFrom(res.location));
    };
    // Fisenge staff hear about Fisenge cases; Kakolo staff do not
    let c = await openCase({ office: 'Fisenge Office' });
    const toFis = sent.filter((s) => s.endpoint === 'https://push.example/fis-1');
    assert.strictEqual(toFis.length, 1);
    assert.strictEqual(toFis[0].message.title, `New case ${c.caseNumber}`);
    assert.strictEqual(toFis[0].message.body, 'Fisenge Office · Land and Property');
    assert.strictEqual(toFis[0].message.url, `/cases/${c.id}`);
    assert.ok(!JSON.stringify(sent).includes('Sampa'), 'no names in alerts');
    assert.ok(!sent.some((s) => s.endpoint.includes('kak')), 'other offices are not told');
    const fisUser = (await db().find('users', { where: { username: 'pushfis' } }))[0];
    assert.deepStrictEqual(fisUser.push.map((d) => d.endpoint), ['https://push.example/fis-1'], 'a device the push service no longer knows is dropped');
    // "All new cases" and "None"
    sent.length = 0;
    await kak.post('/account/notifications', { newCases: 'all' }, '/account/notifications');
    await fis.post('/account/notifications', { newCases: 'off' }, '/account/notifications');
    c = await openCase({ office: 'Fisenge Office' });
    assert.deepStrictEqual(sent.map((s) => s.endpoint), ['https://push.example/kak-1']);
    // Confidential cases reach only people who may open them
    sent.length = 0;
    c = await openCase({ office: 'Kakolo Office', restricted: 'on' });
    assert.strictEqual(sent.length, 0, 'not told about a confidential case they cannot open');
    // Devices are not exposed through the API's user details
    assert.ok(!('push' in require('../src/services/directory').publicUser(fisUser, { full: true })));
    // Removing a device
    await fis.post('/account/push/unsubscribe', { endpoint: 'https://push.example/fis-1' }, '/account/notifications');
    assert.strictEqual((await db().find('users', { where: { username: 'pushfis' } }))[0].push.length, 0);
  } finally {
    webpush.sendNotification = real;
  }
});

test('reports can be saved as drafts, which count nowhere until finished', async () => {
  const a = ctx.admin;
  let r = await a.req('/reports/new');
  assert.match(r.text, /name="saveAs" value="draft" formnovalidate/);
  assert.match(r.text, /data-tick-all="attendeeIds"/);
  // Only the heading is needed for a draft
  r = await a.post('/reports', { saveAs: 'draft', heading: 'Half written forum report', office: 'Kitwe Main Office', workplanItem: 'plan-ind:item-ind' }, '/reports/new');
  assert.strictEqual(r.status, 302, r.text.slice(0, 400));
  const id = r.location.split('/')[2];
  let rep = await db().get('reports', id);
  assert.strictEqual(rep.draft, true);
  r = await a.req(`/reports/${id}`);
  assert.match(r.text, /This report is a <strong>draft<\/strong>/);
  r = await a.req('/reports?attendance=report-draft');
  assert.match(r.text, /Half written forum report<\/a> <span class="tag tag-warn">Draft<\/span>/);
  // A draft is not evidence: the planned activity cannot be completed on it, and attendance cannot be submitted
  const wp = require('../src/services/workplans');
  const plan = await db().get('workplans', 'plan-ind');
  const prog = await wp.progress(db(), plan);
  assert.ok(prog.items[0].reports.some((x) => x.id === id), 'drafts are listed on the plan');
  assert.ok(!prog.items[0].reports.filter((x) => !x.draft).some((x) => x.id === id));
  await a.post(`/reports/${id}/attendance/submit`, {}, `/reports/${id}/attendance`);
  assert.notStrictEqual((await db().get('reports', id)).attendanceStatus, 'Submitted');
  // Saving it as a finished report needs the full report
  r = await a.post(`/reports/${id}`, { heading: 'Half written forum report', office: 'Kitwe Main Office', workplanItem: 'plan-ind:item-ind', _etag: rep._etag }, `/reports/${id}/edit`);
  assert.strictEqual(r.status, 400);
  assert.match(r.text, /Enter an introduction/);
  rep = await db().get('reports', id);
  r = await a.post(`/reports/${id}`, {
    heading: 'Forum report', office: 'Kitwe Main Office', workplanItem: 'plan-ind:item-ind', activityType: 'Community Meeting', date: '2039-08-01',
    introduction: 'I', objectives: 'O', implementation: 'Im', compiledById: await userId('admin'), _etag: rep._etag,
  }, `/reports/${id}/edit`);
  assert.strictEqual(r.status, 302, r.text.slice(0, 400));
  assert.strictEqual((await db().get('reports', id)).draft, false);
  r = await a.req(`/reports/${id}/edit`);
  assert.ok(!r.text.includes('name="saveAs" value="draft"'), 'a finished report is not turned back into a draft');
});

test('activity alerts: chosen kinds of activity, without client names, once a minute per record', async () => {
  const webpush = require('web-push');
  const real = webpush.sendNotification;
  const sent = [];
  webpush.sendNotification = async (sub, payload) => { sent.push({ endpoint: sub.endpoint, message: JSON.parse(payload) }); return { statusCode: 201 }; };
  const settle = () => new Promise((ok) => { setTimeout(ok, 120); });
  const to = (who) => sent.filter((s) => s.endpoint === `https://push.example/${who}`).map((s) => s.message);
  try {
    await createUser(db(), { username: 'actadmin', password: 'actadmin-password-1', fullName: 'Act Admin', role: 'admin' });
    await createUser(db(), { username: 'actoff', password: 'actoff-password-1', fullName: 'Act Officer', office: 'Kakolo Office' });
    const ad = new Client(); await ad.login('actadmin', 'actadmin-password-1');
    const of = new Client(); await of.login('actoff', 'actoff-password-1');
    for (const [c, who] of [[ad, 'actadmin'], [of, 'actoff']]) {
      const page = await c.req('/account/notifications');
      const csrf = /data-csrf="([^"]+)"/.exec(page.text)[1];
      await c.req('/account/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ subscription: { endpoint: `https://push.example/${who}`, keys: { p256dh: 'BPk', auth: 'au' } } }) });
    }
    let r = await of.req('/account/notifications');
    assert.match(r.text, /Activity reports, attendance and payments/);
    assert.ok(!r.text.includes('Staff accounts (administrators)'), 'officers cannot choose staff account alerts');
    assert.match(r.text, /id="officeOnly" value="1" checked/, 'officers start with their own office only');
    r = await ad.req('/account/notifications');
    assert.match(r.text, /id="cat-reports" value="reports" checked/, 'administrators start with everything');
    await of.post('/account/notifications', { newCases: 'office', activity: '1', categories: ['reports', 'cases', 'people'], officeOnly: '1' }, '/account/notifications');

    // A report of Kitwe Main Office changes: the administrator hears, the Kakolo officer (own office only) does not
    const [rep] = await db().find('reports', { where: { office: 'Kitwe Main Office', draft: false }, limit: 1 });
    const full = await db().get('reports', rep.id);
    const { audit } = require('../src/audit');
    const req = { db: db(), user: await db().get('users', await userId('admin')), ip: '127.0.0.1', originalUrl: '/reports' };
    sent.length = 0;
    audit(req, 'update', 'reports', full.id, 'Edited report');
    audit(req, 'update', 'reports', full.id, 'Edited report again');
    await settle();
    assert.strictEqual(to('actadmin').length, 1, 'one alert for a burst of changes to one record');
    assert.strictEqual(to('actadmin')[0].title, `Activity report ${full.heading} updated`);
    assert.match(to('actadmin')[0].body, /^By \S+ · Kitwe Main Office$/);
    assert.strictEqual(to('actadmin')[0].url, `/reports/${full.id}`);
    assert.strictEqual(to('actoff').length, 0, 'other offices are skipped when "my office only" is ticked');
    // A beneficiary is registered: no name in the alert
    sent.length = 0;
    const person = await db().create('people', { id: 'act-person', kind: 'client', firstName: 'Secretive', lastName: 'Client', office: 'Kakolo Office', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' });
    audit(req, 'create', 'people', person.id, 'Registered client Secretive Client');
    await settle();
    assert.strictEqual(to('actoff').length, 1);
    assert.strictEqual(to('actoff')[0].title, 'Beneficiary record added');
    assert.ok(!JSON.stringify(sent).includes('Secretive'), 'no client names in alerts');
    // A confidential case reaches only those who may open it; categories they did not choose are skipped
    sent.length = 0;
    const secret = await db().create('cases', { id: 'act-case', caseNumber: 'KDLA/2039/0999', heading: 'x', status: 'Open Active Case', restricted: true, office: 'Kakolo Office', officerId: await userId('officer1'), openedOn: '2026-01-01' });
    audit(req, 'update', 'cases', secret.id, 'Changed case KDLA/2039/0999');
    audit(req, 'create', 'tasks', 'no-such-task', 'Hearing: Secretive Client on 2026-01-01');
    await settle();
    assert.deepStrictEqual(to('actadmin').map((m) => m.title).sort(), ['Case KDLA/2039/0999 updated', 'Task added'].sort());
    assert.strictEqual(to('actoff').length, 0, 'not told about a confidential case, nor tasks they did not choose');
    // Nobody is told about their own actions
    sent.length = 0;
    const self = { ...req, user: await db().get('users', (await db().find('users', { where: { username: 'actadmin' } }))[0].id) };
    audit(self, 'update', 'workplans', 'plan-ind', 'Changed the plan');
    await settle();
    assert.strictEqual(to('actadmin').length, 0);
  } finally {
    webpush.sendNotification = real;
    for (const u of await db().find('users', {})) if ((u.push || []).length) await db().replace('users', { ...u, push: [] });
  }
});

test('activity reports have a Submit button that sends them for approval', async () => {
  const a = ctx.admin;
  let r = await a.req('/reports/new');
  assert.match(r.text, /name="saveAs" value="submit"[^>]*>.*Submit report/s);
  // Submitting from the form saves the report; without signed register scans it is not yet submitted
  r = await a.post('/reports', {
    saveAs: 'submit', heading: 'Submit button meeting', office: 'Kitwe Main Office', activityType: 'Community Meeting', date: '2039-09-01',
    introduction: 'I', objectives: 'O', implementation: 'Im', compiledById: await userId('admin'), otherParticipants: '12',
  }, '/reports/new');
  assert.strictEqual(r.status, 302);
  const id = r.location.split('/')[2];
  assert.strictEqual(r.location, `/reports/${id}/attendance`, 'taken to the attendance page to add what is missing');
  let rep = await db().get('reports', id);
  assert.strictEqual(rep.attendanceStatus, 'Draft');
  r = await a.req(`/reports/${id}/attendance`);
  assert.match(r.text, /Report saved\. +Not submitted yet: Upload at least one scan/);
  // The report page offers Submit; with a scan uploaded it goes to the administrator
  r = await a.req(`/reports/${id}`);
  assert.match(r.text, new RegExp(`action="/reports/${id}/submit"`));
  await db().replace('reports', { ...rep, attachments: [{ id: 'scan1', name: 'register.jpg', register: true, size: 10, type: 'image/jpeg' }] });
  r = await a.post(`/reports/${id}/submit`, {}, `/reports/${id}`);
  assert.strictEqual(r.location, `/reports/${id}`);
  rep = await db().get('reports', id);
  assert.strictEqual(rep.attendanceStatus, 'Submitted');
  r = await a.req(`/reports/${id}`);
  assert.match(r.text, /Report submitted for approval/);
  assert.match(r.text, /Submitted, waiting for approval/);
  assert.ok(!r.text.includes(`action="/reports/${id}/submit"`), 'no second submit');
  // A draft offers "Finish and submit"
  r = await a.post('/reports', { saveAs: 'draft', heading: 'Draft to submit later', office: 'Kitwe Main Office' }, '/reports/new');
  r = await a.req(r.location);
  assert.match(r.text, /Finish and submit/);
});

test('every activity report has two photo slots, filled by uploaded photos', async () => {
  const a = ctx.admin;
  let r = await a.post('/reports', { saveAs: 'draft', heading: 'Photo slots report', office: 'Kitwe Main Office' }, '/reports/new');
  const id = r.location.split('/')[2];
  r = await a.req(`/reports/${id}`);
  assert.match(r.text, /Photos of the activity/);
  assert.strictEqual((r.text.match(/class="photo-placeholder"/g) || []).length, 2, 'two empty placeholders');
  assert.match(r.text, /Add photo 1/);
  // A tiny PNG fills the first slot, with its caption
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  r = await a.postMultipart(`/reports/${id}/photos`, { caption: 'Participants during the session' }, [{ name: 'session.png', type: 'image/png', content: png }], `/reports/${id}`);
  assert.strictEqual(r.status, 302);
  const rep = await db().get('reports', id);
  assert.strictEqual(rep.attachments[0].caption, 'Participants during the session');
  r = await a.req(`/reports/${id}`);
  assert.match(r.text, /<span class="photo-no">Photo 1\.<\/span> <span class="">Participants during the session<\/span>/);
  assert.strictEqual((r.text.match(/class="photo-placeholder"/g) || []).length, 1, 'one placeholder left');
  // Captions can be added or changed afterwards
  const photoId = (await db().get('reports', id)).attachments[0].id;
  assert.match(r.text, new RegExp(`action="/reports/${id}/photos/${photoId}/caption"`));
  r = await a.post(`/reports/${id}/photos/${photoId}/caption`, { caption: 'Paralegals explaining customary land procedures' }, `/reports/${id}`);
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db().get('reports', id)).attachments[0].caption, 'Paralegals explaining customary land procedures');
  r = await a.req(`/reports/${id}`);
  assert.match(r.text, /Photo 1\.<\/span> <span class="">Paralegals explaining customary land procedures<\/span>/);
  r = await a.post(`/reports/${id}/photos/no-such-photo/caption`, { caption: 'x' }, `/reports/${id}`);
  assert.strictEqual(r.location, `/reports/${id}#photos`);
  // Anything that is not a picture is refused; signed register scans do not take a photo slot
  await a.postMultipart(`/reports/${id}/photos`, {}, [{ name: 'notes.pdf', type: 'application/pdf', content: Buffer.from('%PDF-1.4') }], `/reports/${id}`);
  await db().replace('reports', { ...(await db().get('reports', id)), attachments: [...(await db().get('reports', id)).attachments, { id: 'reg1', name: 'register.jpg', type: 'image/jpeg', register: true, size: 1 }] });
  r = await a.req(`/reports/${id}`);
  assert.strictEqual((await db().get('reports', id)).attachments.length, 2);
  assert.strictEqual((r.text.match(/class="photo-placeholder"/g) || []).length, 1);
  // Read-only users see the slots but cannot add photos
  const v = new Client(); await v.login('viewer1', 'viewer-password-1');
  r = await v.req(`/reports/${id}`);
  assert.ok(!r.text.includes('Add photo 2'));
});

test('every page but the dashboard has a Back button', async () => {
  const a = ctx.admin;
  let r = await a.req('/');
  assert.ok(!r.text.includes('data-back'));
  for (const page of ['/cases', '/reports', '/workplans', '/account/notifications']) {
    r = await a.req(page);
    assert.match(r.text, /<button class="back-btn" type="button" data-back/, page);
    assert.match(r.text, /data-forward title="Forward" aria-label="Go forward one step" hidden/, page);
  }
});

test('every page credits the developer and the funder', async () => {
  let r = await fetch(`${base}/login`);
  const text = await r.text();
  assert.match(text, /This tool was developed for KDLA by <strong>Ichitec<\/strong> \(Ichipalakasa Technologies\) with financial assistance from the <strong>Southern Africa Trust<\/strong> \(SAT\)\./);
  assert.match(text, /src="\/static\/images\/sat-logo\.png\?v=/);
  r = await ctx.admin.req('/');
  assert.match(r.text, /developed for KDLA by <strong>Ichitec<\/strong>/);
  r = await fetch(`${base}/static/images/sat-logo.png`);
  assert.strictEqual(r.status, 200);
});
