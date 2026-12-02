import test from 'node:test';
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import {
      PARTNER_MAX_PER_MINUTE,
      PANDA_AI_MAX_PER_MINUTE,
      PHOTO_MAX_PER_MINUTE,
      rateLimited,
      resetRateLimitForTests,
    } from '../api/_guard.js';

    function request(ip) {
      return { headers: { 'x-forwarded-for': ip }, socket: {} };
    }

    function uniqueIp(index) {
      return `198.51.${Math.floor(index / 250)}.${index % 250}`;
    }

    test('high-cardinality traffic never resets an active client allowance', () => {
      resetRateLimitForTests();
      const first = request('192.0.2.1');
      for (let count = 0; count < 15; count += 1) {
        assert.equal(rateLimited(first), false);
      }
      for (let index = 2; index <= 5000; index += 1) {
        assert.equal(rateLimited(request(uniqueIp(index))), false);
      }
      assert.equal(rateLimited(request('203.0.113.1')), true);
      assert.equal(rateLimited(first), true);
      resetRateLimitForTests();
    });

    test('new clients are admitted immediately after saturated windows expire', () => {
      resetRateLimitForTests();
      const start = 1_000_000;
      for (let index = 1; index <= 5000; index += 1) {
        assert.equal(rateLimited(request(uniqueIp(index)), start), false);
      }
      assert.equal(rateLimited(request('203.0.113.50'), start), true);
      assert.equal(rateLimited(request('203.0.113.50'), start + 60_001), false);
      resetRateLimitForTests();
    });

    test('partner, Panda AI, and photo limits allow expected bursts then stop abuse', () => {
      resetRateLimitForTests();
      const cases = [
        { bucket: 'partner', ip: '192.0.2.20', limit: PARTNER_MAX_PER_MINUTE },
        { bucket: 'panda-ai', ip: '192.0.2.21', limit: PANDA_AI_MAX_PER_MINUTE },
        { bucket: 'photos', ip: '192.0.2.22', limit: PHOTO_MAX_PER_MINUTE },
      ];
      for (const { bucket, ip, limit } of cases) {
        const client = request(ip);
        for (let count = 0; count < limit; count += 1) {
          assert.equal(rateLimited(client, 2_000_000, { bucket, maxPerWindow: limit }), false);
        }
        assert.equal(rateLimited(client, 2_000_000, { bucket, maxPerWindow: limit }), true);
      }
      resetRateLimitForTests();
    });

    test('interactive handlers use their separate partner and Panda AI ceilings', () => {
      const venueLive = readFileSync(new URL('../api/_venue-live.js', import.meta.url), 'utf8');
      const pandaAI = readFileSync(new URL('../api/panda-ai.js', import.meta.url), 'utf8');
      assert.match(venueLive, /maxPerWindow = PARTNER_MAX_PER_MINUTE/);
      assert.match(pandaAI, /maxPerWindow:PANDA_AI_MAX_PER_MINUTE/);
    });
    