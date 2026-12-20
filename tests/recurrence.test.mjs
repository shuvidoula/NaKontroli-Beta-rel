import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRuleSummary, nextRoutineWindow, routineStartDate } from '../js/app.js';
import {
  materializeRoutines, occurrenceDates, reconcileRoutine, transitionCompletion,
} from '../js/store.js';

const now = '2026-01-01T12:00:00.000Z';
function series(overrides = {}) {
  return {
    id: 'series', title: 'Перевірка', startDate: '2026-01-31',
    frequency: 'monthly', weekdays: [], excludedDates: [], steps: [],
    createdAt: now, updatedAt: now, ...overrides,
  };
}

test('a far future daily series creates only its first task, even across centuries', () => {
  const rule = series({ startDate: '2500-09-15', frequency: 'daily' });
  const window = nextRoutineWindow(rule, rule.startDate, '2026-01-07');
  assert.deepEqual(window, { first: '2500-09-15', through: '2500-09-15' });
  const tasks = materializeRoutines([], [rule], window.through, { now });
  assert.deepEqual(tasks.map((t) => t.date), ['2500-09-15']);
});

test('a future weekly series reveals the first actual weekday, skipping omitted dates', () => {
  const rule = series({
    startDate: '2026-05-01', frequency: 'weekly', weekdays: [1], delegated: true,
    excludedDates: ['2026-05-04', '2026-05-11', '2026-05-18', '2026-05-25', '2026-06-01'],
  });
  const window = nextRoutineWindow(rule, rule.startDate, '2026-01-07');
  assert.deepEqual(window, { first: '2026-06-08', through: '2026-06-08' });
  const tasks = materializeRoutines([], [rule], window.through, { now });
  assert.deepEqual(tasks.map((t) => [t.date, t.delegated]), [['2026-06-08', true]]);
});

test('the normal feed still includes every eligible date, with no duplicates on refresh', () => {
  const rule = series({ startDate: '2026-03-26', frequency: 'daily', excludedDates: ['2026-03-29'] });
  const { first, through } = nextRoutineWindow(rule, rule.startDate, '2026-03-31');
  assert.equal(first, '2026-03-26');
  const tasks = materializeRoutines([], [rule], through, { now });
  assert.deepEqual(tasks.map((t) => t.date), [
    '2026-03-26', '2026-03-27', '2026-03-28', '2026-03-30', '2026-03-31',
  ]);
  assert.deepEqual(materializeRoutines(tasks, [rule], through, { now }), tasks);
});

test('editing short-month occurrences keeps the original monthly day and completion history', () => {
  for (const [year, month, day] of [[2026, '02', 28], [2028, '02', 29], [2026, '04', 30]]) {
    const oldRule = series({ startDate: `${year}-01-31` });
    const date = `${year}-${month}-${day}`;
    const slot = { fresh: false, initialDate: date };
    const startDate = routineStartDate(oldRule, 'monthly', date, slot);
    const newRule = { ...oldRule, startDate, title: 'Нова назва' };
    assert.equal(startDate, oldRule.startDate);
    assert.match(formatRuleSummary(newRule), /31-го/);
    const end = `${year}-05-31`;
    const { first, through } = nextRoutineWindow(newRule, date, end);
    assert.equal(first, date);
    const tasks = materializeRoutines([], [oldRule], end, { now });
    tasks[0] = transitionCompletion(tasks[0], true, now);
    const kept = reconcileRoutine(tasks, oldRule, newRule, date);
    const updated = materializeRoutines(kept, [newRule], through, { now });
    assert.deepEqual(updated[0], tasks[0]);
    assert.deepEqual(updated.map((t) => t.date), occurrenceDates(oldRule, oldRule.startDate, end));
    assert.equal(updated.at(-1).title, 'Нова назва');
  }
});

test('moving the date or changing to monthly deliberately selects a new monthly day', () => {
  const slot = { fresh: false, initialDate: '2026-02-28' };
  assert.equal(routineStartDate(series(), 'monthly', '2026-03-01', slot), '2026-03-01');
  assert.equal(routineStartDate(series({ frequency: 'daily' }), 'monthly', slot.initialDate, slot), '2026-02-28');
});

test('the final calendar day accepts a valid rule and rejects a nonexistent next weekday', () => {
  const date = '9999-12-31';
  const rule = series({ frequency: 'weekly', weekdays: [5], startDate: date });
  assert.equal(nextRoutineWindow(rule, date, '2026-01-07').first, date);
  assert.throws(() => nextRoutineWindow({ ...rule, weekdays: [1] }, date, '2026-01-07'), /немає доступної дати/);
});
