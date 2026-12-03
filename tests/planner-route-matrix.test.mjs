import assert from 'node:assert/strict';
import test from 'node:test';
import { plannerRouteMatrixDurations, PLANNER_ROUTE_DESTINATION_LIMIT } from '../api/_planner-route-matrix.js';

test('Planner route matrix preserves destination order and rounds up', () => {
  const durations = plannerRouteMatrixDurations([
    { originIndex: 0, destinationIndex: 1, condition: 'ROUTE_EXISTS', duration: '2401s' },
    { originIndex: 0, destinationIndex: 0, condition: 'ROUTE_EXISTS', duration: '1200s' },
  ], ['near', 'far']);
  assert.deepEqual(durations, [20, 41]);
});

test('Planner route matrix fails closed for unavailable or invalid routes', () => {
  assert.deepEqual(plannerRouteMatrixDurations([
    { originIndex: 0, destinationIndex: 0, condition: 'ROUTE_NOT_FOUND' },
    { originIndex: 0, destinationIndex: 1, condition: 'ROUTE_EXISTS', status: { code: 3 }, duration: '600s' },
    { originIndex: 0, destinationIndex: 2, condition: 'ROUTE_EXISTS', duration: 'not-a-duration' },
  ], ['no-route', 'api-error', 'invalid-duration']), [null, null, null]);
});

test('Planner route matrix destination limit stays bounded', () => {
  assert.equal(PLANNER_ROUTE_DESTINATION_LIMIT, 20);
  assert.throws(() => plannerRouteMatrixDurations({}, ['venue']), /response is invalid/i);
});
