import { supabase } from './supabase';
import type { AttendanceRecord, ClassItem, SavedData, Student } from '../stores/attendance-store';

// All calls to the user's cloud data (Supabase). Row level security makes every query
// return only the signed-in account's own rows, so no filtering by owner is needed here.

function client() {
  if (!supabase) throw new Error('The cloud is not set up.');
  return supabase;
}

function fail(error: { message: string } | null) {
  if (error) throw new Error(error.message);
}

interface ClassRow {
  id: string;
  class_name: string;
}
interface StudentRow {
  id: string;
  class_id: string;
  full_name: string;
  qr_token: string;
}
interface RecordRow {
  id: string;
  student_id: string;
  event_date: string;
  session: AttendanceRecord['session'];
  scan: AttendanceRecord['scan'];
  scanned_at: string;
}

const toClassRow = (c: ClassItem): ClassRow => ({ id: c.id, class_name: c.className });
const toStudentRow = (s: Student): StudentRow => ({
  id: s.id,
  class_id: s.classId,
  full_name: s.fullName,
  qr_token: s.qrToken,
});
const toRecordRow = (r: AttendanceRecord): RecordRow => ({
  id: r.id,
  student_id: r.studentId,
  event_date: r.eventDate,
  session: r.session,
  scan: r.scan,
  scanned_at: r.scannedAt,
});

// The server returns at most 1000 rows per request, so read page by page.
async function fetchAll<T>(table: string): Promise<T[]> {
  const rows: T[] = [];
  const size = 1000;
  for (let from = 0; ; from += size) {
    const { data, error } = await client()
      .from(table)
      .select('*')
      .order('id')
      .range(from, from + size - 1);
    fail(error);
    const page = (data ?? []) as T[];
    rows.push(...page);
    if (page.length < size) break;
  }
  return rows;
}

const fromClassRow = (c: ClassRow): ClassItem => ({ id: c.id, className: c.class_name });
const fromStudentRow = (s: StudentRow): Student => ({
  id: s.id,
  classId: s.class_id,
  fullName: s.full_name,
  qrToken: s.qr_token,
});
const fromRecordRow = (r: RecordRow): AttendanceRecord => ({
  id: r.id,
  studentId: r.student_id,
  eventDate: r.event_date,
  session: r.session,
  scan: r.scan,
  scannedAt: r.scanned_at,
});

export async function fetchAllData() {
  const [classes, students, records] = await Promise.all([
    fetchAll<ClassRow>('classes'),
    fetchAll<StudentRow>('students'),
    fetchAll<RecordRow>('attendance'),
  ]);
  return {
    classes: classes.map(fromClassRow),
    students: students.map(fromStudentRow),
    records: records.map(fromRecordRow),
  };
}

async function insertChunks(table: string, rows: object[], upsertOn?: string) {
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const query = client().from(table);
    const { error } = upsertOn
      ? await query.upsert(chunk, { onConflict: upsertOn, ignoreDuplicates: true })
      : await query.insert(chunk);
    fail(error);
  }
}

// Classes and students are added with "do nothing if it exists", so sending them again (for
// example to repair a sync that did not fully arrive) is harmless.
export const insertClasses = (list: ClassItem[]) =>
  insertChunks('classes', list.map(toClassRow), 'id');
export const insertStudents = (list: Student[]) =>
  insertChunks('students', list.map(toStudentRow), 'id');
// A repeated record (same student, day, session and type) is ignored instead of failing.
export const insertRecords = (list: AttendanceRecord[]) =>
  insertChunks('attendance', list.map(toRecordRow), 'student_id,event_date,session,scan');

// Removes every row of the signed-in account. Row level security limits each delete to the
// account's own rows, and Supabase requires a filter on a delete, so "id is not null" is used to
// match all of them. Order matters: records and students first, because a class that still has
// students cannot be deleted (on delete restrict).
async function deleteAllRows(table: string) {
  const { error } = await client().from(table).delete().not('id', 'is', null);
  fail(error);
}
async function wipeAllData() {
  await deleteAllRows('attendance');
  await deleteAllRows('students');
  await deleteAllRows('classes');
}
async function writeAllData(data: SavedData) {
  // Parents before children: classes, then students, then their records.
  await insertClasses(data.classes);
  await insertStudents(data.students);
  await insertRecords(data.records);
}

// Replaces everything in the account with `next`. The database has no single "replace" step
// that can be called from the browser, so this is delete, then insert. To make that safe, the
// account's current data is downloaded first; if anything fails halfway, it is wiped again and the
// downloaded copy is written back. Returns the account's data as it is after the replace
// (downloaded again), so the caller shows what is really saved.
export async function replaceAllData(next: SavedData): Promise<SavedData> {
  const previous = await fetchAllData();
  try {
    await wipeAllData();
    await writeAllData(next);
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'Something went wrong.';
    try {
      await wipeAllData();
      await writeAllData(previous);
    } catch {
      throw new Error(
        `${reason} The previous data could not be fully put back. Import the backup file you downloaded, if you have one.`,
        { cause: e },
      );
    }
    throw new Error(`${reason} Nothing was changed: your previous data was put back.`, {
      cause: e,
    });
  }
  return fetchAllData();
}

export async function renameClassRemote(id: string, className: string) {
  const { error } = await client().from('classes').update({ class_name: className }).eq('id', id);
  fail(error);
}
export async function deleteClassRemote(id: string) {
  const { error } = await client().from('classes').delete().eq('id', id);
  fail(error);
}
export async function updateStudentRemote(id: string, fullName: string, classId: string) {
  const { error } = await client()
    .from('students')
    .update({ full_name: fullName, class_id: classId })
    .eq('id', id);
  fail(error);
}
export async function updateTokenRemote(id: string, qrToken: string) {
  const { error } = await client().from('students').update({ qr_token: qrToken }).eq('id', id);
  fail(error);
}
export async function deleteStudentRemote(id: string) {
  const { error } = await client().from('students').delete().eq('id', id);
  fail(error);
}
export async function deleteRecordRemote(id: string) {
  const { error } = await client().from('attendance').delete().eq('id', id);
  fail(error);
}

// ---- Live updates ----
// Supabase Realtime sends a message when a row of this account is added, changed or deleted, on
// this device or on any other. The tables must be added to the realtime publication (see
// supabase/migrations/005_realtime.sql). Access rules apply, so only the account's own rows arrive.
export type RemoteChange =
  | { kind: 'class'; op: 'insert' | 'update'; item: ClassItem }
  | { kind: 'student'; op: 'insert' | 'update'; item: Student }
  | { kind: 'record'; op: 'insert' | 'update'; item: AttendanceRecord }
  | { kind: 'class' | 'student' | 'record'; op: 'delete'; id: string };

export type LiveStatus = 'SUBSCRIBED' | 'TIMED_OUT' | 'CLOSED' | 'CHANNEL_ERROR';

// Starts listening. Returns the function that stops it. `onStatus` reports when the connection is
// made, lost or closed, so the caller can download the data again for anything missed meanwhile.
export function subscribeToChanges(
  onChange: (change: RemoteChange) => void,
  onStatus: (status: LiveStatus) => void,
) {
  const db = client();
  const channel = db.channel(`account-data-${crypto.randomUUID()}`);

  function listen<Row extends { id: string }>(
    table: string,
    toChange: (op: 'insert' | 'update', row: Row) => RemoteChange,
    kind: 'class' | 'student' | 'record',
  ) {
    channel.on('postgres_changes', { event: '*', schema: 'public', table }, (payload) => {
      if (payload.eventType === 'DELETE') {
        const id = (payload.old as { id?: string }).id;
        if (id) onChange({ kind, op: 'delete', id });
        return;
      }
      const op = payload.eventType === 'INSERT' ? 'insert' : 'update';
      onChange(toChange(op, payload.new as Row));
    });
  }
  listen<ClassRow>('classes', (op, r) => ({ kind: 'class', op, item: fromClassRow(r) }), 'class');
  listen<StudentRow>(
    'students',
    (op, r) => ({ kind: 'student', op, item: fromStudentRow(r) }),
    'student',
  );
  listen<RecordRow>(
    'attendance',
    (op, r) => ({ kind: 'record', op, item: fromRecordRow(r) }),
    'record',
  );

  channel.subscribe((status) => onStatus(status));
  return () => {
    void db.removeChannel(channel);
  };
}
