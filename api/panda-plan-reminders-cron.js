import { timingSafeEqual } from 'node:crypto';
import admin from 'firebase-admin';
import { parseServiceAccount } from './_firebase-service-account.js';
import {
  buildPlanReminderMulticast,
  toReminderMillis,
  validPlanReminderToken,
} from './_panda-plan-reminders.js';

const CLAIM_LEASE_MS = 5 * 60 * 1000;
const RETRY_DELAY_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const BATCH_LIMIT = 100;

function storage() {
  if (!admin.apps.length) {
    const account = parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT || '');
    admin.initializeApp({ credential: admin.credential.cert(account) });
  }
  return admin.firestore();
}

function authorized(req) {
  const secret = process.env.CRON_SECRET || '';
  const provided = String(req.headers.authorization || '');
  const expected = `Bearer ${secret}`;
  if (secret.length < 32 || provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

async function claimReminder(store, ref, now) {
  return store.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return false;
    const reminder = snapshot.data() || {};
    const claimAge = now - toReminderMillis(reminder.claimedAt);
    if (reminder.status === 'processing' && claimAge < CLAIM_LEASE_MS) return false;
    if (reminder.status !== 'pending' && reminder.status !== 'processing') return false;
    transaction.update(ref, {
      status: 'processing',
      claimedAt: admin.firestore.Timestamp.fromMillis(now),
      attempts: (Number(reminder.attempts) || 0) + 1,
    });
    return true;
  });
}

async function deliverReminder(store, reminderRef, reminderData, now) {
  const bookingRef = store.collection('bookings').doc(reminderData.bookingId);
  const bookingSnapshot = await bookingRef.get();
  if (!bookingSnapshot.exists) {
    await reminderRef.delete();
    return { sent: 0, skipped: 1 };
  }

  const booking = { id: reminderData.bookingId, ...bookingSnapshot.data() };
  const scheduledEventAt = toReminderMillis(reminderData.eventAt);
  if (
    booking.status !== 'upcoming'
    || booking.groupReminderEnabled !== true
    || booking.threadId !== reminderData.threadId
    || toReminderMillis(booking.dateTime) !== scheduledEventAt
    || scheduledEventAt <= now
  ) {
    await reminderRef.delete();
    return { sent: 0, skipped: 1 };
  }

  const guestUids = Array.isArray(booking.guestUids)
    ? [...new Set(booking.guestUids.filter(uid => typeof uid === 'string'))]
    : [];
  const recipients = guestUids.filter(uid => uid !== booking.hostUid);
  const userAndGuestSnapshots = await Promise.all(recipients.map(async uid => {
    const [userSnapshot, guestSnapshot] = await Promise.all([
      store.collection('users').doc(uid).get(),
      bookingRef.collection('guests').doc(uid).get(),
    ]);
    return { userSnapshot, guestSnapshot };
  }));
  const tokenOwners = new Map();
  for (const { userSnapshot, guestSnapshot } of userAndGuestSnapshots) {
    if (!userSnapshot.exists || !guestSnapshot.exists) continue;
    const guest = guestSnapshot.data() || {};
    if (guest.status === 'declined') continue;
    const user = userSnapshot.data() || {};
    if (user.messageNotificationsEnabled !== true) continue;
    const tokens = Array.isArray(user.pandaMessageTokens) ? user.pandaMessageTokens : [];
    for (const token of tokens) {
      if (!validPlanReminderToken(token)) continue;
      const owners = tokenOwners.get(token) || [];
      owners.push(userSnapshot.ref);
      tokenOwners.set(token, owners);
    }
  }

  const tokens = [...tokenOwners.keys()];
  if (!tokens.length) {
    await reminderRef.delete();
    return { sent: 0, skipped: 1 };
  }

  let sent = 0;
  for (let offset = 0; offset < tokens.length; offset += 500) {
    const chunk = tokens.slice(offset, offset + 500);
    const result = await admin.messaging().sendEachForMulticast(
      buildPlanReminderMulticast(chunk, booking, reminderData),
    );
    sent += result.successCount;
    const removals = [];
    result.responses.forEach((response, index) => {
      if (response.success || ![
        'messaging/registration-token-not-registered',
        'messaging/invalid-registration-token',
      ].includes(response.error?.code)) return;
      for (const ownerRef of tokenOwners.get(chunk[index]) || []) {
        removals.push(ownerRef.set({
          pandaMessageTokens: admin.firestore.FieldValue.arrayRemove(chunk[index]),
        }, { merge: true }));
      }
    });
    await Promise.all(removals);
  }
  await reminderRef.delete();
  return { sent, skipped: 0 };
}

async function retryOrFinish(reminderRef, reminderData, now) {
  const attempts = (Number(reminderData.attempts) || 0) + 1;
  if (attempts >= MAX_ATTEMPTS) {
    await reminderRef.delete();
    return;
  }
  await reminderRef.set({
    status: 'pending',
    scheduledAt: admin.firestore.Timestamp.fromMillis(now + RETRY_DELAY_MS),
  }, { merge: true });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET') return res.status(405).json({ status: 'method_not_allowed' });
  if (!authorized(req)) return res.status(401).json({ status: 'cron_authentication_required' });

  let store;
  try {
    store = storage();
  } catch {
    return res.status(503).json({ status: 'storage_unavailable' });
  }

  const now = Date.now();
  let due;
  try {
    due = await store.collection('panda_plan_reminders')
      .where('scheduledAt', '<=', admin.firestore.Timestamp.fromMillis(now))
      .orderBy('scheduledAt', 'asc')
      .limit(BATCH_LIMIT)
      .get();
  } catch {
    return res.status(503).json({ status: 'reminder_queue_unavailable' });
  }

  let processed = 0;
  let sent = 0;
  let skipped = 0;
  for (const snapshot of due.docs) {
    const reminderData = snapshot.data() || {};
    let claimed = false;
    try {
      claimed = await claimReminder(store, snapshot.ref, now);
      if (!claimed) continue;
      const result = await deliverReminder(store, snapshot.ref, reminderData, now);
      processed += 1;
      sent += result.sent;
      skipped += result.skipped;
    } catch {
      if (claimed) {
        await retryOrFinish(snapshot.ref, reminderData, now).catch(() => {});
      }
    }
  }

  return res.status(200).json({ status: 'processed', processed, sent, skipped });
}
