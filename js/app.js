import {
  createApp, reactive, computed, watch, onMounted, onUnmounted,
  ref, nextTick
} from 'vue';
import {
  getDatabase, generateId, getCurrentMonth, getMonthLabel,
  formatCurrency, formatDate, DEFAULT_CATEGORIES, DEFAULT_SOURCES
} from './db.js';
import {
  handleOAuthCallback, isConnected, startOAuthFlow,
  startSync, stopSync, disconnectSync, getValidAccessToken
} from './sync.js';

// ── Global reactive state ─────────────────────────────────────────────────────

const state = reactive({
  ready:          false,
  db:             null,
  currentView:    'dashboard',
  currentMonth:   getCurrentMonth(),
  categories:     [],
  expenses:       [],
  settings:       { id: 'default', monthlyBudget: 2000, theme: 'light' },
  expandedCats:   new Set(),
  showAddExpense: false,
  editExpense:    null,
  syncConnected:  false,
  syncStatus:     'idle',   // 'idle' | 'syncing' | 'error'
  toast:          null
});

let _expenseSub   = null;
let _categorySub  = null;
let _settingsSub  = null;
let _syncCleanup  = null;

// ── Helpers ───────────────────────────────────────────────────────────────────

function showToast(msg, type = 'success') {
  state.toast = { msg, type };
  setTimeout(() => { state.toast = null; }, 3000);
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
}

function prevMonth(m) {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(y, mo - 2, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function nextMonth(m) {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(y, mo, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function subscribeExpenses(db, month) {
  _expenseSub?.unsubscribe();
  _expenseSub = db.expenses.find({
    selector: { month },
    sort: [{ date: 'desc' }]
  }).$.subscribe(docs => {
    state.expenses = docs.map(d => d.toJSON());
  });
}

async function initDB() {
  const db = await getDatabase();
  state.db = db;

  // Subscribe to categories
  _categorySub = db.categories.find({ sort: [{ order: 'asc' }] }).$.subscribe(docs => {
    state.categories = docs.map(d => d.toJSON());
  });

  // Subscribe to settings
  _settingsSub = db.settings.findOne('default').$.subscribe(doc => {
    if (doc) {
      state.settings = doc.toJSON();
      applyTheme(state.settings.theme || 'light');
    }
  });

  // Subscribe to current month expenses
  subscribeExpenses(db, state.currentMonth);
}

// ── Computed helpers ──────────────────────────────────────────────────────────

function totalBudget()  { return state.settings.monthlyBudget || 0; }
function totalSpent()   { return state.expenses.reduce((s, e) => s + e.amount, 0); }
function totalRemaining() { return totalBudget() - totalSpent(); }

function catBudget(cat) { return totalBudget() * (cat.percentage / 100); }
function catSpent(catId) {
  return state.expenses.filter(e => e.categoryId === catId).reduce((s, e) => s + e.amount, 0);
}
function catExpenses(catId) {
  return state.expenses.filter(e => e.categoryId === catId);
}
function catPct(cat) {
  const b = catBudget(cat);
  return b > 0 ? Math.min(Math.round((catSpent(cat.id) / b) * 100), 999) : 0;
}
function catOver(cat) { return catSpent(cat.id) > catBudget(cat) && catBudget(cat) > 0; }

function totalPct()  { return totalBudget() > 0 ? Math.min(Math.round((totalSpent() / totalBudget()) * 100), 999) : 0; }
function sumPct()    { return state.categories.reduce((s, c) => s + (c.percentage || 0), 0); }

// Source summary for current month
function sourceSummary() {
  const map = {};
  for (const e of state.expenses) {
    const src = e.source || 'Unbekannt';
    map[src] = (map[src] || 0) + e.amount;
  }
  return Object.entries(map)
    .map(([source, amount]) => ({ source, amount }))
    .sort((a, b) => b.amount - a.amount);
}

// ── Data operations ───────────────────────────────────────────────────────────

async function saveExpense(form) {
  const db = state.db;
  const now = Date.now();
  const month = form.date.slice(0, 7);

  if (form.id) {
    const doc = await db.expenses.findOne(form.id).exec();
    await doc.patch({ ...form, month, updatedAt: now });
  } else {
    await db.expenses.upsert({ ...form, id: generateId(), month, _deleted: false, updatedAt: now });
  }
  showToast(form.id ? 'Ausgabe aktualisiert' : 'Ausgabe gespeichert');
}

async function deleteExpense(id) {
  const doc = await state.db.expenses.findOne(id).exec();
  await doc.patch({ _deleted: true, updatedAt: Date.now() });
  showToast('Ausgabe gelöscht', 'info');
}

async function saveSettings(patch) {
  const now = Date.now();
  await state.db.settings.upsert({
    id: 'default',
    monthlyBudget: state.settings.monthlyBudget,
    theme: state.settings.theme,
    ...patch,
    updatedAt: now,
    _deleted: false
  });
}

async function saveCategory(cat) {
  await state.db.categories.upsert({ ...cat, _deleted: false, updatedAt: Date.now() });
}

async function deleteCategory(id) {
  const doc = await state.db.categories.findOne(id).exec();
  if (doc) await doc.patch({ _deleted: true, updatedAt: Date.now() });
}

async function loadDefaultCategories() {
  for (const cat of DEFAULT_CATEGORIES) {
    const existing = await state.db.categories.findOne(cat.id).exec();
    if (!existing) {
      await state.db.categories.upsert({ ...cat, _deleted: false, updatedAt: Date.now() });
    }
  }
  showToast('Standard-Kategorien wurden angelegt');
}

// ── Sync helpers ──────────────────────────────────────────────────────────────

async function connectSync() {
  startOAuthFlow();
}

async function doDisconnectSync() {
  await stopSync();
  await disconnectSync();
  state.syncConnected = false;
  state.syncStatus    = 'idle';
  showToast('Sync-Verbindung getrennt', 'info');
}

async function activateSync() {
  try {
    state.syncStatus = 'syncing';
    await startSync(state.db);
    state.syncConnected = true;
    state.syncStatus    = 'idle';
    showToast('Sync gestartet ✓');
  } catch (e) {
    state.syncStatus = 'error';
    showToast('Sync-Fehler: ' + e.message, 'error');
  }
}

// ── Vue App ───────────────────────────────────────────────────────────────────

const App = {
  setup() {
    onMounted(async () => {
      // Handle OAuth callback before anything else
      try {
        const wasCallback = await handleOAuthCallback();
        if (wasCallback) showToast('RxForge erfolgreich verbunden ✓');
      } catch (e) {
        showToast('OAuth-Fehler: ' + e.message, 'error');
      }

      await initDB();

      // Check if already authenticated and auto-start sync
      if (isConnected()) {
        state.syncConnected = true;
        activateSync();
      }

      state.ready = true;
    });

    onUnmounted(() => {
      _expenseSub?.unsubscribe();
      _categorySub?.unsubscribe();
      _settingsSub?.unsubscribe();
      stopSync();
    });

    // Re-subscribe when month changes
    watch(() => state.currentMonth, (m) => {
      if (state.db) subscribeExpenses(state.db, m);
    });

    return {
      state,
      totalBudget, totalSpent, totalRemaining, totalPct, sumPct,
      catBudget, catSpent, catExpenses, catPct, catOver,
      sourceSummary, formatCurrency, formatDate, getMonthLabel,
      prevMonth, nextMonth, DEFAULT_SOURCES,
      saveExpense, deleteExpense, saveSettings, saveCategory,
      deleteCategory, loadDefaultCategories, connectSync,
      doDisconnectSync, activateSync, applyTheme, showToast, isConnected
    };
  },

  template: `
<div v-if="!state.ready" class="min-h-screen flex items-center justify-center bg-base-200">
  <div class="text-center">
    <div class="text-5xl mb-4">💰</div>
    <span class="loading loading-spinner loading-lg text-primary"></span>
  </div>
</div>

<div v-else class="min-h-screen bg-base-200">

  <!-- ── Toast ─────────────────────────────────────────────── -->
  <transition name="slide-up">
    <div v-if="state.toast"
         class="fixed top-4 left-1/2 -translate-x-1/2 z-[100] w-max max-w-xs"
         :class="{
           'alert alert-success': state.toast.type === 'success',
           'alert alert-error':   state.toast.type === 'error',
           'alert alert-info':    state.toast.type === 'info'
         }">
      <span>{{ state.toast.msg }}</span>
    </div>
  </transition>

  <!-- ── Top Navbar ─────────────────────────────────────────── -->
  <div class="navbar bg-primary text-primary-content sticky top-0 z-40 shadow-md">
    <div class="navbar-start">
      <span class="text-xl">💰</span>
      <span class="ml-2 font-bold text-lg tracking-tight">Budget</span>
    </div>
    <div class="navbar-center">
      <div class="flex items-center gap-1">
        <button class="btn btn-ghost btn-xs text-primary-content/80"
                @click="state.currentMonth = prevMonth(state.currentMonth)">‹</button>
        <span class="text-sm font-medium">{{ getMonthLabel(state.currentMonth) }}</span>
        <button class="btn btn-ghost btn-xs text-primary-content/80"
                @click="state.currentMonth = nextMonth(state.currentMonth)">›</button>
      </div>
    </div>
    <div class="navbar-end">
      <div v-if="state.syncConnected"
           :class="state.syncStatus === 'syncing' ? 'text-warning' : state.syncStatus === 'error' ? 'text-error' : 'text-success'"
           class="text-xs flex items-center gap-1 mr-2">
        <span v-if="state.syncStatus === 'syncing'" class="loading loading-spinner loading-xs"></span>
        <span v-else>●</span>
        <span class="hidden sm:inline">{{ state.syncStatus === 'syncing' ? 'Sync…' : state.syncStatus === 'error' ? 'Fehler' : 'Sync aktiv' }}</span>
      </div>
    </div>
  </div>

  <!-- ── Main Content ───────────────────────────────────────── -->
  <main class="main-content max-w-2xl mx-auto px-3 pt-4">

    <!-- DASHBOARD VIEW -->
    <transition name="fade">
    <div v-if="state.currentView === 'dashboard'" key="dashboard">

      <!-- Budget Overview Card -->
      <div class="card bg-gradient-to-br from-primary to-primary-focus text-primary-content shadow-lg mb-4">
        <div class="card-body p-5">
          <div class="flex justify-between items-start">
            <div>
              <p class="text-primary-content/70 text-sm">Monatliches Budget</p>
              <p class="text-3xl font-bold">{{ formatCurrency(totalBudget()) }}</p>
            </div>
            <div class="text-right">
              <p class="text-primary-content/70 text-sm">Verbleibend</p>
              <p class="text-2xl font-bold"
                 :class="totalRemaining() < 0 ? 'text-error' : 'text-primary-content'">
                {{ formatCurrency(totalRemaining()) }}
              </p>
            </div>
          </div>
          <div class="mt-3">
            <div class="flex justify-between text-xs mb-1">
              <span>Ausgegeben: {{ formatCurrency(totalSpent()) }}</span>
              <span>{{ totalPct() }}%</span>
            </div>
            <progress class="progress w-full"
                      :class="totalPct() >= 100 ? 'progress-error' : totalPct() >= 80 ? 'progress-warning' : 'progress-success'"
                      :value="totalSpent()"
                      :max="Math.max(totalBudget(), totalSpent())">
            </progress>
          </div>
        </div>
      </div>

      <!-- Quick Stats Row -->
      <div class="grid grid-cols-3 gap-2 mb-4">
        <div class="card bg-base-100 shadow-sm">
          <div class="card-body p-3 text-center">
            <p class="text-xs text-base-content/50">Ausgaben</p>
            <p class="font-bold text-sm">{{ state.expenses.length }}</p>
          </div>
        </div>
        <div class="card bg-base-100 shadow-sm">
          <div class="card-body p-3 text-center">
            <p class="text-xs text-base-content/50">Ø pro Tag</p>
            <p class="font-bold text-sm">
              {{ formatCurrency(totalSpent() / new Date(state.currentMonth.split('-')[0], state.currentMonth.split('-')[1], 0).getDate()) }}
            </p>
          </div>
        </div>
        <div class="card bg-base-100 shadow-sm">
          <div class="card-body p-3 text-center">
            <p class="text-xs text-base-content/50">Überzogen</p>
            <p class="font-bold text-sm" :class="state.categories.filter(c => catOver(c)).length > 0 ? 'text-error' : 'text-success'">
              {{ state.categories.filter(c => catOver(c)).length }}
            </p>
          </div>
        </div>
      </div>

      <!-- Categories Section -->
      <div class="mb-4">
        <h2 class="text-sm font-semibold text-base-content/60 uppercase tracking-wider mb-2 px-1">Kategorien</h2>
        <div v-if="state.categories.length === 0"
             class="card bg-base-100 shadow-sm">
          <div class="card-body items-center text-center py-8">
            <div class="text-4xl mb-2">📂</div>
            <p class="text-base-content/50 text-sm mb-3">Noch keine Kategorien vorhanden.</p>
            <button class="btn btn-primary btn-sm" @click="loadDefaultCategories()">
              Standard-Kategorien laden
            </button>
          </div>
        </div>
        <div v-for="cat in state.categories" :key="cat.id"
             class="card bg-base-100 shadow-sm mb-2 overflow-hidden card-lift">
          <!-- Category header row -->
          <div class="p-4 cursor-pointer"
               @click="state.expandedCats.has(cat.id) ? state.expandedCats.delete(cat.id) : state.expandedCats.add(cat.id)">
            <div class="flex items-center justify-between">
              <div class="flex items-center gap-3 min-w-0">
                <span class="text-2xl flex-shrink-0">{{ cat.icon }}</span>
                <div class="min-w-0">
                  <div class="font-semibold text-sm">{{ cat.name }}</div>
                  <div class="text-xs text-base-content/50">
                    {{ formatCurrency(catSpent(cat.id)) }}
                    <span class="text-base-content/30">/ {{ formatCurrency(catBudget(cat)) }}</span>
                  </div>
                </div>
              </div>
              <div class="flex items-center gap-2 flex-shrink-0 ml-2">
                <span class="badge badge-sm"
                      :class="catOver(cat) ? 'badge-error over-budget' : catPct(cat) >= 80 ? 'badge-warning' : 'badge-success'">
                  {{ catPct(cat) }}%
                </span>
                <svg class="w-4 h-4 text-base-content/40 chevron flex-shrink-0"
                     :class="{ open: state.expandedCats.has(cat.id) }"
                     fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"/>
                </svg>
              </div>
            </div>
            <div class="mt-2">
              <progress class="progress progress-sm w-full"
                        :class="catOver(cat) ? 'progress-error' : catPct(cat) >= 80 ? 'progress-warning' : 'progress-success'"
                        :value="catSpent(cat.id)"
                        :max="Math.max(catBudget(cat), catSpent(cat.id))">
              </progress>
            </div>
          </div>
          <!-- Expanded expenses -->
          <div v-if="state.expandedCats.has(cat.id)"
               class="border-t border-base-200 bg-base-50">
            <div v-if="catExpenses(cat.id).length === 0"
                 class="px-4 py-3 text-xs text-base-content/40 text-center italic">
              Keine Ausgaben in diesem Monat
            </div>
            <div v-for="exp in catExpenses(cat.id)" :key="exp.id"
                 class="flex justify-between items-center px-4 py-2.5 hover:bg-base-200 transition-colors">
              <div class="min-w-0">
                <div class="text-sm font-medium truncate">
                  {{ exp.description || exp.source || 'Ausgabe' }}
                </div>
                <div class="text-xs text-base-content/40">
                  <span v-if="exp.source" class="mr-1">{{ exp.source }}</span>
                  {{ formatDate(exp.date) }}
                </div>
              </div>
              <div class="flex items-center gap-2 flex-shrink-0 ml-2">
                <span class="font-semibold text-sm">{{ formatCurrency(exp.amount) }}</span>
                <button @click.stop="state.editExpense = { ...exp }; state.showAddExpense = true"
                        class="btn btn-ghost btn-xs text-base-content/40">✎</button>
                <button @click.stop="deleteExpense(exp.id)"
                        class="btn btn-ghost btn-xs text-error">×</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Sources Section -->
      <div class="mb-4" v-if="sourceSummary().length > 0">
        <h2 class="text-sm font-semibold text-base-content/60 uppercase tracking-wider mb-2 px-1">Nach Quelle</h2>
        <div class="card bg-base-100 shadow-sm">
          <div class="card-body p-0">
            <div v-for="(s, i) in sourceSummary()" :key="s.source"
                 class="flex justify-between items-center px-4 py-3"
                 :class="i < sourceSummary().length - 1 ? 'border-b border-base-200' : ''">
              <span class="text-sm">{{ s.source }}</span>
              <span class="font-semibold text-sm">{{ formatCurrency(s.amount) }}</span>
            </div>
          </div>
        </div>
      </div>

    </div>
    </transition>

    <!-- BUDGET SETTINGS VIEW -->
    <transition name="fade">
    <div v-if="state.currentView === 'budget'" key="budget">

      <!-- Monthly budget card -->
      <div class="card bg-base-100 shadow-sm mb-4">
        <div class="card-body p-5">
          <h2 class="card-title text-base mb-3">Monatliches Budget</h2>
          <div class="flex gap-2 items-center">
            <div class="form-control flex-1">
              <label class="label py-0"><span class="label-text text-xs">Budget (€)</span></label>
              <input type="number" min="0" step="50"
                     class="input input-bordered input-md"
                     :value="state.settings.monthlyBudget"
                     @change="saveSettings({ monthlyBudget: +$event.target.value })"
                     placeholder="z.B. 2000">
            </div>
          </div>
          <p class="text-xs text-base-content/40 mt-2">
            Gilt für alle Monate, sofern nicht überschrieben.
          </p>
        </div>
      </div>

      <!-- Categories header row -->
      <div class="flex justify-between items-center mb-2 px-1">
        <h2 class="text-sm font-semibold text-base-content/60 uppercase tracking-wider">Kategorien</h2>
        <div class="flex gap-2">
          <button class="btn btn-ghost btn-xs" @click="loadDefaultCategories()">
            ＋ Standard laden
          </button>
          <button class="btn btn-primary btn-xs"
                  @click="state.editCategory = { id: '', name: '', icon: '💰', color: '#6366f1', percentage: 0, order: state.categories.length + 1 }">
            ＋ Neu
          </button>
        </div>
      </div>

      <!-- Percentage sum warning -->
      <div v-if="Math.abs(sumPct() - 100) > 0.5 && state.categories.length > 0"
           class="alert alert-warning alert-sm mb-3 py-2 text-xs">
        ⚠ Summe der Prozente: <strong class="ml-1">{{ sumPct() }}%</strong>
        <span class="ml-1">(sollte 100% sein)</span>
      </div>

      <!-- Category list -->
      <div v-if="state.categories.length === 0"
           class="card bg-base-100 shadow-sm mb-4">
        <div class="card-body items-center text-center py-10">
          <div class="text-4xl mb-2">📂</div>
          <p class="text-base-content/50 text-sm mb-3">Noch keine Kategorien.</p>
          <button class="btn btn-primary btn-sm" @click="loadDefaultCategories()">
            Standard-Kategorien laden
          </button>
        </div>
      </div>

      <div v-for="cat in state.categories" :key="cat.id"
           class="card bg-base-100 shadow-sm mb-2">
        <div class="card-body p-4">
          <div class="flex items-center gap-3">
            <span class="text-2xl cursor-pointer" @click="state.editCategory = { ...cat }">{{ cat.icon }}</span>
            <div class="flex-1 min-w-0">
              <div class="font-medium text-sm">{{ cat.name }}</div>
              <div class="text-xs text-base-content/40">
                Budget: {{ formatCurrency(catBudget(cat)) }} ({{ cat.percentage }}%)
              </div>
            </div>
            <div class="flex items-center gap-2">
              <div class="form-control">
                <label class="label py-0"><span class="label-text text-xs text-base-content/40">%</span></label>
                <input type="number" min="0" max="100" step="1"
                       class="input input-bordered input-xs pct-input w-16"
                       :value="cat.percentage"
                       @change="saveCategory({ ...cat, percentage: +$event.target.value })">
              </div>
              <button @click="state.editCategory = { ...cat }"
                      class="btn btn-ghost btn-xs text-base-content/50">✎</button>
              <button @click="deleteCategory(cat.id)"
                      class="btn btn-ghost btn-xs text-error">×</button>
            </div>
          </div>
          <progress class="progress progress-xs mt-2"
                    :class="catOver(cat) ? 'progress-error' : 'progress-primary'"
                    :value="catSpent(cat.id)" :max="Math.max(catBudget(cat), catSpent(cat.id))">
          </progress>
        </div>
      </div>

    </div>
    </transition>

    <!-- SETTINGS VIEW -->
    <transition name="fade">
    <div v-if="state.currentView === 'settings'" key="settings">

      <!-- Sync Section -->
      <div class="card bg-base-100 shadow-sm mb-4">
        <div class="card-body p-5">
          <h2 class="card-title text-base mb-1">🔄 RxForge Sync</h2>
          <p class="text-xs text-base-content/50 mb-4">
            Verbinde deine App mit RxForge, um Daten zwischen Geräten zu synchronisieren.
          </p>

          <div v-if="!state.syncConnected">
            <div class="alert alert-info alert-sm mb-4 text-xs py-2">
              Nicht verbunden — Daten werden nur lokal gespeichert.
            </div>
            <button class="btn btn-primary w-full" @click="connectSync()">
              Mit RxForge verbinden
            </button>
          </div>

          <div v-else>
            <div class="alert mb-4 py-2 text-xs"
                 :class="state.syncStatus === 'error' ? 'alert-error' : state.syncStatus === 'syncing' ? 'alert-warning' : 'alert-success'">
              <span v-if="state.syncStatus === 'syncing'" class="loading loading-spinner loading-xs mr-1"></span>
              {{ state.syncStatus === 'syncing' ? 'Synchronisiere…' : state.syncStatus === 'error' ? 'Sync-Fehler aufgetreten' : '✓ Sync aktiv' }}
            </div>
            <div class="flex gap-2">
              <button class="btn btn-outline btn-sm flex-1" @click="activateSync()">
                Neu starten
              </button>
              <button class="btn btn-error btn-outline btn-sm flex-1" @click="doDisconnectSync()">
                Trennen
              </button>
            </div>
          </div>

          <div class="divider text-xs my-3">Details</div>
          <div class="grid grid-cols-2 gap-2 text-xs">
            <div class="text-base-content/50">App-ID</div>
            <div class="font-mono text-xs truncate">39d5d39d-ec97…</div>
            <div class="text-base-content/50">Redirect URI</div>
            <div class="font-mono text-xs truncate">casparjones.github.io/budget</div>
          </div>
        </div>
      </div>

      <!-- Theme Section -->
      <div class="card bg-base-100 shadow-sm mb-4">
        <div class="card-body p-5">
          <h2 class="card-title text-base mb-3">🎨 Design</h2>
          <div class="flex flex-wrap gap-2">
            <button v-for="theme in ['light','dark','cupcake','corporate','synthwave','cyberpunk','forest','luxury']"
                    :key="theme"
                    @click="applyTheme(theme); saveSettings({ theme })"
                    class="btn btn-sm"
                    :class="state.settings.theme === theme ? 'btn-primary' : 'btn-outline'">
              {{ theme }}
            </button>
          </div>
        </div>
      </div>

      <!-- Data Section -->
      <div class="card bg-base-100 shadow-sm mb-4">
        <div class="card-body p-5">
          <h2 class="card-title text-base mb-3">🗂️ Daten</h2>
          <button class="btn btn-outline btn-sm w-full mb-2" @click="loadDefaultCategories()">
            Standard-Kategorien zurücksetzen
          </button>
          <p class="text-xs text-base-content/40 text-center">
            Alle Daten werden lokal im Browser (IndexedDB) gespeichert.
          </p>
        </div>
      </div>

    </div>
    </transition>

  </main>

  <!-- ── FAB Add Expense ─────────────────────────────────────── -->
  <button class="fab btn btn-primary btn-circle btn-lg shadow-xl"
          @click="state.editExpense = null; state.showAddExpense = true">
    <svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M12 4v16m8-8H4"/>
    </svg>
  </button>

  <!-- ── Bottom Navigation ───────────────────────────────────── -->
  <div class="btm-nav btm-nav-sm z-40 border-t border-base-200 bg-base-100">
    <button @click="state.currentView = 'dashboard'"
            :class="state.currentView === 'dashboard' ? 'active text-primary' : 'text-base-content/50'">
      <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
              d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6"/>
      </svg>
      <span class="btm-nav-label text-xs">Übersicht</span>
    </button>
    <button @click="state.currentView = 'budget'"
            :class="state.currentView === 'budget' ? 'active text-primary' : 'text-base-content/50'">
      <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
              d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z"/>
      </svg>
      <span class="btm-nav-label text-xs">Budget</span>
    </button>
    <button @click="state.currentView = 'settings'"
            :class="state.currentView === 'settings' ? 'active text-primary' : 'text-base-content/50'">
      <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
              d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"/>
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/>
      </svg>
      <span class="btm-nav-label text-xs">Einstellungen</span>
    </button>
  </div>

  <!-- ── Add/Edit Expense Modal ──────────────────────────────── -->
  <add-expense-modal
    v-if="state.showAddExpense"
    :expense="state.editExpense"
    :categories="state.categories"
    :default-sources="DEFAULT_SOURCES"
    :current-month="state.currentMonth"
    @save="e => { saveExpense(e); state.showAddExpense = false; state.editExpense = null; }"
    @close="state.showAddExpense = false; state.editExpense = null"
  />

  <!-- ── Edit Category Modal ────────────────────────────────── -->
  <edit-category-modal
    v-if="state.editCategory !== undefined"
    :category="state.editCategory"
    @save="c => { saveCategory(c); state.editCategory = undefined; }"
    @close="state.editCategory = undefined"
  />

</div>
`
};

// ── AddExpenseModal Component ─────────────────────────────────────────────────

const AddExpenseModal = {
  props: ['expense', 'categories', 'defaultSources', 'currentMonth'],
  emits: ['save', 'close'],
  setup(props, { emit }) {
    const form = reactive({
      id:          props.expense?.id          || '',
      amount:      props.expense?.amount      || '',
      categoryId:  props.expense?.categoryId  || '',
      source:      props.expense?.source      || '',
      description: props.expense?.description || '',
      date:        props.expense?.date        || new Date().toISOString().slice(0, 10)
    });

    const customSource = ref('');
    const showCustom   = ref(!DEFAULT_SOURCES.includes(props.expense?.source || ''));

    const submit = () => {
      if (!form.amount || +form.amount <= 0) return;
      emit('save', {
        ...form,
        source: showCustom.value ? customSource.value : form.source,
        amount: +form.amount
      });
    };

    return { form, customSource, showCustom, submit, DEFAULT_SOURCES };
  },
  template: `
<div class="fixed inset-0 z-50 flex items-end sm:items-center justify-center">
  <div class="absolute inset-0 bg-black/40 backdrop-blur-sm" @click="$emit('close')"></div>
  <transition name="slide-up" appear>
  <div class="relative bg-base-100 rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md shadow-2xl p-6 max-h-[90vh] overflow-y-auto">
    <div class="flex justify-between items-center mb-5">
      <h3 class="text-lg font-bold">{{ form.id ? 'Ausgabe bearbeiten' : 'Neue Ausgabe' }}</h3>
      <button class="btn btn-ghost btn-sm btn-circle" @click="$emit('close')">✕</button>
    </div>

    <form @submit.prevent="submit" class="space-y-4">

      <!-- Amount -->
      <div class="form-control">
        <label class="label"><span class="label-text font-medium">Betrag *</span></label>
        <div class="input-group">
          <span class="bg-base-200 border border-base-300 px-3 flex items-center rounded-l-lg text-base-content/60">€</span>
          <input type="number" step="0.01" min="0.01" required
                 v-model="form.amount"
                 class="input input-bordered flex-1 rounded-l-none"
                 placeholder="0,00" autofocus>
        </div>
      </div>

      <!-- Category -->
      <div class="form-control">
        <label class="label"><span class="label-text font-medium">Kategorie</span></label>
        <select class="select select-bordered" v-model="form.categoryId">
          <option value="">— Keine Kategorie —</option>
          <option v-for="cat in categories" :key="cat.id" :value="cat.id">
            {{ cat.icon }} {{ cat.name }}
          </option>
        </select>
      </div>

      <!-- Source -->
      <div class="form-control">
        <label class="label"><span class="label-text font-medium">Quelle / Zahlungsweg</span></label>
        <select class="select select-bordered" v-model="form.source"
                @change="showCustom = form.source === '__custom__'">
          <option value="">— Keine —</option>
          <option v-for="src in defaultSources" :key="src" :value="src">{{ src }}</option>
          <option value="__custom__">Andere…</option>
        </select>
        <input v-if="showCustom" type="text" v-model="customSource"
               class="input input-bordered mt-2" placeholder="Quelle eingeben">
      </div>

      <!-- Description -->
      <div class="form-control">
        <label class="label"><span class="label-text font-medium">Beschreibung</span></label>
        <input type="text" v-model="form.description"
               class="input input-bordered"
               placeholder="z.B. Wocheneinkauf">
      </div>

      <!-- Date -->
      <div class="form-control">
        <label class="label"><span class="label-text font-medium">Datum</span></label>
        <input type="date" v-model="form.date" required class="input input-bordered">
      </div>

      <!-- Actions -->
      <div class="flex gap-3 pt-2">
        <button type="button" class="btn btn-ghost flex-1" @click="$emit('close')">Abbrechen</button>
        <button type="submit" class="btn btn-primary flex-1">
          {{ form.id ? 'Speichern' : 'Hinzufügen' }}
        </button>
      </div>

    </form>
  </div>
  </transition>
</div>
`
};

// ── EditCategoryModal Component ───────────────────────────────────────────────

const ICONS = ['🏠','🛒','🚗','⚡','🎬','🏥','👕','📱','🍽️','💰','✈️','🎓','🐾','💊','🏋️','🎮','📚','🎸','🍺','🧴'];
const COLORS = ['#3b82f6','#22c55e','#f59e0b','#eab308','#a855f7','#ef4444','#ec4899','#06b6d4','#f97316','#6b7280','#10b981','#8b5cf6','#f43f5e','#0ea5e9'];

const EditCategoryModal = {
  props: ['category'],
  emits: ['save', 'close'],
  setup(props, { emit }) {
    const form = reactive({ ...props.category });
    const submit = () => {
      if (!form.name.trim()) return;
      emit('save', { ...form });
    };
    return { form, submit, ICONS, COLORS };
  },
  template: `
<div class="fixed inset-0 z-50 flex items-end sm:items-center justify-center">
  <div class="absolute inset-0 bg-black/40 backdrop-blur-sm" @click="$emit('close')"></div>
  <transition name="slide-up" appear>
  <div class="relative bg-base-100 rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md shadow-2xl p-6 max-h-[90vh] overflow-y-auto">
    <div class="flex justify-between items-center mb-5">
      <h3 class="text-lg font-bold">{{ form.id ? 'Kategorie bearbeiten' : 'Neue Kategorie' }}</h3>
      <button class="btn btn-ghost btn-sm btn-circle" @click="$emit('close')">✕</button>
    </div>

    <form @submit.prevent="submit" class="space-y-4">

      <!-- Name -->
      <div class="form-control">
        <label class="label"><span class="label-text font-medium">Name *</span></label>
        <input type="text" required v-model="form.name" class="input input-bordered" placeholder="z.B. Fitness">
      </div>

      <!-- Icon picker -->
      <div class="form-control">
        <label class="label"><span class="label-text font-medium">Icon</span></label>
        <div class="flex flex-wrap gap-2">
          <button v-for="icon in ICONS" :key="icon" type="button"
                  @click="form.icon = icon"
                  class="btn btn-sm text-xl"
                  :class="form.icon === icon ? 'btn-primary' : 'btn-ghost'">
            {{ icon }}
          </button>
        </div>
      </div>

      <!-- Color picker -->
      <div class="form-control">
        <label class="label"><span class="label-text font-medium">Farbe</span></label>
        <div class="flex flex-wrap gap-2">
          <button v-for="color in COLORS" :key="color" type="button"
                  @click="form.color = color"
                  class="w-8 h-8 rounded-full border-2 transition-transform hover:scale-110"
                  :style="{ backgroundColor: color }"
                  :class="form.color === color ? 'border-base-content scale-110' : 'border-transparent'">
          </button>
        </div>
      </div>

      <!-- Percentage -->
      <div class="form-control">
        <label class="label">
          <span class="label-text font-medium">Budget-Anteil (%)</span>
          <span class="label-text-alt text-base-content/40">0–100</span>
        </label>
        <input type="number" min="0" max="100" step="1"
               v-model.number="form.percentage"
               class="input input-bordered">
      </div>

      <!-- Order -->
      <div class="form-control">
        <label class="label"><span class="label-text font-medium">Reihenfolge</span></label>
        <input type="number" min="1" v-model.number="form.order" class="input input-bordered">
      </div>

      <!-- Preview -->
      <div class="card bg-base-200 p-4">
        <div class="flex items-center gap-3">
          <span class="text-3xl">{{ form.icon }}</span>
          <div>
            <div class="font-semibold">{{ form.name || 'Vorschau' }}</div>
            <div class="text-xs text-base-content/50">{{ form.percentage }}% des Budgets</div>
          </div>
          <div class="ml-auto w-4 h-4 rounded-full" :style="{ backgroundColor: form.color }"></div>
        </div>
      </div>

      <!-- Actions -->
      <div class="flex gap-3 pt-2">
        <button type="button" class="btn btn-ghost flex-1" @click="$emit('close')">Abbrechen</button>
        <button type="submit" class="btn btn-primary flex-1">Speichern</button>
      </div>

    </form>
  </div>
  </transition>
</div>
`
};

// ── Mount ─────────────────────────────────────────────────────────────────────

const app = createApp(App);
app.component('add-expense-modal', AddExpenseModal);
app.component('edit-category-modal', EditCategoryModal);
app.mount('#app');
