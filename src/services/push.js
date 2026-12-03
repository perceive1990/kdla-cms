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

module.exports = {
  PREFS, vapid, reset, prefOf, readSubscription, subscribe, unsubscribe, setPref, sendTo, notifyNewCase,
};
