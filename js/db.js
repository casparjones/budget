import { createRxDatabase } from 'rxdb';
import { getRxStorageDexie } from 'rxdb/plugins/storage-dexie';

let _db = null;

// ── Schemas ──────────────────────────────────────────────────────────────────

const settingsSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id:            { type: 'string', maxLength: 50 },
    monthlyBudget: { type: 'number' },
    theme:         { type: 'string', default: 'light' },
    _deleted:      { type: 'boolean', default: false },
    updatedAt:     { type: 'number' }
  },
  required: ['id', 'monthlyBudget', 'updatedAt'],
  indexes: ['updatedAt']
};

const categoriesSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id:         { type: 'string', maxLength: 100 },
    name:       { type: 'string' },
    icon:       { type: 'string', default: '💰' },
    color:      { type: 'string', default: '#6366f1' },
    percentage: { type: 'number', default: 0 },
    order:      { type: 'number', default: 0 },
    _deleted:   { type: 'boolean', default: false },
    updatedAt:  { type: 'number' }
  },
  required: ['id', 'name', 'updatedAt'],
  indexes: ['order', 'updatedAt']
};

const expensesSchema = {
  version: 0,
  primaryKey: 'id',
  type: 'object',
  properties: {
    id:          { type: 'string', maxLength: 100 },
    amount:      { type: 'number' },
    categoryId:  { type: 'string', default: '' },
    source:      { type: 'string', default: '' },
    description: { type: 'string', default: '' },
    date:        { type: 'string' },
    month:       { type: 'string', maxLength: 7 },
    _deleted:    { type: 'boolean', default: false },
    updatedAt:   { type: 'number' }
  },
  required: ['id', 'amount', 'date', 'month', 'updatedAt'],
  indexes: ['month', 'updatedAt']
};

// ── Public API ────────────────────────────────────────────────────────────────

export async function getDatabase() {
  if (_db) return _db;

  _db = await createRxDatabase({
    name: 'budgetmanager_v1',
    storage: getRxStorageDexie(),
    ignoreDuplicate: true
  });

  await _db.addCollections({
    settings:   { schema: settingsSchema },
    categories: { schema: categoriesSchema },
    expenses:   { schema: expensesSchema }
  });

  return _db;
}

export function generateId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

export function getCurrentMonth() {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}`;
}

export function getMonthLabel(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
}

export function formatCurrency(amount) {
  return new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(amount ?? 0);
}

export function formatDate(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

// ── Default data ──────────────────────────────────────────────────────────────

export const DEFAULT_CATEGORIES = [
  { id: 'wohnen',          name: 'Wohnen / Miete',   icon: '🏠', color: '#3b82f6', percentage: 30, order: 1 },
  { id: 'lebensmittel',    name: 'Lebensmittel',      icon: '🛒', color: '#22c55e', percentage: 15, order: 2 },
  { id: 'transport',       name: 'Transport',          icon: '🚗', color: '#f59e0b', percentage: 10, order: 3 },
  { id: 'nebenkosten',     name: 'Nebenkosten',        icon: '⚡', color: '#eab308', percentage: 8,  order: 4 },
  { id: 'entertainment',   name: 'Entertainment',      icon: '🎬', color: '#a855f7', percentage: 8,  order: 5 },
  { id: 'gesundheit',      name: 'Gesundheit',         icon: '🏥', color: '#ef4444', percentage: 7,  order: 6 },
  { id: 'kleidung',        name: 'Kleidung',           icon: '👕', color: '#ec4899', percentage: 5,  order: 7 },
  { id: 'telekommunikation', name: 'Telekommunikation', icon: '📱', color: '#06b6d4', percentage: 5,  order: 8 },
  { id: 'essen-gehen',     name: 'Essen gehen',        icon: '🍽️', color: '#f97316', percentage: 7,  order: 9 },
  { id: 'sonstiges',       name: 'Sonstiges',          icon: '💰', color: '#6b7280', percentage: 5,  order: 10 }
];

export const DEFAULT_SOURCES = [
  'Amazon', 'PayPal', 'EC-Karte', 'Bargeld', 'Kreditkarte',
  'Überweisung', 'Apple Pay', 'Google Pay', 'eBay', 'Sonstiges'
];
