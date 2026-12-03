'use strict';
// Push notifications ("Web Push"): a short alert on a phone or computer when a new case is opened, even when
// the app is closed. Each person switches them on per device and chooses which new cases they hear about.
// Alerts carry only the case number, office and type, never names, because they show on lock screens.
// The signing keys (VAPID) are made once and kept in the database; VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY
// override them.
const webpush = require('web-push');
const { canSeeCase } = require('../access');
const { now, str } = require('../helpers');

const PREFS = [['office', 'New cases of my office'], ['all', 'All new cases'], ['assigned', 'Only cases assigned to me'], ['off', 'None']];
const MAX_DEVICES = 10;
let keys = null;

async function vapid(db) {
  if (keys) return keys;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else {
    let doc = await db.get('meta', 'vapid');
    if (!doc) {
      const k = webpush.generateVAPIDKeys();
      doc = { id: 'vapid', publicKey: k.publicKey, privateKey: k.privateKey, createdAt: now() };
      await db.upsert('meta', doc);
    }
    keys = { publicKey: doc.publicKey, privateKey: doc.privateKey };
  }
  return keys;
}

/** For tests: forget the cached keys. */
function reset() { keys = null; }

/** Who should hear about a new case by default: everyone for administrators and programme staff, else their office. */
function prefOf(user) {
  const p = user.notify && user.notify.newCases;
  if (PREFS.some(([v]) => v === p)) return p;
  return user.role === 'admin' || user.allOffices ? 'all' : 'office';
}

function readSubscription(body) {
  const s = body && body.subscription ? body.subscription : body;
  const endpoint = str(s && s.endpoint, 1000);
  const p256dh = str(s && s.keys && s.keys.p256dh, 200);
  const auth = str(s && s.keys && s.keys.auth, 100);
  if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) return null;
  return { endpoint, keys: { p256dh, auth } };
}

async function subscribe(req, body) {
  const sub = readSubscription(body);
  if (!sub) return false;
  const u = await req.db.get('users', req.user.id);
  const others = (u.push || []).filter((x) => x.endpoint !== sub.endpoint);
  const device = str(body.device, 80) || 'This device';
  const push = [...others, { ...sub, device, createdAt: now() }].slice(-MAX_DEVICES);
  await req.db.replace('users', { ...u, push, updatedAt: now() });
  return true;
}

async function unsubscribe(req, endpoint) {
  const u = await req.db.get('users', req.user.id);
  const push = (u.push || []).filter((x) => x.endpoint !== endpoint);
  if (push.length !== (u.push || []).length) await req.db.replace('users', { ...u, push, updatedAt: now() });
}

async function setPref(req, value) {
  if (!PREFS.some(([v]) => v === value)) return;
  const u = await req.db.get('users', req.user.id);
  await req.db.replace('users', { ...u, notify: { ...(u.notify || {}), newCases: value }, updatedAt: now() });
}

/** Sends one message to every device of a user; devices the push service no longer knows are dropped. */
async function sendTo(db, user, message) {
  const devices = user.push || [];
  if (!devices.length) return 0;
  const k = await vapid(db);
  const gone = [];
  let sent = 0;
  await Promise.all(devices.map(async (d) => {
    try {
      await webpush.sendNotification({ endpoint: d.endpoint, keys: d.keys }, JSON.stringify(message), {
        TTL: 24 * 3600, urgency: 'normal', vapidDetails: { subject: process.env.VAPID_SUBJECT || 'mailto:admin@kdla.org.zm', publicKey: k.publicKey, privateKey: k.privateKey },
      });
      sent += 1;
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) gone.push(d.endpoint);
      else console.warn('Push failed:', e && e.statusCode, e && e.message);
    }
  }));
  if (gone.length) {
    const fresh = await db.get('users', user.id);
    if (fresh) await db.replace('users', { ...fresh, push: (fresh.push || []).filter((x) => !gone.includes(x.endpoint)) });
  }
  return sent;
}

/**
 * Tells staff about a newly opened case: the assigned officer always (unless they chose "None"), others
 * according to their choice, and only people who may open the case. The person who opened it is skipped.
 */
async function notifyNewCase(db, c, openedBy) {
  const users = (await db.find('users', { where: { active: true } })).filter((u) => (u.push || []).length && u.id !== openedBy.id && u.role !== 'viewer');
  const office = c.office || '';
  const types = (c.caseTypes || []).join(', ');
  let n = 0;
  for (const u of users) {
    const pref = prefOf(u);
    if (pref === 'off' || !canSeeCase(u, c)) continue;
    const mine = c.officerId === u.id;
    const wanted = mine || pref === 'all' || (pref === 'office' && office && u.office === office);
    if (!wanted) continue;
    n += await sendTo(db, u, {
      title: mine ? `Case ${c.caseNumber} assigned to you` : `New case ${c.caseNumber}`,
      body: [office || 'No office', types, c.restricted ? 'Confidential' : ''].filter(Boolean).join(' · '),
      url: `/cases/${c.id}`,
      tag: `case-${c.id}`,
    });
  }
  return n;
}

// ---------- Alerts about other activity ----------
// Every change recorded in the audit trail (src/audit.js) can alert the staff who asked for that kind of
// activity. People choose the kinds on the Notifications page. Alerts name the record only where that is
// safe on a locked screen (case numbers, report and plan titles, organisations), never clients or parties.
const CATEGORIES = [
  { key: 'cases', label: 'Cases and case diary', entities: ['cases', 'caseNotes'] },
  { key: 'tasks', label: 'Tasks, deadlines and hearings', entities: ['tasks'] },
  { key: 'reports', label: 'Activity reports, attendance and payments', entities: ['reports'] },
  { key: 'planning', label: 'Work plans, logframes and projects', entities: ['workplans', 'logframes', 'projects'] },
  { key: 'comments', label: 'Comments', entities: ['comments'] },
  { key: 'people', label: 'Clients, other parties and attendees', entities: ['people'] },
  { key: 'partners', label: 'Referrals and stakeholders', entities: ['referrals', 'stakeholders'] },
  { key: 'rooms', label: 'Consultation rooms', entities: ['rooms'] },
  { key: 'staff', label: 'Staff accounts (administrators)', entities: ['users'], adminOnly: true },
];
const CATEGORY_OF = Object.fromEntries(CATEGORIES.flatMap((c) => c.entities.map((e) => [e, c])));
const NOUN = {
  cases: 'Case', caseNotes: 'Case diary', tasks: 'Task', reports: 'Activity report', workplans: 'Work plan', logframes: 'Logframe', projects: 'Project',
  comments: 'Comment', people: 'Beneficiary record', referrals: 'Referral', stakeholders: 'Stakeholder', rooms: 'Consultation room', users: 'Staff account',
};
const VERB = { create: 'added', update: 'updated', delete: 'deleted' };

/** The kinds of activity a person hears about: what they chose, else everything for administrators and programme staff. */
function categoriesOf(user) {
  const saved = user.notify && user.notify.categories;
  const all = user.role === 'admin' || (user.allOffices && user.role === 'officer');
  const out = {};
  for (const c of CATEGORIES) {
    if (c.adminOnly && user.role !== 'admin') { out[c.key] = false; continue; }
    out[c.key] = saved && typeof saved[c.key] === 'boolean' ? saved[c.key] : all;
  }
  return out;
}
const officeOnlyOf = (user) => (user.notify && typeof user.notify.officeOnly === 'boolean' ? user.notify.officeOnly : !(user.role === 'admin' || user.allOffices));

async function setCategories(req, body) {
  const u = await req.db.get('users', req.user.id);
  const categories = {};
  for (const c of CATEGORIES) categories[c.key] = !(c.adminOnly && u.role !== 'admin') && [].concat(body.categories || []).includes(c.key);
  await req.db.replace('users', { ...u, notify: { ...(u.notify || {}), categories, officeOnly: body.officeOnly === '1' }, updatedAt: now() });
}

// One alert per person and record a minute: a burst of edits to one work plan sends one notification.
const recent = new Map();
function throttled(key) {
  const t = Date.now();
  if (recent.size > 5000) for (const [k, at] of recent) if (t - at > 60000) recent.delete(k);
  if (recent.has(key) && t - recent.get(key) < 60000) return true;
  recent.set(key, t);
  return false;
}

/** The record an audit entry is about, with what decides who may hear of it. */
async function contextOf(db, entry) {
  const { entity, entityId } = entry;
  const ctx = {
    record: null, caseDoc: null, office: '', room: null, url: '', label: '',
  };
  if (!entityId) return ctx;
  if (entity === 'caseNotes' || entity === 'comments') {
    const [rec] = await db.find(entity, { where: { id: entityId }, limit: 1 });
    ctx.record = rec || null;
  } else {
    ctx.record = await db.get(entity, entityId).catch(() => null);
  }
  const r = ctx.record;
  if (entity === 'cases' && r) ctx.caseDoc = r;
  if (entity === 'caseNotes' && r) ctx.caseDoc = await db.get('cases', r.caseId);
  if (['tasks', 'referrals'].includes(entity) && r && r.caseId) ctx.caseDoc = await db.get('cases', r.caseId);
  if (entity === 'rooms') ctx.room = r;
  if (ctx.caseDoc) ctx.office = ctx.caseDoc.office || '';
  else if (r && r.office) ctx.office = r.office;
  // Where the alert opens, and the name it may show
  const safe = {
    reports: r && r.heading, workplans: r && r.title, projects: r && r.title, stakeholders: r && r.name,
  }[entity];
  ctx.label = ctx.caseDoc ? ctx.caseDoc.caseNumber : (safe || '');
  if (entity === 'comments' && r) ctx.url = `/${r.target === 'logframes' ? 'logframes' : r.target}/${r.targetId}#comments`;
  else if (ctx.caseDoc) ctx.url = `/cases/${ctx.caseDoc.id}`;
  else if (r) {
    ctx.url = {
      reports: `/reports/${entityId}`, workplans: `/workplans/${entityId}`, logframes: `/logframes/${entityId}`, projects: '/projects',
      people: r.kind === 'attendee' ? `/people/attendees/${entityId}` : r.kind === 'defendant' ? `/people/defendants/${entityId}` : `/people/clients/${entityId}`,
      referrals: `/referrals/${entityId}`, stakeholders: `/stakeholders/${entityId}`, rooms: `/rooms/${entityId}`, users: `/admin/users/${entityId}/edit`, tasks: '/tasks',
    }[entity] || '/';
  } else ctx.url = '/';
  return ctx;
}

/**
 * Sends alerts for one audit entry (a record added, changed or deleted). Never about a new case (see
 * notifyNewCase), never to the person who did it, and only to people who may see the record.
 */
async function fanout(db, entry, actor) {
  const cat = CATEGORY_OF[entry.entity];
  if (!cat || !VERB[entry.action] || !entry.userId) return 0;
  if (entry.entity === 'cases' && entry.action === 'create') return 0;
  const users = (await db.find('users', { where: { active: true } })).filter((u) => (u.push || []).length && u.id !== entry.userId);
  if (!users.length) return 0;
  const ctx = await contextOf(db, entry);
  const gone = !ctx.record;
  const sensitive = ['cases', 'people'].includes(cat.key) || Boolean(ctx.caseDoc);
  const who = actor && (actor.fullName || actor.username) ? String(actor.fullName || actor.username).split(' ')[0] : 'Someone';
  const what = `${NOUN[entry.entity]}${ctx.label ? ` ${ctx.label}` : ''}`;
  let n = 0;
  for (const u of users) {
    const cats = categoriesOf(u);
    if (!cats[cat.key]) continue;
    if (cat.adminOnly && u.role !== 'admin') continue;
    if (ctx.caseDoc && !canSeeCase(u, ctx.caseDoc)) continue;
    if (ctx.room && !(u.role === 'admin' || (ctx.room.memberIds || []).includes(u.id))) continue;
    if (gone && sensitive && u.role !== 'admin') continue; // a deleted case or client: administrators only
    if (officeOnlyOf(u) && ctx.office && u.office && ctx.office !== u.office) continue;
    const tag = `${entry.entity}-${entry.entityId}`;
    if (throttled(`${u.id}:${tag}`)) continue;
    n += await sendTo(db, u, {
      title: `${what} ${VERB[entry.action]}`, body: `By ${who}${ctx.office ? ` · ${ctx.office}` : ''}`, url: ctx.url, tag,
    });
  }
  return n;
}

module.exports = {
  CATEGORIES, categoriesOf, officeOnlyOf, setCategories, fanout,
  PREFS, vapid, reset, prefOf, readSubscription, subscribe, unsubscribe, setPref, sendTo, notifyNewCase,
};
