const test = require('node:test');
const assert = require('node:assert');
const { buildHbRosters } = require('../utils/hbRoster');

test('only active HB enrollments are on the roster', () => {
  const r = buildHbRosters([
    { student_id: 1, course_identifier: 'HBMONNT_LT', status: 'active', class_credits_allocated: 4, class_credits_used: 2, customers: { first_name: 'Bea' } },
    { student_id: 2, course_identifier: 'HBMONNT_LT', status: 'completed', class_credits_allocated: 4, class_credits_used: 4 },
    { student_id: 3, course_identifier: 'HBMONNT_LT', status: 'active', class_credits_allocated: 8, class_credits_used: 8, customers: { first_name: 'Al' } },
    { student_id: 4, course_identifier: 'WT2810AM_JL6', status: 'active' },
    { student_id: 1, course_identifier: 'HBMONNT_LT', status: 'active', class_credits_allocated: 4, class_credits_used: 0 },
  ]);
  assert.deepStrictEqual(Object.keys(r), ['HBMONNT_LT']);
  assert.deepStrictEqual(r.HBMONNT_LT.map(m => m.studentId), [3, 1]);
  assert.strictEqual(r.HBMONNT_LT[1].creditsUsed, 2);
});

test('no enrollments gives no rosters', () => {
  assert.deepStrictEqual(buildHbRosters(null), {});
});
