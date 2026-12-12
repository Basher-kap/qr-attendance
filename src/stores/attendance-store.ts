import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import * as cloud from '../lib/cloud-data';
import { cleanName } from '../utils/limits';
import { findMissing, fingerprint, isEmptyData, planMerge, type MergePlan } from '../lib/merge';
import { useAuthStore } from './auth-store';

export type Session = 'morning' | 'afternoon';
export type ScanType = 'check_in' | 'check_out';

export interface ClassItem {
  id: string;
  className: string;
}
export interface Student {
  id: string;
  classId: string;
  fullName: string;
  qrToken: string;
}
export interface AttendanceRecord {
  id: string;
  studentId: string;
  eventDate: string;
  session: Session;
  scan: ScanType;
  scannedAt: string;
}
export interface SavedData {
  classes: ClassItem[];
  students: Student[];
  records: AttendanceRecord[];
}

// Local calendar date (YYYY-MM-DD) from the device clock.
// Do not use toISOString() here: it returns the UTC date, which is
// yesterday for scans made between midnight and 8 AM in UTC+8.
export const localDate = (d: Date = new Date()) => {
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
};
const today = () => localDate();

// Spreadsheet import types.
export interface ParsedRecord {
  eventDate: string;
  session: Session;
  scan: ScanType;
  scannedAt: string;
}
export interface ParsedStudent {
  fullName: string;
  qrToken?: string;
  records?: ParsedRecord[]; // attendance read from the Morning/Afternoon in/out columns
}
export interface ImportPlan {
  classes: { name: string; students: ParsedStudent[] }[];
  warnings: string[];
}
export interface ImportCounts {
  classes: number;
  students: number;
  records: number;
}
export interface ImportPreviewRow {
  name: string;
  students: number;
  records: number;
}
// What an import would do: everything in the app is removed and replaced by the file.
export interface ImportPreview {
  current: ImportCounts; // in the app now, deleted by the import
  incoming: ImportCounts; // in the file, saved by the import
  rows: ImportPreviewRow[];
}
export interface ImportSummary {
  removed: ImportCounts;
  added: ImportCounts;
  tokensReplaced: number; // a QR value repeated in the file got a new value
  recordsSkipped: number; // the same scan repeated in the file
}

// Progress of the last "sync this device's data to my account", from sending to the check that
// every row is really in the account.
export interface SyncReport {
  phase: 'sending' | 'verifying' | 'done' | 'issues';
  added: { classes: number; students: number; records: number };
  missing: { classes: number; students: number; records: number };
  verifiedRecords: number; // attendance records confirmed in the account
  error: string;
}
const message = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.');

// ---- Guest data: saved in this browser (localStorage) ----
const STORAGE_KEY = 'qr-attendance:guest:v2';
const OLD_STORAGE_KEY = 'qr-attendance:guest:v1'; // numeric ids, converted once below
// Signing out copies the account's data to the device (see mirrorToDevice). MIRROR_KEY holds the
// fingerprint of the last copy, to tell whether the device data was changed by hand since then.
const MIRROR_KEY = 'qr-attendance:mirror:v2';
// Which account the last copy came from, so the copy is only used for that account.
const MIRROR_UID_KEY = 'qr-attendance:mirror-uid:v2';
// Set while the app works from the device copy because the account could not be reached. It holds
// the account id, and tells the next successful load to send what was recorded in the meantime.
const OFFLINE_KEY = 'qr-attendance:offline:v2';

function parseSaved(raw: string): SavedData {
  const data = JSON.parse(raw) as Partial<SavedData>;
  return {
    classes: Array.isArray(data.classes) ? data.classes : [],
    students: Array.isArray(data.students) ? data.students : [],
    records: Array.isArray(data.records) ? data.records : [],
  };
}

// Version 1 used numbers as ids. Cloud data needs ids that are unique on every device, so
// the old numbers are replaced by random ids, keeping all links between the rows.
function migrateV1(raw: string): SavedData {
  const old = JSON.parse(raw) as {
    classes?: { id: number; className: string }[];
    students?: { id: number; classId: number; fullName: string; qrToken: string }[];
    records?: (Omit<AttendanceRecord, 'studentId'> & { studentId: number })[];
  };
  const classIds = new Map<number, string>();
  const studentIds = new Map<number, string>();
  const classes = (old.classes ?? []).map((c) => {
    const id = crypto.randomUUID();
    classIds.set(c.id, id);
    return { id, className: c.className };
  });
  const students: Student[] = [];
  for (const s of old.students ?? []) {
    const classId = classIds.get(s.classId);
    if (!classId) continue;
    const id = crypto.randomUUID();
    studentIds.set(s.id, id);
    students.push({ id, classId, fullName: s.fullName, qrToken: s.qrToken });
  }
  const records: AttendanceRecord[] = [];
  for (const r of old.records ?? []) {
    const studentId = studentIds.get(r.studentId);
    if (studentId) records.push({ ...r, studentId });
  }
  return { classes, students, records };
}

function loadSaved(): SavedData {
  const empty: SavedData = { classes: [], students: [], records: [] };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return parseSaved(raw);
    const oldRaw = localStorage.getItem(OLD_STORAGE_KEY);
    if (oldRaw) {
      const migrated = migrateV1(oldRaw);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
      localStorage.removeItem(OLD_STORAGE_KEY);
      return migrated;
    }
    return empty;
  } catch {
    return empty;
  }
}

// The device data that was last synced to an account, as a fingerprint, so the same data is not
// offered again at every sign-in. Saved only after the account was confirmed to hold it.
const mergedKey = (uid: string) => `qr-attendance:merged:${uid}`;
const loadMerged = (uid: string) => {
  try {
    return localStorage.getItem(mergedKey(uid));
  } catch {
    return null;
  }
};
const saveMerged = (uid: string, value: string) => {
  try {
    localStorage.setItem(mergedKey(uid), value);
  } catch {
    /* the data is offered again next time */
  }
};

// Two places hold the data. Guest mode (not signed in) keeps it in this browser.
// Cloud mode (signed in with Google) keeps it in the user's own account. This store is the
// only place that touches data: screens call its functions and never know which mode is on.
export const useAttendanceStore = defineStore('attendance', () => {
  const auth = useAuthStore();
  const saved = loadSaved();
  const classes = ref<ClassItem[]>(saved.classes);
  const students = ref<Student[]>(saved.students);
  const records = ref<AttendanceRecord[]>(saved.records);
  const pendingToken = ref<string | null>(null);
  // Classes in a fixed order for every list: by name, ignoring capitals and reading numbers as
  // numbers (so "Grade 2" comes before "Grade 10"). The cloud returns rows in id order, which looks
  // random, so lists use this instead of `classes`.
  const sortedClasses = computed(() =>
    [...classes.value].sort((a, b) =>
      a.className.localeCompare(b.className, undefined, { numeric: true, sensitivity: 'base' }),
    ),
  );

  const mode = ref<'guest' | 'cloud'>('guest');
  const loading = ref(false);
  const loadError = ref('');
  const syncError = ref('');
  const saveFailed = ref(false); // the browser refused to save guest data
  const guestOffer = ref<SavedData | null>(null); // device data that can be synced after sign-in
  const mergeStats = ref<MergePlan['stats'] | null>(null); // what syncing it would do
  const offerDeferred = ref(false); // the person chose "Not now": can be reopened from the menu
  const syncReport = ref<SyncReport | null>(null);
  const syncReportOpen = ref(false);
  const lastVerifiedAt = ref(''); // when the account was last confirmed to hold everything
  // Signed in, but the account could not be reached: the screen shows the copy saved on this device.
  const offlineCopy = ref(false);
  // Live updates from other devices: off (not signed in), connecting, on, or reconnecting.
  const live = ref<'off' | 'connecting' | 'on' | 'reconnecting'>('off');

  // False while the sign-in is being checked or the account's data is loading.
  const ready = computed(() => auth.ready && !loading.value && !loadError.value);

  // Guest data is written to the browser. In cloud mode this never runs, so the data of
  // the account can never overwrite the guest data that is still on the device.
  watch(
    [classes, students, records],
    () => {
      if (mode.value !== 'guest') return;
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            classes: classes.value,
            students: students.value,
            records: records.value,
          }),
        );
        saveFailed.value = false;
      } catch {
        saveFailed.value = true;
      }
    },
    { deep: true },
  );

  // ---- Cloud: changes are applied on screen at once, then sent in order ----
  let chain: Promise<void> = Promise.resolve();
  const pendingSync = ref(0); // changes shown on screen that have not reached the account yet
  let version = 0; // counts changes made on screen, so a check never compares against stale data
  function sync(task: () => Promise<void>) {
    if (mode.value !== 'cloud') return;
    version++;
    pendingSync.value++;
    chain = chain
      .then(task)
      .catch((e: unknown) => {
        if (mode.value === 'cloud') syncError.value = message(e);
      })
      .finally(() => {
        pendingSync.value--;
      });
  }
  // Resolves when everything waiting to be sent has been sent.
  const flush = () => chain;

  // Offers to sync the data recorded on this device (as a guest) to the signed-in account, unless
  // it has nothing new for the account or it is the same data that was synced before. Called with
  // the account's data freshly downloaded, so the comparison is accurate.
  let forceOffer = false;
  function offerDeviceData(force: boolean) {
    if (mode.value !== 'cloud' || !auth.userId) return;
    const guest = loadSaved();
    if (isEmptyData(guest)) return;
    if (!force && loadMerged(auth.userId) === fingerprint(guest)) return;
    const { stats } = planMerge(guest, {
      classes: classes.value,
      students: students.value,
      records: records.value,
    });
    if (stats.classesAdded + stats.studentsAdded + stats.recordsAdded === 0) return;
    // Signing in never opens a prompt by itself: a fellow clerk who signs in on this device must
    // not be asked to add this device's data to their account by accident. The person has to ask
    // for it from the menu ("Sync device data"), which names the account the data would go to.
    if (!force) {
      offerDeferred.value = true;
      return;
    }
    guestOffer.value = guest;
    mergeStats.value = stats;
  }
  // From the menu, after "Not now": download the account again and offer once more.
  async function reopenOffer() {
    forceOffer = true;
    await reloadCloud();
  }

  // True once the account's data was downloaded into the screen, so what is on the screen can be
  // trusted as the account's data (not guest data, and not half loaded).
  let cloudLoaded = false;
  let mirrorUid = ''; // the account the screen's data belongs to

  // Saves the account's data on this device: the same ids and the same QR values, with every class,
  // student and attendance record as shown on the screen (so scans, new students and edits made
  // while signed in are all kept). It runs shortly after every change while signed in, and once more
  // on sign-out, when the screen then shows it as guest data.
  // Data recorded on this device as a guest is never thrown away: when the device holds anything the
  // account does not have (and it is not just an older copy of the account), the account's data is
  // ADDED to the device data instead of replacing it.
  function mirrorToDevice() {
    if (!cloudLoaded) return;
    const account: SavedData = {
      classes: classes.value,
      students: students.value,
      records: records.value,
    };
    try {
      const existing = loadSaved();
      const olderCopy = fingerprint(existing) === localStorage.getItem(MIRROR_KEY);
      const unsynced = planMerge(existing, account).stats;
      const hasGuestOnlyData =
        !olderCopy && unsynced.classesAdded + unsynced.studentsAdded + unsynced.recordsAdded > 0;
      if (hasGuestOnlyData) {
        const add = planMerge(account, existing);
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            classes: existing.classes.concat(add.classes),
            students: existing.students.concat(add.students),
            records: existing.records.concat(add.records),
          }),
        );
      } else {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(account));
        localStorage.setItem(MIRROR_KEY, fingerprint(account));
      }
      localStorage.setItem(MIRROR_UID_KEY, mirrorUid);
      saveFailed.value = false;
    } catch {
      saveFailed.value = true; // the browser refused: the device keeps its earlier data
    }
  }

  // While signed in, the copy follows every change. It waits when this device holds data that is
  // still to be offered to the account, so that data is not replaced before the person decides.
  let mirrorTimer: ReturnType<typeof setTimeout> | undefined;
  const mirrorPaused = () => !!guestOffer.value || offerDeferred.value;
  watch(
    [classes, students, records],
    () => {
      if (mode.value !== 'cloud' || !cloudLoaded) return;
      clearTimeout(mirrorTimer);
      mirrorTimer = setTimeout(() => {
        if (mode.value === 'cloud' && !mirrorPaused()) mirrorToDevice();
      }, 400);
    },
    { deep: true },
  );
  if (typeof window !== 'undefined') {
    // A tab that is closed or hidden right after a change must not miss the copy.
    window.addEventListener('pagehide', () => {
      if (mode.value === 'cloud' && !mirrorPaused()) mirrorToDevice();
    });
  }

  // ---- Live updates ----
  // While signed in, changes made on other devices (or other windows) of the same account arrive
  // by Supabase Realtime and are applied to the screen at once. Changes are applied by id, so one
  // that this device made itself (which also comes back) changes nothing.
  let liveId = 0;
  let stopLiveFeed: (() => void) | null = null;
  let importing = false; // an import is replacing everything: its own messages are ignored
  const recentlyDeleted = new Set<string>(); // ids removed here, so a late message cannot bring them back
  function forget(id: string) {
    recentlyDeleted.add(id);
    setTimeout(() => recentlyDeleted.delete(id), 60_000);
  }

  function applyRemote(change: cloud.RemoteChange) {
    if (mode.value !== 'cloud' || !cloudLoaded || importing) return;
    if (change.op === 'delete') {
      if (change.kind === 'class') {
        classes.value = classes.value.filter((c) => c.id !== change.id);
      } else if (change.kind === 'student') {
        const gone = studentById(change.id);
        if (gone && pendingToken.value === gone.qrToken) pendingToken.value = null;
        students.value = students.value.filter((s) => s.id !== change.id);
        records.value = records.value.filter((r) => r.studentId !== change.id);
      } else {
        records.value = records.value.filter((r) => r.id !== change.id);
      }
      return;
    }
    if (change.kind === 'class') {
      const have = classById(change.item.id);
      if (have) have.className = change.item.className;
      else if (change.op === 'insert' && !recentlyDeleted.has(change.item.id)) {
        classes.value.push(change.item);
      }
    } else if (change.kind === 'student') {
      const have = studentById(change.item.id);
      if (have) Object.assign(have, change.item);
      else if (change.op === 'insert' && !recentlyDeleted.has(change.item.id)) {
        students.value.push(change.item);
      }
    } else {
      const item = change.item;
      const have = records.value.find((r) => r.id === item.id);
      if (have) {
        Object.assign(have, item);
      } else if (
        change.op === 'insert' &&
        !recentlyDeleted.has(item.id) &&
        !recentlyDeleted.has(item.studentId) &&
        !recordFor(item.studentId, item.session, item.scan, item.eventDate)
      ) {
        records.value.push(item);
      }
    }
  }

  // Downloads the account again and shows it, for anything a message may have missed (while the
  // connection was down, or the page was in the background). It waits when this device still has
  // changes to send, so those are never replaced, and skips if something changed meanwhile.
  let refreshing = false;
  async function refreshQuietly() {
    if (mode.value !== 'cloud' || !cloudLoaded || refreshing || importing) return;
    if (pendingSync.value || syncError.value) return;
    refreshing = true;
    const token = loadToken;
    const seen = version;
    try {
      const data = await cloud.fetchAllData();
      if (token !== loadToken || seen !== version || pendingSync.value) return;
      classes.value = data.classes;
      students.value = data.students;
      records.value = data.records;
    } catch {
      /* the next message, or coming back to the page, tries again */
    } finally {
      refreshing = false;
    }
  }

  function stopLive() {
    liveId++;
    stopLiveFeed?.();
    stopLiveFeed = null;
    live.value = 'off';
  }
  function startLive() {
    stopLive();
    const id = liveId;
    live.value = 'connecting';
    try {
      stopLiveFeed = cloud.subscribeToChanges(
        (change) => {
          if (id === liveId) applyRemote(change);
        },
        (status) => {
          if (id !== liveId) return;
          if (status === 'SUBSCRIBED') {
            live.value = 'on';
            void refreshQuietly(); // closes the gap between the download and the connection
          } else {
            live.value = 'reconnecting';
          }
        },
      );
    } catch {
      live.value = 'off';
    }
  }
  if (typeof document !== 'undefined') {
    // Coming back to the page (a phone that was asleep, another tab) shows the latest data.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void refreshQuietly();
    });
  }

  // Data on the screen or on the device that the account may not have: changes that failed to send
  // (before a reload), or what was recorded from the device copy while the account was out of
  // reach. Returns null when there is none.
  function takeUnsent(): SavedData | null {
    if (mode.value === 'cloud' && cloudLoaded && syncError.value) {
      return {
        classes: [...classes.value],
        students: [...students.value],
        records: [...records.value],
      };
    }
    try {
      if (auth.userId && localStorage.getItem(OFFLINE_KEY) === auth.userId) {
        localStorage.removeItem(OFFLINE_KEY);
        return loadSaved();
      }
    } catch {
      /* nothing to send */
    }
    return null;
  }
  // Adds what is missing in the account (new classes, students and records only) and sends it.
  function sendUnsent(local: SavedData) {
    const plan = planMerge(local, {
      classes: classes.value,
      students: students.value,
      records: records.value,
    });
    if (!plan.classes.length && !plan.students.length && !plan.records.length) return;
    classes.value = classes.value.concat(plan.classes);
    students.value = students.value.concat(plan.students);
    records.value = records.value.concat(plan.records);
    sync(async () => {
      await cloud.insertClasses(plan.classes);
      await cloud.insertStudents(plan.students);
      await cloud.insertRecords(plan.records);
    });
  }

  // The account could not be reached: if this device holds a copy of THIS account's data, work from
  // it (changes are saved on the device) until the account can be reached again.
  function useDeviceCopy(e: unknown) {
    const uid = auth.userId;
    if (!uid) return false;
    const unreachable = !navigator.onLine || /fetch|network|load failed/i.test(message(e));
    if (!unreachable) return false;
    try {
      if (localStorage.getItem(MIRROR_UID_KEY) !== uid) return false;
      if (localStorage.getItem(STORAGE_KEY) === null) return false;
      localStorage.setItem(OFFLINE_KEY, uid);
    } catch {
      return false;
    }
    const device = loadSaved();
    stopLive();
    mode.value = 'guest';
    classes.value = device.classes;
    students.value = device.students;
    records.value = device.records;
    offlineCopy.value = true;
    return true;
  }

  let loadToken = 0;
  async function enterCloud() {
    const token = ++loadToken;
    const unsent = takeUnsent();
    stopLive();
    cloudLoaded = false;
    offlineCopy.value = false;
    mode.value = 'cloud';
    loading.value = true;
    loadError.value = '';
    syncError.value = '';
    guestOffer.value = null;
    mergeStats.value = null;
    offerDeferred.value = false;
    try {
      const data = await cloud.fetchAllData();
      if (token !== loadToken) return;
      classes.value = data.classes;
      students.value = data.students;
      records.value = data.records;
      cloudLoaded = true;
      mirrorUid = auth.userId ?? '';
      if (unsent) sendUnsent(unsent);
      startLive();
      offerDeviceData(forceOffer);
      forceOffer = false;
    } catch (e) {
      if (token === loadToken && !useDeviceCopy(e)) loadError.value = message(e);
    } finally {
      if (token === loadToken) loading.value = false;
    }
  }

  function enterGuest() {
    clearTimeout(mirrorTimer);
    stopLive();
    if (mode.value === 'cloud') mirrorToDevice();
    cloudLoaded = false;
    offlineCopy.value = false;
    loadToken++;
    mode.value = 'guest';
    loading.value = false;
    loadError.value = '';
    syncError.value = '';
    guestOffer.value = null;
    mergeStats.value = null;
    offerDeferred.value = false;
    syncReport.value = null;
    syncReportOpen.value = false;
    const guest = loadSaved();
    classes.value = guest.classes;
    students.value = guest.students;
    records.value = guest.records;
    pendingToken.value = null;
  }

  watch(
    () => auth.userId,
    (id, previous) => {
      if (id) void enterCloud();
      else if (previous) enterGuest();
    },
    { immediate: true },
  );

  async function reloadCloud() {
    await flush();
    await enterCloud();
  }

  // Syncs the data recorded on this device to the signed-in account (see lib/merge.ts). Only what
  // is missing is added: classes and students with the same name are treated as the same, and an
  // attendance record that is already in the account is skipped. Then the account is downloaded
  // again and compared with the screen, and anything that did not arrive is sent once more
  // (see verifyCloud).
  function uploadGuestData() {
    const offer = guestOffer.value;
    if (!offer || mode.value !== 'cloud') return;
    const plan = planMerge(offer, {
      classes: classes.value,
      students: students.value,
      records: records.value,
    });
    classes.value = classes.value.concat(plan.classes);
    students.value = students.value.concat(plan.students);
    records.value = records.value.concat(plan.records);
    sync(async () => {
      await cloud.insertClasses(plan.classes);
      await cloud.insertStudents(plan.students);
      await cloud.insertRecords(plan.records);
    });
    guestOffer.value = null;
    mergeStats.value = null;
    offerDeferred.value = false;
    syncReport.value = {
      phase: 'sending',
      added: {
        classes: plan.classes.length,
        students: plan.students.length,
        records: plan.records.length,
      },
      missing: { classes: 0, students: 0, records: 0 },
      verifiedRecords: 0,
      error: '',
    };
    syncReportOpen.value = true;
    void verifyCloud(fingerprint(offer));
  }
  function dismissOffer() {
    guestOffer.value = null;
    mergeStats.value = null;
    offerDeferred.value = true;
  }

  // Confirms that the account holds everything shown on the screen: waits until everything is
  // sent, downloads the account, and looks for classes, students and attendance records that are
  // missing. Missing ones are sent once more and the check runs again. The device data counts as
  // synced (and is not offered again) only when the check passes.
  let verifying = false;
  async function verifyCloud(deviceFingerprint: string) {
    const report = syncReport.value;
    const token = loadToken;
    const who = auth.userId;
    if (verifying || !report || mode.value !== 'cloud' || !who) return;
    verifying = true;
    pendingDeviceFingerprint = deviceFingerprint;
    report.phase = 'sending';
    report.error = '';
    try {
      let resent = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        await flush();
        if (token !== loadToken) return;
        report.phase = 'verifying';
        const seen = version;
        const remote = await cloud.fetchAllData();
        if (token !== loadToken) return;
        if (seen !== version || pendingSync.value) continue; // changed meanwhile: check again
        const missing = findMissing(
          { classes: classes.value, students: students.value, records: records.value },
          remote,
        );
        const count = {
          classes: missing.classes.length,
          students: missing.students.length,
          records: missing.records.length,
        };
        report.missing = count;
        if (!count.classes && !count.students && !count.records) {
          report.verifiedRecords = records.value.length;
          report.phase = 'done';
          lastVerifiedAt.value = new Date().toISOString();
          saveMerged(who, pendingDeviceFingerprint);
          return;
        }
        if (resent) break;
        resent = true;
        sync(async () => {
          await cloud.insertClasses(missing.classes);
          await cloud.insertStudents(missing.students);
          await cloud.insertRecords(missing.records);
        });
      }
      report.phase = 'issues';
      report.error = syncError.value || 'Some data could not be confirmed in your account.';
    } catch (e) {
      if (token !== loadToken) return;
      report.phase = 'issues';
      report.error = message(e);
    } finally {
      verifying = false;
    }
  }
  let pendingDeviceFingerprint = '';
  function retryVerify() {
    if (syncReport.value) void verifyCloud(pendingDeviceFingerprint);
  }
  function clearSyncError() {
    syncError.value = '';
  }

  // ---- Reading ----
  function studentByToken(token: string) {
    return students.value.find((s) => s.qrToken === token);
  }
  function studentById(id: string) {
    return students.value.find((s) => s.id === id);
  }
  function classById(id: string) {
    return classes.value.find((c) => c.id === id);
  }
  function studentsOfClass(classId: string) {
    return students.value.filter((s) => s.classId === classId);
  }

  // ---- Classes ----
  function createClass(className: string) {
    const cls: ClassItem = {
      id: crypto.randomUUID(),
      className: cleanName(className) || 'Unnamed',
    };
    classes.value.push(cls);
    return { ...cls };
  }
  function addClass(className: string) {
    const cls = createClass(className);
    sync(() => cloud.insertClasses([cls]));
    return cls.id;
  }
  // Class names are unique (case-insensitive), like the unique rule in the database.
  function classNameTaken(name: string, exceptId?: string) {
    const wanted = cleanName(name).toLowerCase();
    return classes.value.some(
      (c) => c.id !== exceptId && c.className.trim().toLowerCase() === wanted,
    );
  }
  function renameClass(id: string, className: string) {
    const cls = classById(id);
    if (!cls || classNameTaken(className, id)) return false;
    cls.className = cleanName(className) || cls.className;
    const name = cls.className;
    sync(() => cloud.renameClassRemote(id, name));
    return true;
  }
  // A class that still has students cannot be deleted (on delete restrict).
  function deleteClass(id: string): 'ok' | 'has-students' {
    if (students.value.some((s) => s.classId === id)) return 'has-students';
    classes.value = classes.value.filter((c) => c.id !== id);
    forget(id);
    sync(() => cloud.deleteClassRemote(id));
    return 'ok';
  }

  // ---- Students ----
  function createStudent(classId: string, fullName: string, qrToken: string) {
    const student: Student = {
      id: crypto.randomUUID(),
      classId,
      fullName: cleanName(fullName) || 'Unnamed',
      qrToken,
    };
    students.value.push(student);
    return { ...student };
  }
  function addStudent(classId: string, fullName: string, qrToken: string = crypto.randomUUID()) {
    const student = createStudent(classId, fullName, qrToken);
    sync(() => cloud.insertStudents([student]));
  }
  function updateStudent(id: string, changes: { fullName: string; classId: string }) {
    const student = studentById(id);
    if (!student) return;
    student.fullName = cleanName(changes.fullName) || student.fullName;
    student.classId = changes.classId;
    const { fullName, classId } = student;
    sync(() => cloud.updateStudentRemote(id, fullName, classId));
  }
  // Deleting a student also deletes their attendance records (on delete cascade).
  function deleteStudent(id: string) {
    const student = studentById(id);
    if (student && pendingToken.value === student.qrToken) pendingToken.value = null;
    students.value = students.value.filter((s) => s.id !== id);
    records.value = records.value.filter((r) => r.studentId !== id);
    forget(id);
    sync(() => cloud.deleteStudentRemote(id));
  }
  // Gives the student a new QR token. Attendance records stay linked by student id.
  function regenerateToken(id: string) {
    const student = studentById(id);
    if (!student) return null;
    if (pendingToken.value === student.qrToken) pendingToken.value = null;
    const token = crypto.randomUUID();
    student.qrToken = token;
    sync(() => cloud.updateTokenRemote(id, token));
    return token;
  }

  // ---- Spreadsheet import ----
  // Importing REPLACES all the data: every class, student and attendance record in the app (or in
  // the signed-in account) is deleted and the content of the file is saved in its place. This is
  // how the cloud data is updated by hand from a file, e.g. one exported from the device.
  const currentCounts = (): ImportCounts => ({
    classes: classes.value.length,
    students: students.value.length,
    records: records.value.length,
  });

  // Turns the file into the data that will be saved. Nothing in the app is changed here.
  // A QR value from the file is kept when it is used only once in the file, so printed codes stay
  // valid. Ids are created new. A class, student or scan repeated in the file is kept once.
  function buildReplacement(plan: ImportPlan) {
    const data: SavedData = { classes: [], students: [], records: [] };
    let tokensReplaced = 0;
    let recordsSkipped = 0;
    const usedTokens = new Set<string>();
    const recordKeys = new Set<string>();
    const rows: ImportPreviewRow[] = [];
    const classByName = new Map<string, ClassItem>();
    const rowByClass = new Map<string, ImportPreviewRow>();
    const studentKeys = new Set<string>();

    for (const c of plan.classes) {
      const name = cleanName(c.name) || 'Unnamed';
      const nameKey = name.toLowerCase();
      let cls = classByName.get(nameKey);
      let row = rowByClass.get(nameKey);
      if (!cls || !row) {
        cls = { id: crypto.randomUUID(), className: name };
        classByName.set(nameKey, cls);
        data.classes.push(cls);
        row = { name, students: 0, records: 0 };
        rowByClass.set(nameKey, row);
        rows.push(row);
      }
      for (const s of c.students) {
        const fullName = cleanName(s.fullName);
        if (!fullName) continue;
        const studentKey = `${cls.id}|${fullName.toLowerCase()}`;
        if (studentKeys.has(studentKey)) continue;
        studentKeys.add(studentKey);
        let token = s.qrToken;
        if (!token || usedTokens.has(token)) {
          if (token) tokensReplaced++;
          token = crypto.randomUUID();
        }
        usedTokens.add(token);
        const student: Student = {
          id: crypto.randomUUID(),
          classId: cls.id,
          fullName,
          qrToken: token,
        };
        data.students.push(student);
        row.students++;
        for (const r of s.records ?? []) {
          const key = recordKey(student.id, r);
          if (recordKeys.has(key)) {
            recordsSkipped++;
            continue;
          }
          recordKeys.add(key);
          data.records.push({ id: crypto.randomUUID(), studentId: student.id, ...r });
          row.records++;
        }
      }
    }
    return { data, rows, tokensReplaced, recordsSkipped };
  }
  // One attendance record per student, day, session and type, like the rule in the database.
  function recordKey(
    studentId: string,
    r: { eventDate: string; session: Session; scan: ScanType },
  ) {
    return `${studentId}|${r.eventDate}|${r.session}|${r.scan}`;
  }

  // Shows what an import would do, without changing anything.
  function previewImport(plan: ImportPlan): ImportPreview {
    const { data, rows } = buildReplacement(plan);
    return {
      current: currentCounts(),
      incoming: {
        classes: data.classes.length,
        students: data.students.length,
        records: data.records.length,
      },
      rows,
    };
  }

  // Replaces all the data with the content of the file. In cloud mode the account is changed first
  // and the screen shows what was really saved (see cloud.replaceAllData, which puts the old data
  // back if saving fails); a failure throws and leaves the screen as it was. Nothing is sent in the
  // background here, so the person sees the result before closing the dialog.
  async function applyImport(plan: ImportPlan): Promise<ImportSummary> {
    const { data, tokensReplaced, recordsSkipped } = buildReplacement(plan);
    const removed = currentCounts();
    let next: SavedData = data;
    if (mode.value === 'cloud') {
      const token = loadToken;
      await flush(); // changes still waiting to be sent must not land after the replacement
      importing = true; // the many delete and insert messages of the replacement are ignored
      try {
        next = await cloud.replaceAllData(data);
      } finally {
        importing = false;
      }
      if (token !== loadToken || mode.value !== 'cloud') {
        throw new Error('You signed out while importing. Check your data and import again.');
      }
      version++;
    }
    classes.value = next.classes;
    students.value = next.students;
    records.value = next.records;
    pendingToken.value = null;
    return {
      removed,
      added: {
        classes: next.classes.length,
        students: next.students.length,
        records: next.records.length,
      },
      tokensReplaced,
      recordsSkipped,
    };
  }

  // ---- Attendance ----
  // The date defaults to today (YYYY-MM-DD, local time).
  function recordFor(studentId: string, session: Session, scan: ScanType, date: string = today()) {
    return records.value.find(
      (r) =>
        r.studentId === studentId &&
        r.eventDate === date &&
        r.session === session &&
        r.scan === scan,
    );
  }
  // All records for one day (YYYY-MM-DD).
  function recordsOn(date: string) {
    return records.value.filter((r) => r.eventDate === date);
  }
  // Returns the saved record, or null when the same record already exists today.
  function addRecord(studentId: string, session: Session, scan: ScanType) {
    if (recordFor(studentId, session, scan)) return null;
    const record: AttendanceRecord = {
      id: crypto.randomUUID(),
      studentId,
      eventDate: today(),
      session,
      scan,
      scannedAt: new Date().toISOString(),
    };
    records.value.push(record);
    const row = { ...record };
    sync(() => cloud.insertRecords([row]));
    return record;
  }
  // Used by Undo right after a record is saved.
  function removeRecord(id: string) {
    records.value = records.value.filter((r) => r.id !== id);
    forget(id);
    sync(() => cloud.deleteRecordRemote(id));
  }

  return {
    classes,
    sortedClasses,
    students,
    records,
    pendingToken,
    mode,
    ready,
    loading,
    loadError,
    syncError,
    pendingSync,
    saveFailed,
    guestOffer,
    mergeStats,
    offerDeferred,
    syncReport,
    syncReportOpen,
    lastVerifiedAt,
    offlineCopy,
    live,
    reloadCloud,
    reopenOffer,
    retryVerify,
    flush,
    uploadGuestData,
    dismissOffer,
    clearSyncError,
    studentByToken,
    studentById,
    classById,
    studentsOfClass,
    addClass,
    classNameTaken,
    renameClass,
    deleteClass,
    addStudent,
    updateStudent,
    deleteStudent,
    regenerateToken,
    previewImport,
    applyImport,
    recordFor,
    recordsOn,
    addRecord,
    removeRecord,
  };
});
