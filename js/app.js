import {
  sanitizeText,
  localToday,
  localTime,
  parseDate,
  addDays,
  safeAddDays,
  nextHalfHour,
  formatDate,
  relativeDate,
  normalizeFolderName,
  normalizeContactFields,
  transitionCompletion,
  occurrenceDates,
  materializeRoutines,
  reconcileRoutine,
  openExistingSpace,
  createSpace,
  reloadSession,
  saveTasks,
  saveWorkspace,
  deleteSpace,
  revokeSession,
  requestPersistence,
} from './store.js';

export const ALERT_MILESTONES = Object.freeze([60, 30, 10]);
const WEEKDAY_NAMES = Object.freeze(['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд']);
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
const MAIN_SCREENS = Object.freeze(['my-tasks', 'sub-tasks', 'notes']);
const SCREEN_TITLES = Object.freeze({
  'my-tasks': 'Мої задачі',
  'sub-tasks': 'Задачі підлеглим',
  notes: 'Нотатки',
});

export function noteLine(line) {
  const match = line.match(/^([ \t]*)(?:(?:(\d{1,6}[.)]|-)(?:[ \t]+|$))|(?:([•☐☑])[ \t]*))?(.*)$/su);
  const indent = match[1];
  const mark = match[2] || match[3] || '';
  const text = match[4];
  const kind = !mark ? '' : mark === '☐' || mark === '☑' ? 'check' : /\d/u.test(mark) ? 'number' : 'bullet';
  return { indent, mark, text, kind };
}

function notePrefix(kind, number) {
  if (kind === 'number') return `${number}. `;
  return kind === 'check' ? '☐ ' : '• ';
}

export function noteFormat({ value, start, end }, kind) {
  const from = value.slice(0, start).lastIndexOf('\n') + 1;
  const last = end > start && value[end - 1] === '\n' ? end - 1 : end;
  const next = value.indexOf('\n', last);
  const to = next === -1 ? value.length : next;
  const lines = value.slice(from, to).split('\n').map(noteLine);
  const remove = lines.every((line) => line.kind === kind);
  const previous = from ? noteLine(value.slice(0, from - 1).split('\n').pop()) : null;
  const first = previous?.kind === 'number' ? parseInt(previous.mark, 10) + 1 : 1;
  const replacement = lines.map((line, index) => {
    const prefix = remove ? '' : kind === 'check' && line.mark === '☑' ? '☑ ' : notePrefix(kind, first + index);
    return line.indent + prefix + line.text;
  }).join('\n');
  const caret = Math.max(from, start + replacement.length - (to - from));
  return {
    value: value.slice(0, from) + replacement + value.slice(to),
    start: start === end ? caret : from,
    end: start === end ? caret : from + replacement.length,
  };
}

export function noteContinue({ value, start, end }) {
  const left = value.slice(0, start);
  const from = left.lastIndexOf('\n') + 1;
  const line = noteLine(left.slice(from));
  if (!line.kind) return null;
  const right = value.slice(end);
  if (!line.text.trim() && !right.split('\n', 1)[0].trim()) {
    return { value: value.slice(0, from) + right, start: from, end: from };
  }
  const number = parseInt(line.mark, 10) + 1;
  const insertion = `\n${line.indent}${notePrefix(line.kind, number)}`;
  let tail = right;
  if (line.kind === 'number' && right.includes('\n')) {
    const rows = right.split('\n');
    for (let i = 1; i < rows.length; i += 1) {
      const row = noteLine(rows[i]);
      if (row.kind !== 'number' || row.indent !== line.indent) break;
      rows[i] = row.indent + notePrefix('number', number + i) + row.text;
    }
    tail = rows.join('\n');
  }
  const caret = start + insertion.length;
  return { value: left + insertion + tail, start: caret, end: caret };
}

export function upcomingAlerts(tasks, now = Date.now()) {
  if (!Number.isFinite(now)) throw new Error('Некоректний поточний час.');
  return tasks.flatMap((task) => {
    const dueDate = !task.done && task.time && TIME_RE.test(task.time) ? parseDate(task.date) : null;
    if (!dueDate) return [];
    const [hours, minutes] = task.time.split(':').map(Number);
    dueDate.setHours(hours, minutes, 0, 0);
    const dueAt = dueDate.getTime();
    const remaining = (dueAt - now) / 60000;
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 60) return [];
    const milestone = remaining <= 10 ? 10 : remaining <= 30 ? 30 : 60;
    return [{ task, dueAt, milestone, minutes: Math.ceil(remaining), schedule: `${task.id}|${task.date}|${task.time}` }];
  }).sort((a, b) => a.dueAt - b.dueAt || a.task.id.localeCompare(b.task.id));
}

export function formatRuleSummary(rule) {
  if (!rule) return 'Повтор';
  if (rule.frequency === 'daily') return 'Повтор · Щодня';
  if (rule.frequency === 'monthly') return `Повтор · ${Number(rule.startDate.slice(8))}-го щомісяця`;
  const days = rule.weekdays;
  if (days.length === 5 && days.join('') === '12345') return 'Повтор · Будні';
  return `Повтор · ${days.map((d) => WEEKDAY_NAMES[d - 1]).join(', ')}`;
}

export function routineStartDate(previous, frequency, date, { fresh, initialDate }) {
  if (!previous || fresh || date !== initialDate || date < previous.startDate) return date;
  // A short month may move an occurrence to the 28th without moving the series.
  if (frequency === 'monthly' && previous.frequency !== 'monthly') return date;
  return previous.startDate;
}

export function nextRoutineWindow(rule, date, feedEnd) {
  const from = date > rule.startDate ? date : rule.startDate;
  // Search from the selected date, even if the series starts years after the feed.
  // Expand only when all occurrences in the current window were skipped.
  for (let days = 31; ; days *= 2) {
    const end = safeAddDays(from, days) ?? '9999-12-31';
    const [first] = occurrenceDates(rule, from, end);
    if (first) return { first, through: first > feedEnd ? first : feedEnd };
    if (end === '9999-12-31') throw new Error('Для вибраних днів повтору немає доступної дати.');
  }
}

function pluralDaysLabel(days) {
  const m10 = days % 10;
  const m100 = days % 100;
  if (m10 === 1 && m100 !== 11) return `${days} доба`;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return `${days} доби`;
  return `${days} діб`;
}

function pluralRecordsLabel(count) {
  const m10 = count % 10;
  const m100 = count % 100;
  if (m10 === 1 && m100 !== 11) return `${count} запис`;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return `${count} записи`;
  return `${count} записів`;
}

function revealEditorField(field) {
  const scroller = field.closest('.creator-scroll-body, .sheet');
  if (!scroller) return;
  const box = scroller.getBoundingClientRect();
  const rect = field.getBoundingClientRect();
  if (rect.top < box.top || rect.height > box.height) {
    scroller.scrollTop += rect.top - box.top - 4;
  } else if (rect.bottom > box.bottom) {
    const padding = field.id === 'note-body' ? 16 : 4;
    scroller.scrollTop += rect.bottom - box.bottom + padding;
  }
}

class StepEditor {
  constructor({ list, input, addButton, count, status, scrollContainer, error, icon, helpId = 'step-drag-help', onChange = null, onSync = null }) {
    Object.assign(this, { list, input, addButton, count, status, scrollContainer, error, icon, helpId, onChange, onSync });
    this.steps = [];
    this.pendingId = null;
    this.drag = null;
    this.frame = null;
    addButton.addEventListener('click', () => this.add());
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        this.add();
      }
    });
    input.addEventListener('input', () => {
      if (!input.value.trim()) this.pendingId = null;
      this.updateLabels();
      this.onChange?.();
    });
    list.addEventListener('pointerdown', (event) => this.startDrag(event));
    list.addEventListener('pointermove', (event) => this.moveDrag(event));
    list.addEventListener('pointerup', (event) => {
      if (this.drag?.pointerId === event.pointerId) this.finishDrag();
    });
    list.addEventListener('pointercancel', () => this.finishDrag(true));
    list.addEventListener('lostpointercapture', () => this.finishDrag(true));
    scrollContainer.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.drag) {
        event.preventDefault();
        event.stopPropagation();
        this.finishDrag(true);
      }
    });
  }

  totalCount() {
    return this.steps.length + (this.input.value.trim() ? 1 : 0);
  }

  commitPending() {
    const title = sanitizeText(this.input.value, { singleLine: true }).trim();
    if (!title) {
      this.input.value = '';
      this.pendingId = null;
      return false;
    }
    if (this.steps.length >= 100) return false;
    const id = this.pendingId || crypto.randomUUID();
    this.pendingId = null;
    this.steps.push({ id, title, done: false, completedAt: null, completionHistory: [] });
    this.input.value = '';
    this.render();
    return true;
  }

  reset(steps = []) {
    this.finishDrag(true);
    this.steps = steps.map((step) => ({
      ...step,
      done: Boolean(step.done),
      completedAt: step.completedAt ?? null,
      completionHistory: (step.completionHistory || []).map((event) => ({ ...event })),
    }));
    this.pendingId = null;
    this.input.value = '';
    this.status.textContent = '';
    this.render();
  }

  add() {
    if (this.drag) return;
    const title = sanitizeText(this.input.value, { singleLine: true }).trim();
    if (!title) {
      this.input.focus({ preventScroll: true });
      return;
    }
    if (this.steps.length >= 100) {
      if (this.error) this.error.textContent = 'У задачі може бути не більше 100 етапів.';
      return;
    }
    const id = this.pendingId || crypto.randomUUID();
    this.pendingId = null;
    this.steps.push({ id, title, done: false, completedAt: null, completionHistory: [] });
    this.input.value = '';
    if (this.error) this.error.textContent = '';
    this.render();
    this.input.focus({ preventScroll: true });
    this.onChange?.();
    // Enter inserts a row above the still-focused input, without a focusin event.
    revealEditorField(this.input);
  }

  pruneEmptyRows() {
    const before = this.steps.length;
    this.steps = this.steps.filter((step) => sanitizeText(step.title, { singleLine: true }).trim().length > 0);
    if (this.steps.length !== before) this.render();
  }

  collect({ allowPartial = false } = {}) {
    if (!allowPartial) this.finishDrag();
    const pending = sanitizeText(this.input.value, { singleLine: true }).trim();
    let steps = this.steps.map((step) => ({
      ...step,
      title: sanitizeText(step.title, { singleLine: true }).trim(),
      completionHistory: (step.completionHistory || []).map((event) => ({ ...event })),
    }));
    if (allowPartial) {
      steps = steps.filter((step) => step.title.length > 0);
    }
    if (pending) {
      if (!this.pendingId) this.pendingId = crypto.randomUUID();
      if (!allowPartial || steps.length < 100) {
        steps.push({ id: this.pendingId, title: pending, done: false, completedAt: null, completionHistory: [] });
      }
    }
    if (steps.length > 100) throw new Error('У задачі може бути не більше 100 етапів.');
    if (!allowPartial && steps.some((step) => !step.title)) {
      throw new Error('Заповни текст кожного етапу або видали порожній етап.');
    }
    return steps;
  }

  render() {
    this.list.replaceChildren();
    for (const step of this.steps) {
      const row = document.createElement('li');
      row.dataset.stepId = step.id;
      row.className = 'step-edit-row';
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'step-drag-handle';
      handle.setAttribute('aria-describedby', this.helpId);
      handle.append(this.icon('grip'));
      handle.addEventListener('keydown', (event) => {
        if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        if (this.drag) return;
        const index = this.steps.findIndex((item) => item.id === step.id);
        const next = index + (event.key === 'ArrowUp' ? -1 : 1);
        if (next < 0 || next >= this.steps.length) return;
        const sibling = this.list.children[next];
        this.list.insertBefore(row, next < index ? sibling : sibling.nextSibling);
        this.syncOrder();
        handle.focus({ preventScroll: true });
        row.scrollIntoView({ block: 'nearest' });
        this.announce(step.id);
        this.onChange?.();
      });
      const number = document.createElement('span');
      number.className = 'step-number';
      number.setAttribute('aria-hidden', 'true');
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'form-control step-title-input';
      input.maxLength = 500;
      input.spellcheck = false;
      input.autocomplete = 'off';
      input.setAttribute('autocorrect', 'off');
      input.dataset.gramm = 'false';
      input.dataset.gramm_editor = 'false';
      input.dataset.enableGrammarly = 'false';
      input.value = step.title;
      input.addEventListener('input', () => {
        step.title = input.value;
        this.onChange?.();
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          this.input.focus({ preventScroll: true });
        }
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'step-remove-button';
      remove.dataset.stepAction = 'delete';
      remove.append(this.icon('trash'));
      remove.addEventListener('click', () => {
        if (this.drag) return;
        this.steps = this.steps.filter((item) => item.id !== step.id);
        this.render();
        this.input.focus({ preventScroll: true });
        this.onChange?.();
      });
      row.append(handle, number, input, remove);
      this.list.append(row);
    }
    this.updateLabels();
  }

  updateLabels() {
    const total = this.totalCount();
    this.count.textContent = total > 0 ? `${total} / 100` : 'Без етапів';
    this.count.className = `field-status-hint${total > 0 ? ' active-hint' : ''}`;
    [...this.list.children].forEach((row, index) => {
      row.querySelector('.step-number').textContent = String(index + 1).padStart(2, '0');
      row.querySelector('.step-title-input').setAttribute('aria-label', `Текст етапу ${index + 1}`);
      row.querySelector('.step-drag-handle').setAttribute('aria-label', `Перемістити етап ${index + 1}`);
      row.querySelector('.step-remove-button').setAttribute('aria-label', `Видалити етап ${index + 1}`);
    });
    this.onSync?.();
  }

  syncOrder() {
    const byId = new Map(this.steps.map((step) => [step.id, step]));
    this.steps = [...this.list.children].map((row) => byId.get(row.dataset.stepId));
    this.updateLabels();
  }

  announce(id) {
    const position = this.steps.findIndex((step) => step.id === id) + 1;
    this.status.textContent = `Етап переміщено на позицію ${position} з ${this.steps.length}.`;
  }

  startDrag(event) {
    const handle = event.target.closest('.step-drag-handle');
    if (!handle || this.drag || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    const row = handle.closest('[data-step-id]');
    this.drag = { pointerId: event.pointerId, row, startY: event.clientY, y: event.clientY, moved: false, original: [...this.steps] };
    this.list.setPointerCapture(event.pointerId);
  }

  moveDrag(event) {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    this.drag.y = event.clientY;
    if (!this.drag.moved && Math.abs(event.clientY - this.drag.startY) < 6) return;
    this.drag.moved = true;
    this.drag.row.classList.add('is-dragging');
    this.reorderAtPointer();
    if (!this.frame) this.frame = requestAnimationFrame(() => this.autoScroll());
  }

  reorderAtPointer() {
    if (!this.drag) return;
    const candidates = [...this.list.children].filter((row) => row !== this.drag.row);
    const before = candidates.find((row) => {
      const rect = row.getBoundingClientRect();
      return this.drag.y < rect.top + rect.height / 2;
    });
    if (this.drag.row.nextElementSibling !== (before || null)) {
      this.list.insertBefore(this.drag.row, before || null);
      this.syncOrder();
    }
  }

  autoScroll() {
    this.frame = null;
    if (!this.drag?.moved) return;
    const rect = this.scrollContainer.getBoundingClientRect();
    const distance = this.drag.y < rect.top + 64 ? -9 : this.drag.y > rect.bottom - 64 ? 9 : 0;
    if (distance) {
      this.scrollContainer.scrollTop += distance;
      this.reorderAtPointer();
    }
    this.frame = requestAnimationFrame(() => this.autoScroll());
  }

  finishDrag(cancel = false) {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = null;
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;
    drag.row.classList.remove('is-dragging');
    if (cancel) {
      this.steps = drag.original;
      const rows = new Map([...this.list.children].map((row) => [row.dataset.stepId, row]));
      this.steps.forEach((step) => this.list.append(rows.get(step.id)));
      this.updateLabels();
    } else if (drag.moved) {
      this.announce(drag.row.dataset.stepId);
      this.onChange?.();
    }
    if (this.list.hasPointerCapture(drag.pointerId)) this.list.releasePointerCapture(drag.pointerId);
    drag.row.querySelector('.step-drag-handle')?.focus({ preventScroll: true });
  }
}

class ContactReorderList {
  constructor({ list, emptyEl, hintEl, statusEl, icon, onEdit, onReorder }) {
    Object.assign(this, { list, emptyEl, hintEl, statusEl, icon, onEdit, onReorder });
    this.scrollContainer = list.closest('#feed-scroll');
    this.contacts = [];
    this.drag = null;
    this.holdTimer = null;
    this.frame = null;
    this.suppressClickUntil = 0;

    list.addEventListener('pointerdown', (event) => this.onPointerDown(event));
    list.addEventListener('pointermove', (event) => this.onPointerMove(event));
    list.addEventListener('pointerup', (event) => {
      if (this.drag?.pointerId === event.pointerId) this.finishDrag(false);
    });
    list.addEventListener('pointercancel', (event) => {
      if (this.drag?.pointerId === event.pointerId) this.finishDrag(true);
    });
    list.addEventListener('lostpointercapture', () => {
      if (this.drag?.active) this.finishDrag(false);
    });
    list.addEventListener('touchmove', (event) => {
      if (this.drag?.active) event.preventDefault();
    }, { passive: false });
    list.addEventListener('contextmenu', (event) => {
      if (this.drag) event.preventDefault();
    });
    list.addEventListener('click', (event) => {
      if (Date.now() < this.suppressClickUntil) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);
  }

  render(contacts = []) {
    this.finishDrag(true);
    this.contacts = contacts.map((c) => ({ ...c }));
    this.list.replaceChildren();
    this.emptyEl.hidden = this.contacts.length > 0;
    this.hintEl.hidden = this.contacts.length < 2;

    this.contacts.forEach((contact, idx) => {
      const row = document.createElement('li');
      row.className = 'contact-row';
      row.dataset.contactId = contact.id;

      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'contact-drag-handle';
      handle.setAttribute('aria-describedby', 'contact-drag-help');
      handle.setAttribute('aria-label', `Перемістити контакт ${idx + 1}: ${contact.line1}`);
      handle.append(this.icon('grip'));
      handle.addEventListener('keydown', (event) => {
        if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        if (this.drag) return;
        const currentIdx = [...this.list.children].indexOf(row);
        const nextIdx = currentIdx + (event.key === 'ArrowUp' ? -1 : 1);
        if (nextIdx < 0 || nextIdx >= this.list.children.length) return;
        const sibling = this.list.children[nextIdx];
        this.list.insertBefore(row, nextIdx < currentIdx ? sibling : sibling.nextSibling);
        const ids = [...this.list.children].map((item) => item.dataset.contactId);
        this.statusEl.textContent = `${contact.line1} переміщено на позицію ${nextIdx + 1}.`;
        this.onReorder?.(ids, contact.id);
      });

      const copy = document.createElement('div');
      copy.className = 'contact-copy';
      const line1 = document.createElement('strong');
      line1.className = 'contact-line1';
      line1.textContent = contact.line1;
      copy.append(line1);
      if (contact.line2) {
        const line2 = document.createElement('span');
        line2.className = 'contact-line2';
        line2.textContent = contact.line2;
        copy.append(line2);
      }
      copy.addEventListener('click', () => {
        if (Date.now() < this.suppressClickUntil) return;
        this.onEdit?.(contact);
      });

      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'contact-edit-btn';
      edit.setAttribute('aria-label', `Редагувати: ${contact.line1}`);
      edit.title = 'Редагувати';
      edit.append(this.icon('edit'));
      edit.addEventListener('click', () => this.onEdit?.(contact));

      row.append(handle, copy, edit);
      this.list.append(row);
    });
  }

  onPointerDown(event) {
    if (this.drag || !event.isPrimary || event.button !== 0 || this.contacts.length < 2) return;
    if (event.target.closest('.contact-edit-btn')) return;
    const row = event.target.closest('.contact-row');
    if (!row) return;
    const byHandle = Boolean(event.target.closest('.contact-drag-handle'));

    this.drag = {
      pointerId: event.pointerId,
      row,
      startX: event.clientX,
      startY: event.clientY,
      y: event.clientY,
      active: false,
      orderChanged: false,
      initialIds: [...this.list.children].map((el) => el.dataset.contactId),
    };

    if (byHandle) {
      event.preventDefault();
      this.activateDrag();
    } else {
      const delay = event.pointerType === 'mouse' ? 170 : 230;
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        this.activateDrag();
      }, delay);
    }
  }

  activateDrag() {
    if (!this.drag || this.drag.active) return;
    this.drag.active = true;
    this.drag.row.classList.add('is-dragging');
    try { navigator.vibrate?.(12); } catch {}
    try { this.list.setPointerCapture(this.drag.pointerId); } catch {}
  }

  onPointerMove(event) {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    this.drag.y = event.clientY;
    if (!this.drag.active) {
      const dist = Math.hypot(event.clientX - this.drag.startX, event.clientY - this.drag.startY);
      if (dist > 8) {
        clearTimeout(this.holdTimer);
        this.holdTimer = null;
        this.drag = null;
      }
      return;
    }
    event.preventDefault();
    this.reorderAtPointer();
    if (!this.frame) this.frame = requestAnimationFrame(() => this.autoScroll());
  }

  reorderAtPointer() {
    if (!this.drag?.active) return;
    const candidates = [...this.list.children].filter((row) => row !== this.drag.row);
    const before = candidates.find((row) => {
      const rect = row.getBoundingClientRect();
      return this.drag.y < rect.top + rect.height / 2;
    });
    if (this.drag.row.nextElementSibling !== (before || null)) {
      this.list.insertBefore(this.drag.row, before || null);
      const nowIds = [...this.list.children].map((el) => el.dataset.contactId);
      this.drag.orderChanged = nowIds.join(',') !== this.drag.initialIds.join(',');
    }
  }

  autoScroll() {
    this.frame = null;
    if (!this.drag?.active) return;
    const bounds = this.scrollContainer.getBoundingClientRect();
    const delta = this.drag.y < bounds.top + 44 ? -8 : this.drag.y > bounds.bottom - 44 ? 8 : 0;
    if (delta) {
      this.scrollContainer.scrollTop += delta;
      this.reorderAtPointer();
    }
    this.frame = requestAnimationFrame(() => this.autoScroll());
  }

  finishDrag(cancel = false) {
    clearTimeout(this.holdTimer);
    this.holdTimer = null;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = null;
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;
    drag.row.classList.remove('is-dragging');
    try {
      if (this.list.hasPointerCapture(drag.pointerId)) this.list.releasePointerCapture(drag.pointerId);
    } catch {}
    if (drag.active) {
      this.suppressClickUntil = Date.now() + 360;
    }
    if (cancel && drag.orderChanged) {
      const byId = new Map([...this.list.children].map((el) => [el.dataset.contactId, el]));
      drag.initialIds.forEach((id) => {
        const el = byId.get(id);
        if (el) this.list.append(el);
      });
      return;
    }
    if (!cancel && drag.active && drag.orderChanged) {
      const orderedIds = [...this.list.children].map((el) => el.dataset.contactId);
      const pos = orderedIds.indexOf(drag.row.dataset.contactId) + 1;
      this.statusEl.textContent = `Позицію змінено на ${pos} з ${orderedIds.length}.`;
      this.onReorder?.(orderedIds, drag.row.dataset.contactId);
    }
  }
}

class CustomDropdown {
  constructor({ root, trigger, menu, titleEl, subEl = null, badgeEl = null, icon, scrollContainer = null, onChange = null }) {
    Object.assign(this, { root, trigger, menu, titleEl, subEl, badgeEl, icon, scrollContainer, onChange });
    this.options = [];
    this.value = '';
    this.isOpen = false;
    this.disabled = false;

    trigger.addEventListener('click', () => {
      if (this.disabled) return;
      if (this.isOpen) this.close();
      else this.open();
    });
    trigger.addEventListener('keydown', (event) => {
      if (this.disabled) return;
      if (event.key === 'Escape' && this.isOpen) {
        event.preventDefault();
        event.stopPropagation();
        this.close(true);
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (!this.isOpen) this.open();
        this.focusOption(event.key === 'ArrowDown' ? 0 : -1);
      }
    });
    menu.addEventListener('keydown', (event) => {
      if (!this.isOpen) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.close(true);
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const items = [...this.menu.querySelectorAll('.dropdown-option')];
        if (!items.length) return;
        const cur = items.indexOf(document.activeElement);
        const next = cur === -1 ? 0 : (cur + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      }
    });
    document.addEventListener('pointerdown', (event) => {
      if (this.isOpen && !this.root.contains(event.target)) {
        this.close(false);
      }
    }, true);
  }

  setDisabled(disabled) {
    this.disabled = Boolean(disabled);
    this.trigger.disabled = this.disabled;
    if (this.disabled && this.isOpen) this.close(false);
  }

  setOptions(options, selectedValue = '', emptyHint = '') {
    this.options = options.map((opt) => ({ ...opt }));
    const hasMatch = this.options.some((opt) => opt.value === selectedValue);
    this.value = hasMatch ? selectedValue : (this.options[0]?.value ?? '');
    this.renderMenu(emptyHint);
    this.syncTrigger();
  }

  setValue(nextValue) {
    if (!this.options.some((opt) => opt.value === nextValue)) return;
    this.value = nextValue;
    [...this.menu.querySelectorAll('.dropdown-option')].forEach((btn) => {
      btn.setAttribute('aria-selected', String(btn.dataset.value === this.value));
    });
    this.syncTrigger();
  }

  syncTrigger() {
    const selected = this.options.find((opt) => opt.value === this.value) || this.options[0] || { title: '', sub: '', danger: false };
    this.titleEl.textContent = selected.title;
    if (this.subEl) {
      this.subEl.textContent = selected.sub || '';
      this.subEl.hidden = !selected.sub;
    }
    if (this.badgeEl) {
      const hasBadge = selected.badge !== undefined && selected.badge !== '';
      this.badgeEl.textContent = hasBadge ? String(selected.badge) : '';
      this.badgeEl.hidden = !hasBadge;
    }
    this.trigger.classList.toggle('is-unassigned', Boolean(selected.danger));
  }

  renderMenu(emptyHint = '') {
    this.menu.replaceChildren();
    for (const opt of this.options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `dropdown-option${opt.danger ? ' is-danger-opt' : ''}`;
      btn.setAttribute('role', 'option');
      btn.dataset.value = opt.value;
      btn.setAttribute('aria-selected', String(opt.value === this.value));

      const copy = document.createElement('span');
      copy.className = 'dropdown-opt-copy';
      const title = document.createElement('span');
      title.className = 'dropdown-opt-title';
      title.textContent = opt.title;
      copy.append(title);
      if (opt.sub) {
        const sub = document.createElement('span');
        sub.className = 'dropdown-opt-sub';
        sub.textContent = opt.sub;
        copy.append(sub);
      }

      const right = document.createElement('span');
      right.className = 'dropdown-opt-right';
      if (opt.badge !== undefined && opt.badge !== '') {
        const badge = document.createElement('span');
        badge.className = 'dropdown-opt-badge';
        badge.textContent = String(opt.badge);
        right.append(badge);
      }
      right.append(this.icon('check', 'icon dropdown-opt-check'));
      btn.append(copy, right);
      btn.addEventListener('click', () => {
        const changed = this.value !== opt.value;
        this.setValue(opt.value);
        this.close(true);
        if (changed) this.onChange?.(this.value);
      });
      this.menu.append(btn);
    }
    if (emptyHint) {
      const hint = document.createElement('p');
      hint.className = 'dropdown-empty-hint';
      hint.textContent = emptyHint;
      this.menu.append(hint);
    }
  }

  open() {
    if (this.isOpen || this.disabled) return;
    this.isOpen = true;
    this.menu.hidden = false;
    this.trigger.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => {
      const activeOpt = this.menu.querySelector('[aria-selected="true"]');
      activeOpt?.scrollIntoView({ block: 'nearest' });
      if (this.scrollContainer) {
        this.menu.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  close(restoreFocus = false) {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.menu.hidden = true;
    this.trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.trigger.focus({ preventScroll: true });
  }

  focusOption(index) {
    const items = [...this.menu.querySelectorAll('.dropdown-option')];
    if (!items.length) return;
    const selected = items.find((el) => el.dataset.value === this.value);
    if (selected && index === 0) {
      selected.focus();
      return;
    }
    const target = index < 0 ? items[items.length - 1] : items[0];
    target?.focus();
  }
}

function scrubWindowContext() {
  try {
    if (window.name) window.name = '';
  } catch {}
  try {
    if (location.search || location.hash) {
      history.replaceState(null, '', location.pathname);
    }
  } catch {}
}

function isEmbeddedFrame() {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function initApp() {
  const framed = isEmbeddedFrame();
  scrubWindowContext();

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];

  if (framed) {
    $('#welcome-view').hidden = false;
    $('#welcome-controls').hidden = true;
    $('#welcome-title').textContent = 'ДОСТУП ОБМЕЖЕНО';
    $('.welcome-intro').textContent = 'З міркувань кібербезпеки додаток не працює у вбудованих фреймах (iframe). Відкрий його в окремій вкладці або як PWA.';
    $('#create-space-button').disabled = true;
    return;
  }

  const timeFormatter = new Intl.DateTimeFormat('uk-UA', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const noteDateFormatter = new Intl.DateTimeFormat('uk-UA', { day: 'numeric', month: 'short', year: 'numeric' });
  const todayFullFormatter = new Intl.DateTimeFormat('uk-UA', { weekday: 'long', day: 'numeric', month: 'long' });
  const completionFormatter = new Intl.DateTimeFormat('uk-UA', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });

  const tabId = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());
  let session = null;
  let storageDamaged = false;
  let currentScreen = 'my-tasks';
  let lastMainScreen = 'my-tasks';
  let activeFolderId = 'all';
  let doneFilter = 'all';
  let noteLimit = 60;
  let doneLimit = 60;
  let myTimelineDays = 7;
  let subTimelineDays = 7;
  let myRevealDate = null;
  let subRevealDate = null;
  let generatedThrough = null;
  let detailTaskId = null;
  let historyLimit = 100;
  let editingFolderId = null;
  let onFolderCreatedCallback = null;
  let editingContactId = null;
  let confirmAction = null;
  let confirmSecondaryAction = null;
  let confirmRequiresAck = false;
  let busy = false;
  let syncPending = false;
  let toastTimer;
  let lastUpdateCheck = 0;
  let deferredInstall = null;
  let offlineReady = false;
  let updateWaiting = false;
  let reloadingForUpdate = false;
  let registration = null;
  let channel;
  let lastToday = localToday();
  let sessionEpoch = 0;
  let repairWarning = '';

  let taskSlot = null;
  let noteSlot = null;
  let taskDebounceTimer = null;
  let taskDeadlineTimer = null;
  let noteDebounceTimer = null;
  let noteDeadlineTimer = null;
  let saveChain = Promise.resolve();
  let closingTask = false;
  let closingNote = false;
  let noteReading = false;
  let noteBeforeSnap = null;

  const seenAlertKeys = new Set();
  let alertNotices = [];
  let alertCheckRunning = false;

  try { channel = new BroadcastChannel('na-kontroli-beta-sync'); } catch {}

  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => {
    if (!event.target?.closest?.('input, textarea')) event.preventDefault();
  });

  function updateConcealment() {
    document.documentElement.classList.toggle('app-concealed', document.hidden);
  }
  updateConcealment();

  const privacyCover = $('#privacy-cover');
  function concealOnLeave() {
    document.documentElement.classList.add('app-concealed');
    if (session?.settings.hideOnReturn && !privacyCover.open) privacyCover.showModal();
    if (hasUnsavedChanges()) flushAllDialogs().catch(() => {});
  }
  privacyCover.addEventListener('cancel', (event) => event.preventDefault());
  $('#show-workspace').addEventListener('click', () => privacyCover.close());

  function icon(name, className = 'icon') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  }

  function isoWeekday(dateStr) {
    const parsed = parseDate(dateStr);
    const day = parsed ? parsed.getDay() : new Date().getDay();
    return day || 7;
  }

  function completionTime(at) {
    const time = document.createElement('time');
    time.dateTime = at;
    time.textContent = completionFormatter.format(new Date(at));
    return time;
  }

  function renderCompletion(container, entity) {
    container.replaceChildren();
    if (entity.completedAt) container.append(document.createTextNode('Виконано '), completionTime(entity.completedAt));
    else container.textContent = 'Час виконання не зафіксовано';
  }

  function hasIncompleteSteps(task) {
    return task.steps.some((step) => !step.done);
  }

  function repairIncompleteTasks(tasks, at) {
    return tasks.map((task) => (
      task.done && hasIncompleteSteps(task)
        ? { ...transitionCompletion(task, false, at), updatedAt: at }
        : task
    ));
  }

  function notifyChange() {
    try { channel?.postMessage({ type: 'workspace-updated', tabId }); } catch {}
  }

  async function saveTaskChanges(tasks, routines = null) {
    const active = session;
    if (!active) return;
    const repaired = repairIncompleteTasks(tasks, new Date().toISOString());
    if (routines !== null) await saveWorkspace(active, { tasks: repaired, routines });
    else await saveTasks(active, repaired);
    if (active === session) {
      notifyChange();
      repairWarning = '';
      $('#storage-repair-note').textContent = '';
      $('#storage-repair-note').hidden = true;
    }
  }

  function toast(message, error = false) {
    clearTimeout(toastTimer);
    $('#toast').textContent = message;
    $('#toast').classList.toggle('error', error);
    $('#toast').hidden = false;
    toastTimer = setTimeout(() => { $('#toast').hidden = true; }, error ? 6500 : 3000);
  }

  // A software keyboard can shrink and pan the visual viewport without resizing
  // the layout viewport. Keep the page still and fit only dialogs to that area.
  const viewport = window.visualViewport;
  let panelFrame = 0;

  function syncPanelViewport() {
    panelFrame = 0;
    if (viewport && Math.abs(viewport.scale - 1) > 0.01) return;
    const height = viewport?.height || window.innerHeight;
    if (height <= 0) return;
    const root = document.documentElement;
    const inset = window.innerHeight - height;
    // Leave ordinary resizing and rotation to CSS, including in background tabs.
    if (inset > 1) root.style.setProperty('--panel-height', height + 'px');
    else root.style.removeProperty('--panel-height');
    if (inset > 100) root.style.setProperty('--panel-bottom-safe', '0px');
    else root.style.removeProperty('--panel-bottom-safe');
    const top = Math.max(0, viewport?.offsetTop || 0);
    if (top) root.style.setProperty('--panel-top', top + 'px');
    else root.style.removeProperty('--panel-top');

    const field = document.activeElement;
    if (!field?.matches('dialog[open] input, dialog[open] textarea')) return;
    revealEditorField(field);
  }

  function schedulePanelViewport() {
    if (!panelFrame) panelFrame = requestAnimationFrame(syncPanelViewport);
  }

  viewport?.addEventListener('resize', schedulePanelViewport);
  viewport?.addEventListener('scroll', schedulePanelViewport);
  window.addEventListener('resize', schedulePanelViewport);
  window.addEventListener('pageshow', schedulePanelViewport);
  document.addEventListener('focusin', (event) => {
    if (event.target.matches('dialog input, dialog textarea')) schedulePanelViewport();
  });
  syncPanelViewport();

  function presentDialog(dialog, target) {
    // Give showModal its intended focus target before the browser starts panning.
    target?.setAttribute('autofocus', '');
    dialog.showModal();
    target?.removeAttribute('autofocus');
    if (target && document.activeElement !== target) target.focus({ preventScroll: true });
  }

  function showDialog(id, focusId) {
    const dialog = $(id);
    if (dialog.open) return;
    const error = dialog.querySelector('.form-error');
    if (error) error.textContent = '';
    presentDialog(dialog, focusId ? $(focusId) : null);
  }

  function closeDialog(dialog) {
    if (busy || !dialog) return;
    if (dialog.id === 'task-params-dialog') {
      closeTaskParamsDialog();
      return;
    }
    if (dialog.id === 'task-dialog') {
      closeTaskDialog();
      return;
    }
    if (dialog.id === 'note-dialog') {
      closeNoteDialog();
      return;
    }
    dialog.close();
  }

  function hasUnsavedChanges() {
    const taskDirty = Boolean(taskSlot && (taskSlot.revision !== taskSlot.committed || taskSlot.invalid));
    const noteDirty = Boolean(noteSlot && noteSlot.revision !== noteSlot.committed);
    return taskDirty || noteDirty;
  }

  const taskDialog = $('#task-dialog');
  const taskScrollBody = $('#task-scroll-body');
  const taskStatusEl = $('#task-save-status');
  const taskParamsDialog = $('#task-params-dialog');
  const taskParamsScrollBody = $('#task-params-scroll-body');
  const taskParamsStatusEl = $('#task-params-save-status');
  const noteDialog = $('#note-dialog');
  const noteScrollBody = $('#note-scroll-body');
  const noteStatusEl = $('#note-save-status');
  const detailScroll = $('#detail-scroll-body');
  const doneDialog = $('#done-dialog');
  const doneScroll = $('#done-scroll-body');
  const doneTabs = $$('#done-filter-bar [data-done-filter]');

  const contactDropdown = new CustomDropdown({
    root: $('#task-contact-dropdown'),
    trigger: $('#task-contact-trigger'),
    menu: $('#task-contact-menu'),
    titleEl: $('#task-contact-label'),
    subEl: $('#task-contact-sub'),
    icon,
    scrollContainer: taskScrollBody,
    onChange: () => {
      renderAssigneeStatus();
      scheduleTaskSave();
    },
  });

  const notesFilterDropdown = new CustomDropdown({
    root: $('#notes-filter-dropdown'),
    trigger: $('#notes-filter-trigger'),
    menu: $('#notes-filter-menu'),
    titleEl: $('#notes-filter-label'),
    badgeEl: $('#notes-filter-count'),
    icon,
    onChange: (val) => {
      activeFolderId = val || 'all';
      noteLimit = 60;
      renderNotes();
    },
  });

  const folderDropdown = new CustomDropdown({
    root: $('#note-folder-dropdown'),
    trigger: $('#note-folder-trigger'),
    menu: $('#note-folder-menu'),
    titleEl: $('#note-folder-label'),
    icon,
    scrollContainer: noteScrollBody,
    onChange: () => scheduleNoteSave(),
  });

  const taskSteps = new StepEditor({
    list: $('#steps-edit-list'),
    input: $('#step-title'),
    addButton: $('#add-step-button'),
    count: $('#step-count'),
    status: $('#step-reorder-status'),
    scrollContainer: taskParamsScrollBody,
    error: $('#task-params-error'),
    icon,
    onSync: () => {
      syncStepsCollapseBtn();
      renderTaskParamsSummary();
    },
    onChange: () => {
      renderTaskStepsUI();
      renderTaskParamsSummary();
      scheduleTaskSave();
    },
  });

  const contactsReorder = new ContactReorderList({
    list: $('#contacts-list'),
    emptyEl: $('#contacts-empty'),
    hintEl: $('#contacts-hint'),
    statusEl: $('#contact-reorder-status'),
    icon,
    onEdit: (contact) => openContactDialog(contact),
    onReorder: (orderedIds, movedId) => {
      if (!session || busy) return;
      work(null, async () => {
        const byId = new Map(session.contacts.map((c) => [c.id, c]));
        const nextContacts = orderedIds.map((id) => byId.get(id)).filter(Boolean);
        if (nextContacts.length !== session.contacts.length) return;
        await saveWorkspace(session, { contacts: nextContacts });
        notifyChange();
        renderSpace();
        if (movedId) {
          $$('#contacts-list .contact-row').find((r) => r.dataset.contactId === movedId)
            ?.querySelector('.contact-drag-handle')?.focus({ preventScroll: true });
        }
        toast('Послідовність контактів збережено');
      });
    },
  });

  function setTaskStatus(text, variant = '') {
    if (variant === 'saved' || text === 'Автозбереження') $('#discard-task').hidden = true;
    const cls = `creator-save-status${variant ? ` ${variant}` : ''}`;
    taskStatusEl.textContent = text;
    taskStatusEl.className = cls;
    taskParamsStatusEl.textContent = text;
    taskParamsStatusEl.className = cls;
  }

  function populateContactSelect(selectedId = '', archivedLabel = '', archivedSub = '') {
    const contacts = session?.contacts || [];
    const options = [
      { value: '', title: 'Без виконавця', sub: '', danger: true },
    ];
    if (!selectedId && archivedLabel) {
      options.push({ value: '__archived__', title: archivedLabel, sub: archivedSub || '', danger: false });
    }
    for (const contact of contacts) {
      options.push({ value: contact.id, title: contact.line1, sub: contact.line2 || '', danger: false });
    }
    const targetVal = selectedId && contacts.some((c) => c.id === selectedId)
      ? selectedId
      : (!selectedId && archivedLabel ? '__archived__' : '');
    const emptyHint = contacts.length === 0 ? 'Книга підлеглих порожня — додай осіб у Просторі.' : '';
    contactDropdown.setOptions(options, targetVal, emptyHint);
    renderAssigneeStatus();
  }

  function renderAssigneeStatus() {
    if (!taskSlot?.delegated) return;
    const status = $('#assignee-status');
    const val = contactDropdown.value;
    if (val === '__archived__') {
      status.textContent = taskSlot.fallbackSub || 'Виконавця призначено';
      status.className = 'field-status-hint active-hint';
      return;
    }
    const contact = session?.contacts.find((c) => c.id === val) || null;
    if (contact) {
      status.textContent = contact.line2 || 'Виконавця призначено';
      status.className = 'field-status-hint active-hint';
    } else {
      status.textContent = 'Без виконавця';
      status.className = 'field-status-hint warn-hint';
    }
  }

  function updateTaskRelativeDate() {
    const val = $('#task-date').value;
    $('#date-relative').textContent = parseDate(val) ? relativeDate(val) : '';
  }

  function repeatSummaryInfo() {
    if (!taskSlot?.repeatEnabled) {
      return { label: 'Без повтору', active: false, warn: false };
    }
    if (taskSlot.repeatMonthly) {
      const rule = session?.routines.find((item) => item.id === taskSlot.routineId);
      const d = parseDate(routineStartDate(rule, 'monthly', $('#task-date').value, taskSlot));
      return { label: d ? `Щомісяця · ${d.getDate()}-го` : 'Щомісяця', active: true, warn: false };
    }
    const sorted = [...taskSlot.weekdays].sort((a, b) => a - b);
    const presetKey = sorted.join('');
    if (sorted.length === 7) return { label: 'Щодня', active: true, warn: false };
    if (sorted.length === 0) return { label: 'Обери дні тижня', active: false, warn: true };
    if (presetKey === '12345') return { label: 'Будні · Пн–Пт', active: true, warn: false };
    return { label: sorted.map((d) => WEEKDAY_NAMES[d - 1]).join(', '), active: true, warn: false };
  }

  function syncStepsCollapseBtn() {
    const expanded = Boolean(taskSlot?.stepsExpanded);
    const total = taskSteps.totalCount();
    $('#collapse-steps-btn').hidden = !expanded || total > 0;
  }

  function renderTaskStepsUI() {
    const total = taskSteps.totalCount();
    if (taskSlot && total > 0) taskSlot.stepsExpanded = true;
    const expanded = Boolean(taskSlot?.stepsExpanded) || total > 0;
    $('#add-steps-btn').hidden = expanded;
    $('#steps-picker-box').hidden = !expanded;
    syncStepsCollapseBtn();
  }

  function renderTaskParamsSummary() {
    const hint = $('#task-params-hint');
    const values = [];
    let warn = false;
    if (taskSlot?.timeEnabled) {
      const time = $('#task-time').value;
      warn = !TIME_RE.test(time);
      values.push(warn ? 'Час не вказано' : time);
    }
    if (taskSlot && taskSteps.totalCount()) values.push(`Етапи: ${taskSteps.totalCount()}`);
    if (taskSlot?.repeatEnabled) {
      const info = repeatSummaryInfo();
      values.push(info.label);
      warn ||= info.warn;
    }
    hint.textContent = values.length ? values.join(' · ') : 'Час · Етапи · Повтор';
    hint.classList.toggle('warn-hint', warn);
  }

  function renderTaskTimeUI() {
    const enabled = Boolean(taskSlot?.timeEnabled);
    $('#add-time-btn').hidden = enabled;
    $('#time-picker-row').hidden = !enabled;
    const status = $('#time-status');
    status.textContent = enabled ? ($('#task-time').value || 'Точний час') : 'Протягом дня';
    status.className = `field-status-hint${enabled ? ' active-hint' : ''}`;
    renderTaskParamsSummary();
  }

  function renderTaskRepeatUI() {
    const enabled = Boolean(taskSlot?.repeatEnabled);
    $('#add-repeat-btn').hidden = enabled;
    $('#repeat-picker-box').hidden = !enabled;
    const status = $('#repeat-status');
    const info = repeatSummaryInfo();
    status.textContent = info.label;
    status.className = `field-status-hint${info.warn ? ' warn-hint' : info.active ? ' active-hint' : ''}`;

    if (enabled) {
      const monthly = Boolean(taskSlot.repeatMonthly);
      const sorted = [...taskSlot.weekdays].sort((a, b) => a - b);
      const presetKey = monthly ? 'monthly' : sorted.join('');
      $$('#repeat-picker-box [data-preset]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.preset === presetKey));
      });
      $$('#task-weekdays [data-weekday]').forEach((btn) => {
        const active = !monthly && taskSlot.weekdays.has(Number(btn.dataset.weekday));
        btn.setAttribute('aria-pressed', String(active));
      });
    }
    renderTaskParamsSummary();
  }

  function syncTaskDeleteButton() {
    $('#delete-task-button').hidden = !taskSlot;
    $('#delete-task-button').disabled = !(taskSlot?.taskSaved || taskSlot?.routineSaved);
  }

  function openCreateTask(delegated = false) {
    if (!session || taskDialog.open || noteDialog.open) return;
    notesFilterDropdown.close(false);
    closingTask = false;
    const now = new Date();
    const today = localToday(now);
    const isDelegated = Boolean(delegated);
    taskSlot = {
      fresh: true,
      delegated: isDelegated,
      fallbackLabel: '',
      fallbackSub: '',
      taskId: crypto.randomUUID(),
      taskSaved: false,
      routineId: crypto.randomUUID(),
      routineSaved: false,
      initialDate: today,
      createdAt: now.toISOString(),
      revision: 0,
      committed: 0,
      invalid: false,
      timeEnabled: false,
      stepsExpanded: false,
      repeatEnabled: false,
      repeatMonthly: false,
      weekdaysTouched: false,
      weekdays: new Set(),
    };
    $('#task-dialog-heading').textContent = isDelegated ? 'Задача підлеглому' : 'Моя задача';
    $('#task-assignee-section').hidden = !isDelegated;
    if (isDelegated) populateContactSelect('');
    $('#task-title').value = '';
    $('#task-date').value = today;
    $('#task-time').value = '';
    $('#task-panel-error').textContent = '';
    $('#task-params-error').textContent = '';
    taskSteps.reset([]);
    updateTaskRelativeDate();
    renderTaskTimeUI();
    renderTaskStepsUI();
    renderTaskRepeatUI();
    syncTaskDeleteButton();
    setTaskStatus('Автозбереження');
    presentDialog(taskDialog, $('#task-title'));
    taskScrollBody.scrollTop = 0;
  }

  function openEditTask(task) {
    if (!session || !task || taskDialog.open || noteDialog.open) return;
    notesFilterDropdown.close(false);
    closingTask = false;
    const rule = task.routineId ? session.routines.find((item) => item.id === task.routineId) : null;
    const repeatEnabled = Boolean(rule);
    const repeatMonthly = rule?.frequency === 'monthly';
    const weekdays = !rule
      ? new Set()
      : rule.frequency === 'daily'
        ? new Set([1, 2, 3, 4, 5, 6, 7])
        : rule.frequency === 'weekly'
          ? new Set(rule.weekdays)
          : new Set();
    const isDelegated = Boolean(task.delegated);

    taskSlot = {
      fresh: false,
      delegated: isDelegated,
      fallbackLabel: task.contactLabel || '',
      fallbackSub: task.contactSub || '',
      taskId: task.id,
      taskSaved: true,
      routineId: rule ? rule.id : crypto.randomUUID(),
      routineSaved: Boolean(rule),
      initialDate: task.date,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      revision: 0,
      committed: 0,
      invalid: false,
      timeEnabled: Boolean(task.time),
      stepsExpanded: task.steps.length > 0,
      repeatEnabled,
      repeatMonthly,
      weekdaysTouched: true,
      weekdays,
    };

    $('#task-dialog-heading').textContent = isDelegated ? 'Редагувати доручення' : 'Редагувати задачу';
    $('#task-assignee-section').hidden = !isDelegated;
    if (isDelegated) {
      populateContactSelect(task.contactId || '', task.contactLabel || '', task.contactSub || '');
    }
    $('#task-title').value = task.title;
    $('#task-date').value = task.date;
    $('#task-time').value = task.time || '';
    $('#task-panel-error').textContent = '';
    $('#task-params-error').textContent = '';
    taskSteps.reset(task.steps);
    updateTaskRelativeDate();
    renderTaskTimeUI();
    renderTaskStepsUI();
    renderTaskRepeatUI();
    syncTaskDeleteButton();
    setTaskStatus(`Збережено · ${timeFormatter.format(new Date(task.updatedAt))}`, 'saved');
    presentDialog(taskDialog, $('#task-title'));
    taskScrollBody.scrollTop = 0;
  }

  function scheduleTaskSave(immediate = false) {
    if (!taskSlot || !session) return;
    taskSlot.revision += 1;
    $('#task-panel-error').textContent = '';
    setTaskStatus('Збереження…');
    clearTimeout(taskDebounceTimer);
    if (immediate) {
      flushTaskSave().catch(() => {});
      return;
    }
    taskDebounceTimer = setTimeout(() => {
      flushTaskSave().catch(() => {});
    }, 280);
    if (!taskDeadlineTimer) {
      taskDeadlineTimer = setTimeout(() => {
        taskDeadlineTimer = null;
        flushTaskSave().catch(() => {});
      }, 1400);
    }
  }

  function currentSlotAssignee(slot, active) {
    if (!slot.delegated) {
      return { delegated: false, contactId: null, contactLabel: '', contactSub: '' };
    }
    const selectedId = contactDropdown.value;
    if (selectedId === '__archived__') {
      return {
        delegated: true,
        contactId: null,
        contactLabel: slot.fallbackLabel || '',
        contactSub: slot.fallbackSub || '',
      };
    }
    const contact = active.contacts.find((c) => c.id === selectedId) || null;
    return {
      delegated: true,
      contactId: contact ? contact.id : null,
      contactLabel: contact ? contact.line1 : '',
      contactSub: contact ? contact.line2 : '',
    };
  }

  function maxTimelineDays() {
    return Math.max(myTimelineDays, subTimelineDays);
  }

  function timelineEnd(days = maxTimelineDays()) {
    try { return addDays(localToday(), days - 1); } catch { return '9999-12-31'; }
  }

  async function commitTaskSlot(slot, rev) {
    const active = session;
    if (!active) return;
    const title = sanitizeText($('#task-title').value).trim();
    const date = $('#task-date').value;
    const time = slot.timeEnabled ? ($('#task-time').value || null) : null;

    if (!title) {
      if (slot.fresh) {
        if (slot.taskSaved || slot.routineSaved) {
          const oldRule = active.routines.find((r) => r.id === slot.routineId) || null;
          const nextRoutines = active.routines.filter((r) => r.id !== slot.routineId);
          let nextTasks = active.tasks.filter((t) => t.id !== slot.taskId);
          if (oldRule) nextTasks = reconcileRoutine(nextTasks, oldRule, null, oldRule.startDate);
          await saveTaskChanges(nextTasks, slot.routineSaved ? nextRoutines : null);
          slot.taskSaved = false;
          slot.routineSaved = false;
          syncTaskDeleteButton();
          renderTasks();
          renderSpace();
          checkTaskAlerts();
        }
        slot.invalid = false;
        slot.committed = rev;
        setTaskStatus('Автозбереження');
        return;
      }
      slot.invalid = true;
      slot.committed = rev;
      setTaskStatus('Введи назву задачі', 'error');
      return;
    }

    if (!parseDate(date)) {
      slot.invalid = true;
      slot.committed = rev;
      setTaskStatus('Перевір дату', 'error');
      return;
    }
    if (slot.timeEnabled && (!time || !TIME_RE.test(time))) {
      slot.invalid = true;
      slot.committed = rev;
      setTaskStatus('Перевір час', 'error');
      return;
    }
    if (slot.repeatEnabled && !slot.repeatMonthly && slot.weekdays.size === 0) {
      slot.invalid = true;
      slot.committed = rev;
      setTaskStatus('Обери дні повтору', 'error');
      return;
    }

    const now = new Date().toISOString();
    const today = localToday();
    const steps = taskSteps.collect({ allowPartial: true });
    const assignee = currentSlotAssignee(slot, active);

    if (!slot.repeatEnabled) {
      const oldRule = slot.routineSaved ? (active.routines.find((r) => r.id === slot.routineId) || null) : null;
      const nextRoutines = oldRule ? active.routines.filter((r) => r.id !== slot.routineId) : null;
      const existingTask = active.tasks.find((t) => t.id === slot.taskId) || null;
      const minCleanDate = slot.fresh && oldRule ? oldRule.startDate : (slot.initialDate < today ? slot.initialDate : today);

      let baseTasks = active.tasks.filter((t) => t.id !== slot.taskId);
      if (oldRule) {
        baseTasks = reconcileRoutine(baseTasks, oldRule, null, minCleanDate);
        baseTasks = baseTasks.filter((t) => t.routineId !== oldRule.id || t.done || t.occurrenceDate < minCleanDate);
      }

      let standaloneTask = existingTask
        ? {
          ...existingTask,
          title,
          date,
          time,
          steps,
          ...assignee,
          routineId: null,
          occurrenceDate: null,
          updatedAt: now,
        }
        : {
          id: slot.taskId,
          title,
          date,
          time,
          steps,
          ...assignee,
          done: false,
          completedAt: null,
          completionHistory: [],
          createdAt: slot.createdAt,
          updatedAt: now,
          routineId: null,
          occurrenceDate: null,
        };

      if (standaloneTask.done && hasIncompleteSteps(standaloneTask)) {
        standaloneTask = transitionCompletion(standaloneTask, false, now);
      }

      await saveTaskChanges([...baseTasks, standaloneTask], nextRoutines);
      slot.routineSaved = false;
      slot.taskSaved = true;
      slot.invalid = false;
      slot.updatedAt = now;
      slot.committed = rev;
      syncTaskDeleteButton();
      setTaskStatus(`Збережено · ${timeFormatter.format(new Date(now))}`, 'saved');
      onAfterTaskSave({ date, delegated: assignee.delegated });
      return;
    }

    const sortedDays = [...slot.weekdays].sort((a, b) => a - b);
    const frequency = slot.repeatMonthly ? 'monthly' : sortedDays.length === 7 ? 'daily' : 'weekly';
    const ruleWeekdays = frequency === 'weekly' ? sortedDays : [];
    const oldRule = active.routines.find((r) => r.id === slot.routineId) || null;
    const startDate = routineStartDate(oldRule, frequency, date, slot);

    const ruleSteps = steps.map(({ id, title: stepTitle }) => ({ id, title: stepTitle }));
    const rule = {
      id: slot.routineId,
      title,
      frequency,
      startDate,
      time,
      ...assignee,
      weekdays: ruleWeekdays,
      createdAt: oldRule?.createdAt || slot.createdAt,
      updatedAt: now,
      steps: ruleSteps,
      excludedDates: (oldRule?.excludedDates || []).filter((d) => d !== date),
    };

    if (rule.startDate < today && date >= today) {
      const existingOccDates = new Set(
        active.tasks.filter((t) => t.routineId === rule.id).map((t) => t.occurrenceDate),
      );
      const pastCandidates = occurrenceDates(rule, rule.startDate, addDays(today, -1))
        .filter((d) => !existingOccDates.has(d));
      if (pastCandidates.length) {
        rule.excludedDates = [...new Set([...rule.excludedDates, ...pastCandidates])].sort();
      }
    }

    const existingStandalone = active.tasks.find((t) => t.id === slot.taskId && t.routineId === null) || null;
    let workingTasks = active.tasks.filter((t) => !(t.id === slot.taskId && t.routineId === null));
    const effectiveFrom = slot.fresh && oldRule ? oldRule.startDate : [today, date, slot.initialDate].sort()[0];
    if (oldRule) {
      workingTasks = reconcileRoutine(workingTasks, oldRule, rule, effectiveFrom);
    }

    workingTasks = workingTasks.flatMap((t) => {
      if (t.routineId !== rule.id || t.done || t.occurrenceDate < effectiveFrom) return [t];
      const stillScheduled = occurrenceDates(rule, t.occurrenceDate, t.occurrenceDate).length > 0;
      if (!stillScheduled) return [];
      const prevSteps = new Map(t.steps.map((s) => [s.id, s]));
      const mergedSteps = rule.steps.map((rs) => {
        const prev = prevSteps.get(rs.id);
        return prev
          ? { ...prev, title: rs.title }
          : { id: rs.id, title: rs.title, done: false, completedAt: null, completionHistory: [] };
      });
      return [{
        ...t,
        title: rule.title,
        time: rule.time,
        ...assignee,
        steps: mergedSteps,
        updatedAt: now,
      }];
    });

    const { first, through } = nextRoutineWindow(rule, date, timelineEnd());
    let materialized = materializeRoutines(workingTasks, [rule], through, { now });
    if (existingStandalone) {
      const prevStandaloneSteps = new Map(existingStandalone.steps.map((s) => [s.id, s]));
      materialized = materialized.map((t) => {
        if (t.routineId !== rule.id || t.occurrenceDate !== first) return t;
        return {
          ...t,
          done: existingStandalone.done,
          completedAt: existingStandalone.completedAt,
          completionHistory: existingStandalone.completionHistory,
          steps: t.steps.map((rs) => {
            const prev = prevStandaloneSteps.get(rs.id);
            return prev ? { ...prev, title: rs.title } : rs;
          }),
          updatedAt: now,
        };
      });
    }
    const nextRoutines = [...active.routines.filter((r) => r.id !== rule.id), rule];

    await saveTaskChanges(materialized, nextRoutines);
    generatedThrough = null;
    slot.taskSaved = false;
    slot.routineSaved = true;
    slot.invalid = false;
    slot.updatedAt = now;

    const matchingOcc = session?.tasks.find((t) => t.routineId === rule.id && t.occurrenceDate === first);
    if (matchingOcc) {
      slot.taskId = matchingOcc.id;
    }

    slot.committed = rev;
    syncTaskDeleteButton();
    setTaskStatus(`Збережено · ${timeFormatter.format(new Date(now))}`, 'saved');
    onAfterTaskSave({ date: matchingOcc?.date || date, delegated: assignee.delegated });
  }

  async function flushTaskSave() {
    clearTimeout(taskDebounceTimer);
    clearTimeout(taskDeadlineTimer);
    taskDebounceTimer = null;
    taskDeadlineTimer = null;

    const run = async () => {
      const slot = taskSlot;
      const activeSession = session;
      if (!slot || !activeSession || slot.revision === slot.committed) return;
      while (slot.revision !== slot.committed && session === activeSession && taskSlot === slot) {
        await commitTaskSlot(slot, slot.revision);
      }
    };
    const next = saveChain.catch(() => {}).then(run);
    saveChain = next.catch(() => {});
    try {
      await next;
    } catch (error) {
      if (taskDialog.open) {
        $('#discard-task').hidden = false;
        if (error.code === 'CONFLICT') syncPending = true;
      }
      if (taskParamsDialog.open) {
        setTaskStatus('Помилка збереження', 'error');
        $('#task-params-error').textContent = error.message || 'Не вдалося зберегти задачу.';
      } else if (taskDialog.open) {
        setTaskStatus('Помилка збереження', 'error');
        $('#task-panel-error').textContent = error.message || 'Не вдалося зберегти задачу.';
        $('#discard-task').scrollIntoView({ block: 'nearest' });
      }
      throw error;
    }
  }

  function openTaskParamsDialog() {
    if (!taskSlot || !taskDialog.open || taskParamsDialog.open) return;
    contactDropdown.close(false);
    $('#task-params-error').textContent = '';
    $('#task-panel-error').textContent = '';
    renderTaskTimeUI();
    renderTaskStepsUI();
    renderTaskRepeatUI();
    presentDialog(taskParamsDialog, $('#task-params-heading'));
    taskParamsScrollBody.scrollTop = 0;
  }

  function validateExtraParams(errorTarget) {
    if (!taskSlot) return true;
    const time = $('#task-time').value;
    if (taskSlot.timeEnabled && !TIME_RE.test(time || '')) {
      errorTarget.textContent = 'Вкажи коректний час або натисни ✕ для режиму «Протягом дня».';
      return 'time';
    }
    if (taskSlot.repeatEnabled && !taskSlot.repeatMonthly && taskSlot.weekdays.size === 0) {
      errorTarget.textContent = 'Обери хоча б один день повторення або натисни ✕ праворуч, щоб вимкнути повтор.';
      return 'repeat';
    }
    try {
      taskSteps.collect({ allowPartial: false });
    } catch (error) {
      errorTarget.textContent = error.message;
      return 'steps';
    }
    return true;
  }

  function closeTaskParamsDialog() {
    if (!taskParamsDialog.open) return;
    if (taskSteps.commitPending()) scheduleTaskSave();
    taskSteps.pruneEmptyRows();
    if (taskSlot && taskSteps.totalCount() === 0) {
      taskSlot.stepsExpanded = false;
    }
    const check = validateExtraParams($('#task-params-error'));
    if (check !== true) {
      if (check === 'time') $('#task-time').focus();
      return;
    }
    $('#task-params-error').textContent = '';
    renderTaskStepsUI();
    renderTaskParamsSummary();
    taskParamsDialog.close();
    $('#open-task-params-btn').focus({ preventScroll: true });
  }

  function resetTaskDialog() {
    clearTimeout(taskDebounceTimer);
    clearTimeout(taskDeadlineTimer);
    taskDebounceTimer = null;
    taskDeadlineTimer = null;
    taskSlot = null;
    contactDropdown.close(false);
    taskSteps.reset([]);
    $('#task-title').value = '';
    $('#task-panel-error').textContent = '';
    $('#task-params-error').textContent = '';
    $('#task-assignee-section').hidden = true;
    renderTaskParamsSummary();
    if (taskParamsDialog.open) taskParamsDialog.close();
    if (taskDialog.open) taskDialog.close();
    drainPendingSync();
  }

  function validateTaskDialogBeforeClose() {
    if (!taskSlot) return true;
    const title = sanitizeText($('#task-title').value).trim();
    const date = $('#task-date').value;

    if (!title) {
      if (!taskSlot.fresh) {
        $('#task-panel-error').textContent = 'Введи назву задачі або видали її кнопкою нижче.';
        $('#task-title').focus({ preventScroll: true });
        return false;
      }
      return true;
    }
    if (!parseDate(date)) {
      $('#task-panel-error').textContent = 'Вибери коректну дату задачі.';
      $('#task-date').focus();
      return false;
    }
    const extraCheck = validateExtraParams($('#task-params-error'));
    if (extraCheck !== true) {
      if (!taskParamsDialog.open) {
        presentDialog(taskParamsDialog, $('#task-params-heading'));
        taskParamsScrollBody.scrollTop = 0;
      }
      if (extraCheck === 'time') $('#task-time').focus();
      return false;
    }
    return true;
  }

  async function closeTaskDialog() {
    if (!taskDialog.open || closingTask) return;
    if (taskSteps.commitPending()) scheduleTaskSave();
    taskSteps.pruneEmptyRows();
    if (!validateTaskDialogBeforeClose()) return;
    closingTask = true;
    let closeTimer = null;
    try {
      if (taskSlot && (taskSlot.revision !== taskSlot.committed || taskSlot.invalid)) {
        taskSlot.revision += 1;
        await Promise.race([
          flushTaskSave(),
          new Promise((_, reject) => {
            closeTimer = setTimeout(() => reject(new Error('Час очікування сховища вичерпано.')), 2500);
          }),
        ]);
      }
      resetTaskDialog();
    } catch (error) {
      setTaskStatus('Помилка збереження', 'error');
      if (!$('#task-panel-error').textContent) {
        $('#task-panel-error').textContent = error?.message || 'Не вдалося зберегти задачу.';
      }
    } finally {
      clearTimeout(closeTimer);
      closingTask = false;
    }
  }

  function onAfterTaskSave(meta) {
    if (!session) return;
    if (meta?.date) {
      if (meta.delegated) {
        if (meta.date > timelineEnd(subTimelineDays)) subRevealDate = meta.date;
      } else if (meta.date > timelineEnd(myTimelineDays)) {
        myRevealDate = meta.date;
      }
    }
    renderTasks();
    renderSpace();
    if (doneDialog.open) renderDoneTasks();
    checkTaskAlerts();
  }

  function syncAutoWeekdayWithDate(newDate) {
    if (!taskSlot || !taskSlot.fresh || !taskSlot.repeatEnabled || taskSlot.repeatMonthly || taskSlot.weekdaysTouched) {
      return;
    }
    if (parseDate(newDate)) {
      taskSlot.weekdays = new Set([isoWeekday(newDate)]);
    }
  }

  $('#open-task-params-btn').addEventListener('click', openTaskParamsDialog);
  $('#task-params-done-button').addEventListener('click', closeTaskParamsDialog);
  taskParamsDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    event.stopPropagation();
    closeTaskParamsDialog();
  });
  let paramsBackdropStart = false;
  taskParamsDialog.addEventListener('pointerdown', (event) => { paramsBackdropStart = event.target === taskParamsDialog; });
  taskParamsDialog.addEventListener('pointercancel', () => { paramsBackdropStart = false; });
  taskParamsDialog.addEventListener('click', (event) => {
    if (paramsBackdropStart && event.target === taskParamsDialog) closeTaskParamsDialog();
    paramsBackdropStart = false;
  });
  taskParamsDialog.addEventListener('keydown', (event) => {
    const mod = (event.metaKey || event.ctrlKey) && !event.altKey;
    if (!event.isComposing && mod && (event.code === 'KeyS' || event.key === 'Enter')) {
      event.preventDefault();
      event.stopPropagation();
      closeTaskParamsDialog();
    }
  });

  $('#add-steps-btn').addEventListener('click', () => {
    if (!taskSlot) return;
    taskSlot.stepsExpanded = true;
    $('#task-params-error').textContent = '';
    renderTaskStepsUI();
    $('#step-title').focus({ preventScroll: true });
  });

  $('#collapse-steps-btn').addEventListener('click', () => {
    if (!taskSlot || taskSteps.totalCount() > 0) return;
    taskSlot.stepsExpanded = false;
    $('#step-title').value = '';
    $('#task-params-error').textContent = '';
    renderTaskStepsUI();
    renderTaskParamsSummary();
  });

  $('#task-done-button').addEventListener('click', () => closeTaskDialog());
  taskDialog.addEventListener('cancel', (event) => {
    if (event.target !== taskDialog) return;
    event.preventDefault();
    if (contactDropdown.isOpen) {
      contactDropdown.close(true);
      return;
    }
    closeTaskDialog();
  });
  let taskBackdropStart = false;
  taskDialog.addEventListener('pointerdown', (event) => { taskBackdropStart = event.target === taskDialog; });
  taskDialog.addEventListener('pointercancel', () => { taskBackdropStart = false; });
  taskDialog.addEventListener('click', (event) => {
    if (taskBackdropStart && event.target === taskDialog) closeTaskDialog();
    taskBackdropStart = false;
  });
  taskDialog.addEventListener('keydown', (event) => {
    if (taskParamsDialog.open) return;
    const mod = (event.metaKey || event.ctrlKey) && !event.altKey;
    if (!event.isComposing && !closingTask && mod && (event.code === 'KeyS' || event.key === 'Enter')) {
      event.preventDefault();
      closeTaskDialog();
    }
  });

  $('#task-title').addEventListener('input', () => scheduleTaskSave());
  $('#task-date').addEventListener('input', () => {
    syncAutoWeekdayWithDate($('#task-date').value);
    updateTaskRelativeDate();
    if (taskSlot?.repeatEnabled) renderTaskRepeatUI();
    scheduleTaskSave();
  });
  $('#task-time').addEventListener('input', () => {
    $('#task-params-error').textContent = '';
    renderTaskTimeUI();
    scheduleTaskSave();
  });
  [$('#task-date'), $('#task-time')].forEach((input) => {
    input.addEventListener('click', () => {
      try { input.showPicker?.(); } catch {}
    });
  });

  $('#next-day-button').addEventListener('click', () => {
    try {
      const nextDate = addDays($('#task-date').value || localToday());
      $('#task-date').value = nextDate;
      syncAutoWeekdayWithDate(nextDate);
      updateTaskRelativeDate();
      if (taskSlot?.repeatEnabled) renderTaskRepeatUI();
      $('#task-panel-error').textContent = '';
      scheduleTaskSave();
    } catch (error) {
      $('#task-panel-error').textContent = error.message;
    }
  });

  $('#add-time-btn').addEventListener('click', () => {
    if (!taskSlot) return;
    taskSlot.timeEnabled = true;
    if (!$('#task-time').value) $('#task-time').value = localTime();
    $('#task-params-error').textContent = '';
    renderTaskTimeUI();
    $('#task-time').focus();
    scheduleTaskSave();
  });

  $('#clear-time-btn').addEventListener('click', () => {
    if (!taskSlot) return;
    taskSlot.timeEnabled = false;
    $('#task-time').value = '';
    $('#task-params-error').textContent = '';
    $('#task-panel-error').textContent = '';
    renderTaskTimeUI();
    scheduleTaskSave();
  });

  $('#next-time-button').addEventListener('click', () => {
    if (!taskSlot) return;
    try {
      taskSlot.timeEnabled = true;
      const next = nextHalfHour($('#task-date').value || localToday(), $('#task-time').value || localTime());
      $('#task-date').value = next.date;
      $('#task-time').value = next.time;
      syncAutoWeekdayWithDate(next.date);
      updateTaskRelativeDate();
      renderTaskTimeUI();
      if (taskSlot.repeatEnabled) renderTaskRepeatUI();
      $('#task-params-error').textContent = '';
      $('#task-panel-error').textContent = '';
      scheduleTaskSave();
    } catch (error) {
      $('#task-params-error').textContent = error.message;
    }
  });

  $('#add-repeat-btn').addEventListener('click', () => {
    if (!taskSlot) return;
    taskSlot.repeatEnabled = true;
    taskSlot.repeatMonthly = false;
    if (taskSlot.weekdays.size === 0) {
      taskSlot.weekdays = new Set([isoWeekday($('#task-date').value || localToday())]);
      taskSlot.weekdaysTouched = false;
    }
    $('#task-params-error').textContent = '';
    renderTaskRepeatUI();
    scheduleTaskSave();
  });

  $('#clear-repeat-btn').addEventListener('click', () => {
    if (!taskSlot) return;
    taskSlot.repeatEnabled = false;
    taskSlot.repeatMonthly = false;
    taskSlot.weekdaysTouched = false;
    taskSlot.weekdays.clear();
    $('#task-params-error').textContent = '';
    $('#task-panel-error').textContent = '';
    renderTaskRepeatUI();
    scheduleTaskSave();
  });

  $$('#repeat-picker-box [data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!taskSlot) return;
      const preset = btn.dataset.preset;
      taskSlot.weekdaysTouched = true;
      if (preset === 'monthly') {
        taskSlot.repeatMonthly = true;
        taskSlot.weekdays = new Set();
      } else {
        taskSlot.repeatMonthly = false;
        taskSlot.weekdays = new Set([...preset].map(Number));
      }
      $('#task-params-error').textContent = '';
      $('#task-panel-error').textContent = '';
      renderTaskRepeatUI();
      scheduleTaskSave();
    });
  });

  $$('#task-weekdays [data-weekday]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!taskSlot) return;
      const day = Number(btn.dataset.weekday);
      taskSlot.weekdaysTouched = true;
      taskSlot.repeatMonthly = false;
      if (taskSlot.weekdays.has(day)) taskSlot.weekdays.delete(day);
      else taskSlot.weekdays.add(day);
      $('#task-params-error').textContent = '';
      $('#task-panel-error').textContent = '';
      renderTaskRepeatUI();
      scheduleTaskSave();
    });
  });

  $('#delete-task-button').addEventListener('click', () => {
    if (!taskSlot || !session) return;
    const slot = taskSlot;
    if (slot.routineSaved) {
      const occTask = session.tasks.find((t) => t.id === slot.taskId && t.routineId === slot.routineId);
      askConfirm({
        title: 'Видалити повторювану задачу?',
        text: occTask && !slot.fresh
          ? 'Можеш прибрати задачу лише на цей день або повністю видалити весь повтор (виконана історія збережеться).'
          : 'Майбутні повторення зникнуть, а вже виконані задачі залишаться в історії.',
        submitLabel: 'Видалити весь повтор',
        secondaryLabel: occTask && !slot.fresh ? 'Лише на цей день' : null,
        secondaryAction: occTask && !slot.fresh ? async () => {
          await flushAllDialogs();
          const routines = session.routines.map((r) => (
            r.id === slot.routineId
              ? { ...r, excludedDates: [...new Set([...r.excludedDates, occTask.occurrenceDate])].sort(), updatedAt: new Date().toISOString() }
              : r
          ));
          await saveTaskChanges(session.tasks.filter((t) => t.id !== occTask.id), routines);
          resetTaskDialog();
          renderView();
          toast('Прибрано лише на цей день');
        } : null,
        action: async () => {
          await flushAllDialogs();
          const today = localToday();
          const oldRule = session.routines.find((r) => r.id === slot.routineId) || null;
          const nextRoutines = session.routines.filter((r) => r.id !== slot.routineId);
          let nextTasks = oldRule ? reconcileRoutine(session.tasks, oldRule, null, today) : session.tasks;
          nextTasks = nextTasks.filter((t) => t.routineId !== slot.routineId || t.done);
          await saveTaskChanges(nextTasks, nextRoutines);
          generatedThrough = null;
          resetTaskDialog();
          renderView();
          toast('Повтор видалено');
        },
      });
      return;
    }

    askConfirm({
      title: 'Видалити задачу?',
      text: 'Цю дію неможливо скасувати.',
      action: async () => {
        await flushAllDialogs();
        const task = session.tasks.find((item) => item.id === slot.taskId);
        const routines = task?.routineId
          ? session.routines.map((rule) => (
            rule.id === task.routineId
              ? { ...rule, excludedDates: [...new Set([...rule.excludedDates, task.occurrenceDate])].sort(), updatedAt: new Date().toISOString() }
              : rule
          ))
          : null;
        await saveTaskChanges(session.tasks.filter((item) => item.id !== slot.taskId), routines);
        resetTaskDialog();
        renderView();
        toast('Задачу видалено');
      },
    });
  });

  function setNoteStatus(text, variant = '') {
    if (variant === 'saved' || text === 'Автозбереження') {
      $('#copy-note').hidden = true;
      $('#discard-note').hidden = true;
    }
    noteStatusEl.textContent = text;
    noteStatusEl.className = `creator-save-status${variant ? ` ${variant}` : ''}`;
  }

  function populateFolderSelect(selectedId = null) {
    const folders = session?.folders || [];
    const current = selectedId !== undefined ? (selectedId || '') : folderDropdown.value;
    const options = [{ value: '', title: 'Без папки (в «Усіх»)', sub: '' }];
    for (const folder of folders) {
      options.push({ value: folder.id, title: folder.name, sub: '' });
    }
    const validTarget = current && folders.some((f) => f.id === current) ? current : '';
    folderDropdown.setOptions(options, validTarget);
  }

  function syncNoteFooterVisibility() {
    $('#note-footer-actions').hidden = $('#note-check-progress').hidden && $('#delete-note-button').hidden;
  }

  function syncNoteDeleteButton() {
    $('#delete-note-button').hidden = !noteSlot || noteReading;
    $('#delete-note-button').disabled = !noteSlot?.saved;
    syncNoteFooterVisibility();
  }

  function noteSnapshot() {
    const body = $('#note-body');
    return { value: body.value, start: body.selectionStart, end: body.selectionEnd };
  }

  function rememberNote(previous, typing = false) {
    if (!noteSlot || !previous) return;
    const now = performance.now();
    if (!typing || !noteSlot.typedAt || now - noteSlot.typedAt > 900 || previous.start !== noteSlot.after?.end) {
      noteSlot.past.push(previous);
      if (noteSlot.past.length > 40) noteSlot.past.shift();
    }
    noteSlot.typedAt = typing ? now : 0;
    noteSlot.future = [];
  }

  function updateNoteControls() {
    if (!noteSlot) return;
    const pinBtn = $('#note-pin-button');
    pinBtn.setAttribute('aria-pressed', String(noteSlot.pinned));
    pinBtn.title = noteSlot.pinned ? 'Відкріпити нотатку' : 'Закріпити нотатку';
    pinBtn.setAttribute('aria-label', pinBtn.title);

    const undoBtn = $('[data-note-tool="undo"]');
    const redoBtn = $('[data-note-tool="redo"]');
    if (undoBtn) undoBtn.disabled = !noteSlot.past.length;
    if (redoBtn) redoBtn.disabled = !noteSlot.future.length;

    const bodyText = $('#note-body').value;
    const total = bodyText.match(/^[ \t]*[☐☑]/gm)?.length || 0;
    const progress = $('#note-check-progress');
    progress.hidden = !total;
    if (total) {
      const done = bodyText.match(/^[ \t]*☑/gm)?.length || 0;
      progress.textContent = `Пункти ${done}/${total}`;
    }
    syncNoteFooterVisibility();
  }

  function applyNoteChange(change, record = true) {
    const body = $('#note-body');
    if (change.value.length > body.maxLength) {
      $('#note-panel-error').textContent = 'Досягнуто ліміту у 100 000 символів.';
      return;
    }
    if (record) rememberNote(noteSnapshot());
    const scroll = body.scrollTop;
    body.value = change.value;
    if (!noteReading) {
      if (document.activeElement !== body) body.focus({ preventScroll: true });
      body.setSelectionRange(change.start, change.end);
      body.scrollTop = change.end === change.value.length ? body.scrollHeight : scroll;
    }
    if (noteSlot) noteSlot.after = noteSnapshot();
    updateNoteControls();
    scheduleNoteSave();
  }

  function noteHistory(undo) {
    if (!noteSlot || noteReading) return;
    const change = (undo ? noteSlot.past : noteSlot.future).pop();
    if (!change) return;
    (undo ? noteSlot.future : noteSlot.past).push(noteSnapshot());
    noteSlot.typedAt = 0;
    applyNoteChange(change, false);
  }

  function continueNoteList() {
    const change = noteContinue(noteSnapshot());
    if (change) applyNoteChange(change);
    return Boolean(change);
  }

  function setNoteReading(reading) {
    noteReading = Boolean(reading);
    if (noteReading) folderDropdown.close(false);
    const body = $('#note-body');
    const titleInput = $('#note-title');
    const readingTitle = $('#note-reading-title');
    const readingMeta = $('#note-reading-meta');
    const review = $('#note-review');

    $('#note-mode-edit').setAttribute('aria-pressed', String(!noteReading));
    $('#note-mode-read').setAttribute('aria-pressed', String(noteReading));
    $('#note-folder-row').hidden = noteReading;
    $('#note-toolbar').hidden = noteReading;
    $('#note-paper').classList.toggle('is-reading-paper', noteReading);

    const cleanTitle = sanitizeText(titleInput.value, { singleLine: true }).trim();
    titleInput.hidden = noteReading;
    readingTitle.hidden = !noteReading || !cleanTitle;
    readingTitle.textContent = cleanTitle;

    const folderObj = noteReading && folderDropdown.value
      ? session?.folders.find((f) => f.id === folderDropdown.value)
      : null;
    readingMeta.hidden = !folderObj;
    $('#note-reading-folder-name').textContent = folderObj ? folderObj.name : '';

    body.hidden = noteReading;
    review.hidden = !noteReading;
    syncNoteDeleteButton();

    review.replaceChildren();
    if (!noteReading) return;
    if (!body.value.trim() && !cleanTitle) {
      const emptyHint = document.createElement('p');
      emptyHint.className = 'note-empty-reading';
      emptyHint.textContent = 'Нотатка порожня. Перемкни на «Писати», щоб додати текст.';
      review.append(emptyHint);
      return;
    }
    const plain = [];
    const flushPlain = () => {
      if (!plain.length) return;
      const p = document.createElement('p');
      p.textContent = plain.splice(0).join('\n');
      review.append(p);
    };
    let offset = 0;
    for (const line of body.value.split('\n')) {
      const parsed = noteLine(line);
      if (parsed.kind === 'check') {
        flushPlain();
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'note-step-btn';
        btn.dataset.checkOffset = String(offset + parsed.indent.length);
        btn.setAttribute('role', 'checkbox');
        btn.setAttribute('aria-checked', String(parsed.mark === '☑'));
        const box = document.createElement('span');
        box.className = 'note-step-box';
        box.append(icon('check'));
        const text = document.createElement('span');
        text.className = 'note-step-text';
        text.textContent = parsed.text || 'Пункт';
        btn.append(box, text);
        review.append(btn);
      } else {
        plain.push(line);
      }
      offset += line.length + 1;
    }
    flushPlain();
  }

  function toggleNoteCheck(pos, button = null) {
    const body = $('#note-body');
    const char = body.value[pos];
    if (char !== '☐' && char !== '☑') return;
    const done = char === '☑';
    const { start, end } = noteSnapshot();
    rememberNote({ value: body.value, start, end });
    body.value = `${body.value.slice(0, pos)}${done ? '☐' : '☑'}${body.value.slice(pos + 1)}`;
    if (!body.hidden) body.setSelectionRange(start, end);
    button?.setAttribute('aria-checked', String(!done));
    if (noteSlot) noteSlot.after = noteSnapshot();
    updateNoteControls();
    scheduleNoteSave();
  }

  function handleNoteTool(tool) {
    if (noteReading) return;
    if (tool === 'undo' || tool === 'redo') {
      noteHistory(tool === 'undo');
      return;
    }
    const snap = noteSnapshot();
    if (tool === 'time') {
      const stamp = `${timeFormatter.format(new Date())} — `;
      const pos = snap.start + stamp.length;
      applyNoteChange({ value: snap.value.slice(0, snap.start) + stamp + snap.value.slice(snap.end), start: pos, end: pos });
    } else if (['number', 'bullet', 'check'].includes(tool)) {
      applyNoteChange(noteFormat(snap, tool));
    }
  }

  function openCreateNote() {
    if (!session || taskDialog.open || noteDialog.open) return;
    notesFilterDropdown.close(false);
    closingNote = false;
    const nowIso = new Date().toISOString();
    const folderId = activeFolderId === 'all' ? null : activeFolderId;
    noteSlot = {
      id: crypto.randomUUID(),
      fresh: true,
      saved: false,
      pinned: false,
      createdAt: nowIso,
      revision: 0,
      committed: 0,
      past: [],
      future: [],
      typedAt: 0,
      after: { value: '', start: 0, end: 0 },
    };
    $('#note-dialog-heading').textContent = 'Нотатка';
    $('#note-title').value = '';
    $('#note-body').value = '';
    $('#note-panel-error').textContent = '';
    populateFolderSelect(folderId);
    setNoteReading(false);
    updateNoteControls();
    syncNoteDeleteButton();
    setNoteStatus('Автозбереження');
    presentDialog(noteDialog, $('#note-body'));
    noteScrollBody.scrollTop = 0;
  }

  function openEditNote(note) {
    if (!session || !note || taskDialog.open || noteDialog.open) return;
    notesFilterDropdown.close(false);
    closingNote = false;
    noteSlot = {
      id: note.id,
      original: note,
      fresh: false,
      saved: true,
      pinned: note.pinned,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
      revision: 0,
      committed: 0,
      past: [],
      future: [],
      typedAt: 0,
      after: { value: note.body, start: note.body.length, end: note.body.length },
    };
    $('#note-dialog-heading').textContent = 'Нотатка';
    $('#note-title').value = note.title;
    $('#note-body').value = note.body;
    $('#note-panel-error').textContent = '';
    populateFolderSelect(note.folderId);
    updateNoteControls();
    const startReading = Boolean(note.body.trim() || note.title.trim());
    setNoteReading(startReading);
    setNoteStatus(`Збережено · ${timeFormatter.format(new Date(note.updatedAt))}`, 'saved');
    presentDialog(noteDialog, $(startReading ? '#note-mode-edit' : '#note-body'));
    noteScrollBody.scrollTop = 0;
    if (!startReading) $('#note-body').setSelectionRange(note.body.length, note.body.length);
  }

  function scheduleNoteSave(immediate = false) {
    if (!noteSlot || !session) return;
    noteSlot.revision += 1;
    $('#note-panel-error').textContent = '';
    setNoteStatus('Збереження…');
    clearTimeout(noteDebounceTimer);
    if (immediate) {
      flushNoteSave().catch(() => {});
      return;
    }
    noteDebounceTimer = setTimeout(() => {
      flushNoteSave().catch(() => {});
    }, 280);
    if (!noteDeadlineTimer) {
      noteDeadlineTimer = setTimeout(() => {
        noteDeadlineTimer = null;
        flushNoteSave().catch(() => {});
      }, 1400);
    }
  }

  async function commitNoteSlot(slot, rev) {
    const active = session;
    if (!active) return;
    const title = sanitizeText($('#note-title').value, { singleLine: true });
    const body = sanitizeText($('#note-body').value);
    const folderId = folderDropdown.value || null;
    // Saving a new folder from the editor can also refresh the session's notes.
    // Keep comparing against the version the user actually started editing.
    if (slot.saved && JSON.stringify(slot.original) !== JSON.stringify(active.notes.find((n) => n.id === slot.id))) {
      const error = new Error('Нотатку вже змінено. Збережи свій варіант окремо або відкинь незбережені зміни.');
      error.code = 'CONFLICT';
      throw error;
    }
    const others = active.notes.filter((item) => item.id !== slot.id);

    if (!title.trim() && !body.trim() && slot.fresh) {
      if (slot.saved) {
        await saveWorkspace(active, { notes: others });
        if (active === session) notifyChange();
        slot.saved = false;
        syncNoteDeleteButton();
        renderNotes();
      }
      slot.committed = rev;
      setNoteStatus('Автозбереження');
      return;
    }

    const now = new Date().toISOString();
    const note = {
      id: slot.id,
      title,
      body,
      folderId,
      pinned: slot.pinned,
      createdAt: slot.createdAt,
      updatedAt: now,
    };
    await saveWorkspace(active, { notes: [note, ...others] });
    if (active === session) notifyChange();
    slot.saved = true;
    slot.original = active.notes.find((n) => n.id === slot.id);
    slot.updatedAt = now;
    slot.committed = rev;
    syncNoteDeleteButton();
    setNoteStatus(`Збережено · ${timeFormatter.format(new Date(now))}`, 'saved');
    renderNotes();
  }

  async function flushNoteSave() {
    clearTimeout(noteDebounceTimer);
    clearTimeout(noteDeadlineTimer);
    noteDebounceTimer = null;
    noteDeadlineTimer = null;

    const run = async () => {
      const slot = noteSlot;
      const activeSession = session;
      if (!slot || !activeSession || slot.revision === slot.committed) return;
      while (slot.revision !== slot.committed && session === activeSession && noteSlot === slot) {
        await commitNoteSlot(slot, slot.revision);
      }
    };
    const next = saveChain.catch(() => {}).then(run);
    saveChain = next.catch(() => {});
    try {
      await next;
    } catch (error) {
      if (noteDialog.open) {
        setNoteStatus('Помилка збереження', 'error');
        const conflict = error.code === 'CONFLICT';
        if (conflict) syncPending = true;
        $('#note-panel-error').textContent = conflict
          ? 'Записи змінилися в іншій вкладці. Твій текст залишився в редакторі. Можеш зберегти його окремо.'
          : error.message || 'Не вдалося зберегти нотатку.';
        $('#copy-note').hidden = !conflict;
        $('#discard-note').hidden = false;
        $('#discard-note').scrollIntoView({ block: 'nearest' });
      }
      throw error;
    }
  }

  function resetNoteDialog() {
    clearTimeout(noteDebounceTimer);
    clearTimeout(noteDeadlineTimer);
    noteDebounceTimer = null;
    noteDeadlineTimer = null;
    noteSlot = null;
    noteBeforeSnap = null;
    noteReading = false;
    folderDropdown.close(false);
    $('#note-title').value = '';
    $('#note-reading-title').textContent = '';
    $('#note-reading-title').hidden = true;
    $('#note-reading-meta').hidden = true;
    $('#note-reading-folder-name').textContent = '';
    $('#note-body').value = '';
    $('#note-review').replaceChildren();
    $('#note-panel-error').textContent = '';
    $('#note-check-progress').hidden = true;
    $('#delete-note-button').hidden = true;
    $('#note-footer-actions').hidden = true;
    if (noteDialog.open) noteDialog.close();
    drainPendingSync();
  }

  async function closeNoteDialog() {
    if (!noteDialog.open || closingNote) return;
    closingNote = true;
    let closeTimer = null;
    try {
      if (noteSlot && noteSlot.revision !== noteSlot.committed) {
        await Promise.race([
          flushNoteSave(),
          new Promise((_, reject) => {
            closeTimer = setTimeout(() => reject(new Error('Час очікування сховища вичерпано.')), 2500);
          }),
        ]);
      }
      resetNoteDialog();
    } catch (error) {
      setNoteStatus('Помилка збереження', 'error');
      if (!$('#note-panel-error').textContent) {
        $('#note-panel-error').textContent = error?.message || 'Не вдалося зберегти нотатку.';
      }
    } finally {
      clearTimeout(closeTimer);
      closingNote = false;
    }
  }

  async function flushAllDialogs() {
    clearTimeout(taskDebounceTimer);
    clearTimeout(taskDeadlineTimer);
    clearTimeout(noteDebounceTimer);
    clearTimeout(noteDeadlineTimer);
    taskDebounceTimer = null;
    taskDeadlineTimer = null;
    noteDebounceTimer = null;
    noteDeadlineTimer = null;
    if (taskSlot && taskSlot.revision !== taskSlot.committed) await flushTaskSave();
    if (noteSlot && noteSlot.revision !== noteSlot.committed) await flushNoteSave();
  }

  function resetAllDialogs() {
    resetTaskDialog();
    resetNoteDialog();
  }

  $('#copy-note').addEventListener('click', () => {
    if (!noteSlot || !session || busy) return;
    work(noteDialog, async () => {
      clearTimeout(noteDebounceTimer);
      clearTimeout(noteDeadlineTimer);
      noteDebounceTimer = noteDeadlineTimer = null;
      await saveChain;
      if (!noteSlot || noteSlot.revision === noteSlot.committed) return;
      const now = new Date().toISOString();
      const copy = {
        id: crypto.randomUUID(),
        title: sanitizeText($('#note-title').value, { singleLine: true }),
        body: sanitizeText($('#note-body').value),
        pinned: noteSlot.pinned,
        folderId: folderDropdown.value || null,
        createdAt: now, updatedAt: now,
      };
      await saveWorkspace(session, { notes: [copy, ...session.notes] });
      notifyChange();
      resetNoteDialog();
      activeFolderId = 'all';
      renderView();
      toast('Твою версію збережено окремою нотаткою');
    });
  });

  for (const kind of ['note', 'task']) {
    $(`#discard-${kind}`).addEventListener('click', () => {
      if (busy || !session) return;
      askConfirm({
        title: 'Відкинути незбережені зміни?',
        text: 'Редактор закриється. Остання збережена версія залишиться в сховищі.',
        submitLabel: 'Відкинути зміни',
        action: async () => {
          await saveChain;
          syncPending = true;
          if (kind === 'note') resetNoteDialog();
          else resetTaskDialog();
        },
      });
    });
  }

  $('#note-done-button').addEventListener('click', () => closeNoteDialog());
  noteDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (folderDropdown.isOpen) {
      folderDropdown.close(true);
      return;
    }
    closeNoteDialog();
  });
  let noteBackdropStart = false;
  noteDialog.addEventListener('pointerdown', (event) => { noteBackdropStart = event.target === noteDialog; });
  noteDialog.addEventListener('pointercancel', () => { noteBackdropStart = false; });
  noteDialog.addEventListener('click', (event) => {
    if (noteBackdropStart && event.target === noteDialog) closeNoteDialog();
    noteBackdropStart = false;
  });
  noteDialog.addEventListener('keydown', (event) => {
    const mod = (event.metaKey || event.ctrlKey) && !event.altKey;
    if (!event.isComposing && !closingNote && mod && (event.code === 'KeyS' || event.key === 'Enter')) {
      event.preventDefault();
      closeNoteDialog();
    }
  });

  const noteTitleInput = $('#note-title');
  const noteBodyInput = $('#note-body');
  noteTitleInput.addEventListener('input', () => scheduleNoteSave());
  noteTitleInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !noteReading) {
      event.preventDefault();
      noteBodyInput.focus({ preventScroll: true });
    }
  });
  $('#note-add-folder-btn').addEventListener('click', () => {
    openFolderDialog(null, (newFolderId) => {
      populateFolderSelect(newFolderId);
      scheduleNoteSave();
      $('#note-folder-trigger').focus({ preventScroll: true });
    });
  });
  $('#note-mode-edit').addEventListener('click', () => {
    if (!noteSlot || !noteReading) return;
    setNoteReading(false);
    $('#note-body').focus({ preventScroll: true });
  });
  $('#note-mode-read').addEventListener('click', () => {
    if (!noteSlot || noteReading) return;
    setNoteReading(true);
  });
  $('#note-pin-button').addEventListener('click', () => {
    if (!noteSlot) return;
    noteSlot.pinned = !noteSlot.pinned;
    updateNoteControls();
    scheduleNoteSave();
  });

  let lastListEnterAt = 0;
  noteBodyInput.addEventListener('beforeinput', (event) => {
    if (event.isComposing) return;
    if (['insertLineBreak', 'insertParagraph'].includes(event.inputType) && event.cancelable) {
      if (performance.now() - lastListEnterAt < 50 || continueNoteList()) {
        event.preventDefault();
      }
    } else if (['historyUndo', 'historyRedo'].includes(event.inputType) && event.cancelable) {
      event.preventDefault();
      noteHistory(event.inputType === 'historyUndo');
    } else {
      noteBeforeSnap = noteSnapshot();
    }
  });
  noteBodyInput.addEventListener('input', (event) => {
    if (!noteSlot) return;
    const ordinary = ['insertText', 'deleteContentBackward', 'deleteContentForward'].includes(event.inputType);
    rememberNote(noteBeforeSnap || noteSlot.after, ordinary);
    noteBeforeSnap = null;
    noteSlot.after = noteSnapshot();
    updateNoteControls();
    scheduleNoteSave();
  });
  noteBodyInput.addEventListener('keydown', (event) => {
    if (event.isComposing || closingNote) return;
    const mod = (event.metaKey || event.ctrlKey) && !event.altKey;
    if (mod && ['KeyZ', 'KeyY'].includes(event.code)) {
      event.preventDefault();
      noteHistory(event.code === 'KeyZ' && !event.shiftKey);
    } else if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      lastListEnterAt = performance.now();
      const { value, start, end } = noteSnapshot();
      applyNoteChange({ value: `${value.slice(0, start)}\n${value.slice(end)}`, start: start + 1, end: start + 1 });
    } else if (event.key === 'Enter' && continueNoteList()) {
      lastListEnterAt = performance.now();
      event.preventDefault();
    }
  });
  noteBodyInput.addEventListener('click', (event) => {
    const { value, selectionStart: pos, selectionEnd: end } = noteBodyInput;
    if (!event.detail || event.detail > 1 || pos !== end || !noteSlot) return;
    const start = value.slice(0, pos).lastIndexOf('\n') + 1;
    const prefix = value.slice(start, pos + 2).match(/^([ \t]*)[☐☑]/u);
    if (!prefix) return;
    const marker = start + prefix[1].length;
    if (pos === marker || pos === marker + 1) toggleNoteCheck(marker);
  });

  $('#note-toolbar').addEventListener('pointerdown', (event) => {
    if (document.activeElement === noteBodyInput && event.target.closest('button')) event.preventDefault();
  });
  $('#note-toolbar').addEventListener('mousedown', (event) => event.preventDefault());
  $('#note-toolbar').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-note-tool]');
    if (btn && noteSlot) handleNoteTool(btn.dataset.noteTool);
  });
  $('#note-review').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-check-offset]');
    if (btn) toggleNoteCheck(Number(btn.dataset.checkOffset), btn);
  });

  $('#delete-note-button').addEventListener('click', () => {
    if (!noteSlot?.saved || !session) return;
    const id = noteSlot.id;
    askConfirm({
      title: 'Видалити нотатку?',
      text: 'Відновити текст після видалення неможливо.',
      action: async () => {
        await flushAllDialogs();
        const remaining = session.notes.filter((note) => note.id !== id);
        await saveWorkspace(session, { notes: remaining });
        notifyChange();
        resetNoteDialog();
        renderView();
        toast('Нотатку видалено');
      },
    });
  });

  async function work(form, operation) {
    if (busy) return;
    busy = true;
    const startedAtEpoch = sessionEpoch;
    const originalFocus = document.activeElement;
    const focusTaskId = originalFocus?.closest('[data-task-id]')?.dataset.taskId || null;
    const focusTaskAction = ['toggle', 'view'].includes(originalFocus?.dataset.action) ? originalFocus.dataset.action : 'view';
    const focusStepId = originalFocus?.closest('#detail-steps [data-step-id]')?.dataset.stepId;
    const errorEl = form?.querySelector('.form-error');
    if (errorEl) errorEl.textContent = '';

    const scopeRoot = form || document.querySelector('dialog[open]:not(#task-dialog):not(#task-params-dialog):not(#note-dialog)');
    const controls = scopeRoot ? [...scopeRoot.querySelectorAll('button, input, textarea, select')] : [];
    const disabled = controls.map((el) => el.disabled);
    controls.forEach((el) => { el.disabled = true; });
    form?.setAttribute('aria-busy', 'true');

    try {
      await operation();
    } catch (error) {
      if (startedAtEpoch !== sessionEpoch) return;
      const message = error.message || 'Не вдалося виконати дію. Спробуй ще раз.';
      if (error.code === 'CONFLICT') syncPending = true;
      if (error.code === 'PROFILE_NOT_FOUND' || error.code === 'INVALID_SESSION') {
        clearSession();
        await bootWorkspace();
        toast('Сховище було оновлено або скинуто.', true);
      } else if (errorEl && form.closest('dialog')?.open) {
        errorEl.textContent = message;
      } else {
        toast(message, true);
      }
    } finally {
      busy = false;
      controls.forEach((el, i) => { el.disabled = disabled[i]; });
      form?.removeAttribute('aria-busy');
      if (session && focusStepId && $('#task-detail-dialog').open) {
        $$('#detail-steps [data-step-id]').find((item) => item.dataset.stepId === focusStepId)?.focus({ preventScroll: true });
      } else if (session && focusTaskId && doneDialog.open && !document.querySelector('dialog[open]:not(#done-dialog)')) {
        $('#done-filter-bar [aria-selected="true"]').focus({ preventScroll: true });
      } else if (session && (currentScreen === 'my-tasks' || currentScreen === 'sub-tasks') && !document.querySelector('dialog[open]') && focusTaskId) {
        const row = $$('#task-list [data-task-id]').find((item) => item.dataset.taskId === focusTaskId);
        const target = row?.querySelector(`[data-action="${focusTaskAction}"]`) || $('#task-list [data-action="toggle"]') || $('#nav-add');
        target?.focus({ preventScroll: true });
      } else if (originalFocus?.isConnected && originalFocus.getClientRects().length) {
        originalFocus.focus({ preventScroll: true });
      }
      checkTaskAlerts();
      drainPendingSync();
    }
  }

  function renderScreenHeader() {
    const activeMain = MAIN_SCREENS.includes(currentScreen) ? currentScreen : lastMainScreen;
    const screenIdx = MAIN_SCREENS.indexOf(activeMain);
    $('#screen-title').textContent = SCREEN_TITLES[activeMain];
    $$('#screen-dots span').forEach((dot, idx) => dot.classList.toggle('active', idx === screenIdx));
    const prevScreen = MAIN_SCREENS[(screenIdx + MAIN_SCREENS.length - 1) % MAIN_SCREENS.length];
    const nextScreen = MAIN_SCREENS[(screenIdx + 1) % MAIN_SCREENS.length];
    $('#screen-prev').setAttribute('aria-label', `Попередній розділ: ${SCREEN_TITLES[prevScreen]}`);
    $('#screen-next').setAttribute('aria-label', `Наступний розділ: ${SCREEN_TITLES[nextScreen]}`);
  }

  function renderSpace() {
    if (!session) return;
    contactsReorder.render(session.contacts);
    $('#contacts-count-badge').textContent = String(session.contacts.length);
    const doneCount = session.tasks.filter((t) => t.done).length;
    $('#done-count-badge').textContent = String(doneCount);
    $('#alerts-enabled').checked = session.settings.alertsEnabled;
    $('#hide-on-return').checked = session.settings.hideOnReturn;
  }

  function renderView() {
    $('#welcome-view').hidden = Boolean(session);
    $('#welcome-controls').hidden = Boolean(session);
    $('#welcome-damaged-note').hidden = !storageDamaged || Boolean(session);
    if (storageDamaged && !session) {
      $('#welcome-damaged-note').textContent = 'Не вдалося прочитати записи або ключ. Дані залишено без змін. Закрий інші вкладки застосунку й повтори спробу. Не очищуй дані сайту, якщо записи важливі.';
      $('#create-space-label').textContent = 'ПОВТОРИТИ СПРОБУ';
    } else {
      $('#welcome-damaged-note').textContent = '';
      $('#create-space-label').textContent = 'СТВОРИТИ СХОВИЩЕ';
    }

    const inSpace = currentScreen === 'space';
    const inContacts = currentScreen === 'contacts';
    const inMain = MAIN_SCREENS.includes(currentScreen);
    $('#app-nav').hidden = !session;
    $('#workspace-pager').hidden = !session || !inMain;
    $('#tasks-view').hidden = !session || (currentScreen !== 'my-tasks' && currentScreen !== 'sub-tasks');
    $('#notes-view').hidden = !session || currentScreen !== 'notes';
    $('#contacts-header').hidden = !session || !inContacts;
    $('#space-header').hidden = !session || !inSpace;
    $('#space-back-button').hidden = !session || !inSpace;
    $('#contacts-back-button').hidden = !session || !inContacts;
    $('#contacts-view').hidden = !session || !inContacts;
    $('#space-view').hidden = !session || !inSpace;

    const spaceBtn = $('#nav-space');
    spaceBtn.classList.toggle('active', Boolean(session) && (inSpace || inContacts));
    if (session && inSpace) spaceBtn.setAttribute('aria-current', 'page');
    else spaceBtn.removeAttribute('aria-current');

    const addLabel = inContacts
      ? 'Нова особа'
      : (inSpace ? lastMainScreen : currentScreen) === 'notes'
        ? 'Нова нотатка'
        : (inSpace ? lastMainScreen : currentScreen) === 'sub-tasks'
          ? 'Задача підлеглому'
          : 'Моя задача';
    $('#nav-add').setAttribute('aria-label', addLabel);
    $('#nav-add').title = addLabel;

    renderUpdateBanner();
    if (!session) return;

    $('#storage-repair-note').textContent = repairWarning;
    $('#storage-repair-note').hidden = !repairWarning;

    renderScreenHeader();
    renderTasks();
    renderNotes();
    renderSpace();
    if (doneDialog.open) renderDoneTasks();
  }

  function alertsEnabled() {
    return Boolean(session?.settings?.alertsEnabled ?? true);
  }

  function renderAdvanceAlerts(candidates) {
    const current = new Map(candidates.map((alert) => [alert.schedule, alert]));
    alertNotices = alertNotices.flatMap((alert) => (current.has(alert.schedule) ? [current.get(alert.schedule)] : []));
    const active = Boolean(session) && alertsEnabled() && alertNotices.length > 0;
    $('#advance-alerts').hidden = !active;
    if (!active) $('#advance-alert-announcement').textContent = '';
    const list = $('#advance-alert-list');
    const focusedId = document.activeElement?.dataset.alertTaskId;
    list.replaceChildren();
    for (const alert of alertNotices.slice(0, 3)) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.alertTaskId = alert.task.id;
      const title = document.createElement('span');
      const prefix = alert.task.delegated && alert.task.contactLabel ? `${alert.task.contactLabel}: ` : '';
      title.textContent = `${prefix}${alert.task.title}`;
      const time = document.createElement('small');
      time.textContent = `За ${alert.minutes} хв · ${alert.task.time}`;
      button.append(title, time);
      button.addEventListener('click', () => openTaskDetail(alert.task.id));
      item.append(button);
      list.append(item);
    }
    $('#advance-alert-more').hidden = alertNotices.length <= 3;
    $('#advance-alert-more').textContent = alertNotices.length > 3 ? `Ще ${alertNotices.length - 3} — у списку задач.` : '';
    if (focusedId) $$('#advance-alert-list button').find((b) => b.dataset.alertTaskId === focusedId)?.focus({ preventScroll: true });
  }

  function checkTaskAlerts() {
    if (alertCheckRunning || busy || !session || document.hidden) return;
    if (!alertsEnabled()) {
      alertNotices = [];
      renderAdvanceAlerts([]);
      return;
    }
    alertCheckRunning = true;
    try {
      const candidates = upcomingAlerts(session.tasks);
      const fresh = [];
      for (const alert of candidates) {
        const key = `${session.createdAt}|${alert.schedule}|${alert.milestone}`;
        if (!seenAlertKeys.has(key)) {
          fresh.push(alert);
          for (const milestone of ALERT_MILESTONES) {
            if (milestone >= alert.milestone) {
              seenAlertKeys.add(`${session.createdAt}|${alert.schedule}|${milestone}`);
              if (seenAlertKeys.size > 2000) {
                seenAlertKeys.delete(seenAlertKeys.values().next().value);
              }
            }
          }
        }
      }
      if (fresh.length) {
        const latest = new Map(alertNotices.map((alert) => [alert.schedule, alert]));
        fresh.forEach((alert) => latest.set(alert.schedule, alert));
        alertNotices = [...latest.values()].sort((a, b) => a.dueAt - b.dueAt);
        $('#advance-alert-announcement').textContent = `Наближається час. Нових нагадувань: ${fresh.length}.`;
      }
      renderAdvanceAlerts(candidates);
    } catch {} finally {
      alertCheckRunning = false;
    }
  }

  $('#dismiss-alerts').addEventListener('click', () => {
    if (busy) return;
    alertNotices = [];
    $('#advance-alerts').hidden = true;
    $('#advance-alert-list').replaceChildren();
    $('#advance-alert-announcement').textContent = '';
  });

  for (const [selector, field] of [['#alerts-enabled', 'alertsEnabled'], ['#hide-on-return', 'hideOnReturn']]) {
    $(selector).addEventListener('change', (event) => {
      if (!session || busy) return renderSpace();
      const settings = { ...session.settings, [field]: event.target.checked };
      work(null, async () => {
        await saveWorkspace(session, { settings });
        notifyChange();
      }).finally(renderSpace);
    });
  }

  function formatDaySlotLabel(dateStr, tomorrow) {
    const weekday = WEEKDAY_NAMES[isoWeekday(dateStr) - 1];
    const dmy = dateStr.split('-').reverse().join('.');
    if (dateStr === tomorrow) return `Завтра · ${weekday}, ${dmy}`;
    return `${weekday}, ${dmy}`;
  }

  function renderTasks() {
    if (!session) return;
    const targetScreen = currentScreen === 'sub-tasks' ? 'sub-tasks' : (currentScreen === 'my-tasks' ? 'my-tasks' : (lastMainScreen === 'sub-tasks' ? 'sub-tasks' : 'my-tasks'));
    const isSub = targetScreen === 'sub-tasks';
    const daysWindow = isSub ? subTimelineDays : myTimelineDays;
    const reveal = isSub ? subRevealDate : myRevealDate;
    const endWindow = timelineEnd(daysWindow);
    const today = localToday();
    const yesterday = safeAddDays(today, -1);
    const tomorrow = safeAddDays(today, 1);
    const rulesById = new Map(session.routines.map((r) => [r.id, r]));
    const contactsById = new Map(session.contacts.map((c) => [c.id, c]));

    $('#tasks-view').dataset.feed = targetScreen;
    $('#tasks-view').setAttribute('aria-label', SCREEN_TITLES[targetScreen]);

    const activeTasks = session.tasks
      .filter((task) => !task.done && Boolean(task.delegated) === isSub && (task.date <= endWindow || task.date === reveal))
      .sort((a, b) => a.date.localeCompare(b.date) || (a.time ?? '99:99').localeCompare(b.time ?? '99:99') || a.createdAt.localeCompare(b.createdAt));

    const overdueGroups = new Map();
    const todayItems = [];
    const futureByDate = new Map();

    for (let d = tomorrow; d && d <= endWindow; d = safeAddDays(d, 1)) {
      futureByDate.set(d, []);
      if (d === '9999-12-31') break;
    }

    for (const task of activeTasks) {
      if (task.date < today) {
        if (!overdueGroups.has(task.date)) overdueGroups.set(task.date, []);
        overdueGroups.get(task.date).push(task);
      } else if (task.date === today) {
        todayItems.push(task);
      } else {
        if (!futureByDate.has(task.date)) futureByDate.set(task.date, []);
        futureByDate.get(task.date).push(task);
      }
    }

    const list = $('#task-list');
    list.replaceChildren();

    for (const [date, items] of overdueGroups) {
      const section = document.createElement('section');
      section.className = 'timeline-day';
      section.dataset.date = date;
      const label = document.createElement('h2');
      label.className = 'task-group-label overdue';
      const prefix = date === yesterday ? 'Вчора · ' : '';
      label.textContent = `${prefix}${date.split('-').reverse().join('.')} · Прострочено`;
      section.append(label);
      for (const task of items) section.append(taskRow(task, rulesById, contactsById));
      list.append(section);
    }

    const todaySection = document.createElement('section');
    todaySection.className = 'timeline-day is-today';
    todaySection.dataset.date = today;
    const todayBanner = document.createElement('div');
    todayBanner.className = 'today-banner';
    const pill = document.createElement('span');
    pill.className = 'today-pill';
    pill.textContent = 'СЬОГОДНІ';
    const dateLabel = document.createElement('span');
    dateLabel.className = 'today-date-label';
    const rawTodayStr = todayFullFormatter.format(parseDate(today) || new Date());
    dateLabel.textContent = rawTodayStr.charAt(0).toUpperCase() + rawTodayStr.slice(1);
    todayBanner.append(pill, dateLabel);
    if (todayItems.length > 0) {
      const countBadge = document.createElement('span');
      countBadge.className = 'today-count-badge';
      countBadge.textContent = pluralRecordsLabel(todayItems.length);
      todayBanner.append(countBadge);
    }
    todaySection.append(todayBanner);

    if (todayItems.length > 0) {
      for (const task of todayItems) todaySection.append(taskRow(task, rulesById, contactsById));
    } else {
      const freeCard = document.createElement('div');
      freeCard.className = 'today-free-card';
      const msg = document.createElement('span');
      msg.textContent = isSub
        ? 'На сьогодні доручень немає — натисни «+» внизу, щоб поставити задачу підлеглому.'
        : 'На сьогодні задач немає — натисни великий «+» внизу, щоб додати.';
      freeCard.append(msg);
      if (isSub && session.contacts.length === 0) {
        const goContacts = document.createElement('button');
        goContacts.type = 'button';
        goContacts.className = 'inline-space-link';
        goContacts.append(icon('user'), document.createTextNode('Відкрити Книгу підлеглих'));
        goContacts.addEventListener('click', () => switchToScreen('contacts'));
        freeCard.append(goContacts);
      }
      todaySection.append(freeCard);
    }
    list.append(todaySection);

    const sortedFutureDates = [...futureByDate.keys()].sort();
    if (sortedFutureDates.length > 0) {
      const divider = document.createElement('div');
      divider.className = 'upcoming-divider';
      const divTitle = document.createElement('span');
      divTitle.textContent = 'ДАЛІ ЗА РОЗКЛАДОМ';
      const divHorizon = document.createElement('span');
      divHorizon.className = 'upcoming-horizon-tag';
      divHorizon.textContent = `Горизонт: ${pluralDaysLabel(daysWindow)}`;
      divider.append(divTitle, divHorizon);
      list.append(divider);

      for (const date of sortedFutureDates) {
        const items = futureByDate.get(date) || [];
        if (!items.length) {
          const slot = document.createElement('div');
          slot.className = 'day-slot-empty';
          slot.dataset.date = date;
          const left = document.createElement('span');
          left.textContent = formatDaySlotLabel(date, tomorrow);
          const right = document.createElement('span');
          right.textContent = 'Вільно';
          slot.append(left, right);
          list.append(slot);
        } else {
          const section = document.createElement('section');
          section.className = 'timeline-day';
          section.dataset.date = date;
          const label = document.createElement('h2');
          label.className = 'task-group-label';
          label.textContent = formatDaySlotLabel(date, tomorrow);
          section.append(label);
          for (const task of items) section.append(taskRow(task, rulesById, contactsById));
          list.append(section);
        }
      }
    }

    $('#timeline-more').hidden = endWindow === '9999-12-31';
    $('#load-more-days-label').textContent = 'Наступні 7 діб';
  }

  function renderDoneTasks() {
    if (!session) return;
    const today = localToday();
    const yesterday = safeAddDays(today, -1);
    const rulesById = new Map(session.routines.map((r) => [r.id, r]));
    const contactsById = new Map(session.contacts.map((c) => [c.id, c]));

    doneTabs.forEach((btn) => {
      const active = btn.dataset.doneFilter === doneFilter;
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
      if (active) doneScroll.setAttribute('aria-labelledby', btn.id);
    });

    const allDone = session.tasks
      .filter((t) => t.done && (doneFilter === 'all' || (doneFilter === 'delegated' ? t.delegated : !t.delegated)))
      .sort((a, b) => (b.completedAt || '').localeCompare(a.completedAt || '') || b.date.localeCompare(a.date));

    $('#done-total-label').textContent = pluralRecordsLabel(allDone.length);
    const list = $('#done-list');
    list.replaceChildren();
    $('#done-empty').hidden = allDone.length > 0;
    $('#done-empty h2').textContent = doneFilter === 'all' ? 'Немає виконаних задач' : 'За цим фільтром задач немає';
    $('#done-empty p').textContent = doneFilter === 'all'
      ? 'Тут відображатимуться завершені задачі та час їх виконання.'
      : 'Вибери «Усі», щоб переглянути всі виконані задачі.';
    $('#done-more').hidden = allDone.length <= doneLimit;

    if (!allDone.length) return;

    const groups = new Map();
    for (const task of allDone.slice(0, doneLimit)) {
      const date = task.completedAt ? localToday(new Date(task.completedAt)) : 'unknown';
      if (!groups.has(date)) groups.set(date, []);
      groups.get(date).push(task);
    }

    for (const [date, items] of groups) {
      const section = document.createElement('section');
      section.className = 'timeline-day';
      section.dataset.date = date;
      const label = document.createElement('h2');
      label.className = 'task-group-label';
      const prefix = date === today ? 'Сьогодні · ' : date === yesterday ? 'Вчора · ' : '';
      label.textContent = date === 'unknown' ? 'Без часу виконання' : `${prefix}${date.split('-').reverse().join('.')}`;
      section.append(label);
      for (const task of items) section.append(taskRow(task, rulesById, contactsById, true));
      list.append(section);
    }
  }

  $('#open-done-button').addEventListener('click', () => {
    if (!session || busy || currentScreen !== 'space' || doneDialog.open) return;
    doneLimit = 60;
    doneFilter = 'all';
    renderDoneTasks();
    presentDialog(doneDialog, doneTabs[0]);
    doneScroll.scrollTop = 0;
  });

  function selectDoneTab(tab) {
    if (busy || !session || !doneDialog.open || !tab) return;
    doneFilter = tab.dataset.doneFilter;
    doneLimit = 60;
    renderDoneTasks();
    doneScroll.scrollTop = 0;
    tab.focus({ preventScroll: true });
  }

  function moveDoneTab(direction) {
    const index = doneTabs.findIndex((tab) => tab.dataset.doneFilter === doneFilter);
    selectDoneTab(doneTabs[(index + direction + doneTabs.length) % doneTabs.length]);
  }

  $('#done-filter-bar').addEventListener('click', (event) => {
    selectDoneTab(event.target.closest('[data-done-filter]'));
  });
  $('#done-filter-bar').addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Home') selectDoneTab(doneTabs[0]);
    else if (event.key === 'End') selectDoneTab(doneTabs[doneTabs.length - 1]);
    else moveDoneTab(event.key === 'ArrowRight' ? 1 : -1);
  });

  $('#load-more-done').addEventListener('click', () => {
    if (!session || busy) return;
    doneLimit += 60;
    renderDoneTasks();
  });

  let doneBackdropStart = false;
  doneDialog.addEventListener('pointerdown', (event) => { doneBackdropStart = event.target === doneDialog; });
  doneDialog.addEventListener('pointercancel', () => { doneBackdropStart = false; });
  doneDialog.addEventListener('click', (event) => {
    if (doneBackdropStart && event.target === doneDialog) closeDialog(doneDialog);
    doneBackdropStart = false;
  });

  function resolveTaskContactDisplay(task, contactsById) {
    if (!task.delegated) return null;
    const live = task.contactId ? contactsById.get(task.contactId) : null;
    const assignedName = live ? live.line1 : (task.contactLabel || '');
    if (!assignedName) {
      return { name: 'Без виконавця', sub: '', unassigned: true };
    }
    const sub = live ? live.line2 : (task.contactSub || '');
    return { name: assignedName, sub, unassigned: false };
  }

  function toggleTaskCompletion(taskId, fromDetail = false, fromDoneSheet = false) {
    if (!session || busy) return;
    const current = session.tasks.find((item) => item.id === taskId);
    if (!current) return;
    if (!current.done && hasIncompleteSteps(current)) {
      if (!fromDetail) openTaskDetail(taskId);
      const next = $('#detail-steps [aria-pressed="false"]');
      $('#detail-feedback').textContent = 'Спочатку заверши всі етапи.';
      next?.focus({ preventScroll: true });
      next?.scrollIntoView({ block: 'nearest' });
      return;
    }
    const formScope = fromDetail ? $('#task-detail-content') : (fromDoneSheet ? doneDialog : null);
    work(formScope, async () => {
      const now = new Date().toISOString();
      const changed = session.tasks.map((item) => (
        item.id === taskId ? { ...transitionCompletion(item, !item.done, now), updatedAt: now } : item
      ));
      await saveTaskChanges(changed);
      if (fromDetail) $('#task-detail-dialog').close();
      renderTasks();
      renderSpace();
      if (doneDialog.open) renderDoneTasks();
      toast(current.done ? 'Задачу повернуто в активні' : 'Задачу виконано. Перенесено в Простір → Виконані.');
    });
  }

  function taskRow(task, rulesById, contactsById, inDoneSheet = false) {
    const today = localToday();
    const row = document.createElement('article');
    row.className = `task-row${task.done ? ' done' : ''}`;
    row.dataset.taskId = task.id;
    if (task.routineId) {
      row.dataset.routineId = task.routineId;
      row.dataset.occurrenceDate = task.occurrenceDate;
    }

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'task-action task-toggle';
    toggle.dataset.action = 'toggle';
    toggle.setAttribute('aria-pressed', String(task.done));
    const blocked = !task.done && hasIncompleteSteps(task);
    toggle.classList.toggle('completion-blocked', blocked);
    toggle.setAttribute('aria-label', blocked ? `Перейти до етапів: ${task.title}` : `${task.done ? 'Повернути в активні' : 'Виконати'}: ${task.title}`);
    toggle.title = blocked ? 'Спочатку виконай усі етапи' : task.done ? 'Повернути в активні' : 'Виконати задачу';
    toggle.append(icon(blocked ? 'list' : 'check'));
    toggle.addEventListener('click', () => toggleTaskCompletion(task.id, false, inDoneSheet));

    const content = document.createElement('button');
    content.type = 'button';
    content.className = 'task-content';
    content.dataset.action = 'view';
    content.setAttribute('aria-label', `Відкрити задачу: ${task.title}`);

    const contactInfo = resolveTaskContactDisplay(task, contactsById);
    if (contactInfo) {
      const assigneeBadge = document.createElement('span');
      assigneeBadge.className = `task-assignee-badge${contactInfo.unassigned ? ' unassigned' : ''}`;
      const nameEl = document.createElement('span');
      nameEl.className = 'task-assignee-name';
      nameEl.textContent = contactInfo.name;
      assigneeBadge.append(icon('user'), nameEl);
      if (contactInfo.sub) {
        const subEl = document.createElement('span');
        subEl.className = 'task-assignee-sub';
        subEl.textContent = `· ${contactInfo.sub}`;
        assigneeBadge.append(subEl);
      }
      content.append(assigneeBadge);
    }

    const title = document.createElement('span');
    title.className = 'task-title';
    title.textContent = task.title;
    const meta = document.createElement('span');
    meta.className = 'task-meta';
    const dateItem = document.createElement('span');
    dateItem.className = `task-date-item${task.date < today && !task.done ? ' overdue-text' : ''}`;
    dateItem.append(icon('calendar'), document.createTextNode(formatDate(task.date, { year: 'numeric' })));
    const time = document.createElement('span');
    time.className = 'task-time';
    time.append(icon('clock'), document.createTextNode(task.time || 'Протягом дня'));
    meta.append(dateItem, time);

    if (task.routineId) {
      const badge = document.createElement('span');
      badge.className = 'task-repeat-badge';
      const rule = rulesById.get(task.routineId) || null;
      badge.append(icon('repeat'), document.createTextNode(formatRuleSummary(rule)));
      meta.append(badge);
    }
    if (task.steps.length) {
      const progress = document.createElement('span');
      progress.className = 'task-step-summary';
      progress.append(icon('list'), document.createTextNode(`Етапи ${task.steps.filter((step) => step.done).length}/${task.steps.length}`));
      meta.append(progress);
    }
    content.append(title, meta);

    if (task.done) {
      const completed = document.createElement('span');
      completed.className = 'task-completed-at';
      renderCompletion(completed, task);
      content.append(completed);
    }
    content.addEventListener('click', () => openTaskDetail(task.id));

    const actions = document.createElement('div');
    actions.className = 'task-actions';
    actions.append(toggle);
    row.append(content, actions);
    return row;
  }

  async function refreshOccurrences(through = timelineEnd(), allowRead = false, retry = true) {
    const expectedSession = session;
    if (!expectedSession) return;
    try {
      if (!expectedSession.routines.length) {
        generatedThrough = through;
        return;
      }
      const tasks = materializeRoutines(expectedSession.tasks, expectedSession.routines, through);
      if (tasks.length !== expectedSession.tasks.length) {
        await saveWorkspace(expectedSession, { tasks, routines: expectedSession.routines });
        notifyChange();
      }
      if (session === expectedSession) generatedThrough = through;
    } catch (error) {
      // Another tab may already have generated today's tasks while we were starting.
      if (error.code === 'CONFLICT' && retry && session === expectedSession) {
        const refreshed = await reloadSession(expectedSession, () => session === expectedSession &&
          !hasUnsavedChanges() && !document.querySelector('dialog[open]'));
        if (refreshed) return refreshOccurrences(through, allowRead, false);
        syncPending = true;
      }
      if (!allowRead || ['PROFILE_NOT_FOUND', 'INVALID_SESSION'].includes(error.code)) throw error;
      if (session === expectedSession) {
        generatedThrough = through;
        repairWarning = `Не вдалося додати повторення. ${error.message}`;
      }
    }
  }

  function refreshCalendar() {
    if (!session || busy || document.querySelector('dialog[open]')) return;
    work(null, async () => {
      if (lastToday !== localToday()) {
        lastToday = localToday();
        myTimelineDays = 7;
        subTimelineDays = 7;
      }
      await refreshOccurrences(timelineEnd(), true);
      renderView();
    });
  }

  function renderNotes(limit = noteLimit) {
    if (!session) return;
    noteLimit = limit;
    const folders = session.folders;
    if (activeFolderId !== 'all' && !folders.some((f) => f.id === activeFolderId)) {
      activeFolderId = 'all';
    }
    const folderById = new Map(folders.map((f) => [f.id, f]));
    const countsByFolder = new Map();
    for (const note of session.notes) {
      if (note.folderId) {
        countsByFolder.set(note.folderId, (countsByFolder.get(note.folderId) || 0) + 1);
      }
    }
    const filterOptions = [
      { value: 'all', title: 'Усі нотатки', badge: String(session.notes.length) },
      ...folders.map((folder) => ({
        value: folder.id,
        title: folder.name,
        badge: String(countsByFolder.get(folder.id) || 0),
      })),
    ];
    notesFilterDropdown.setOptions(filterOptions, activeFolderId);
    $('#edit-folder-button').hidden = activeFolderId === 'all';

    const filtered = session.notes
      .filter((note) => activeFolderId === 'all' || note.folderId === activeFolderId)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));

    const list = $('#note-list');
    list.replaceChildren();
    $('#notes-empty').hidden = filtered.length > 0;
    if (!filtered.length) {
      const folderName = activeFolderId === 'all' ? null : folderById.get(activeFolderId)?.name;
      $('#notes-empty-title').textContent = folderName ? `У папці «${folderName}» порожньо` : 'Польовий нотатник';
      $('#notes-empty-text').textContent = 'Натисни великий «+» внизу — записи зберігаються автоматично.';
      return;
    }

    let currentPinnedGroup = null;
    for (const note of filtered.slice(0, limit)) {
      if (currentPinnedGroup !== note.pinned) {
        currentPinnedGroup = note.pinned;
        const heading = document.createElement('h2');
        heading.className = 'note-group-heading';
        heading.textContent = note.pinned ? 'Закріплені' : 'Записи';
        list.append(heading);
      }
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'note-card';
      card.dataset.noteId = note.id;

      const lines = note.body.trim().slice(0, 350).split('\n');
      const titleText = note.title.trim() || lines.shift() || 'Без назви';
      const previewText = lines.map((l) => l.trim()).filter(Boolean).join(' · ');
      const updatedDate = new Date(note.updatedAt);

      const meta = document.createElement('span');
      meta.className = 'note-card-meta';
      if (note.pinned) meta.append(icon('pin', 'icon note-pin-icon'));
      meta.append(document.createTextNode(`${noteDateFormatter.format(updatedDate)} · ${timeFormatter.format(updatedDate)}`));

      if (activeFolderId === 'all' && note.folderId && folderById.has(note.folderId)) {
        const folderBadge = document.createElement('span');
        folderBadge.className = 'note-folder-badge';
        folderBadge.textContent = folderById.get(note.folderId).name;
        meta.append(folderBadge);
      }

      const totalChecks = note.body.match(/^[ \t]*[☐☑]/gm)?.length || 0;
      if (totalChecks) {
        const doneChecks = note.body.match(/^[ \t]*☑/gm)?.length || 0;
        const checkBadge = document.createElement('span');
        checkBadge.className = 'note-check-badge';
        checkBadge.textContent = `✓ ${doneChecks}/${totalChecks}`;
        meta.append(checkBadge);
      }

      const titleEl = document.createElement('strong');
      titleEl.textContent = titleText;
      card.append(meta, titleEl);
      if (previewText) {
        const previewEl = document.createElement('span');
        previewEl.className = 'note-card-preview';
        previewEl.textContent = previewText;
        card.append(previewEl);
      }
      card.addEventListener('click', () => openEditNote(note));
      list.append(card);
    }

    if (filtered.length > limit) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'btn btn-quiet note-more-btn';
      more.textContent = 'Показати ще нотатки';
      more.addEventListener('click', () => renderNotes(limit + 60));
      list.append(more);
    }
  }

  function openContactDialog(contact = null) {
    if (!session || busy) return;
    editingContactId = contact?.id || null;
    $('#contact-form').reset();
    $('#contact-line1').value = contact?.line1 || '';
    $('#contact-line2').value = contact?.line2 || '';
    $('#contact-dialog-title').textContent = contact ? 'Редагувати особу' : 'Нова особа';
    $('#delete-contact-button').hidden = !contact;
    showDialog('#contact-dialog', '#contact-line1');
  }

  $('#open-contacts-button').addEventListener('click', () => switchToScreen('contacts'));
  $('#contacts-back-button').addEventListener('click', () => switchToScreen('space'));

  $('#contact-form').addEventListener('submit', (event) => {
    event.preventDefault();
    work(event.currentTarget, async () => {
      const { line1, line2 } = normalizeContactFields($('#contact-line1').value, $('#contact-line2').value);
      const duplicate = session.contacts.some(
        (c) => c.id !== editingContactId && c.line1.toLocaleLowerCase('uk') === line1.toLocaleLowerCase('uk'),
      );
      if (duplicate) throw new Error('Особа з таким нікнеймом уже є у списку.');

      const now = new Date().toISOString();
      let targetId = editingContactId;
      let nextContacts;
      if (editingContactId) {
        nextContacts = session.contacts.map((c) => (c.id === editingContactId ? { ...c, line1, line2, updatedAt: now } : c));
      } else {
        targetId = crypto.randomUUID();
        nextContacts = [...session.contacts, { id: targetId, line1, line2, createdAt: now, updatedAt: now }];
      }
      await saveWorkspace(session, { contacts: nextContacts });
      notifyChange();
      $('#contact-dialog').close();
      renderTasks();
      renderSpace();
      if (doneDialog.open) renderDoneTasks();
      toast(editingContactId ? 'Контакт оновлено' : 'Особу додано до книги підлеглих');
    });
  });

  $('#delete-contact-button').addEventListener('click', () => {
    if (busy || !editingContactId) return;
    const contact = session?.contacts.find((c) => c.id === editingContactId);
    if (!contact) return;
    $('#contact-dialog').close();
    askConfirm({
      title: `Видалити «${contact.line1}» зі списку?`,
      text: 'Задачі залишаться. Можна прибрати нікнейм і примітку з пов’язаних задач та повторів або залишити їх там. Текст самих задач і нотаток не зміниться.',
      submitLabel: 'Видалити й прибрати дані з задач',
      secondaryLabel: 'Видалити лише з книги',
      secondaryAction: () => removeContact(contact.id, false),
      action: () => removeContact(contact.id, true),
    });
  });

  async function removeContact(id, clearAssignee) {
    const changes = { contacts: session.contacts.filter((c) => c.id !== id) };
    if (clearAssignee) {
      const unlink = (row) => row.contactId === id
        ? { ...row, contactId: null, contactLabel: '', contactSub: '' }
        : row;
      changes.tasks = session.tasks.map(unlink);
      changes.routines = session.routines.map(unlink);
    }
    await saveWorkspace(session, changes);
    notifyChange();
    renderView();
    toast('Контакт видалено');
  }

  function openFolderDialog(folder = null, onCreated = null) {
    if (!session || busy) return;
    notesFilterDropdown.close(false);
    editingFolderId = folder?.id || null;
    onFolderCreatedCallback = onCreated;
    $('#folder-form').reset();
    $('#folder-name-input').value = folder?.name || '';
    $('#folder-dialog-title').textContent = folder ? 'Редагувати папку' : 'Нова папка';
    $('#delete-folder-button').hidden = !folder;
    showDialog('#folder-dialog', '#folder-name-input');
  }

  $('#add-folder-button').addEventListener('click', () => openFolderDialog(null));
  $('#edit-folder-button').addEventListener('click', () => {
    const folder = session?.folders.find((f) => f.id === activeFolderId);
    if (folder) openFolderDialog(folder);
  });

  $('#folder-form').addEventListener('submit', (event) => {
    event.preventDefault();
    work(event.currentTarget, async () => {
      const name = normalizeFolderName($('#folder-name-input').value);
      const duplicate = session.folders.some(
        (f) => f.id !== editingFolderId && f.name.toLocaleLowerCase('uk') === name.toLocaleLowerCase('uk'),
      );
      if (duplicate) throw new Error('Папка з такою назвою вже існує.');

      const now = new Date().toISOString();
      let targetId = editingFolderId;
      let nextFolders;
      if (editingFolderId) {
        nextFolders = session.folders.map((f) => (f.id === editingFolderId ? { ...f, name, updatedAt: now } : f));
      } else {
        targetId = crypto.randomUUID();
        nextFolders = [...session.folders, { id: targetId, name, createdAt: now, updatedAt: now }];
      }
      await saveWorkspace(session, { folders: nextFolders });
      notifyChange();
      const cb = onFolderCreatedCallback;
      onFolderCreatedCallback = null;
      $('#folder-dialog').close();
      if (cb) cb(targetId);
      else activeFolderId = targetId;
      renderNotes();
      toast(editingFolderId ? 'Папку перейменовано' : 'Папку створено');
    });
  });

  $('#delete-folder-button').addEventListener('click', () => {
    if (busy || !editingFolderId) return;
    const folder = session?.folders.find((f) => f.id === editingFolderId);
    if (!folder) return;
    $('#folder-dialog').close();
    askConfirm({
      title: `Видалити папку «${folder.name}»?`,
      text: 'Самі нотатки не видаляться — вони залишаться доступними у вкладці «Усі».',
      action: async () => {
        const nextFolders = session.folders.filter((f) => f.id !== folder.id);
        const nextNotes = session.notes.map((n) => (n.folderId === folder.id ? { ...n, folderId: null } : n));
        await saveWorkspace(session, { folders: nextFolders, notes: nextNotes });
        notifyChange();
        if (activeFolderId === folder.id) activeFolderId = 'all';
        renderNotes();
        toast('Папку видалено, нотатки збережено');
      },
    });
  });

  function openTaskDetail(id) {
    if (busy || !session) return;
    detailTaskId = id;
    historyLimit = 100;
    $('#detail-history').open = false;
    $('#detail-feedback').textContent = '';
    renderTaskDetail();
    showDialog('#task-detail-dialog', '#detail-heading');
    detailScroll.scrollTop = 0;
  }

  function clearTaskDetail() {
    detailTaskId = null;
    $('#detail-title').textContent = '';
    $('#detail-assignee').replaceChildren();
    $('#detail-assignee').hidden = true;
    $('#detail-date').replaceChildren();
    $('#detail-state').textContent = '';
    $('#detail-completed-at').replaceChildren();
    $('#detail-completed-at').hidden = true;
    $('#detail-feedback').textContent = '';
    $('#detail-history-list').replaceChildren();
    $('#detail-history').hidden = true;
    $('#detail-history').open = false;
    $('#detail-history-count').textContent = '';
    historyLimit = 100;
    $('#detail-progress-label').textContent = '';
    $('#detail-finish').textContent = '';
    $('#detail-progress').value = 0;
    $('#detail-steps').replaceChildren();
    $('#task-detail-content .form-error').textContent = '';
  }

  function renderTaskDetail() {
    const task = session?.tasks.find((item) => item.id === detailTaskId);
    if (!task) return;
    const scrollTop = detailScroll.scrollTop;
    const rule = task.routineId ? session.routines.find((r) => r.id === task.routineId) : null;
    const repeatSuffix = task.routineId ? ` · ${formatRuleSummary(rule)}` : '';
    const contactsById = new Map(session.contacts.map((c) => [c.id, c]));
    const contactInfo = resolveTaskContactDisplay(task, contactsById);

    $('#detail-heading').textContent = task.delegated ? 'Задача підлеглому' : 'Моя задача';
    $('#detail-title').textContent = task.title;
    const assigneeEl = $('#detail-assignee');
    assigneeEl.replaceChildren();
    assigneeEl.className = `detail-assignee${contactInfo?.unassigned ? ' unassigned' : ''}`;
    assigneeEl.hidden = !contactInfo;
    if (contactInfo) {
      const textWrap = document.createElement('span');
      textWrap.textContent = contactInfo.name;
      if (contactInfo.sub) {
        const sub = document.createElement('small');
        sub.textContent = ` · ${contactInfo.sub}`;
        textWrap.append(sub);
      }
      assigneeEl.append(icon('user'), textWrap);
    }

    $('#detail-date').replaceChildren(
      icon('calendar'),
      document.createTextNode(`${formatDate(task.date, { year: 'numeric' })} · ${task.time || 'Протягом дня'}${repeatSuffix}`),
    );
    $('#detail-state').textContent = task.done ? 'Виконана' : 'Активна';
    $('#detail-completed-at').hidden = !task.done;
    if (task.done) renderCompletion($('#detail-completed-at'), task);
    else $('#detail-completed-at').replaceChildren();

    const complete = task.steps.filter((step) => step.done).length;
    $('#detail-progress-label').textContent = `${complete} з ${task.steps.length} виконано`;
    $('#detail-workflow').hidden = task.steps.length === 0;
    $('#detail-progress').max = task.steps.length || 1;
    $('#detail-progress').value = complete;

    const finish = $('#detail-finish');
    const blocked = !task.done && complete < task.steps.length;
    finish.setAttribute('aria-disabled', String(blocked));
    finish.title = task.done ? 'Повернути в активні' : blocked ? 'Спочатку заверши всі етапи' : 'Завершити задачу';
    finish.replaceChildren(
      icon(task.done ? 'undo' : 'archive'),
      document.createTextNode(task.done ? 'Повернути' : 'Завершити'),
    );

    $('#detail-steps').replaceChildren();
    task.steps.forEach((step, index) => {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `detail-step${step.done ? ' done' : ''}`;
      button.dataset.stepId = step.id;
      button.dataset.stepAction = 'toggle';
      button.setAttribute('aria-pressed', String(step.done));
      button.setAttribute('aria-label', `${step.done ? 'Повернути в активні' : 'Виконати'} етап ${index + 1}: ${step.title}`);
      const check = document.createElement('span');
      check.className = 'detail-step-check';
      check.append(icon('check'));
      const text = document.createElement('span');
      text.className = 'detail-step-title';
      text.textContent = step.title;
      const number = document.createElement('span');
      number.className = 'detail-step-number';
      number.textContent = String(index + 1).padStart(2, '0');
      const copy = document.createElement('span');
      copy.className = 'detail-step-copy';
      copy.append(text);
      if (step.done) {
        const completed = document.createElement('span');
        completed.className = 'detail-step-completed-at';
        renderCompletion(completed, step);
        copy.append(completed);
      }
      button.append(check, copy, number);
      button.addEventListener('click', () => work($('#task-detail-content'), async () => {
        const now = new Date().toISOString();
        let reopened = false;
        const changed = session.tasks.map((item) => {
          if (item.id !== task.id) return item;
          let updated = {
            ...item,
            updatedAt: now,
            steps: item.steps.map((part) => (part.id === step.id ? transitionCompletion(part, !part.done, now) : part)),
          };
          if (updated.done && hasIncompleteSteps(updated)) {
            updated = transitionCompletion(updated, false, now);
            reopened = true;
          }
          return updated;
        });
        await saveTaskChanges(changed);
        renderTasks();
        renderSpace();
        if (doneDialog.open) renderDoneTasks();
        renderTaskDetail();
        $('#detail-feedback').textContent = reopened ? 'Задачу повернуто в активні: є невиконаний етап.' : '';
      }));
      row.append(button);
      $('#detail-steps').append(row);
    });
    renderCompletionHistory(task);
    detailScroll.scrollTop = scrollTop;
  }

  function renderCompletionHistory(task) {
    const events = task.completionHistory.map((event) => ({
      ...event,
      title: event.done ? 'Задачу виконано' : 'Задачу повернуто в активні',
    }));
    task.steps.forEach((step) => step.completionHistory.forEach((event) => {
      events.push({ ...event, title: `Етап «${step.title}» ${event.done ? 'виконано' : 'повернуто в активні'}` });
    }));
    events.sort((a, b) => b.at.localeCompare(a.at));
    $('#detail-history').hidden = events.length === 0;
    $('#detail-history-count').textContent = String(events.length);
    $('#detail-history-list').replaceChildren();
    for (const event of events.slice(0, historyLimit)) {
      const row = document.createElement('li');
      const title = document.createElement('span');
      title.className = 'completion-event-title';
      title.textContent = event.title;
      row.append(title, completionTime(event.at));
      $('#detail-history-list').append(row);
    }
    $('#detail-history-more').hidden = events.length <= historyLimit;
  }

  $('#detail-history-more').addEventListener('click', () => {
    if (busy) return;
    const task = session?.tasks.find((item) => item.id === detailTaskId);
    if (task) {
      historyLimit += 100;
      renderCompletionHistory(task);
    }
  });
  $('#detail-finish').addEventListener('click', () => {
    if (detailTaskId) toggleTaskCompletion(detailTaskId, true);
  });
  $('#detail-edit').addEventListener('click', () => {
    const task = session?.tasks.find((item) => item.id === detailTaskId);
    if (!busy && task) {
      $('#task-detail-dialog').close();
      openEditTask(task);
    }
  });

  async function enterSpace(newSession, expectedEpoch = sessionEpoch) {
    if (expectedEpoch !== sessionEpoch) {
      revokeSession(newSession);
      return;
    }
    let pendingRepairWarning = '';
    if (newSession.tasks.some((task) => task.done && hasIncompleteSteps(task))) {
      const now = new Date().toISOString();
      try {
        await saveTasks(newSession, repairIncompleteTasks(newSession.tasks, now));
        notifyChange();
      } catch (error) {
        if (['PROFILE_NOT_FOUND', 'INVALID_SESSION'].includes(error.code)) {
          revokeSession(newSession);
          throw error;
        }
        if (error.code === 'CONFLICT') await reloadSession(newSession);
        if (newSession.tasks.some((task) => task.done && hasIncompleteSteps(task))) {
          pendingRepairWarning = `Не вдалося повернути задачі з невиконаними етапами в активні. ${error.message}`;
        }
      }
      if (expectedEpoch !== sessionEpoch) {
        revokeSession(newSession);
        return;
      }
    }
    revokeSession(session);
    session = newSession;
    storageDamaged = false;
    seenAlertKeys.clear();
    repairWarning = pendingRepairWarning;
    currentScreen = 'my-tasks';
    lastMainScreen = 'my-tasks';
    activeFolderId = 'all';
    doneFilter = 'all';
    noteLimit = 60;
    doneLimit = 60;
    myTimelineDays = 7;
    subTimelineDays = 7;
    myRevealDate = null;
    subRevealDate = null;
    generatedThrough = null;
    await refreshOccurrences(timelineEnd(), true);
    if (expectedEpoch !== sessionEpoch) return;
    renderView();
    checkTaskAlerts();
    $('#feed-scroll').scrollTop = 0;
    $('#persistence-status').textContent = 'Перевіряємо, чи браузер дозволяє постійне зберігання…';
    requestPersistence().then((granted) => {
      if (session !== newSession) return;
      $('#persistence-status').textContent = granted
        ? 'Браузер дозволив постійне зберігання. Очищення даних сайту видалить записи. Резервних копій немає.'
        : 'Постійне зберігання не підтверджено. За браку місця браузер може видалити записи. Резервних копій немає.';
    });
  }

  function clearSession() {
    sessionEpoch += 1;
    syncPending = false;
    resetAllDialogs();
    seenAlertKeys.clear();
    alertNotices = [];
    $('#advance-alert-list').replaceChildren();
    $('#advance-alert-more').textContent = '';
    $('#advance-alert-announcement').textContent = '';
    $('#advance-alerts').hidden = true;
    revokeSession(session);
    session = null;
    repairWarning = '';
    $('#storage-repair-note').textContent = '';
    $('#storage-repair-note').hidden = true;
    generatedThrough = null;
    detailTaskId = null;
    editingFolderId = null;
    onFolderCreatedCallback = null;
    editingContactId = null;
    confirmAction = null;
    confirmSecondaryAction = null;
    confirmRequiresAck = false;
    $('#task-list').replaceChildren();
    $('#done-list').replaceChildren();
    $('#note-list').replaceChildren();
    notesFilterDropdown.close(false);
    notesFilterDropdown.setOptions([{ value: 'all', title: 'Усі нотатки', badge: '0' }], 'all');
    contactsReorder.render([]);
    contactDropdown.setOptions([]);
    folderDropdown.setOptions([]);
    $$('dialog[open]').forEach((dialog) => dialog.close());
    $$('form').forEach((form) => form.reset());
    $('#confirm-text').textContent = '';
    $('#confirm-title').textContent = '';
    $('#toast').textContent = '';
    clearTaskDetail();
    $('#toast').hidden = true;
    renderView();
  }

  async function bootWorkspace() {
    const epoch = sessionEpoch;
    const state = await openExistingSpace();
    if (epoch !== sessionEpoch) {
      if (state.session) revokeSession(state.session);
      return;
    }
    if (state.status === 'ready' && state.session) {
      await enterSpace(state.session, epoch);
      return;
    }
    storageDamaged = state.status === 'damaged';
    renderView();
  }

  const appScope = new URL('./', location.href).href;
  const workerURL = new URL('sw.js', appScope).href;
  let installingOffline = false;
  let requestedWorker = null;
  let reloadNeeded = false;
  let pageController = null;
  let checkedWorker = null;
  let cacheState = 'unknown';

  function isAppRegistration(reg) {
    return reg?.scope === appScope &&
      [reg.active, reg.waiting, reg.installing].every((worker) => !worker || worker.scriptURL === workerURL);
  }

  function verifyOfflineCache() {
    const worker = registration?.active;
    if (!isAppRegistration(registration) || worker?.state !== 'activated') return;
    if (worker === checkedWorker && cacheState === 'checking') return;
    checkedWorker = worker;
    cacheState = 'checking';
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => finish(false), 12000);
    function finish(ready) {
      clearTimeout(timer);
      port1.close();
      if (worker !== checkedWorker) return;
      cacheState = ready ? 'ready' : 'incomplete';
      updateConnection();
    }
    port1.onmessage = (event) => finish(event.data?.ready === true);
    try {
      worker.postMessage({ type: 'ENSURE_CACHE' }, [port2]);
    } catch { finish(false); }
  }

  function updateConnection() {
    const own = isAppRegistration(registration);
    if (own && registration.active !== checkedWorker) verifyOfflineCache();
    offlineReady = own && registration.active?.state === 'activated' && cacheState === 'ready';
    updateWaiting = own && (reloadNeeded || Boolean(registration.active && registration.waiting));
    const preparing = installingOffline || (own && (registration.installing || registration.active?.state === 'activating' || cacheState === 'checking'));
    $('#offline-detail').textContent = updateWaiting
      ? 'Закінчи редагування. Під час оновлення ця вкладка перезавантажиться.'
      : offlineReady
        ? 'Офлайн-режим увімкнено. Файли перевірено. Спробуй запустити додаток у режимі польоту.'
        : preparing ? 'Перевіряємо файли для роботи без мережі.' : 'Готовність до роботи офлайн не підтверджено. Для запуску може знадобитися мережа.';
    $('#update-row-title').textContent = updateWaiting ? 'Встановити готове оновлення'
      : offlineReady || preparing ? 'Перевірити оновлення' : 'Повторити налаштування офлайн';
    renderUpdateBanner();
  }

  function renderUpdateBanner() {
    $('#update-banner').hidden = !updateWaiting || !session;
  }

  function canReload() {
    return !reloadingForUpdate && !document.hidden && !busy && !closingTask && !closingNote &&
      !hasUnsavedChanges() && !document.querySelector('dialog[open]');
  }

  function applyWaitingUpdate() {
    if (!isAppRegistration(registration) || !updateWaiting || reloadingForUpdate) return;
    if (!canReload()) {
      toast('Спершу збережи зміни та закрий вікно редагування.', true);
      return;
    }
    if (reloadNeeded) {
      reloadingForUpdate = true;
      window.location.reload();
      return;
    }
    requestedWorker = registration.waiting;
    try {
      requestedWorker?.postMessage({ type: 'SKIP_WAITING' });
    } catch {
      requestedWorker = null;
      toast('Не вдалося активувати оновлення. Повтори спробу.', true);
    }
  }

  function onControllerChange() {
    const worker = navigator.serviceWorker.controller;
    if (!isAppRegistration(registration) || !worker || worker !== registration.active) return;
    // The first claim is not an update. Other tabs can activate an update while an editor is open.
    const requestedHere = worker === requestedWorker;
    if (requestedHere || (pageController && pageController !== worker)) reloadNeeded = true;
    pageController = worker;
    requestedWorker = null;
    updateConnection();
    if (requestedHere && reloadNeeded && canReload()) applyWaitingUpdate();
  }

  function watchInstalling() {
    if (!isAppRegistration(registration)) return;
    const worker = registration.installing;
    worker?.addEventListener('statechange', updateConnection);
    updateConnection();
  }

  async function checkForAppUpdate(manual = false) {
    if (manual || !offlineReady) verifyOfflineCache();
    updateConnection();
    if (updateWaiting) {
      if (manual) applyWaitingUpdate();
      return;
    }
    if (!navigator.onLine) {
      if (manual) toast('Для перевірки оновлень підключися до мережі.');
      return;
    }
    if (!isAppRegistration(registration) || !registration.active) {
      await setupOffline();
      if (manual && !offlineReady && !registration?.installing && !registration?.active) {
        toast('Не вдалося налаштувати офлайн-режим. Перевір мережу та дозволи браузера.', true);
      }
      return;
    }
    try {
      lastUpdateCheck = Date.now();
      await registration.update();
      updateConnection();
      if (manual && !updateWaiting) toast(registration.installing ? 'Завантажуємо оновлення…' : 'Оновлень немає.');
    } catch {
      if (manual) toast('Не вдалося перевірити оновлення. Повтори спробу пізніше.', true);
    }
  }

  async function setupOffline() {
    if (installingOffline) return;
    lastUpdateCheck = Date.now();
    if (!('serviceWorker' in navigator) || !window.isSecureContext || location.protocol === 'file:') return;
    installingOffline = true;
    updateConnection();
    try {
      const container = navigator.serviceWorker;
      container.addEventListener('controllerchange', onControllerChange);
      const existing = await container.getRegistration(appScope);
      if (existing?.scope === appScope && !isAppRegistration(existing)) return;
      const reg = isAppRegistration(existing) && (existing.active || existing.installing || existing.waiting)
        ? existing
        : await container.register(workerURL, { scope: appScope, updateViaCache: 'none' });
      if (!isAppRegistration(reg)) return;
      if (registration !== reg) {
        registration = reg;
        pageController = container.controller === reg.active ? reg.active : null;
        reg.addEventListener('updatefound', watchInstalling);
        watchInstalling();
        reg.active?.addEventListener('statechange', updateConnection);
        reg.waiting?.addEventListener('statechange', updateConnection);
      }
      if (reg.active && navigator.onLine) {
        if (reg === existing && !reg.waiting && !reg.installing) reg.update().catch(() => {});
      }
    } catch {
      registration = null;
    } finally {
      installingOffline = false;
      updateConnection();
    }
  }

  $('#apply-update-button').addEventListener('click', () => applyWaitingUpdate());
  $('#check-update-button').addEventListener('click', () => checkForAppUpdate(true));

  function askConfirm({
    title,
    text,
    action,
    submitLabel = 'Видалити',
    secondaryLabel = null,
    secondaryAction = null,
    requireAck = false,
    ackLabel = 'Підтверджую безповоротне видалення всіх записів',
  }) {
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    $('#confirm-error').textContent = '';
    confirmRequiresAck = requireAck;
    $('#confirm-ack-wrap').hidden = !requireAck;
    $('#confirm-ack-check').checked = false;
    $('#confirm-ack-label').textContent = ackLabel;
    $('#confirm-submit').disabled = requireAck;
    $('#confirm-submit').textContent = submitLabel;
    $('#confirm-secondary').hidden = !secondaryLabel || !secondaryAction;
    $('#confirm-secondary').textContent = secondaryLabel || '';
    confirmAction = action;
    confirmSecondaryAction = secondaryAction;
    showDialog('#confirm-dialog', requireAck ? '#confirm-ack-check' : '#confirm-submit');
  }

  $('#confirm-ack-check').addEventListener('change', () => {
    if (!confirmRequiresAck) return;
    $('#confirm-submit').disabled = !$('#confirm-ack-check').checked;
  });

  $('#confirm-submit').addEventListener('click', () => {
    if (!confirmAction || (confirmRequiresAck && !$('#confirm-ack-check').checked)) return;
    work($('#confirm-dialog'), async () => {
      await confirmAction();
      $('#confirm-dialog').close();
      confirmAction = null;
      confirmSecondaryAction = null;
      confirmRequiresAck = false;
    });
  });

  $('#confirm-secondary').addEventListener('click', () => {
    if (!confirmSecondaryAction) return;
    work($('#confirm-dialog'), async () => {
      await confirmSecondaryAction();
      $('#confirm-dialog').close();
      confirmAction = null;
      confirmSecondaryAction = null;
      confirmRequiresAck = false;
    });
  });

  $('#create-space-button').addEventListener('click', () => {
    if (busy || session) return;
    work(null, async () => {
      if (storageDamaged) {
        await bootWorkspace();
        if (storageDamaged) toast('Сховище недоступне. Записи не змінено.', true);
        return;
      }
      const epoch = sessionEpoch;
      try {
        const created = await createSpace();
        await enterSpace(created, epoch);
        notifyChange();
        toast('Локальне сховище готове до роботи');
      } catch (error) {
        if (error.code === 'SPACE_EXISTS') {
          await bootWorkspace();
        } else {
          toast(error.message || 'Не вдалося створити сховище', true);
        }
      }
    });
  });

  $('#delete-space-button').addEventListener('click', () => {
    if (busy || !session) return;
    askConfirm({
      title: 'Очистити сховище назавжди?',
      text: 'З цього профілю браузера буде видалено всі задачі, правила повторення, контакти, папки, нотатки та ключ. У застосунку немає резервної копії.',
      submitLabel: 'Очистити назавжди',
      requireAck: true,
      action: async () => {
        const active = session;
        await deleteSpace(active);
        clearSession();
        storageDamaged = false;
        notifyChange();
        renderView();
        toast('Локальне сховище повністю очищено');
      },
    });
  });

  function switchToScreen(target) {
    if (busy || !session) return;
    notesFilterDropdown.close(false);
    if (MAIN_SCREENS.includes(target)) {
      currentScreen = target;
      lastMainScreen = target;
    } else if (target === 'contacts') {
      currentScreen = 'contacts';
    } else {
      currentScreen = 'space';
      verifyOfflineCache();
      updateConnection();
    }
    renderView();
    $('#feed-scroll').scrollTop = 0;
  }

  function changeScreen(direction) {
    if (busy || !session || !MAIN_SCREENS.includes(currentScreen) || document.querySelector('dialog[open]')) return;
    const idx = MAIN_SCREENS.indexOf(currentScreen);
    const nextIdx = (idx + direction + MAIN_SCREENS.length) % MAIN_SCREENS.length;
    switchToScreen(MAIN_SCREENS[nextIdx]);
  }

  $('#screen-prev').addEventListener('click', () => changeScreen(-1));
  $('#screen-next').addEventListener('click', () => changeScreen(1));

  $('#nav-space').addEventListener('click', () => {
    if (busy || !session) return;
    if (currentScreen === 'space') switchToScreen(lastMainScreen);
    else switchToScreen('space');
  });

  $('#space-back-button').addEventListener('click', () => {
    if (busy || !session) return;
    switchToScreen(lastMainScreen);
  });

  $('#nav-add').addEventListener('click', () => {
    if (busy || !session) return;
    if (currentScreen === 'contacts') {
      openContactDialog(null);
      return;
    }
    if (currentScreen === 'space') {
      currentScreen = lastMainScreen;
      renderView();
      $('#feed-scroll').scrollTop = 0;
    }
    if (currentScreen === 'notes') openCreateNote();
    else if (currentScreen === 'sub-tasks') openCreateTask(true);
    else openCreateTask(false);
  });

  // Route each gesture to the surface where it started. Nested task details
  // are separate modal dialogs and must never page the list underneath.
  function bindHorizontalSwipe(surface, enabled, move, excluded) {
    let swipe = null;
    let suppressUntil = 0;
    function end(event, cancelled) {
      if (!swipe || event.pointerId !== swipe.pointerId) return;
      const start = swipe;
      swipe = null;
      document.documentElement.classList.remove('is-swiping');
      if (cancelled || !enabled()) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.3 && Date.now() - start.at < 1800) {
        suppressUntil = Date.now() + 420;
        move(dx < 0 ? 1 : -1);
      } else if (start.dragging) {
        suppressUntil = Date.now() + 300;
      }
    }
    surface.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary || event.button !== 0 || !enabled()) return;
      suppressUntil = 0;
      if (event.target.closest(excluded)) return;
      swipe = {
        pointerId: event.pointerId, x: event.clientX, y: event.clientY,
        at: Date.now(), dragging: false,
      };
    });
    window.addEventListener('pointermove', (event) => {
      if (!swipe || event.pointerId !== swipe.pointerId || swipe.dragging) return;
      const dx = Math.abs(event.clientX - swipe.x);
      const dy = Math.abs(event.clientY - swipe.y);
      if (event.pointerType !== 'mouse' && dy > 18 && dy > dx) {
        swipe = null;
        return;
      }
      if (dx > 12 && dx > dy * 1.2) {
        swipe.dragging = true;
        document.documentElement.classList.add('is-swiping');
        window.getSelection()?.removeAllRanges();
      }
    });
    window.addEventListener('pointerup', (event) => end(event, false));
    window.addEventListener('pointercancel', (event) => end(event, true));
    surface.addEventListener('click', (event) => {
      if (event.detail && Date.now() < suppressUntil) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);
  }

  bindHorizontalSwipe($('#swipe-surface'),
    () => session && !busy && MAIN_SCREENS.includes(currentScreen) && !document.querySelector('dialog[open]'),
    changeScreen, '.task-action, #load-more-days, .folder-bar-wrap');
  bindHorizontalSwipe(doneDialog.querySelector('.creator-card'),
    () => session && !busy && doneDialog.open && !document.querySelector('dialog[open]:not(#done-dialog)'),
    moveDoneTab, '.creator-footer, #load-more-done');

  async function loadMoreDays() {
    if (busy || !session || (currentScreen !== 'my-tasks' && currentScreen !== 'sub-tasks') || document.querySelector('dialog[open]')) return;
    const isSub = currentScreen === 'sub-tasks';
    await work(null, async () => {
      const nextDays = (isSub ? subTimelineDays : myTimelineDays) + 7;
      if (isSub) subTimelineDays = nextDays;
      else myTimelineDays = nextDays;
      await refreshOccurrences(timelineEnd());
      renderTasks();
    });
  }
  $('#load-more-days').addEventListener('click', loadMoreDays);

  function dismissOnBackdrop(dialog) {
    let startedOutside = false;
    const outside = (event) => {
      const bounds = dialog.getBoundingClientRect();
      return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
    };
    dialog.addEventListener('pointerdown', (event) => { startedOutside = event.target === dialog && outside(event); });
    dialog.addEventListener('pointercancel', () => { startedOutside = false; });
    dialog.addEventListener('close', () => { startedOutside = false; });
    dialog.addEventListener('click', (event) => {
      if (startedOutside && event.target === dialog && outside(event)) closeDialog(dialog);
      startedOutside = false;
    });
  }
  dismissOnBackdrop($('#contact-dialog'));
  dismissOnBackdrop($('#folder-dialog'));
  dismissOnBackdrop($('#install-dialog'));
  dismissOnBackdrop($('#confirm-dialog'));

  $$('[data-close]').forEach((button) => button.addEventListener('click', () => closeDialog(button.closest('dialog'))));
  $$('dialog:not(#task-dialog):not(#task-params-dialog):not(#note-dialog)').forEach((dialog) => {
    dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      if (dialog.id === 'confirm-dialog') {
        confirmAction = null;
        confirmSecondaryAction = null;
        confirmRequiresAck = false;
        $('#confirm-submit').disabled = false;
      }
      if (dialog.id === 'folder-dialog') {
        editingFolderId = null;
        onFolderCreatedCallback = null;
        $('#folder-name-input').value = '';
      }
      if (dialog.id === 'contact-dialog') {
        editingContactId = null;
        $('#contact-line1').value = '';
        $('#contact-line2').value = '';
      }
      if (dialog.id === 'task-detail-dialog' && !dialog.open) {
        const closedTaskId = detailTaskId;
        clearTaskDetail();
        if (session && doneDialog.open && !document.querySelector('dialog[open]:not(#done-dialog)')) {
          const doneRow = $$('#done-list [data-task-id]').find((item) => item.dataset.taskId === closedTaskId);
          const target = doneRow?.querySelector('[data-action="view"]') || $('#done-filter-bar [aria-selected="true"]');
          target.focus({ preventScroll: true });
        } else if (session && !document.querySelector('dialog[open]')) {
          const row = $$('#task-list [data-task-id]').find((item) => item.dataset.taskId === closedTaskId);
          (row?.querySelector('[data-action="view"]') || $('#nav-add'))?.focus({ preventScroll: true });
        }
      }
      drainPendingSync();
    });
  });

  function showInstall() {
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const root = $('#install-instructions');
    root.replaceChildren();
    const lines = standalone
      ? ['Додаток уже встановлено. Стан офлайн-режиму можна перевірити в розділі «Простір».']
      : ios
        ? [
          'Відкрий цю адресу в Safari.',
          'Натисни «Поширити» (значок квадрата зі стрілкою).',
          'Обери «На початковий екран» → «Додати».',
          'Відкрий додаток із головного екрана з підключенням до інтернету та дочекайся завантаження.',
        ]
        : [
          'У Chrome на телефоні відкрий меню ⋮ та вибери «Встановити додаток» або «Додати на головний екран».',
          'На комп’ютері скористайся значком встановлення в адресному рядку Chrome чи Edge або меню «Файл → Додати в Dock» у Safari на Mac.',
        ];
    const list = document.createElement('ol');
    list.className = 'install-steps';
    lines.forEach((line) => {
      const item = document.createElement('li');
      item.textContent = line;
      list.append(item);
    });
    root.append(list);
    $('#native-install-button').hidden = !deferredInstall || standalone;
    showDialog('#install-dialog');
  }
  $$('.install-button').forEach((button) => button.addEventListener('click', showInstall));
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstall = event;
  });
  window.addEventListener('appinstalled', () => {
    deferredInstall = null;
    $('#native-install-button').hidden = true;
    toast('Додаток встановлено');
  });
  $('#native-install-button').addEventListener('click', async () => {
    if (!deferredInstall) return;
    try {
      await deferredInstall.prompt();
      await deferredInstall.userChoice;
    } catch {
      toast('Скористайся меню браузера для встановлення.', true);
    }
    deferredInstall = null;
    $('#native-install-button').hidden = true;
  });

  document.addEventListener('keydown', (event) => {
    if (
      !session || busy || event.isComposing || event.ctrlKey || event.metaKey ||
      event.repeat || event.target.closest('input,textarea,select,[contenteditable]') || document.querySelector('dialog[open]')
    ) return;
    if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault();
      changeScreen(event.key === 'ArrowRight' ? 1 : -1);
      return;
    }
    if (event.altKey) return;
    if (event.code === 'KeyT' && (currentScreen === 'my-tasks' || currentScreen === 'sub-tasks')) {
      event.preventDefault();
      openCreateTask(currentScreen === 'sub-tasks');
    } else if (event.code === 'KeyN' && currentScreen === 'notes') {
      event.preventDefault();
      openCreateNote();
    }
  });

  async function syncFromOtherTab() {
    if (!session) {
      await bootWorkspace().catch(() => {});
      return;
    }
    if (busy || hasUnsavedChanges() || document.querySelector('dialog[open]')) {
      syncPending = true;
      return;
    }
    syncPending = false;
    try {
      const active = session;
      const applied = await reloadSession(active, () => session === active && !busy &&
        !hasUnsavedChanges() && !document.querySelector('dialog[open]'));
      if (!applied) {
        if (session === active) syncPending = true;
        return;
      }
      renderView();
      if (detailTaskId) renderTaskDetail();
      checkTaskAlerts();
    } catch (error) {
      if (error.code === 'INVALID_SESSION' || error.code === 'PROFILE_NOT_FOUND') {
        clearSession();
        await bootWorkspace().catch(() => {});
      }
    }
  }

  function drainPendingSync() {
    if (!syncPending || busy || hasUnsavedChanges() || document.querySelector('dialog[open]')) return;
    syncFromOtherTab().catch(() => {});
  }

  channel?.addEventListener('message', (event) => {
    if (event.origin && event.origin !== location.origin) return;
    if (event.data?.type !== 'workspace-updated' || typeof event.data.tabId !== 'string' || event.data.tabId.length > 64 || event.data.tabId === tabId) return;
    syncFromOtherTab().catch(() => {});
  });

  window.addEventListener('online', () => {
    updateConnection();
    checkForAppUpdate(false);
  });
  window.addEventListener('offline', updateConnection);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      concealOnLeave();
    } else {
      updateConcealment();
      if (session) {
        syncFromOtherTab().then(() => {
          refreshCalendar();
          checkTaskAlerts();
        }).catch(() => {});
      } else {
        bootWorkspace().catch(() => {});
      }
      if (navigator.onLine && Date.now() - lastUpdateCheck > 300000) {
        checkForAppUpdate(false);
      }
    }
  });

  window.addEventListener('beforeunload', (event) => {
    if (hasUnsavedChanges()) {
      flushAllDialogs().catch(() => {});
      event.preventDefault();
      event.returnValue = true;
    }
  });
  window.addEventListener('pagehide', concealOnLeave);
  window.addEventListener('pageshow', () => {
    updateConcealment();
    if (session) syncFromOtherTab().catch(() => {});
  });

  setInterval(() => {
    const today = localToday();
    if (session && !document.hidden) {
      if (today !== lastToday || generatedThrough !== timelineEnd()) refreshCalendar();
      checkTaskAlerts();
    }
    if (navigator.onLine && Date.now() - lastUpdateCheck > 1800000) {
      checkForAppUpdate(false);
    }
  }, 30000);

  async function boot() {
    try {
      if (!window.isSecureContext || location.protocol === 'file:') {
        throw new Error('Відкрий додаток через локальний сервер (localhost) або через GitHub Pages (HTTPS).');
      }
      if (!window.crypto?.subtle || !window.crypto?.randomUUID || !window.indexedDB || !window.HTMLDialogElement?.prototype?.showModal) {
        throw new Error('Онови браузер і перевір, чи дозволено зберігати дані сайту.');
      }
      await bootWorkspace();
      updateConnection();
      await setupOffline();
    } catch (error) {
      $('#welcome-view').hidden = false;
      $('#welcome-title').textContent = 'НЕ ВДАЛОСЯ ВІДКРИТИ';
      $('.welcome-intro').textContent = error.message || 'Не вдалося відкрити локальне сховище.';
      $('#welcome-controls').hidden = false;
      $('#create-space-label').textContent = 'ПОВТОРИТИ ЗАПУСК';
      $('#create-space-button').addEventListener('click', (event) => {
        event.stopImmediatePropagation();
        window.location.reload();
      }, { capture: true });
    }
  }

  boot();
}

if (typeof document !== 'undefined') {
  initApp();
}
