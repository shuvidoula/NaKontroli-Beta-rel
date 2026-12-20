const DATABASE_NAME = 'na-kontroli-beta';
const DATABASE_VERSION = 1;
const DATA_STORE = 'workspace';
const KEY_STORE = 'keystore';
const RECORD_ID = 'primary';

const FORMAT = 'na-kontroli-local';
const STORAGE_VERSION = 1;
const MAX_WORKSPACE_BYTES = 16 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil((MAX_WORKSPACE_BYTES + 64) / 3) * 4;
const MAX_TASKS = 20000;
const MAX_STEPS = 100;
const MAX_COMPLETION_HISTORY = 10000;
const MAX_ROUTINES = 500;
const MAX_EXCLUDED_DATES = 10000;
const MAX_NOTES = 5000;
const MAX_FOLDERS = 100;
const MAX_CONTACTS = 200;

const UNSAFE_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const sessions = new WeakMap();
let databasePromise;

export class StorageError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'StorageError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new StorageError(code, message);
}

function mapStorageError(error) {
  if (error instanceof StorageError) return error;
  if (error?.name === 'QuotaExceededError') {
    return new StorageError('STORAGE_FULL', 'Недостатньо місця на пристрої. Звільніть пам’ять і повторіть спробу.', { cause: error });
  }
  return new StorageError('STORAGE_UNAVAILABLE', 'Браузер не дозволяє зберегти дані у локальному сховищі.', { cause: error });
}

function getCrypto() {
  if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues) {
    fail('CRYPTO_UNAVAILABLE', 'Для захищеного сховища відкрийте застосунок через HTTPS або localhost.');
  }
  return globalThis.crypto;
}

export function sanitizeText(value, { singleLine = false } = {}) {
  if (typeof value !== 'string') return '';
  const cleaned = value.normalize('NFC').replace(/\r\n?/gu, '\n').replace(UNSAFE_CHARS_RE, '');
  return singleLine ? cleaned.replace(/[\n\t]+/gu, ' ') : cleaned;
}

export function localToday(now = new Date()) {
  return `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function localTime(now = new Date()) {
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

export function parseDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || year > 9999) return null;
  const date = new Date(0);
  date.setHours(12, 0, 0, 0);
  date.setFullYear(year, month - 1, day);
  return localToday(date) === value ? date : null;
}

export function addDays(value, count = 1) {
  const date = parseDate(value);
  if (!date || !Number.isInteger(count)) throw new Error('Вибери коректну дату.');
  date.setDate(date.getDate() + count);
  if (!Number.isFinite(date.getTime()) || date.getFullYear() < 1 || date.getFullYear() > 9999) {
    throw new Error('Це остання доступна дата.');
  }
  return localToday(date);
}

export function addMinutes(date, time, minutes = 30) {
  if (!time || typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(time)) {
    throw new Error('Вибери коректний час.');
  }
  if (!parseDate(date)) throw new Error('Вибери коректну дату.');
  if (!Number.isSafeInteger(minutes)) throw new Error('Вкажи коректну кількість хвилин.');
  const [hours, minute] = time.split(':').map(Number);
  const total = hours * 60 + minute + minutes;
  const days = Math.floor(total / 1440);
  const clockMinutes = ((total % 1440) + 1440) % 1440;
  return {
    date: addDays(date, days),
    time: `${String(Math.floor(clockMinutes / 60)).padStart(2, '0')}:${String(clockMinutes % 60).padStart(2, '0')}`,
  };
}

export function nextHalfHour(date, time) {
  addMinutes(date, time, 0);
  return addMinutes(date, time, 30 - (Number(time.slice(3)) % 30));
}

export function formatDate(value, options = {}) {
  const date = parseDate(value);
  if (!date) return 'Без дати';
  return new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'long', ...options }).format(date);
}

export function safeAddDays(value, count = 1) {
  try {
    return addDays(value, count);
  } catch {
    return null;
  }
}

export function relativeDate(value, today = localToday()) {
  if (value === today) return 'Сьогодні';
  if (value === safeAddDays(today, 1)) return 'Завтра';
  if (value === safeAddDays(today, -1)) return 'Вчора';
  return formatDate(value, { year: 'numeric' });
}

export function normalizeFolderName(name) {
  if (typeof name !== 'string') fail('INVALID_FOLDERS', 'Введіть назву папки.');
  const normalized = sanitizeText(name, { singleLine: true }).trim().replace(/\s+/gu, ' ');
  if (!normalized || normalized.length > 40) {
    fail('INVALID_FOLDERS', 'Назва папки має містити від 1 до 40 символів.');
  }
  return normalized;
}

export function normalizeContactFields(line1Raw, line2Raw = '') {
  if (typeof line1Raw !== 'string') fail('INVALID_CONTACTS', 'Вкажи нікнейм у рядку 1.');
  const line1 = sanitizeText(line1Raw, { singleLine: true }).trim().replace(/\s+/gu, ' ');
  if (!line1 || line1.length > 80) {
    fail('INVALID_CONTACTS', 'Рядок 1 (нікнейм) має містити від 1 до 80 символів.');
  }
  if (line2Raw !== undefined && line2Raw !== null && typeof line2Raw !== 'string') {
    fail('INVALID_CONTACTS', 'Некоректний рядок 2 контакту.');
  }
  const line2 = sanitizeText(line2Raw ?? '', { singleLine: true }).trim().replace(/\s+/gu, ' ');
  if (line2.length > 120) {
    fail('INVALID_CONTACTS', 'Рядок 2 (додаткова інформація) має містити до 120 символів.');
  }
  return { line1, line2 };
}

function isObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function safeJsonParse(text) {
  return JSON.parse(text, (key, value) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      fail('INVALID_RECORD', 'Виявлено заборонений ключ у даних сховища.');
    }
    return value;
  });
}

function isTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function isCalendarDate(value) {
  return Boolean(parseDate(value));
}

function isTimeOrNull(value) {
  return value === null || (typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value));
}

function isId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

function validateCompletion(entity) {
  const completedAt = entity.completedAt ?? null;
  const history = entity.completionHistory ?? [];
  if ((completedAt !== null && !isTimestamp(completedAt)) ||
      !Array.isArray(history) || history.length > MAX_COMPLETION_HISTORY) {
    fail('INVALID_TASKS', 'Некоректна дата або історія виконання.');
  }
  const completionHistory = history.map((event) => {
    if (!isObject(event) || !isTimestamp(event.at) || typeof event.done !== 'boolean') {
      fail('INVALID_TASKS', 'Історія виконання містить некоректний запис.');
    }
    return { at: event.at, done: event.done };
  });
  const latest = completionHistory[completionHistory.length - 1];
  if ((latest && latest.done !== entity.done) ||
      completedAt !== (entity.done && latest ? latest.at : null)) {
    fail('INVALID_TASKS', 'Статус виконання не відповідає історії виконання.');
  }
  return { completedAt, completionHistory };
}

function checkCompletedSteps(task) {
  if (task.done && Array.isArray(task.steps) && task.steps.some((step) => !step.done)) {
    fail('INCOMPLETE_STEPS', 'Спочатку виконай усі кроки задачі.');
  }
}

export function transitionCompletion(entity, done, at = new Date().toISOString()) {
  if (!isObject(entity) || typeof entity.done !== 'boolean' || typeof done !== 'boolean') {
    fail('INVALID_TASKS', 'Некоректний статус виконання.');
  }
  const completion = validateCompletion(entity);
  if (entity.done === done) return { ...entity, ...completion };
  if (!isTimestamp(at)) fail('INVALID_TASKS', 'Некоректна дата виконання.');
  if (completion.completionHistory.length >= MAX_COMPLETION_HISTORY) {
    fail('INVALID_TASKS', 'Історія виконання вже містить 10 000 записів.');
  }
  const updated = {
    ...entity,
    done,
    completedAt: done ? at : null,
    completionHistory: [...completion.completionHistory, { at, done }],
  };
  checkCompletedSteps(updated);
  return updated;
}

function validateSteps(steps) {
  if (!Array.isArray(steps) || steps.length > MAX_STEPS) {
    fail('INVALID_TASKS', `Задача може містити до ${MAX_STEPS} кроків.`);
  }
  const ids = new Set();
  return steps.map((step) => {
    if (!isObject(step) || !isId(step.id) || ids.has(step.id) || typeof step.done !== 'boolean') {
      fail('INVALID_TASKS', 'Некоректний етап задачі.');
    }
    const title = sanitizeText(step.title, { singleLine: true }).trim();
    if (!title || title.length > 500) {
      fail('INVALID_TASKS', 'Крок задачі має містити текст до 500 символів.');
    }
    ids.add(step.id);
    return { id: step.id, title, done: step.done, ...validateCompletion(step) };
  });
}

function resolveAssignee(entity, contactsById, errorCode) {
  const delegated = Boolean(entity.delegated);
  if (!delegated) {
    return { delegated: false, contactId: null, contactLabel: '', contactSub: '' };
  }
  const rawId = entity.contactId ?? null;
  if (rawId !== null && !isId(rawId)) {
    fail(errorCode, 'Некоректний ідентифікатор контакту.');
  }
  if (contactsById) {
    if (rawId && contactsById.has(rawId)) {
      const contact = contactsById.get(rawId);
      return {
        delegated: true,
        contactId: rawId,
        contactLabel: contact.line1,
        contactSub: contact.line2,
      };
    }
    return {
      delegated: true,
      contactId: null,
      contactLabel: sanitizeText(entity.contactLabel ?? '', { singleLine: true }).trim().slice(0, 80),
      contactSub: sanitizeText(entity.contactSub ?? '', { singleLine: true }).trim().slice(0, 120),
    };
  }
  return {
    delegated: true,
    contactId: rawId,
    contactLabel: sanitizeText(entity.contactLabel ?? '', { singleLine: true }).trim().slice(0, 80),
    contactSub: sanitizeText(entity.contactSub ?? '', { singleLine: true }).trim().slice(0, 120),
  };
}

export function validateContacts(contacts = []) {
  if (!Array.isArray(contacts) || contacts.length > MAX_CONTACTS) {
    fail('INVALID_CONTACTS', `Сховище може містити до ${MAX_CONTACTS} контактів.`);
  }
  const ids = new Set();
  return contacts.map((contact) => {
    if (!isObject(contact) || !isId(contact.id) || ids.has(contact.id) ||
        !isTimestamp(contact.createdAt) || !isTimestamp(contact.updatedAt)) {
      fail('INVALID_CONTACTS', 'Некоректні дані контакту.');
    }
    const { line1, line2 } = normalizeContactFields(contact.line1, contact.line2 ?? '');
    ids.add(contact.id);
    return { id: contact.id, line1, line2, createdAt: contact.createdAt, updatedAt: contact.updatedAt };
  });
}

export function validateTasks(tasks, { enforceCompletion = false, contactsById = null } = {}) {
  if (!Array.isArray(tasks) || tasks.length > MAX_TASKS) {
    fail('INVALID_TASKS', `Сховище може містити до ${MAX_TASKS.toLocaleString('uk-UA')} задач.`);
  }
  const ids = new Set();
  const occurrenceKeys = new Set();
  return tasks.map((task) => {
    if (!isObject(task) || !isId(task.id) || ids.has(task.id) ||
        !isCalendarDate(task.date) || typeof task.done !== 'boolean' ||
        !isTimestamp(task.createdAt) || !isTimestamp(task.updatedAt)) {
      fail('INVALID_TASKS', 'Перевір назву та дату задачі.');
    }
    const title = sanitizeText(task.title).trim();
    if (!title || title.length > 500) {
      fail('INVALID_TASKS', 'Назва задачі має містити від 1 до 500 символів.');
    }
    const time = task.time ?? null;
    if (!isTimeOrNull(time)) {
      fail('INVALID_TASKS', 'Час задачі має бути у форматі ГГ:ХХ або порожнім («Протягом дня»).');
    }
    const steps = validateSteps(task.steps ?? []);
    const routineId = task.routineId ?? null;
    const occurrenceDate = task.occurrenceDate ?? null;
    if ((routineId !== null && (!isId(routineId) || routineId.length > 114)) ||
        (occurrenceDate !== null && !isCalendarDate(occurrenceDate)) ||
        ((routineId === null) !== (occurrenceDate === null))) {
      fail('INVALID_TASKS', 'Некоректний зв’язок задачі з повторенням.');
    }
    if (routineId !== null) {
      const key = `${routineId}\0${occurrenceDate}`;
      if (occurrenceKeys.has(key)) fail('INVALID_TASKS', 'Сховище містить дубль повторюваної задачі за одну дату.');
      occurrenceKeys.add(key);
    }
    if (enforceCompletion) checkCompletedSteps({ done: task.done, steps });
    const assignee = resolveAssignee(task, contactsById, 'INVALID_TASKS');
    ids.add(task.id);
    return {
      id: task.id,
      title,
      date: task.date,
      time,
      steps,
      routineId,
      occurrenceDate,
      ...assignee,
      done: task.done,
      ...validateCompletion(task),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
  });
}

export function validateRoutines(routines, { contactsById = null } = {}) {
  if (!Array.isArray(routines) || routines.length > MAX_ROUTINES) {
    fail('INVALID_ROUTINES', `Сховище може містити до ${MAX_ROUTINES} правил повторення.`);
  }
  const ids = new Set();
  return routines.map((rule) => {
    const time = rule?.time ?? null;
    if (!isObject(rule) || !isId(rule.id) || rule.id.length > 114 || ids.has(rule.id) ||
        !['daily', 'weekly', 'monthly'].includes(rule.frequency) ||
        !isCalendarDate(rule.startDate) || !isTimeOrNull(time) ||
        !isTimestamp(rule.createdAt) || !isTimestamp(rule.updatedAt) ||
        !Array.isArray(rule.steps) || rule.steps.length > MAX_STEPS ||
        !Array.isArray(rule.excludedDates) || rule.excludedDates.length > MAX_EXCLUDED_DATES) {
      fail('INVALID_ROUTINES', 'Некоректне правило повторення.');
    }
    const title = sanitizeText(rule.title).trim();
    if (!title || title.length > 500) {
      fail('INVALID_ROUTINES', 'Назва повторюваної задачі має містити до 500 символів.');
    }
    const weekdays = rule.weekdays ?? [];
    if (!Array.isArray(weekdays) || weekdays.length > 7 ||
        weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7) ||
        new Set(weekdays).size !== weekdays.length ||
        (rule.frequency === 'weekly' ? weekdays.length === 0 : weekdays.length !== 0)) {
      fail('INVALID_ROUTINES', 'Вибери дні тижня для щотижневого повторення.');
    }
    ids.add(rule.id);
    const stepIds = new Set();
    const steps = rule.steps.map((step) => {
      if (!isObject(step) || !isId(step.id) || stepIds.has(step.id)) {
        fail('INVALID_ROUTINES', 'Некоректний крок повторюваної задачі.');
      }
      const stepTitle = sanitizeText(step.title, { singleLine: true }).trim();
      if (!stepTitle || stepTitle.length > 500) {
        fail('INVALID_ROUTINES', 'Крок повторюваної задачі має містити текст до 500 символів.');
      }
      stepIds.add(step.id);
      return { id: step.id, title: stepTitle };
    });
    const excluded = new Set();
    for (const date of rule.excludedDates) {
      if (!isCalendarDate(date) || excluded.has(date)) fail('INVALID_ROUTINES', 'Некоректний список пропущених дат.');
      excluded.add(date);
    }
    const assignee = resolveAssignee(rule, contactsById, 'INVALID_ROUTINES');
    return {
      id: rule.id,
      title,
      frequency: rule.frequency,
      startDate: rule.startDate,
      time,
      ...assignee,
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt,
      steps,
      excludedDates: [...excluded].sort(),
      weekdays: [...weekdays].sort((a, b) => a - b),
    };
  });
}

export function validateFolders(folders = []) {
  if (!Array.isArray(folders) || folders.length > MAX_FOLDERS) {
    fail('INVALID_FOLDERS', `Сховище може містити до ${MAX_FOLDERS} папок.`);
  }
  const ids = new Set();
  return folders.map((folder) => {
    if (!isObject(folder) || !isId(folder.id) || ids.has(folder.id) ||
        !isTimestamp(folder.createdAt) || !isTimestamp(folder.updatedAt)) {
      fail('INVALID_FOLDERS', 'Некоректні дані папки нотаток.');
    }
    const name = normalizeFolderName(folder.name);
    ids.add(folder.id);
    return { id: folder.id, name, createdAt: folder.createdAt, updatedAt: folder.updatedAt };
  });
}

export function validateNotes(notes = [], { folderIds = null } = {}) {
  if (!Array.isArray(notes) || notes.length > MAX_NOTES) {
    fail('INVALID_NOTES', 'Сховище може містити до 5 000 нотаток.');
  }
  const ids = new Set();
  return notes.map((note) => {
    if (!isObject(note) || !isId(note.id) || ids.has(note.id) ||
        typeof note.title !== 'string' || typeof note.body !== 'string' ||
        typeof note.pinned !== 'boolean' ||
        (note.folderId !== undefined && note.folderId !== null && !isId(note.folderId)) ||
        !isTimestamp(note.createdAt) || !isTimestamp(note.updatedAt)) {
      fail('INVALID_NOTES', 'Перевір нотатку.');
    }
    const title = sanitizeText(note.title, { singleLine: true });
    const body = sanitizeText(note.body);
    if (title.length > 160 || body.length > 100000) {
      fail('INVALID_NOTES', 'Ліміт заголовка — 160 символів, тексту — 100 000.');
    }
    ids.add(note.id);
    const rawFolderId = note.folderId ?? null;
    const folderId = rawFolderId && (!folderIds || folderIds.has(rawFolderId)) ? rawFolderId : null;
    return {
      id: note.id,
      title,
      body,
      folderId,
      pinned: note.pinned,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    };
  });
}

export function validateSettings(settings = {}) {
  if (!isObject(settings)) settings = {};
  return {
    alertsEnabled: typeof settings.alertsEnabled === 'boolean' ? settings.alertsEnabled : true,
    hideOnReturn: settings.hideOnReturn === true,
  };
}

function daysInMonth(year, month) {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function datesForRule(rule, from, to) {
  if (from > to || rule.startDate > to) return [];
  const first = from > rule.startDate ? from : rule.startDate;
  const excluded = new Set(rule.excludedDates);
  const dates = [];
  const include = (date) => {
    if (date < first || date > to || excluded.has(date)) return;
    if (dates.length >= MAX_TASKS) fail('TOO_MANY_TASKS', 'Повторення створює понад 20 000 задач.');
    dates.push(date);
  };
  if (rule.frequency === 'daily' || rule.frequency === 'weekly') {
    let date = first;
    let weekday = new Date(`${first}T12:00:00.000Z`).getUTCDay() || 7;
    let remaining = Math.round((Date.parse(`${to}T12:00:00.000Z`) - Date.parse(`${first}T12:00:00.000Z`)) / 86400000);
    if (rule.frequency === 'weekly') {
      const firstOffset = Math.min(...rule.weekdays.map((day) => (day - weekday + 7) % 7));
      if (firstOffset > remaining) return dates;
      date = addDays(date, firstOffset);
      weekday = ((weekday - 1 + firstOffset) % 7) + 1;
      remaining -= firstOffset;
    }
    while (date <= to) {
      include(date);
      const increment = rule.frequency === 'daily' ? 1 : Math.min(...rule.weekdays.map((day) => (day - weekday + 7) % 7 || 7));
      if (increment > remaining) break;
      date = addDays(date, increment);
      weekday = ((weekday - 1 + increment) % 7) + 1;
      remaining -= increment;
    }
  } else {
    const anchorDay = Number(rule.startDate.slice(8));
    let [year, month] = first.slice(0, 7).split('-').map(Number);
    const endMonth = to.slice(0, 7);
    while (`${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}` <= endMonth) {
      const lastDay = daysInMonth(year, month);
      include(`${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(Math.min(anchorDay, lastDay)).padStart(2, '0')}`);
      if (year === 9999 && month === 12) break;
      if (month === 12) { month = 1; year += 1; } else month += 1;
    }
  }
  return dates;
}

export function occurrenceDates(rule, from, to) {
  if (!isCalendarDate(from) || !isCalendarDate(to)) fail('INVALID_RECURRENCE', 'Вибери коректну дату повторення.');
  return datesForRule(validateRoutines([rule])[0], from, to);
}

export function materializeRoutines(tasks, routines, throughDate, { now = new Date().toISOString() } = {}) {
  if (!isCalendarDate(throughDate)) fail('INVALID_RECURRENCE', 'Вибери коректну дату повторення.');
  if (!isTimestamp(now)) fail('INVALID_RECURRENCE', 'Некоректний час створення повторення.');
  const result = validateTasks(tasks);
  const rules = validateRoutines(routines);
  const ids = new Map(result.map((task) => [task.id, task]));
  const occurrences = new Set(
    result.filter((task) => task.routineId !== null).map((task) => `${task.routineId}\0${task.occurrenceDate}`),
  );
  for (const rule of rules) {
    for (const date of datesForRule(rule, rule.startDate, throughDate)) {
      const occurrenceKey = `${rule.id}\0${date}`;
      if (occurrences.has(occurrenceKey)) continue;
      const id = `r_${rule.id}_${date}`;
      if (ids.has(id)) fail('OCCURRENCE_CONFLICT', 'Ідентифікатор повторення вже зайнятий іншою задачею.');
      if (result.length >= MAX_TASKS) fail('TOO_MANY_TASKS', 'Повторення створює понад 20 000 задач.');
      const task = {
        id,
        title: rule.title,
        date,
        time: rule.time,
        routineId: rule.id,
        occurrenceDate: date,
        delegated: rule.delegated,
        contactId: rule.contactId,
        contactLabel: rule.contactLabel,
        contactSub: rule.contactSub,
        steps: rule.steps.map((step) => ({ ...step, done: false, completedAt: null, completionHistory: [] })),
        done: false,
        completedAt: null,
        completionHistory: [],
        createdAt: now,
        updatedAt: now,
      };
      result.push(task);
      ids.set(id, task);
      occurrences.add(occurrenceKey);
    }
  }
  return result;
}

function isPristine(task, rule) {
  return (
    !task.done &&
    task.completedAt === null &&
    task.completionHistory.length === 0 &&
    task.createdAt === task.updatedAt &&
    task.title === rule.title &&
    task.time === rule.time &&
    task.delegated === rule.delegated &&
    task.contactId === rule.contactId &&
    task.contactLabel === rule.contactLabel &&
    task.contactSub === rule.contactSub &&
    task.date === task.occurrenceDate &&
    task.steps.length === rule.steps.length &&
    task.steps.every(
      (step, index) =>
        !step.done &&
        step.completedAt === null &&
        step.completionHistory.length === 0 &&
        step.id === rule.steps[index].id &&
        step.title === rule.steps[index].title,
    )
  );
}

export function reconcileRoutine(tasks, oldRule, newRule, today) {
  if (!isCalendarDate(today)) fail('INVALID_RECURRENCE', 'Некоректна поточна дата.');
  const normalized = validateTasks(tasks);
  const previous = oldRule == null ? null : validateRoutines([oldRule])[0];
  const replacement = newRule == null ? null : validateRoutines([newRule])[0];
  if (previous && replacement && previous.id !== replacement.id) {
    fail('INVALID_RECURRENCE', 'Не можна змінювати ідентифікатор правила повторення.');
  }
  if (!previous) return normalized;
  return normalized.filter(
    (task) => task.routineId !== previous.id || task.occurrenceDate < today || !isPristine(task, previous),
  );
}

function encodeBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function decodeBase64(value, exactLength) {
  if (typeof value !== 'string' || value.length > MAX_BASE64_LENGTH ||
      value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) {
    fail('INVALID_RECORD', 'Пошкоджені дані локального сховища.');
  }
  let bytes;
  try {
    bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    fail('INVALID_RECORD', 'Пошкоджені дані локального сховища.');
  }
  if ((exactLength !== undefined && bytes.length !== exactLength) || encodeBase64(bytes) !== value) {
    fail('INVALID_RECORD', 'Пошкоджені дані локального сховища.');
  }
  return bytes;
}

function associatedData(meta) {
  return encoder.encode(JSON.stringify({
    format: FORMAT,
    version: meta.version,
    id: meta.id,
    revision: meta.revision,
    createdAt: meta.createdAt,
  }));
}

async function generateDeviceKey() {
  return getCrypto().subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptWorkspace(meta, workspace, key) {
  const crypto = getCrypto();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify({
    version: STORAGE_VERSION,
    tasks: workspace.tasks,
    routines: workspace.routines,
    notes: workspace.notes,
    folders: workspace.folders,
    contacts: workspace.contacts,
    settings: workspace.settings,
  }));
  try {
    if (plaintext.byteLength > MAX_WORKSPACE_BYTES) {
      fail('WORKSPACE_TOO_LARGE', 'Сховище перевищує 16 МБ. Скоротіть кількість або довжину записів.');
    }
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: associatedData(meta), tagLength: 128 },
      key,
      plaintext,
    );
    return {
      algorithm: 'AES-GCM',
      iv: encodeBase64(iv),
      ciphertext: encodeBase64(new Uint8Array(ciphertext)),
    };
  } finally {
    plaintext.fill(0);
  }
}

async function decryptWorkspace(record, key) {
  let plaintext;
  try {
    plaintext = await getCrypto().subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: decodeBase64(record.encrypted.iv, 12),
        additionalData: associatedData(record),
        tagLength: 128,
      },
      key,
      decodeBase64(record.encrypted.ciphertext),
    );
  } catch (error) {
    if (error instanceof StorageError) throw error;
    throw new StorageError('INVALID_RECORD', 'Не вдалося перевірити цілісність локального сховища.', { cause: error });
  }
  let data;
  try {
    data = safeJsonParse(decoder.decode(plaintext));
  } catch (error) {
    if (error instanceof StorageError) throw error;
    fail('INVALID_RECORD', 'Дані локального сховища пошкоджено.');
  } finally {
    new Uint8Array(plaintext).fill(0);
  }
  if (!isObject(data) || data.version !== record.version) {
    fail('INVALID_RECORD', 'Формат даних сховища не підтримано.');
  }
  const contacts = validateContacts(data.contacts ?? []);
  const contactsById = new Map(contacts.map((contact) => [contact.id, contact]));
  const tasks = validateTasks(data.tasks ?? [], { contactsById });
  const routines = validateRoutines(data.routines ?? [], { contactsById });
  const folders = validateFolders(data.folders ?? []);
  const folderIds = new Set(folders.map((folder) => folder.id));
  const notes = validateNotes(data.notes ?? [], { folderIds });
  const settings = validateSettings(data.settings ?? {});
  return { tasks, routines, notes, folders, contacts, settings };
}

function validateRecord(record) {
  if (!isObject(record) || record.id !== RECORD_ID ||
      !Number.isSafeInteger(record.revision) || record.revision < 1 ||
      record.format !== FORMAT || record.version !== STORAGE_VERSION ||
      !isTimestamp(record.createdAt) || !isObject(record.encrypted) ||
      record.encrypted.algorithm !== 'AES-GCM') {
    fail('INVALID_RECORD', 'Локальне сховище пошкоджено.');
  }
  decodeBase64(record.encrypted.iv, 12);
  const ciphertext = decodeBase64(record.encrypted.ciphertext);
  if (ciphertext.length < 16) fail('INVALID_RECORD', 'Дані сховища неповні.');
  return record;
}

function isCryptoKey(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    value.type === 'secret' &&
    value.extractable === false &&
    value.algorithm?.name === 'AES-GCM' &&
    value.algorithm?.length === 256 &&
    Array.isArray(value.usages) &&
    value.usages.includes('encrypt') &&
    value.usages.includes('decrypt'),
  );
}

function openDatabase() {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    let request;
    try {
      if (!globalThis.indexedDB) throw new Error('IndexedDB unavailable');
      request = globalThis.indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    } catch (error) { reject(mapStorageError(error)); return; }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(DATA_STORE)) {
        db.createObjectStore(DATA_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(KEY_STORE)) {
        db.createObjectStore(KEY_STORE, { keyPath: 'id' });
      }
    };
    let rejected = false;
    request.onblocked = () => {
      rejected = true;
      reject(new StorageError('STORAGE_BLOCKED', 'Закрийте інші вкладки додатка й повторіть спробу.'));
    };
    request.onerror = () => reject(mapStorageError(request.error));
    request.onsuccess = () => {
      const database = request.result;
      if (rejected) { database.close(); return; }
      database.onversionchange = () => { database.close(); databasePromise = undefined; };
      database.onclose = () => { databasePromise = undefined; };
      resolve(database);
    };
  }).catch((error) => { databasePromise = undefined; throw error; });
  return databasePromise;
}

async function transaction(stores, mode, run, session) {
  const database = await openDatabase();
  const sessionState = session ? getSession(session) : null;
  return new Promise((resolve, reject) => {
    let tx;
    let result;
    let failure;
    try {
      tx = database.transaction(stores, mode);
      sessionState?.transactions.add(tx);
      tx.oncomplete = () => {
        sessionState?.transactions.delete(tx);
        resolve(result);
      };
      tx.onabort = () => {
        sessionState?.transactions.delete(tx);
        const revoked = session && !sessions.has(session);
        reject(failure ?? (revoked ? new StorageError('INVALID_SESSION', 'Сесію сховища завершено.') : mapStorageError(tx.error)));
      };
      tx.onerror = (event) => { failure ??= mapStorageError(event.target?.error ?? tx.error); };
      const storeMap = Object.create(null);
      for (const name of stores) storeMap[name] = tx.objectStore(name);
      run(storeMap, (value) => { result = value; }, (error) => {
        failure = mapStorageError(error);
        tx.abort();
      });
    } catch (error) {
      failure = mapStorageError(error);
      if (tx) { try { tx.abort(); } catch { reject(failure); } }
      else reject(failure);
    }
  });
}

async function readStoredBundle() {
  return transaction([DATA_STORE, KEY_STORE], 'readonly', (stores, setResult) => {
    let record;
    let keyEntry;
    const reqRecord = stores[DATA_STORE].get(RECORD_ID);
    const reqKey = stores[KEY_STORE].get(RECORD_ID);
    reqRecord.onsuccess = () => { record = reqRecord.result; };
    reqKey.onsuccess = () => {
      keyEntry = reqKey.result;
      setResult({ record, key: keyEntry?.key ?? null });
    };
  });
}

function createSession(record, workspace, key) {
  const contacts = validateContacts(workspace.contacts ?? []);
  const contactsById = new Map(contacts.map((contact) => [contact.id, contact]));
  const folders = validateFolders(workspace.folders);
  const folderIds = new Set(folders.map((folder) => folder.id));
  const tasks = validateTasks(workspace.tasks, { contactsById });
  const routines = validateRoutines(workspace.routines, { contactsById });
  const notes = validateNotes(workspace.notes, { folderIds });
  const settings = validateSettings(workspace.settings);
  const session = {
    id: record.id,
    createdAt: record.createdAt,
    tasks,
    routines,
    notes,
    folders,
    contacts,
    settings,
    revision: record.revision,
  };
  sessions.set(session, {
    id: record.id,
    createdAt: record.createdAt,
    key,
    revision: record.revision,
    transactions: new Set(),
    pending: Promise.resolve(),
    tasks: validateTasks(tasks, { contactsById }),
    routines: validateRoutines(routines, { contactsById }),
    folders: validateFolders(folders),
    contacts: validateContacts(contacts),
    notes: validateNotes(notes, { folderIds }),
    settings: validateSettings(settings),
  });
  return session;
}

function getSession(session) {
  const state = isObject(session) && sessions.get(session);
  if (!state) fail('INVALID_SESSION', 'Сховище недоступне.');
  return state;
}

function enqueue(session, operation) {
  const state = getSession(session);
  const result = state.pending.then(() => operation(getSession(session)));
  state.pending = result.catch(() => {});
  return result;
}

export function revokeSession(session) {
  if (!isObject(session)) return;
  const state = sessions.get(session);
  sessions.delete(session);
  if (state) {
    for (const tx of state.transactions) {
      try { tx.abort(); } catch {}
    }
    state.transactions.clear();
    state.key = null;
    state.routines = [];
    state.tasks = [];
    state.notes = [];
    state.folders = [];
    state.contacts = [];
  }
  session.tasks = [];
  session.routines = [];
  session.notes = [];
  session.folders = [];
  session.contacts = [];
}

export async function openExistingSpace() {
  const { record, key } = await readStoredBundle();
  if (!record && !key) return { status: 'empty', session: null };
  if (!record || !isCryptoKey(key)) return { status: 'damaged', session: null };
  try {
    const validated = validateRecord(record);
    const workspace = await decryptWorkspace(validated, key);
    return { status: 'ready', session: createSession(validated, workspace, key) };
  } catch (error) {
    if (!(error instanceof StorageError)) throw mapStorageError(error);
    return { status: 'damaged', session: null };
  }
}

export async function createSpace() {
  const key = await generateDeviceKey();
  const createdAt = new Date().toISOString();
  const empty = {
    tasks: [],
    routines: [],
    notes: [],
    folders: [],
    contacts: [],
    settings: validateSettings(),
  };
  const meta = { id: RECORD_ID, revision: 1, version: STORAGE_VERSION, createdAt };
  const record = {
    id: RECORD_ID,
    revision: 1,
    format: FORMAT,
    version: STORAGE_VERSION,
    createdAt,
    encrypted: await encryptWorkspace(meta, empty, key),
  };
  await transaction([DATA_STORE, KEY_STORE], 'readwrite', (stores, setResult, abort) => {
    const data = stores[DATA_STORE].count();
    const keys = stores[KEY_STORE].count();
    keys.onsuccess = () => {
      if (data.result || keys.result) {
        abort(new StorageError('SPACE_EXISTS', 'Сховище вже створено.'));
        return;
      }
      stores[DATA_STORE].add(record);
      stores[KEY_STORE].add({ id: RECORD_ID, key });
    };
  });
  return createSession(record, empty, key);
}

export async function reloadSession(session, canApply = () => true) {
  getSession(session);
  return enqueue(session, async (state) => {
    const { record, key } = await readStoredBundle();
    getSession(session);
    if (!canApply()) return null;
    if (!record || !isCryptoKey(key) || record.createdAt !== state.createdAt) {
      revokeSession(session);
      fail('PROFILE_NOT_FOUND', 'Сховище було очищено.');
    }
    const validated = validateRecord(record);
    if (validated.revision === state.revision) return session;
    let workspace;
    try {
      workspace = await decryptWorkspace(validated, key);
    } catch {
      revokeSession(session);
      fail('INVALID_SESSION', 'Сховище було перестворено в іншій вкладці.');
    }
    getSession(session);
    if (!canApply()) return null;
    const contacts = validateContacts(workspace.contacts);
    const contactsById = new Map(contacts.map((contact) => [contact.id, contact]));
    const folderIds = new Set(workspace.folders.map((folder) => folder.id));
    state.key = key;
    state.createdAt = validated.createdAt;
    state.revision = validated.revision;
    state.contacts = contacts;
    state.tasks = validateTasks(workspace.tasks, { contactsById });
    state.routines = validateRoutines(workspace.routines, { contactsById });
    state.folders = validateFolders(workspace.folders);
    state.notes = validateNotes(workspace.notes, { folderIds });
    state.settings = validateSettings(workspace.settings);
    session.createdAt = validated.createdAt;
    session.revision = validated.revision;
    session.contacts = workspace.contacts;
    session.tasks = workspace.tasks;
    session.routines = workspace.routines;
    session.folders = workspace.folders;
    session.notes = workspace.notes;
    session.settings = workspace.settings;
    return session;
  });
}

export async function saveTasks(session, tasks) {
  return saveWorkspace(session, { tasks });
}

function conflict() {
  fail('CONFLICT', 'В іншій вкладці є нові зміни. Цю версію не збережено. Перевір обидві версії перед тим, як відкинути свої зміни.');
}

// Only compare normalized data. The private session arrays are replaced, never mutated.
function sameValue(a, b) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function mergeRows(before, local, latest) {
  const original = new Map(before.map((row) => [row.id, row]));
  const current = new Map(latest.map((row) => [row.id, row]));
  const changed = new Set(original.keys());
  const edits = [];
  for (const row of local) {
    if (sameValue(original.get(row.id), row)) {
      changed.delete(row.id);
    } else {
      changed.add(row.id);
      edits.push(row);
    }
  }
  // Includes deletions. Never resurrect a remotely deleted row or discard remote edits.
  for (const id of changed) {
    if (!sameValue(original.get(id), current.get(id))) conflict();
  }
  return [...edits, ...latest.filter((row) => !changed.has(row.id))];
}

export function mergeWorkspaceChanges(before, changes, latest) {
  const merged = { ...changes };
  const changed = (name) => !sameValue(before[name], latest[name]);
  // Contact order, folder names and recurrence rules have collection-wide constraints.
  for (const name of ['contacts', 'folders', 'settings', 'routines']) {
    if (changes[name] && changed(name)) conflict();
  }
  if (changes.notes) {
    merged.notes = mergeRows(before.notes, changes.notes, latest.notes);
  }
  if ((changes.tasks || changes.routines) && changed('contacts')) conflict();
  if (changes.routines && changed('tasks')) conflict();
  if (changes.tasks) {
    if (changed('routines')) conflict();
    merged.tasks = mergeRows(before.tasks, changes.tasks, latest.tasks);
  }
  return merged;
}

export async function saveWorkspace(session, workspace) {
  const before = { ...getSession(session) };
  if (!isObject(workspace)) fail('INVALID_TASKS', 'Некоректні дані сховища.');
  const changes = Object.create(null);
  if (workspace.contacts !== undefined) changes.contacts = validateContacts(workspace.contacts);
  if (workspace.tasks !== undefined) changes.tasks = validateTasks(workspace.tasks, { enforceCompletion: true });
  if (workspace.routines !== undefined) changes.routines = validateRoutines(workspace.routines);
  if (workspace.folders !== undefined) changes.folders = validateFolders(workspace.folders);
  if (workspace.notes !== undefined) changes.notes = validateNotes(workspace.notes);
  if (workspace.settings !== undefined) changes.settings = validateSettings(workspace.settings);
  if (!Object.keys(changes).length) fail('INVALID_TASKS', 'Немає даних для збереження.');

  return enqueue(session, async (state) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { record, key } = await readStoredBundle();
      getSession(session);
      if (!record || !isCryptoKey(key) || record.createdAt !== state.createdAt) {
        revokeSession(session);
        fail('PROFILE_NOT_FOUND', 'Сховище було очищено в іншому вікні.');
      }
      const validated = validateRecord(record);
      let base = state;
      if (validated.revision !== state.revision) {
        base = await decryptWorkspace(validated, key);
        getSession(session);
      }
      const pending = validated.revision === before.revision
        ? changes : mergeWorkspaceChanges(before, changes, base);
      const contacts = pending.contacts ?? base.contacts;
      const contactsById = new Map(contacts.map((contact) => [contact.id, contact]));
      const folders = pending.folders ?? base.folders;
      const folderIds = new Set(folders.map((folder) => folder.id));
      const tasks = validateTasks(pending.tasks ?? base.tasks, { enforceCompletion: pending.tasks !== undefined, contactsById });
      const routines = validateRoutines(pending.routines ?? base.routines, { contactsById });
      const notes = validateNotes(pending.notes ?? base.notes, { folderIds });
      const settings = pending.settings ?? base.settings;
      const nextRevision = validated.revision + 1;
      const meta = {
        id: RECORD_ID,
        revision: nextRevision,
        version: STORAGE_VERSION,
        createdAt: state.createdAt,
      };
      const encrypted = await encryptWorkspace(meta, { tasks, routines, notes, folders, contacts, settings }, key);
      getSession(session);

      let raceDetected = false;
      await transaction([DATA_STORE], 'readwrite', (stores, setResult, abort) => {
        const request = stores[DATA_STORE].get(RECORD_ID);
        request.onsuccess = () => {
          try {
            getSession(session);
            if (!request.result || request.result.createdAt !== state.createdAt) {
              fail('PROFILE_NOT_FOUND', 'Сховище було очищено.');
            }
            if (request.result.revision !== validated.revision) {
              raceDetected = true;
              return;
            }
            stores[DATA_STORE].put({
              id: RECORD_ID,
              revision: nextRevision,
              format: FORMAT,
              version: STORAGE_VERSION,
              createdAt: state.createdAt,
              encrypted,
            });
          } catch (error) { abort(error); }
        };
      }, session);

      if (raceDetected) continue;

      getSession(session);
      state.key = key;
      state.revision = nextRevision;
      state.contacts = validateContacts(contacts);
      state.tasks = validateTasks(tasks, { contactsById });
      state.routines = validateRoutines(routines, { contactsById });
      state.folders = validateFolders(folders);
      state.notes = validateNotes(notes, { folderIds });
      state.settings = validateSettings(settings);
      session.revision = nextRevision;
      session.contacts = contacts;
      session.tasks = tasks;
      session.routines = routines;
      session.folders = folders;
      session.notes = notes;
      session.settings = settings;
      return session;
    }
    fail('CONFLICT', 'Одночасне оновлення в кількох вкладках. Спробуй ще раз.');
  });
}

export async function deleteSpace(session) {
  const { createdAt, revision } = getSession(session);
  return enqueue(session, async () => {
    await transaction([DATA_STORE, KEY_STORE], 'readwrite', (stores, setResult, abort) => {
      const request = stores[DATA_STORE].get(RECORD_ID);
      request.onsuccess = () => {
        const record = request.result;
        if (!record || record.createdAt !== createdAt || record.revision !== revision) {
          abort(new StorageError('CONFLICT', 'Сховище змінилося. Закрий це вікно й перевір записи перед видаленням.'));
          return;
        }
        stores[DATA_STORE].delete(RECORD_ID);
        stores[KEY_STORE].delete(RECORD_ID);
      };
    }, session);
    revokeSession(session);
  });
}

export async function requestPersistence() {
  try {
    if (!globalThis.navigator?.storage?.persist) return false;
    if (await globalThis.navigator.storage.persisted?.()) return true;
    return Boolean(await globalThis.navigator.storage.persist());
  } catch { return false; }
}
