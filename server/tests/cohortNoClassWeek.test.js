'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { storedExcludeDates, generateClassDates } = require('../utils/courseScheduler');

// Builds courseInfo the way createClassesAndBookings does, from the stored row.
function datesFor(row) {
  const info = {
    startDate: new Date(row.course_start_date),
    endDate: row.course_end_date ? new Date(row.course_end_date) : null,
    schedulePattern: row.schedule_pattern,
    numberOfWeeks: row.total_weeks || row.number_of_weeks,
    excludeDates: storedExcludeDates(row),
  };
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return generateClassDates(info).map(ymd);
}

test('the Saturday intermediate course skips 6 Feb and ends on 6 Mar (WT1601AM_DL7)', () => {
  const dates = datesFor({
    course_title: 'Wheelthrowing Intermediate 7 Weeks',
    course_variant_title: 'SATURDAYS • 16 Jan—6 Mar • 9:30am-12:00pm NO CLASS 6 FEB',
    course_start_date: '2027-01-16',
    course_end_date: '2027-03-06',
    schedule_pattern: 'SATURDAY',
    number_of_weeks: 7,
  });
  assert.equal(dates.length, 7);
  assert.ok(!dates.includes('2027-02-06'));
  assert.equal(dates[dates.length - 1], '2027-03-06');
});

test('the Wednesday course skips 10 Mar and ends on 17 Mar', () => {
  const dates = datesFor({
    course_title: 'Wheelthrowing Beginner/Ext 6 Weeks',
    course_variant_title: 'WEDNESDAYS • 3 Feb—17 Mar • 9:30am-12:00pm NO CLASS 10 MAR',
    course_start_date: '2027-02-03',
    course_end_date: '2027-03-17',
    schedule_pattern: 'WEDNESDAY',
    number_of_weeks: 6,
  });
  assert.deepEqual(dates, ['2027-02-03', '2027-02-10', '2027-02-17', '2027-02-24', '2027-03-03', '2027-03-17']);
});

test('a course with no NO CLASS week is unchanged', () => {
  const row = {
    course_title: 'Wheelthrowing Beginner/Ext 6 Weeks',
    course_variant_title: 'TUESDAYS • 15 Dec—19 Jan • 9:30am-12:00pm',
    course_start_date: '2026-12-15',
    course_end_date: '2027-01-19',
    schedule_pattern: 'TUESDAY',
    number_of_weeks: 6,
  };
  assert.deepEqual(storedExcludeDates(row), []);
  assert.equal(datesFor(row).length, 6);
});
