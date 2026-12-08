import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlanReminderMulticast,
  buildPlanReminderSchedule,
  validPlanReminderId,
  validPlanReminderToken,
} from '../api/_panda-plan-reminders.js';

const start = Date.parse('2026-12-20T19:00:00Z');
const booking = {
  status: 'upcoming',
  threadId: 'thread-1',
  guestUids: ['host', 'guest'],
  venueName: 'The Ivy Chelsea Garden',
  occasionTitle: 'Birthday',
  dateTime: { toMillis: () => start },
};

test('shared plan reminders schedule one day and two hours before the plan', () => {
  const result = buildPlanReminderSchedule('booking-1', booking, start - 25 * 60 * 60 * 1000);
  assert.deepEqual(result.map(item => item.kind), ['day-before', 'two-hours']);
  assert.equal(result[0].scheduledAt, start - 24 * 60 * 60 * 1000);
  assert.equal(result[1].scheduledAt, start - 2 * 60 * 60 * 1000);
  assert.equal(result[0].eventAt, start);
  assert.equal(result[0].threadId, 'thread-1');
});

test('expired, cancelled and unlinked plans do not schedule reminders', () => {
  assert.deepEqual(buildPlanReminderSchedule('booking-1', booking, start), []);
  assert.deepEqual(buildPlanReminderSchedule('booking-1', { ...booking, status: 'cancelled' }), []);
  assert.deepEqual(buildPlanReminderSchedule('booking-1', { ...booking, threadId: '' }), []);
  assert.deepEqual(buildPlanReminderSchedule('booking-1', { ...booking, guestUids: ['host'] }), []);
});

test('shared plan push opens the plan and uses the message notification channel', () => {
  const payload = buildPlanReminderMulticast(['token-1'], { ...booking, id: 'booking-1' }, {
    bookingId: 'booking-1',
    threadId: 'thread-1',
    kind: 'day-before',
  });
  assert.deepEqual(payload.tokens, ['token-1']);
  assert.equal(payload.notification.title, 'Plan reminder: Birthday');
  assert.match(payload.notification.body, /tomorrow/);
  assert.equal(payload.data.type, 'PANDA_PLAN_REMINDER');
  assert.equal(payload.data.bookingId, 'booking-1');
  assert.equal(payload.android.notification.channelId, 'panda-messages');
  assert.equal(payload.android.notification.sound, 'default');
  assert.equal(payload.apns.payload.aps.sound, 'default');
});

test('plan reminder references and device tokens are bounded', () => {
  assert.equal(validPlanReminderId('booking_1-2'), true);
  assert.equal(validPlanReminderId('invalid/id'), false);
  assert.equal(validPlanReminderToken('device-token'), true);
  assert.equal(validPlanReminderToken('bad token'), false);
});
