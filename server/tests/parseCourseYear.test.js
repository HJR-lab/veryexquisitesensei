'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { parseCourseInfo } = require('../utils/courseScheduler');

// SGT calendar date of an instant parseCourseInfo returns (SGT midnight).
const sgtYmd = (d) => new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 10);

test('a January course bought in December lands in the next year (Lynn Sng #2856)', () => {
  const r = parseCourseInfo(
    'Wheelthrowing Intermediate 7 Weeks',
    'SATURDAYS • 16 Jan—6 Mar • 9:30am-12:00pm NO CLASS 6 FEB',
    '2026-12-23T05:07:19Z'
  );
  assert.equal(sgtYmd(r.startDate), '2027-01-16');
  assert.equal(sgtYmd(r.endDate), '2027-03-06');
  assert.deepEqual(r.excludeDates, [{ year: 2027, month: 1, day: 6 }]);
  assert.ok(r.endDate > new Date('2026-12-23T05:07:19Z'));
});

test('a February course bought in December lands in the next year (Malcolm Applebe #2855)', () => {
  const r = parseCourseInfo(
    'Wheelthrowing Beginner/Ext 6 Weeks',
    'WEDNESDAYS • 3 Feb—17 Mar • 9:30am-12:00pm NO CLASS 10 MAR',
    '2026-12-23T04:17:26Z'
  );
  assert.equal(sgtYmd(r.startDate), '2027-02-03');
  assert.equal(sgtYmd(r.endDate), '2027-03-17');
  assert.deepEqual(r.excludeDates, [{ year: 2027, month: 2, day: 10 }]);
});

test('a course spanning New Year keeps its start in the order year', () => {
  const r = parseCourseInfo(
    'Wheelthrowing Beginner/Ext 6 Weeks',
    'TUESDAYS • 15 Dec—19 Jan • 9:30am-12:00pm',
    '2026-12-12T02:42:31Z'
  );
  assert.equal(sgtYmd(r.startDate), '2026-12-15');
  assert.equal(sgtYmd(r.endDate), '2027-01-19');
});

test('a late signup to a course that started recently is not pushed a year out', () => {
  const r = parseCourseInfo(
    'Wheelthrowing Beginner/Ext 6 Weeks',
    'WEDNESDAYS • 16 Dec—20 Jan • 9:30am-12:00pm',
    '2026-12-20T06:00:00Z'
  );
  assert.equal(sgtYmd(r.startDate), '2026-12-16');
});

test('a course bought a few weeks ahead in the same year is unchanged', () => {
  const r = parseCourseInfo(
    'Wheelthrowing Beginner/Ext 6 Weeks',
    'SATURDAYS • 10 Oct—14 Nov • 1:00pm-3:30pm',
    '2026-09-01T03:00:00Z'
  );
  assert.equal(sgtYmd(r.startDate), '2026-10-10');
  assert.equal(sgtYmd(r.endDate), '2026-11-14');
});
