// Current roster of an ongoing handbuilding (HB) class, e.g. HBMONNT_LT.
//
// HB classes never end, so counting everyone who has ever booked one of their
// sessions makes the admin cards read 19/8 long after most of those students
// finished their 4/4 or 8/8. A student belongs on the card only while their HB
// enrollment for that class is still active: credits left, or a final class
// still to come. Finished enrollments are marked completed and drop off.

const FINISHED_STATUSES = new Set(['completed', 'cancelled', 'expired', 'transferred']);

/**
 * Group active HB enrollments into rosters keyed by course identifier.
 * @param {Array<{student_id, course_identifier, status, class_credits_allocated,
 *   class_credits_used, customers?: {first_name, last_name, email}}>} enrollments
 * @returns {Object<string, Array<{studentId, firstName, lastName, email,
 *   creditsAllocated, creditsUsed}>>}
 */
function buildHbRosters(enrollments) {
  const rosters = {};
  const seen = {};
  (enrollments || []).forEach(e => {
    const id = e.course_identifier;
    if (!id || !/^HB/i.test(id)) return;
    if (FINISHED_STATUSES.has(String(e.status || '').toLowerCase())) return;
    seen[id] = seen[id] || new Set();
    if (seen[id].has(e.student_id)) return;
    seen[id].add(e.student_id);
    (rosters[id] = rosters[id] || []).push({
      studentId: e.student_id,
      firstName: e.customers?.first_name || '',
      lastName: e.customers?.last_name || '',
      email: e.customers?.email || '',
      creditsAllocated: e.class_credits_allocated ?? null,
      creditsUsed: e.class_credits_used ?? 0,
    });
  });
  Object.values(rosters).forEach(list =>
    list.sort((a, b) => `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`))
  );
  return rosters;
}

module.exports = { buildHbRosters };
