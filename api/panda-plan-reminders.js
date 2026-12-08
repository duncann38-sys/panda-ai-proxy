import admin from 'firebase-admin';
import { applyGuard } from './_guard.js';
import { parseServiceAccount } from './_firebase-service-account.js';
import {
  buildPlanReminderSchedule,
  validPlanReminderId,
} from './_panda-plan-reminders.js';

function storage() {
  if (!admin.apps.length) {
    const account = parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT || '');
    admin.initializeApp({ credential: admin.credential.cert(account) });
  }
  return admin.firestore();
}

function bearer(req) {
  const value = String(req.headers.authorization || '');
  if (!value.startsWith('Bearer ')) return '';
  const token = value.slice(7).trim();
  return token.length <= 16_000 ? token : '';
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (applyGuard(req, res, { methods: ['POST', 'OPTIONS'], limit: true, rateLimitBucket: 'plan-reminders', maxPerWindow: 30 })) return;

  let store;
  try {
    store = storage();
  } catch {
    return res.status(503).json({ status: 'storage_unavailable' });
  }

  const idToken = bearer(req);
  if (!idToken) return res.status(401).json({ status: 'authentication_required' });

  let identity;
  try {
    identity = await admin.auth().verifyIdToken(idToken, true);
  } catch {
    return res.status(401).json({ status: 'authentication_required' });
  }
  if (!identity?.uid || identity.uid.length > 180) {
    return res.status(401).json({ status: 'authentication_required' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (body.action !== 'schedule' || typeof body.enabled !== 'boolean') {
    return res.status(400).json({ status: 'invalid_reminder_request' });
  }
  const bookingId = typeof body.bookingId === 'string' ? body.bookingId.trim() : '';
  if (!validPlanReminderId(bookingId)) {
    return res.status(400).json({ status: 'invalid_plan_reference' });
  }

  const bookingRef = store.collection('bookings').doc(bookingId);
  let bookingSnapshot;
  try {
    bookingSnapshot = await bookingRef.get();
  } catch {
    return res.status(503).json({ status: 'plan_lookup_unavailable' });
  }
  if (!bookingSnapshot.exists) return res.status(404).json({ status: 'plan_not_found' });
  const booking = bookingSnapshot.data() || {};
  if (booking.hostUid !== identity.uid) {
    return res.status(403).json({ status: 'plan_host_required' });
  }

  const reminderCollection = store.collection('panda_plan_reminders');
  const reminderRefs = ['day-before', 'two-hours'].map(kind =>
    reminderCollection.doc(`${bookingId}_${kind}`));

  if (!body.enabled) {
    try {
      const batch = store.batch();
      batch.update(bookingRef, {
        groupReminderEnabled: false,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      reminderRefs.forEach(ref => batch.delete(ref));
      await batch.commit();
      return res.status(200).json({ status: 'disabled' });
    } catch {
      return res.status(503).json({ status: 'reminder_update_unavailable' });
    }
  }

  if (booking.status !== 'upcoming') {
    return res.status(409).json({ status: 'plan_not_upcoming', message: 'Only upcoming plans can have shared reminders.' });
  }
  if (!validPlanReminderId(booking.threadId)) {
    return res.status(409).json({ status: 'plan_chat_required', message: 'Invite a friend to create a group chat before setting shared reminders.' });
  }

  let threadSnapshot;
  try {
    threadSnapshot = await store.collection('threads').doc(booking.threadId).get();
  } catch {
    return res.status(503).json({ status: 'plan_chat_lookup_unavailable' });
  }
  const guestUids = Array.isArray(booking.guestUids)
    ? [...new Set(booking.guestUids.filter(uid => typeof uid === 'string'))]
    : [];
  const participantUids = threadSnapshot.exists && Array.isArray(threadSnapshot.data()?.participantUids)
    ? threadSnapshot.data().participantUids
    : [];
  if (
    !threadSnapshot.exists
    || guestUids.length < 2
    || !guestUids.includes(identity.uid)
    || !guestUids.every(uid => participantUids.includes(uid))
  ) {
    return res.status(409).json({ status: 'plan_chat_unavailable', message: 'Panda could not verify this plan’s group conversation.' });
  }

  const reminders = buildPlanReminderSchedule(bookingId, booking);
  if (!reminders.length) {
    return res.status(409).json({ status: 'no_future_reminders', message: 'The plan is too close or has passed, so no reminder times remain.' });
  }

  try {
    const batch = store.batch();
    batch.update(bookingRef, {
      groupReminderEnabled: true,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    reminderRefs.forEach(ref => batch.delete(ref));
    reminders.forEach(reminder => {
      batch.set(reminderCollection.doc(reminder.id), {
        bookingId,
        threadId: reminder.threadId,
        kind: reminder.kind,
        eventAt: admin.firestore.Timestamp.fromMillis(reminder.eventAt),
        scheduledAt: admin.firestore.Timestamp.fromMillis(reminder.scheduledAt),
        status: 'pending',
        attempts: 0,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });
    await batch.commit();
    return res.status(200).json({ status: 'scheduled', scheduledCount: reminders.length });
  } catch {
    return res.status(503).json({ status: 'reminder_update_unavailable' });
  }
}
