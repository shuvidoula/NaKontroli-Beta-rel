import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeWorkspaceChanges, validateSettings, validateNotes, transitionCompletion } from '../js/store.js';
import { upcomingAlerts } from '../js/app.js';

const note = (id, body = id) => ({ id, body });
const initial = { notes: [note('one'), note('two')], tasks: [], contacts: [], routines: [], folders: [] };
const mergeNotes = (local, remote) => mergeWorkspaceChanges(initial, { notes: local }, { ...initial, notes: remote }).notes;
const conflict = { code: 'CONFLICT' };

test('concurrent new notes, remote edit and remote deletion all survive a local addition', () => {
  const combined = mergeNotes([note('local'), ...initial.notes], [note('remote'), note('two', 'changed')]);
  assert.deepEqual(combined, [note('local'), note('remote'), note('two', 'changed')]);
  assert.equal(initial.notes.length, 2);
});

test('independent edits and deletions merge by id', () => {
  assert.deepEqual(mergeNotes([note('one')], [note('one', 'remote'), note('two')]), [note('one', 'remote')]);
  assert.deepEqual(mergeNotes([note('one', 'local'), note('two')], [note('one'), note('two', 'remote')]),
    [note('one', 'local'), note('two', 'remote')]);
});

test('concurrent edits, edit versus delete, and delete versus edit refuse to overwrite a note', () => {
  const local = [note('one', 'local'), note('two')];
  const remote = [note('one', 'remote'), note('two')];
  assert.throws(() => mergeNotes(local, remote), conflict);
  assert.throws(() => mergeNotes(local, [note('two')]), conflict);
  assert.throws(() => mergeNotes([note('two')], remote), conflict);
});

test('saving a conflicting version under a new id preserves the other version', () => {
  const local = [note('copy', 'local'), ...initial.notes];
  const remote = [note('one', 'remote'), note('two')];
  assert.deepEqual(mergeNotes(local, remote), [note('copy', 'local'), ...remote]);
});

test('merging ordinary tasks keeps independent edits but respects changes in linked collections', () => {
  const tasks = [{ id: 'a', done: false }, { id: 'b', done: false }];
  const before = { ...initial, tasks };
  const local = { tasks: [{ id: 'a', done: true }, tasks[1]] };
  const latest = { ...before, tasks: [tasks[0], { id: 'b', done: true }] };
  const result = mergeWorkspaceChanges(before, local, latest);
  assert.ok(result.tasks.every((row) => row.done));
  assert.throws(() => mergeWorkspaceChanges(before, local, { ...latest, contacts: [{ id: 'new' }] }), conflict);
  assert.throws(() => mergeWorkspaceChanges(before, { ...local, routines: [] }, latest), conflict);
  assert.throws(() => mergeWorkspaceChanges(before, local, { ...latest, routines: [{ id: 'r' }] }), conflict);
});

test('settings from the original beta keep the existing reminder preference', () => {
  assert.deepEqual(validateSettings({ alertsEnabled: false }), { alertsEnabled: false, hideOnReturn: false });
  assert.deepEqual(validateSettings(), { alertsEnabled: true, hideOnReturn: false });
  assert.equal(validateSettings({ hideOnReturn: true }).hideOnReturn, true);
});

test('reminders cover the next calendar day, skip completed tasks and choose the right threshold', () => {
  const time = new Date(2026, 0, 31, 23, 50).getTime();
  const tasks = ['00:00', '00:20', '00:50', '00:51'].map((clock) => ({ id: clock, time: clock, date: '2026-02-01' }));
  const alerts = upcomingAlerts([...tasks, { ...tasks[0], done: true }, { ...tasks[0], time: null }], time);
  assert.deepEqual(alerts.map((a) => a.milestone), [10, 30, 60]);
});

test('a task with unfinished steps remains active', () => {
  const task = { done: false, steps: [{ done: false }] };
  assert.throws(() => transitionCompletion(task, true), { code: 'INCOMPLETE_STEPS' });
  assert.equal(task.done, false);
});

test('notes stay in the workspace after their folder disappears', () => {
  const timestamp = '2026-06-01T00:00:00.000Z';
  const [row] = validateNotes([{
    id: 'a', title: 'Зразок', body: 'Текст', pinned: true, folderId: 'f', createdAt: timestamp, updatedAt: timestamp,
  }], { folderIds: new Set() });
  assert.equal(row.folderId, null);
  assert.equal(row.body, 'Текст');
});
