<template>
  <q-dialog v-model="exportOpen">
    <q-card style="min-width: 320px; max-width: 420px">
      <q-card-section class="text-h6">Export to spreadsheet</q-card-section>
      <q-card-section class="column q-gutter-y-md">
        <q-option-group
          v-model="exportKind"
          type="radio"
          :options="[
            { label: 'All classes (one sheet per class)', value: 'all' },
            { label: 'Attendance for one date', value: 'daily' },
          ]"
        />
        <template v-if="exportKind === 'all'">
          <div class="text-grey-7">
            Every class becomes its own sheet (tab) in one file. The Morning and Afternoon in/out
            columns hold the date and time of every scan, so importing the file again restores each
            student's attendance.
          </div>
          <q-banner dense class="bg-orange-1 text-grey-9">
            The QR Code column holds each student's QR value. Keep the file private.
          </q-banner>
        </template>
        <template v-else>
          <div class="text-grey-7">
            One sheet named "{{ exportDate }} Attendance" with all students. Each cell shows the
            time of the scan. Status is Present when all four scans are done, Incomplete when some
            are missing, and Absent when there are none.
          </div>
          <q-input v-model="exportDate" outlined dense label="Date" mask="####-##-##">
            <template #append>
              <q-icon name="event" class="cursor-pointer">
                <q-popup-proxy cover transition-show="scale" transition-hide="scale">
                  <q-date
                    v-model="exportDate"
                    mask="YYYY-MM-DD"
                    :events="hasRecords"
                    :options="notFuture"
                  >
                    <div class="row justify-end">
                      <q-btn v-close-popup flat no-caps label="Close" color="primary" />
                    </div>
                  </q-date>
                </q-popup-proxy>
              </q-icon>
            </template>
          </q-input>
        </template>
        <q-banner v-if="error" dense class="bg-red-1 text-negative">{{ error }}</q-banner>
      </q-card-section>
      <q-card-actions align="right">
        <q-btn flat no-caps label="Cancel" v-close-popup />
        <q-btn
          color="primary"
          no-caps
          label="Download"
          :loading="busy"
          :disable="exportKind === 'daily' && !dateValid"
          @click="doExport"
        />
      </q-card-actions>
    </q-card>
  </q-dialog>

  <q-dialog v-model="importOpen" :persistent="busy">
    <q-card style="min-width: 320px; max-width: 460px; width: 100%">
      <q-card-section class="text-h6">Import from spreadsheet</q-card-section>

      <template v-if="step === 'pick'">
        <q-card-section class="column q-gutter-y-md">
          <q-banner dense class="bg-orange-1 text-grey-9">
            Importing <b>replaces all your data</b>. Every class, student and attendance record
            currently in the app is deleted and the file takes its place.
          </q-banner>
          <div class="text-grey-7">
            Use an .xlsx file with one sheet (tab) per class. All sheets are imported together. The
            sheet name is the class name, and each row needs a Full Name. Attendance in the Morning
            and Afternoon in/out columns is imported too (a date and time such as 2026-11-01
            08:02:00, or a date alone).
          </div>
          <q-file
            v-model="file"
            outlined
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            label="Choose .xlsx file"
            :loading="busy"
            @update:model-value="onFile"
          >
            <template #prepend><q-icon name="attach_file" /></template>
          </q-file>
          <q-btn
            flat
            dense
            no-caps
            color="primary"
            icon="description"
            label="Download blank template"
            @click="getTemplate"
          />
          <q-banner v-if="error" dense class="bg-red-1 text-negative">{{ error }}</q-banner>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn flat no-caps label="Cancel" v-close-popup />
        </q-card-actions>
      </template>

      <template v-else-if="step === 'preview' && preview">
        <q-card-section class="column q-gutter-y-sm">
          <q-banner dense class="bg-red-1 text-negative">
            <div class="text-weight-bold">This replaces everything in the app.</div>
            <div>
              Deleted now: {{ describe(preview.current) }}.<br />
              Saved from the file: {{ describe(preview.incoming) }}.
            </div>
          </q-banner>
          <q-list bordered separator>
            <q-item v-for="row in preview.rows" :key="row.name">
              <q-item-section>
                <q-item-label>{{ row.name }}</q-item-label>
                <q-item-label caption>
                  {{ row.students }} {{ row.students === 1 ? 'student' : 'students' }},
                  {{ row.records }} attendance {{ row.records === 1 ? 'record' : 'records' }}
                </q-item-label>
              </q-item-section>
            </q-item>
          </q-list>
          <q-banner v-if="plan && plan.warnings.length" dense class="bg-orange-1 text-grey-9">
            <div v-for="(w, i) in plan.warnings" :key="i">{{ w }}</div>
          </q-banner>
          <q-btn
            v-if="preview.current.classes || preview.current.students || preview.current.records"
            flat
            dense
            no-caps
            color="primary"
            icon="download"
            label="Download a backup of the current data first"
            :disable="busy"
            @click="downloadBackup"
          />
          <q-checkbox
            v-model="confirmed"
            :disable="busy"
            label="I understand the current data will be deleted"
          />
          <q-banner v-if="error" dense class="bg-red-1 text-negative">{{ error }}</q-banner>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn flat no-caps label="Back" :disable="busy" @click="reset" />
          <q-btn
            color="negative"
            no-caps
            label="Replace all data"
            :loading="busy"
            :disable="!canImport"
            @click="doImport"
          />
        </q-card-actions>
      </template>

      <template v-else>
        <q-card-section v-if="summary" class="column q-gutter-y-xs">
          <div>All data was replaced with the file.</div>
          <div>Deleted: {{ describe(summary.removed) }}.</div>
          <div>Saved: {{ describe(summary.added) }}.</div>
          <div v-if="summary.recordsSkipped" class="text-grey-7">
            Ignored {{ summary.recordsSkipped }} repeated attendance
            {{ summary.recordsSkipped === 1 ? 'record' : 'records' }} in the file.
          </div>
          <div v-if="summary.tokensReplaced" class="text-grey-7">
            {{ summary.tokensReplaced }} QR
            {{ summary.tokensReplaced === 1 ? 'value was' : 'values were' }} repeated in the file,
            so new ones were created.
          </div>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn color="primary" no-caps label="Done" v-close-popup />
        </q-card-actions>
      </template>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  localDate,
  useAttendanceStore,
  type ImportCounts,
  type ImportPlan,
  type ImportPreview,
  type ImportSummary,
} from '../stores/attendance-store';
import {
  buildDailyExport,
  buildExport,
  buildTemplate,
  parseStudents,
  saveFile,
} from '../utils/spreadsheet';
import { ImportLimitError } from '../utils/limits';

const store = useAttendanceStore();
const busy = ref(false);
const error = ref('');

// Export
const exportOpen = ref(false);
const exportKind = ref<'all' | 'daily'>('all');
const exportDate = ref(localDate());
const dateValid = computed(
  () => /^\d{4}-\d{2}-\d{2}$/.test(exportDate.value) && !Number.isNaN(Date.parse(exportDate.value)),
);
// The date picker hands over dates as YYYY/MM/DD, whatever the mask is.
const hasRecords = (d: string) => {
  const day = d.replace(/\//g, '-');
  return store.records.some((r) => r.eventDate === day);
};
const notFuture = (d: string) => d.replace(/\//g, '-') <= localDate();

function openExport() {
  error.value = '';
  exportOpen.value = true;
}

async function doExport() {
  busy.value = true;
  error.value = '';
  try {
    const data = { classes: store.classes, students: store.students, records: store.records };
    if (exportKind.value === 'daily') {
      await saveFile(
        await buildDailyExport(data, exportDate.value),
        `${exportDate.value} Attendance.xlsx`,
      );
    } else {
      await saveFile(await buildExport(data), `QR_Attendee_${localDate()}.xlsx`);
    }
    exportOpen.value = false;
  } catch {
    error.value = 'The spreadsheet could not be created.';
  } finally {
    busy.value = false;
  }
}

// Import (replaces all the data)
const importOpen = ref(false);
const step = ref<'pick' | 'preview' | 'done'>('pick');
const file = ref<File | null>(null);
const plan = ref<ImportPlan | null>(null);
const preview = ref<ImportPreview | null>(null);
const summary = ref<ImportSummary | null>(null);
const confirmed = ref(false);

const canImport = computed(() => !!plan.value && confirmed.value && !busy.value);

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const describe = (c: ImportCounts) =>
  [
    plural(c.classes, 'class', 'classes'),
    plural(c.students, 'student', 'students'),
    plural(c.records, 'attendance record', 'attendance records'),
  ].join(', ');

function reset() {
  step.value = 'pick';
  file.value = null;
  plan.value = null;
  preview.value = null;
  summary.value = null;
  confirmed.value = false;
  error.value = '';
}

function openImport() {
  reset();
  importOpen.value = true;
}

async function onFile(picked: File | File[] | null) {
  error.value = '';
  const chosen = Array.isArray(picked) ? picked[0] : picked;
  if (!chosen) return;
  busy.value = true;
  try {
    const parsed = await parseStudents(await chosen.arrayBuffer());
    if (!parsed.classes.length) {
      error.value = 'No usable sheets were found. Each sheet needs a "Full Name" column.';
      return;
    }
    plan.value = parsed;
    preview.value = store.previewImport(parsed);
    confirmed.value = false;
    step.value = 'preview';
  } catch (e) {
    error.value =
      e instanceof ImportLimitError
        ? e.message
        : 'This file could not be read. Please use an .xlsx file made from the template.';
  } finally {
    busy.value = false;
  }
}

async function downloadBackup() {
  error.value = '';
  try {
    const data = { classes: store.classes, students: store.students, records: store.records };
    await saveFile(await buildExport(data), `QR_Attendee_backup_${localDate()}.xlsx`);
  } catch {
    error.value = 'The backup could not be created.';
  }
}

async function doImport() {
  if (!plan.value || !confirmed.value) return;
  busy.value = true;
  error.value = '';
  try {
    summary.value = await store.applyImport(plan.value);
    step.value = 'done';
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'The import failed. Nothing was changed.';
  } finally {
    busy.value = false;
  }
}

async function getTemplate() {
  await saveFile(await buildTemplate(), 'QR_Attendee_Template.xlsx');
}
defineExpose({ openImport, openExport });
</script>
