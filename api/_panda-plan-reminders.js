const DAY_MS = 24 * 60 * 60 * 1000;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

export function toReminderMillis(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (value && typeof value.toMillis === 'function') return value.toMillis();
  if (value && Number.isFinite(value._seconds)) return value._seconds * 1000;
  return 0;
}

function safeText(value, fallback, limit = 70) {
  if (typeof value !== 'string') return fallback;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, limit);
  return clean || fallback;
}

export function validPlanReminderId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 150
    && /^[A-Za-z0-9_-]+$/.test(value);
}

export function validPlanReminderToken(value) {
  return typeof value === 'string' && value.trim().length > 0
    && value.length <= 4096 && !/\s/.test(value);
}

export function buildPlanReminderSchedule(bookingId, booking, now = Date.now()) {
  const start = toReminderMillis(booking?.dateTime);
  const guests = Array.isArray(booking?.guestUids)
    ? [...new Set(booking.guestUids.filter(uid => typeof uid === 'string'))]
    : [];
  if (
    !validPlanReminderId(bookingId)
    || booking?.status !== 'upcoming'
    || !validPlanReminderId(booking?.threadId)
    || guests.length < 2
    || start <= now
  ) return [];

  return [
    { kind: 'day-before', at: start - DAY_MS },
    { kind: 'two-hours', at: start - TWO_HOURS_MS },
  ]
    .filter(reminder => reminder.at > now)
    .map(reminder => ({
      id: `${bookingId}_${reminder.kind}`,
      bookingId,
      threadId: booking.threadId,
      kind: reminder.kind,
      scheduledAt: reminder.at,
      eventAt: start,
    }));
}

export function buildPlanReminderMulticast(tokens, booking, reminder) {
  const venue = safeText(booking?.venueName, 'your plan');
  const occasion = safeText(booking?.occasionTitle, '', 50);
  const title = occasion ? `Plan reminder: ${occasion}` : 'Panda plan reminder';
  const timing = reminder?.kind === 'day-before' ? 'tomorrow' : 'in about two hours';
  return {
    tokens,
    notification: {
      title,
      body: `Your plan at ${venue} is ${timing}. Tap to reopen the plan.`,
    },
    data: {
      type: 'PANDA_PLAN_REMINDER',
      bookingId: String(booking?.id || reminder?.bookingId || ''),
      threadId: String(booking?.threadId || reminder?.threadId || ''),
    },
    android: {
      priority: 'high',
      notification: { channelId: 'panda-messages', sound: 'default' },
    },
    apns: { payload: { aps: { sound: 'default' } } },
  };
}
