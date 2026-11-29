import { createClient } from '@supabase/supabase-js';
import { mergeWorkspaceLeads, isLeadPermanentlyPurged, sanitizeLeadForWorkspace, refillFromBaseline, capTombstones, cloudSyncedAtAfterMerge, countLeadsAheadOfCloud, getCachedPartitionFromLocal, saveCachedPartitionToLocal, getMultipleCachedPartitions } from './storage';
import { fetchDncRegistryFromGoogleSheets } from './googleSheetsService';
import { isLeadUnsubscribedFromLink, KNOWN_LINK_UNSUB_EMAILS, VERIFIED_LINK_UNSUB_RECORDS } from '../utils/helpers';
import cgeAuthoritative3804 from '../data/cgeAuthoritative3804.json';
import crewlixAuthoritative20113 from '../data/crewlixAuthoritative20113.json';

// Default Supabase project for ROS Outreach Dashboard (Crewlix UK Ltd Active Database)
const DEFAULT_SUPABASE_URL = 'https://wypdhecvfyeylwxvoyhc.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind5cGRoZWN2ZnlleWx3eHZveWhjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU5NjQ0OTUsImV4cCI6MjExMTU0MDQ5NX0.k2iv3M6rDY2ZY8DqHrXRkMMf_DaCS5qhOpS9C9U_wos';

// The project is locked: every device, browser and build uses exactly this database. Credentials
// saved in a browser's localStorage (or VITE_SUPABASE_* build env) used to override it, so a device
// that had once been pointed at an older project kept reading that project's stale leads.
export const SUPABASE_PROJECT_REF = 'wypdhecvfyeylwxvoyhc';

const STORAGE_KEY_SUPABASE_URL = 'ros_supabase_url_v2';
const STORAGE_KEY_SUPABASE_KEY = 'ros_supabase_key_v2';
const LEGACY_SUPABASE_STORAGE_KEYS = [STORAGE_KEY_SUPABASE_URL, STORAGE_KEY_SUPABASE_KEY, 'ros_supabase_url', 'ros_supabase_key'];

// Removes any per-browser Supabase override so it can never point this device elsewhere again
function purgeSavedSupabaseOverrides() {
  if (typeof localStorage === 'undefined') return;
  try {
    LEGACY_SUPABASE_STORAGE_KEYS.forEach(k => {
      const v = localStorage.getItem(k);
      if (v !== null && v.trim() !== DEFAULT_SUPABASE_URL && v.trim() !== DEFAULT_SUPABASE_ANON_KEY) {
        console.log(`[Supabase] Removed stale saved credential "${k}"; using project ${SUPABASE_PROJECT_REF}`);
      }
      if (v !== null) localStorage.removeItem(k);
    });
  } catch (e) {}
}
export const SYSTEM_META_ID = '__ros_system_metadata__';
export const DNC_REGISTRY_ID = '__ros_dnc_registry_v1__';
export const CHUNK_SIZE = 3000;
export const CHUNK_PREFIX = '__ros_chunk__';

// Strips empty strings, nulls, zeroes, false booleans to reduce JSON size by >60%
export function compactLeadForCloud(l) {
  if (!l || typeof l !== 'object') return null;
  const c = { id: String(l.id || ''), email: String(l.email || '') };
  if (l.firstName != null) c.firstName = String(l.firstName);
  if (l.companyName != null) c.companyName = String(l.companyName);
  if (l.city != null) c.city = String(l.city);
  if (l.campaignName != null) c.campaignName = String(l.campaignName);
  if (l.accountName != null) c.accountName = String(l.accountName);
  if (l.email1 != null) c.email1 = String(l.email1);
  if (l.email2 != null) c.email2 = String(l.email2);
  if (l.email3 != null) c.email3 = String(l.email3);
  if (l.stage != null) c.stage = String(l.stage);
  if (l.status && l.status !== 'pending') c.status = String(l.status);
  if (l.isDNC) c.isDNC = true;
  if (l.dealValue) c.dealValue = Number(l.dealValue) || 0;
  if (l.replyDate != null) c.replyDate = String(l.replyDate);
  if (l.notes != null) c.notes = String(l.notes);
  if (l.dateAdded != null) c.dateAdded = String(l.dateAdded);
  if (l.createdAt != null) c.createdAt = String(l.createdAt);
  if (l.importedAt != null) c.importedAt = String(l.importedAt);
  if (l.updatedAt != null) c.updatedAt = String(l.updatedAt);
  if (l.unsubscribedAt != null) c.unsubscribedAt = String(l.unsubscribedAt);
  if (l.unsubscribeReason != null) c.unsubscribeReason = String(l.unsubscribeReason);
  if (l.unsubscribedFromLink) c.unsubscribedFromLink = true;
  return c;
}

// In-memory & local cache for lightweight conditional cloud fetches (quashes bandwidth egress)
let cachedSystemMeta = null;
let cachedSystemMetaUpdatedAt = null;

let cachedFormSubmissions = [];
let cachedFormSubmissionsUpdatedAt = null;

let cachedDncRegistry = null;
let cachedDncRegistryUpdatedAt = null;

// Fast 32-bit checksum for chunk delta change detection
export function computeChunkHash(leads) {
  if (!Array.isArray(leads) || leads.length === 0) return '0';
  let hash = 0;
  const str = JSON.stringify(leads);
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return String(hash);
}

// Partitions this device already downloaded, keyed by row id. A partition is only downloaded again
// when its updated_at or content hash changed, so a save or poll usually transfers the main row plus
// the one or two partitions that actually changed instead of all ~15 MB.
const partitionCache = new Map();
// An out-of-step partition newer than the last commit counts as another portal's save in progress
// for this long; after that its writer is presumed dead and the partition is repaired.
const STUCK_PARTITION_MS = 3 * 60 * 1000;
// Partitions this device uploaded for a save it hasn't committed yet (row id -> content hash)
const ownUncommittedPartitions = new Map();
// The last save failed only because other portals were saving at the same time (it retries on
// its own, so the portal doesn't need to warn about it)
let lastSaveDeferred = false;
export function getLastSaveDeferred() {
  return lastSaveDeferred;
}
// The last save found the cloud already identical and wrote nothing
let lastSaveWasNoop = false;
export function getLastSaveWasNoop() {
  return lastSaveWasNoop;
}

// Fetches the main workspace row AND all partition chunks, seamlessly stitching the leads together.
// Returns an error unless every partition loaded, every partition is the version the main row
// committed (its hash matches sequence_config.chunkHashes) and the count matches totalLeads;
// options.allowIncomplete instead returns what loaded, flagged `incomplete` (used by the save path,
// which merges this device's leads in and so repairs the cloud copy).
export async function fetchFullCloudWorkspaceRow(supabase, wsId, options = {}) {
  if (!supabase || !wsId) return { data: null, error: 'No client or workspace ID' };

  try {
    let mainRow = null;
    let existingChunkIds = [];
    let liveChunkIds = [];
    let headerById = new Map();
    let chunkLeads = new Map();
    let chunk0Leads = null;
    let missingChunks = [];
    let staleChunks = [];
    let stuckChunks = [];
    let expectedChunkCount = 0;
    const chunkIndexOf = (id) => parseInt(String(id).split('__').pop(), 10) || 0;
    const ownPrefix = `${CHUNK_PREFIX}${wsId}__`;

    // A save writes its partitions first and then commits the main row, so a partition can briefly
    // be newer than the main row that lists it. Re-read once after a pause before calling it stale.
    for (let pass = 0; pass < 2; pass++) {
      if (pass > 0) await new Promise(r => setTimeout(r, 1500));
      const { data: mainData, error: mainErr } = await supabase
        .from('workspaces')
        .select('id, name, client_name, client_email, campaign_name, active_sending_account, sending_accounts, client_credentials, sequence_config, activity_log, created_at, updated_at')
        .eq('id', wsId)
        .maybeSingle();

      if (mainErr) return { data: null, error: mainErr };
      if (!mainData) return { data: null, error: null };
      mainRow = mainData;

      // Partition headers first (tiny query: id, time and content hash, no leads)
      const { data: chunkHeaderRows, error: chunkErr } = await supabase
        .from('workspaces')
        .select('id, updated_at, sequence_config')
        .ilike('id', `%${CHUNK_PREFIX}${wsId}%`)
        .order('id', { ascending: true });

      if (chunkErr) return { data: null, error: chunkErr };

      const cfg = mainRow.sequence_config || {};
      expectedChunkCount = Number(cfg.chunkCount) || 0;
      const ownHeaders = (chunkHeaderRows || [])
        .filter(r => r && r.id && r.id.startsWith(ownPrefix) && /^\d{4}$/.test(r.id.slice(ownPrefix.length)));
      headerById = new Map(ownHeaders.map(r => [r.id, r]));
      existingChunkIds = ownHeaders.map(r => r.id);
      // Only partitions 1..chunkCount-1 belong to the current save. Rows past that are leftovers
      // from a bigger save; stitching them in would resurrect leads deleted since.
      liveChunkIds = existingChunkIds
        .filter(id => { const k = chunkIndexOf(id); return k >= 1 && (!expectedChunkCount || k < expectedChunkCount); })
        .sort((a, b) => chunkIndexOf(a) - chunkIndexOf(b));

      chunkLeads = new Map();
      // Key by content hash only so rewriting/touching updated_at never invalidates unchanged chunks
      const cacheKeyOf = (h) => {
        const hash = h?.sequence_config?.hash;
        return hash ? `hash:${hash}` : `ts:${h?.updated_at || ''}`;
      };

      const chunk0Id = `${CHUNK_PREFIX}${wsId}__0000`;
      const chunk0ExpectedHash = cfg.chunkHashes?.[0] || '';
      const chunk0CacheKey = chunk0ExpectedHash ? `hash:${chunk0ExpectedHash}` : `ts:${mainRow.updated_at || ''}`;

      // Hydrate in-memory partition cache from persistent IndexedDB so page refreshes never re-download
      try {
        const localCachedPartitions = await getMultipleCachedPartitions([chunk0Id, ...liveChunkIds]);
        localCachedPartitions.forEach((entry, id) => {
          if (!partitionCache.has(id)) {
            partitionCache.set(id, entry);
          }
        });
      } catch (cacheErr) {
        console.warn('[Cache] Could not read IndexedDB partitions:', cacheErr);
      }

      // Resolve Chunk 0 leads: check cache first to save 1.14 MB bandwidth on every sync
      chunk0Leads = null;
      const cached0 = partitionCache.get(chunk0Id);
      if (cached0 && cached0.key === chunk0CacheKey && Array.isArray(cached0.leads)) {
        chunk0Leads = cached0.leads;
      } else {
        const { data: c0Data, error: c0Err } = await supabase
          .from('workspaces')
          .select('leads')
          .eq('id', wsId)
          .maybeSingle();
        if (!c0Err && c0Data && Array.isArray(c0Data.leads)) {
          chunk0Leads = c0Data.leads;
          const entry = { key: chunk0CacheKey, leads: chunk0Leads };
          partitionCache.set(chunk0Id, entry);
          saveCachedPartitionToLocal(chunk0Id, chunk0CacheKey, chunk0Leads).catch(() => {});
        }
      }

      const toFetch = [];
      liveChunkIds.forEach(id => {
        const cached = partitionCache.get(id);
        if (cached && cached.key === cacheKeyOf(headerById.get(id))) chunkLeads.set(id, cached.leads);
        else toFetch.push(id);
      });
      const loadChunks = async (ids) => {
        const { data: batchData, error: batchErr } = await supabase
          .from('workspaces')
          .select('id, leads, updated_at, sequence_config')
          .in('id', ids);
        if (batchErr || !Array.isArray(batchData)) return;
        batchData.forEach(cr => {
          const leads = Array.isArray(cr.leads) ? cr.leads : [];
          chunkLeads.set(cr.id, leads);
          headerById.set(cr.id, { id: cr.id, updated_at: cr.updated_at, sequence_config: cr.sequence_config });
          const cacheEntry = { key: cacheKeyOf(cr), leads };
          partitionCache.set(cr.id, cacheEntry);
          saveCachedPartitionToLocal(cr.id, cacheKeyOf(cr), leads).catch(() => {});
        });
      };
      // Fetch in safe batches of 4 chunks (~2.5 MB per batch), then retry missing ones singly
      const BATCH_SIZE = 4;
      for (let i = 0; i < toFetch.length; i += BATCH_SIZE) {
        await loadChunks(toFetch.slice(i, i + BATCH_SIZE));
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const missing = liveChunkIds.filter(id => !chunkLeads.has(id));
        if (missing.length === 0) break;
        for (const id of missing) await loadChunks([id]);
      }

      missingChunks = liveChunkIds.filter(id => !chunkLeads.has(id));
      // A partition whose content isn't the version the main row committed: a save still in
      // progress, or one that died between writing partitions and committing
      const committedHashes = Array.isArray(cfg.chunkHashes) ? cfg.chunkHashes : [];
      staleChunks = liveChunkIds.filter(id => {
        if (!chunkLeads.has(id)) return false;
        const want = committedHashes[chunkIndexOf(id)];
        const have = headerById.get(id)?.sequence_config?.hash;
        return Boolean(want && have && want !== have);
      });
      // Out of step and NOT a save in progress: written before the main row's last commit (left by
      // a save that lost a race and never retried), or untouched for minutes (its writer died).
      // Only these need repairing; an in-progress save commits on its own.
      const mainTime = new Date(mainRow.updated_at || 0).getTime();
      stuckChunks = staleChunks.filter(id => {
        const t = new Date(headerById.get(id)?.updated_at || 0).getTime();
        return t < mainTime || Date.now() - t > STUCK_PARTITION_MS;
      });
      if (staleChunks.length === 0) break;
    }

    // A partial copy must never be treated as the cloud state: every reader merges it as
    // authoritative, so missing partitions would look like deleted leads (and vice versa).
    const cfg = mainRow.sequence_config || {};
    const expectedTotal = Number.isFinite(Number(cfg.totalLeads)) && cfg.totalLeads !== undefined ? Number(cfg.totalLeads) : null;
    const chunk0Id = `${CHUNK_PREFIX}${wsId}__0000`;
    if (!chunk0Leads && expectedChunkCount > 0) missingChunks.push(chunk0Id);
    const fullLeads = Array.isArray(chunk0Leads) ? [...chunk0Leads] : [];
    liveChunkIds.forEach(id => { if (chunkLeads.has(id)) fullLeads.push(...chunkLeads.get(id)); });
    const missingPartitions = expectedChunkCount > 1 && liveChunkIds.length < expectedChunkCount - 1;
    const incomplete = missingChunks.length > 0 || staleChunks.length > 0 || missingPartitions || (expectedTotal !== null && fullLeads.length !== expectedTotal);
    if (incomplete && !options.allowIncomplete) {
      const err = new Error(`Incomplete cloud copy of ${wsId}: got ${fullLeads.length}${expectedTotal !== null ? ` of ${expectedTotal}` : ''} leads (${missingChunks.length} partition(s) failed to load, ${staleChunks.length} out of step)`);
      // Damaged (not just slow, and not another portal's save still uploading): a device
      // holding the full set should rebuild it
      err.cloudDamaged = missingChunks.length === 0 && staleChunks.length === stuckChunks.length;
      return { data: null, error: err };
    }

    const storedChunkHashes = {};
    storedChunkHashes[chunk0Id] = cfg.chunkHashes?.[0] || null;
    headerById.forEach((h, id) => { storedChunkHashes[id] = h?.sequence_config?.hash || null; });

    const resultRow = {
      ...mainRow,
      leads: fullLeads,
      existingChunkIds,
      // The content hash each partition row actually holds (the save skips rewriting a
      // partition only when this matches, not when the main row merely claims it)
      storedChunkHashes,
      incomplete,
      // Partition rows that exist but failed to load (retry later) vs rows that are gone
      // from the table (the cloud copy itself is damaged and needs repairing from a device)
      failedChunkIds: missingChunks,
      staleChunkIds: staleChunks,
      // Out-of-step partitions of a save that is still uploading (it will commit or retry itself)
      inProgressChunkIds: staleChunks.filter(id => !stuckChunks.includes(id)),
      partitionsMissing: missingPartitions
    };
    if (!incomplete) {
      lastKnownCloudRows.set(wsId, resultRow);
    }
    return {
      data: resultRow,
      error: null
    };
  } catch (err) {
    return { data: null, error: err };
  }
}

export async function fetchDncRegistryFromCloud(forceRefresh = false) {
  let records = [];
  const supabase = getSupabaseClient();
  if (supabase) {
    try {
      if (!forceRefresh && cachedDncRegistry && cachedDncRegistryUpdatedAt) {
        const { data: head } = await supabase
          .from('workspaces')
          .select('updated_at')
          .eq('id', DNC_REGISTRY_ID)
          .maybeSingle();
        if (head && head.updated_at === cachedDncRegistryUpdatedAt) {
          return cachedDncRegistry;
        }
      }

      const { data, error } = await supabase
        .from('workspaces')
        .select('leads, updated_at')
        .eq('id', DNC_REGISTRY_ID)
        .maybeSingle();
      if (!error && data && Array.isArray(data.leads) && data.leads.length > 0) {
        records = data.leads;
        cachedDncRegistryUpdatedAt = data.updated_at;
      }
    } catch (e) {
      console.warn('[CloudRegistry] Supabase DNC fetch error, falling back to Google Sheets:', e.message);
    }
  }

  // Dual-Cloud Failover: If Supabase returned empty/error (e.g. quota 402), fail over to Google Sheets
  if (!records || records.length === 0) {
    try {
      const sheetRecords = await fetchDncRegistryFromGoogleSheets();
      if (Array.isArray(sheetRecords) && sheetRecords.length > 0) {
        records = sheetRecords;
      }
    } catch (sheetErr) {
      console.warn('[CloudRegistry] Google Sheets failover fetch error:', sheetErr.message);
    }
  }

  // Baseline Guarantee: Merge with all 13 verified public link unsubscribe records
  const map = new Map();
  VERIFIED_LINK_UNSUB_RECORDS.forEach(rec => {
    if (rec && rec.email) map.set(rec.email.toLowerCase().trim(), rec);
  });
  (records || []).forEach(rec => {
    if (rec && rec.email) {
      const clean = rec.email.toLowerCase().trim();
      const existing = map.get(clean);
      map.set(clean, { ...existing, ...rec });
    }
  });

  cachedDncRegistry = Array.from(map.values());
  return cachedDncRegistry;
}

export async function saveDncRecordToCloud(recordsOrRecord) {
  const supabase = getSupabaseClient();
  if (!supabase || !recordsOrRecord) return false;
  try {
    const list = Array.isArray(recordsOrRecord) ? recordsOrRecord : [recordsOrRecord];
    const validRecords = list.filter(r => r && r.email && typeof r.email === 'string' && r.email.trim());
    if (validRecords.length === 0) return false;

    const existing = await fetchDncRegistryFromCloud();
    const cleanNewEmails = new Set(validRecords.map(r => r.email.toLowerCase().trim()));
    const filtered = (existing || []).filter(r => r && r.email && !cleanNewEmails.has(r.email.toLowerCase().trim()));

    // Add new records to the top of registry
    filtered.unshift(...validRecords);

    const nowIso = new Date().toISOString();
    cachedDncRegistry = filtered;
    cachedDncRegistryUpdatedAt = nowIso;

    const { error: upsertErr } = await supabase
      .from('workspaces')
      .upsert({
        id: DNC_REGISTRY_ID,
        name: 'ROS Global DNC Registry',
        leads: filtered.slice(0, 10000),
        updated_at: nowIso
      }, { onConflict: 'id' });

    if (upsertErr) {
      await supabase
        .from('workspaces')
        .update({
          leads: filtered.slice(0, 10000),
          updated_at: nowIso
        })
        .eq('id', DNC_REGISTRY_ID);
    }
    return true;
  } catch (e) {
    console.warn('saveDncRecordToCloud failed:', e);
    return false;
  }
}

let cachedClient = null;
let cachedClientKey = '';

// Helper to validate Supabase anon key is a valid JWT
export function isValidSupabaseKey(key) {
  if (!key || typeof key !== 'string') return false;
  const trimmed = key.trim();
  const parts = trimmed.split('.');
  return parts.length === 3 && trimmed.startsWith('eyJ') && trimmed.length > 50;
}

// 1. Get active Supabase client (singleton cached for stable realtime connection)
export function getSupabaseClient() {
  purgeSavedSupabaseOverrides();
  const url = DEFAULT_SUPABASE_URL;
  const key = DEFAULT_SUPABASE_ANON_KEY;

  if (url && key && url.startsWith('http')) {
    const clientKey = `${url.trim()}___${key.trim()}`;
    if (cachedClient && cachedClientKey === clientKey) {
      return cachedClient;
    }
    try {
      cachedClient = createClient(url.trim(), key.trim(), {
        auth: { persistSession: false },
        realtime: {
          params: {
            eventsPerSecond: 20
          }
        }
      });
      cachedClientKey = clientKey;
      return cachedClient;
    } catch (err) {
      console.warn('Failed to initialize Supabase client:', err);
    }
  }
  return null;
}

// Kept for the settings modal: never stores anything (the project is locked). Returns true only for
// the authoritative credentials, so a different project can't be connected from any browser.
export function saveSupabaseConfig(url, key) {
  purgeSavedSupabaseOverrides();
  return String(url || '').trim().replace(/\/+$/, '') === DEFAULT_SUPABASE_URL &&
    String(key || '').trim() === DEFAULT_SUPABASE_ANON_KEY;
}

export function getSupabaseConfig() {
  return { url: DEFAULT_SUPABASE_URL, key: DEFAULT_SUPABASE_ANON_KEY, locked: true };
}

export function isCloudDatabaseConnected() {
  return !!getSupabaseClient();
}

// Sole authoritative active workspace
export const PRIMARY_WORKSPACE_ID = 'ws_crewlixukltd';
const isPrimaryWorkspaceRow = (rowId) => rowId === PRIMARY_WORKSPACE_ID || String(rowId).startsWith(`${CHUNK_PREFIX}${PRIMARY_WORKSPACE_ID}__`);

// Permanently purged workspaces that must NEVER be loaded or re-saved
export const PERMANENTLY_PURGED_WS_IDS = [
  'ws_crewlix',
  'ws_crewlixuk',
  'ws_zrnl1fjb',
  'ws_ybrxd4k1',
  'ws_cgeenergy',
  'ws_cge_uk_ltd',
  'ws_crewlixglobal'
];
export const DEMO_INVOICE_IDS = ['inv_101', 'inv_102', 'inv_103'];

function getLocalDeletedIds() {
  try {
    if (typeof localStorage !== 'undefined') {
      const s = localStorage.getItem('ros_deleted_workspaces_v1');
      return s ? JSON.parse(s) : [];
    }
  } catch (e) {}
  return [];
}

// 2. Fetch all workspaces from Supabase Cloud Database (Lightweight & Scalable)
export async function fetchWorkspacesFromCloud(fallbackWorkspaces = [], targetWorkspaceId = null, mergeOptions = {}) {
  const unionSentEmailsFor = Array.isArray(mergeOptions.unionSentEmailsFor) ? mergeOptions.unionSentEmailsFor : [];
  lastCloudFetchOk = false;
  lastCloudFetchDamaged = false;
  const safeFallback = Array.isArray(fallbackWorkspaces) 
    ? fallbackWorkspaces.filter(w => w && w.id === PRIMARY_WORKSPACE_ID) 
    : [];
  const supabase = getSupabaseClient();
  if (!supabase) {
    lastCloudErrorMsg = 'Supabase client is not connected or anon key is missing.';
    return safeFallback;
  }

  try {
    // Light query: Fetch workspace metadata (WITHOUT the heavy leads column)
    // Filters strictly to PRIMARY_WORKSPACE_ID to avoid pulling 30+ partitions across the wire
    const { data, error } = await supabase
      .from('workspaces')
      .select('id, name, client_name, client_email, campaign_name, active_sending_account, sending_accounts, client_credentials, sequence_config, activity_log, created_at, updated_at')
      .eq('id', PRIMARY_WORKSPACE_ID)
      .order('updated_at', { ascending: false });

    if (error) {
      console.warn('Supabase fetch error:', error);
      lastCloudErrorMsg = error.message || error.details || String(error);
      return safeFallback;
    }

    if (Array.isArray(data) && data.length > 0) {
      const deletedIds = getLocalDeletedIds();
      // Strictly only retain Crewlix UK Ltd, permanently purge everything else
      const clientWorkspaces = data.filter(item => 
        item && item.id && 
        item.id === PRIMARY_WORKSPACE_ID &&
        !item.id.startsWith('__ros_') && 
        !PERMANENTLY_PURGED_WS_IDS.includes(item.id) &&
        !deletedIds.includes(item.id)
      );

      // Fetch cloud DNC registry to guarantee all opt-outs are reflected
      let dncEmailSet = new Set();
      let dncRecordMap = new Map();
      try {
        const dncList = await fetchDncRegistryFromCloud();
        (dncList || []).forEach(d => {
          if (d && d.email) {
            const clean = d.email.trim().toLowerCase();
            dncEmailSet.add(clean);
            dncRecordMap.set(clean, d);
          }
        });
      } catch (e) {}

      // Resolve leads for each workspace safely and fast:
      // If local already has leads and local updatedAt is up-to-date, reuse local leads.
      // Only fetch leads individually from cloud for the target workspace, or if cloud has newer updates.
      const workspacesWithLeads = await Promise.all(clientWorkspaces.map(async (item) => {
        const localWs = safeFallback.find(w => w.id === item.id);
        const cloudTime = new Date(item.updated_at || item.created_at || 0).getTime();
        const localTime = new Date(localWs?.updatedAt || 0).getTime();

        let leads = [];
        let cloudSyncedAt = localWs?.cloudSyncedAt || null;
        const isTarget = targetWorkspaceId && targetWorkspaceId === item.id;
        // Crewlix is always read in full: comparing workspace timestamps can't tell whether this
        // device's lead edits are in the cloud (unchanged partitions come from the cache anyway).
        const needsCloudLeads = isTarget || unionSentEmailsFor.includes(item.id) || !localWs || !Array.isArray(localWs.leads) || localWs.leads.length === 0 || (cloudTime > localTime + 2000);
        let rawCloudLeads = null;

        if (needsCloudLeads) {
          const { data: fullCloudRow, error: leadErr } = await fetchFullCloudWorkspaceRow(supabase, item.id);
          // Never dress local (or partial) leads up as the cloud copy: callers treat the result as
          // authoritative and would mark stale data clean or drop leads the fetch missed.
          if (leadErr || !fullCloudRow || !Array.isArray(fullCloudRow.leads)) {
            throw (leadErr instanceof Error ? leadErr : new Error(leadErr?.message || `Could not load leads for ${item.id}`));
          }
          rawCloudLeads = fullCloudRow.leads;
          if (localWs && Array.isArray(localWs.leads) && localWs.leads.length > 0) {
            const deletedLeadIds = [...(localWs.deletedLeadIds || []), ...(fullCloudRow.sequence_config?.deletedLeadIds || [])];
            const cutoff = localOnlyCutoffFor(localWs, fullCloudRow.updated_at, fullCloudRow.sequence_config);
            leads = mergeWorkspaceLeads(localWs.leads, fullCloudRow.leads, {
              workspaceId: item.id,
              localWsUpdatedAt: localWs.updatedAt,
              cloudWsUpdatedAt: fullCloudRow.updated_at,
              deletedLeadIds,
              localOnlyCutoff: cutoff,
              unionSentEmails: unionSentEmailsFor.includes(item.id)
            });
            cloudSyncedAt = cloudSyncedAtAfterMerge(localWs.leads, fullCloudRow.leads, cutoff, fullCloudRow.updated_at, deletedLeadIds);
          } else {
            leads = fullCloudRow.leads;
            cloudSyncedAt = fullCloudRow.updated_at;
          }
        } else {
          leads = localWs.leads;
        }

        const deletedForAhead = [
          ...((item.sequence_config && item.sequence_config.deletedLeadIds) || []),
          ...(localWs?.deletedLeadIds || [])
        ];
        // Leads this device holds that the cloud lacks or has an older version of (null = unknown)
        const localAheadOfCloud = rawCloudLeads ? countLeadsAheadOfCloud(leads, rawCloudLeads, deletedForAhead) : null;

        return {
          id: item.id,
          localAheadOfCloud,
          name: item.name,
          clientName: item.client_name || item.name,
          clientEmail: item.client_email || '',
          campaignName: item.campaign_name || 'Care Campaign',
          activeSendingAccount: item.active_sending_account || '',
          sendingAccounts: Array.isArray(item.sending_accounts) ? item.sending_accounts : (typeof item.sending_accounts === 'string' ? JSON.parse(item.sending_accounts) : [item.active_sending_account]),
          clientCredentials: typeof item.client_credentials === 'object' && item.client_credentials !== null 
            ? item.client_credentials 
            : (typeof item.client_credentials === 'string' ? JSON.parse(item.client_credentials) : { username: item.username || item.name, password: item.password || 'client2026' }),
          sequenceConfig: typeof item.sequence_config === 'object' && item.sequence_config !== null
            ? item.sequence_config
            : (typeof item.sequence_config === 'string' ? JSON.parse(item.sequence_config) : {}),
          deletedLeadIds: Array.isArray(item.sequence_config?.deletedLeadIds) 
            ? item.sequence_config.deletedLeadIds 
            : (typeof item.sequence_config === 'string' ? (JSON.parse(item.sequence_config)?.deletedLeadIds || []) : []),
          activityLog: Array.isArray(item.activity_log) ? item.activity_log : (typeof item.activity_log === 'string' ? JSON.parse(item.activity_log) : []),
          leads: (() => {
            const deleted = new Set([
              ...((item.sequence_config && item.sequence_config.deletedLeadIds) || []),
              ...(localWs?.deletedLeadIds || [])
            ]);
            const sanitizedLeads = Array.isArray(leads)
              ? leads.filter(l => l && !deleted.has(l.id)).map(l => sanitizeLeadForWorkspace(l, item.id)).filter(Boolean)
              : [];
            const refilled = refillFromBaseline(sanitizedLeads, item.id, deleted);
            if (dncEmailSet.size > 0 || KNOWN_LINK_UNSUB_EMAILS.size > 0) {
              return refilled.map(l => {
                const cleanEmail = (l && l.email) ? l.email.trim().toLowerCase() : '';
                const isMatchInDnc = cleanEmail && (dncEmailSet.has(cleanEmail) || KNOWN_LINK_UNSUB_EMAILS.has(cleanEmail));
                const isLinkUnsub = isMatchInDnc || isLeadUnsubscribedFromLink(l);

                if (isLinkUnsub) {
                  const dncRec = dncRecordMap.get(cleanEmail);
                  return {
                    ...l,
                    status: 'dnc',
                    stage: 'DNC / Unsubscribed',
                    isDNC: true,
                    unsubscribedAt: l.unsubscribedAt || dncRec?.unsubscribedAt || new Date().toISOString(),
                    unsubscribeReason: l.unsubscribeReason || dncRec?.reason || 'Public unsubscribe link (unsub.crewlixhr.co.uk)',
                    unsubscribedFromLink: true
                  };
                } else if (l && l.unsubscribedFromLink === true && !isLeadUnsubscribedFromLink(l)) {
                  const clean = { ...l };
                  delete clean.unsubscribedFromLink;
                  if (clean.unsubscribeReason && (clean.unsubscribeReason.includes('unsub.crewlixhr.co.uk') || clean.unsubscribeReason.includes('Public unsubscribe link'))) {
                    delete clean.unsubscribeReason;
                  }
                  if (clean.notes && clean.notes.includes('[Unsubscribed via link]')) {
                    clean.notes = clean.notes.replace(/\s*\|\s*\[Unsubscribed via link\]/g, '').replace(/\[Unsubscribed via link\]\s*/g, '').trim();
                  }
                  if (clean.stage === 'DNC / Unsubscribed') {
                    clean.stage = 'DNC';
                  }
                  return clean;
                }
                return l;
              });
            }
            return refilled;
          })(),
          createdAt: item.created_at || new Date().toISOString().split('T')[0],
          updatedAt: item.updated_at || item.created_at || new Date().toISOString(),
          cloudSyncedAt,
          cloudSyncedProject: SUPABASE_PROJECT_REF
        };
      }));

      lastCloudFetchOk = true;
      return workspacesWithLeads;
    }
  } catch (err) {
    console.warn('Cloud database fetch failed:', err);
    lastCloudErrorMsg = err.message || String(err);
    lastCloudFetchDamaged = !!err?.cloudDamaged;
  }

  return safeFallback;
}

// Whether the most recent failed fetchWorkspacesFromCloud found the cloud copy damaged (as opposed
// to unreachable, slow, or mid-save by another portal)
let lastCloudFetchDamaged = false;
export function getLastCloudFetchDamaged() {
  return lastCloudFetchDamaged;
}

let lastCloudErrorMsg = null;
export function getLastCloudError() {
  return lastCloudErrorMsg;
}

// Whether the most recent fetchWorkspacesFromCloud returned real cloud data (it returns the local
// fallback on any failure, which callers must not merge as if it were the cloud copy).
let lastCloudFetchOk = false;
export function getLastCloudFetchOk() {
  return lastCloudFetchOk;
}

// Cutoff for mergeWorkspaceLeads' localOnlyCutoff: the cloud version this device last synced with.
// Local leads newer than that may be pending uploads; older ones missing from the cloud were deleted.
// A device that never recorded a sync with THIS project (pre-fix cache, or a cache built against an
// older Supabase project) defers to the cloud copy entirely.
// Returns undefined (merge as a union, drop nothing) when the cloud copy was rebuilt after losing
// partitions and this device hasn't synced since: the rebuild may have missed leads it holds.
export function localOnlyCutoffFor(localWs, cloudUpdatedAt, cloudConfig = null) {
  const synced = localWs?.cloudSyncedProject === SUPABASE_PROJECT_REF ? new Date(localWs?.cloudSyncedAt || 0).getTime() : 0;
  const repairedAt = new Date(cloudConfig?.repairedAt || 0).getTime();
  if (Number.isFinite(repairedAt) && repairedAt > 0 && !(synced >= repairedAt)) return undefined;
  if (Number.isFinite(synced) && synced > 0) return synced;
  const cloud = new Date(cloudUpdatedAt || 0).getTime();
  return Number.isFinite(cloud) ? cloud : 0;
}

// Crewlix (20k+ leads) ships its authoritative baseline in the bundle, so the cloud row only needs
// the leads that differ from it. Every read path already backfills baseline leads by id.
let crewlixBaselineMap = null;
function getCrewlixBaselineMap() {
  if (!crewlixBaselineMap) {
    crewlixBaselineMap = new Map(
      (crewlixAuthoritative20113?.leads || []).filter(l => l && l.id).map(l => [String(l.id), l])
    );
  }
  return crewlixBaselineMap;
}

const DIFF_IGNORED_KEYS = new Set(['updatedAt', 'importedAt']);
// Statuses derived purely from the email1-3 fields (which are compared directly). Merges
// recompute these, so comparing them flagged almost every lead as changed.
const DERIVED_SEND_STATUSES = new Set(['', 'pending', 'sent_1', 'sent_2', 'sent_3']);
// Empty defaults the merge fills in (dealValue: 0, isDNC: false, email3: '') equal "missing"
const normalizeDiffValue = (v) => (v === undefined || v === null || v === 0 || v === false || v === '0' || v === 'false') ? '' : v;

function leadDiffersFromBaseline(lead, base) {
  if (!base) return true;
  const keys = new Set([...Object.keys(lead), ...Object.keys(base)]);
  for (const k of keys) {
    if (DIFF_IGNORED_KEYS.has(k)) continue;
    if (k === 'status') {
      const sa = String(lead.status || '').toLowerCase();
      const sb = String(base.status || '').toLowerCase();
      if (sa !== sb && !(DERIVED_SEND_STATUSES.has(sa) && DERIVED_SEND_STATUSES.has(sb))) return true;
      continue;
    }
    const a = normalizeDiffValue(lead[k]);
    const b = normalizeDiffValue(base[k]);
    if (typeof a === 'object' || typeof b === 'object') {
      if (JSON.stringify(a) !== JSON.stringify(b)) return true;
    } else if (String(a) !== String(b)) {
      return true;
    }
  }
  return false;
}

function toCrewlixCloudDelta(leads, previousCloudLeads = []) {
  const baseline = getCrewlixBaselineMap();
  // Leads the cloud already stored as changed stay in the delta, so reverting a field back to its
  // baseline value still propagates (with its newer timestamp) instead of silently dropping out.
  const previouslyChanged = new Set(
    (previousCloudLeads || [])
      .filter(l => l && l.id && leadDiffersFromBaseline(l, baseline.get(String(l.id))))
      .map(l => String(l.id))
  );
  return leads.filter(l => {
    if (!l || !l.id) return true;
    const id = String(l.id);
    return previouslyChanged.has(id) || leadDiffersFromBaseline(l, baseline.get(id));
  });
}

export function mergeActivityLogs(localLog = [], cloudLog = []) {
  const map = new Map();
  [...(Array.isArray(cloudLog) ? cloudLog : []), ...(Array.isArray(localLog) ? localLog : [])].forEach(a => {
    if (!a) return;
    map.set(a.id || `${a.timestamp}_${a.description}`, a);
  });
  return Array.from(map.values())
    .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
    .slice(0, 80);
}

// Result of the most recent successful save per workspace: the fully merged state that is now in
// the cloud. The context applies it locally so changes merged in from other portals show up at once.
const lastSavedRows = new Map();
// Full cloud snapshot cache per workspace so consecutive saves skip re-downloading 88KB+ when cloud updated_at is unchanged
const lastKnownCloudRows = new Map();
export function getLastSavedRow(wsId) {
  return lastSavedRows.get(wsId) || null;
}

// Saves for the same workspace run one at a time so two saves from this device never race each other.
const workspaceSaveQueues = new Map();
function enqueueWorkspaceSave(wsId, task) {
  const prev = workspaceSaveQueues.get(wsId) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  workspaceSaveQueues.set(wsId, next.catch(() => {}));
  return next;
}

// Lightweight header poll: which workspaces changed in the cloud (no leads payload, exactly 70 bytes).
export async function fetchWorkspaceHeadersFromCloud() {
  const supabase = getSupabaseClient();
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from('workspaces')
      .select('id, updated_at')
      .eq('id', PRIMARY_WORKSPACE_ID);
    if (error || !Array.isArray(data)) return null;
    const deletedIds = getLocalDeletedIds();
    return data.filter(r =>
      r && r.id && !r.id.startsWith('__ros_') &&
      !PERMANENTLY_PURGED_WS_IDS.includes(r.id) &&
      !deletedIds.includes(r.id)
    );
  } catch (err) {
    return null;
  }
}

const MAX_SAVE_ATTEMPTS = 4;

async function saveSingleWorkspaceToCloud(supabase, ws, isTargeted) {
  if (!ws || !ws.id || ws.id !== PRIMARY_WORKSPACE_ID || PERMANENTLY_PURGED_WS_IDS.includes(ws.id)) {
    return true; // Skip non-Crewlix UK Ltd workspaces completely
  }

  for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt++) {
    let existingRow = null;
    let checkErr = null;
    const cachedCloud = attempt === 1 ? lastKnownCloudRows.get(ws.id) : null;
    if (cachedCloud && cachedCloud.updated_at && !cachedCloud.incomplete) {
      const { data: headRow, error: headErr } = await supabase
        .from('workspaces')
        .select('id, updated_at')
        .eq('id', ws.id)
        .maybeSingle();
      if (!headErr && headRow && headRow.updated_at === cachedCloud.updated_at) {
        existingRow = cachedCloud;
      } else {
        lastKnownCloudRows.delete(ws.id);
      }
    }
    if (!existingRow) {
      ({ data: existingRow, error: checkErr } = await fetchFullCloudWorkspaceRow(supabase, ws.id, { allowIncomplete: true }));
    }

    if (checkErr) {
      lastCloudErrorMsg = checkErr.message || String(checkErr);
      return false;
    }
    // Partitions that exist but timed out: the true cloud state is unknown, so don't write now
    if (existingRow?.failedChunkIds?.length > 0) {
      lastCloudErrorMsg = `Could not read ${existingRow.failedChunkIds.length} cloud partition(s) of ${ws.id}; will retry`;
      return false;
    }
    // Another portal's save is uploading partitions right now: wait for it to commit instead of
    // racing it (racing used to make every portal re-save in turn, a storm of full writes).
    // Partitions this device itself wrote for a save that lost the race don't count.
    const othersInProgress = (existingRow?.inProgressChunkIds || [])
      .filter(id => ownUncommittedPartitions.get(id) !== existingRow.storedChunkHashes?.[id]);
    if (othersInProgress.length > 0) {
      if (attempt < MAX_SAVE_ATTEMPTS) {
        await new Promise(r => setTimeout(r, 2500 + Math.random() * 2000));
        continue;
      }
      lastSaveDeferred = true;
      lastCloudErrorMsg = `Another portal is saving ${ws.id}; will retry`;
      return false;
    }
    // Partitions out of step with the main row: another save was interrupted (or lost a race)
    // between writing partitions and committing. Their content is still a merged superset, so
    // merge as a union and commit a consistent copy, without flagging a rebuild.
    const hasStalePartitions = (existingRow?.staleChunkIds?.length || 0) > 0;
    // Partition rows gone from the table: this save rebuilds the cloud copy from this device
    const isRepair = !!existingRow?.incomplete && !hasStalePartitions;
    const unionMerge = isRepair || hasStalePartitions;

    const cloudDeleted = Array.isArray(existingRow?.sequence_config?.deletedLeadIds) ? existingRow.sequence_config.deletedLeadIds : [];
    const localDeleted = Array.isArray(ws.deletedLeadIds) ? ws.deletedLeadIds : (ws.sequenceConfig?.deletedLeadIds || []);
    const mergedDeleted = capTombstones([...cloudDeleted, ...localDeleted], ws.id);
    const mergedDeletedSet = new Set(mergedDeleted);

    let leadsToSave = ws.leads || [];
    if (existingRow) {
      const cloudTime = new Date(existingRow.updated_at || 0).getTime();
      const localTime = new Date(ws.updatedAt || 0).getTime();
      const cleanCloudLeads = Array.isArray(existingRow.leads)
        ? existingRow.leads.filter(l => !isLeadPermanentlyPurged(l, ws.id))
        : [];

      // Bulk (untargeted) save: skip when the cloud already holds every lead of this device at the
      // same or a newer version (counts and workspace times alone hid unsynced edits)
      if (!isTargeted && !unionMerge && cloudTime >= localTime &&
          countLeadsAheadOfCloud(ws.leads || [], cleanCloudLeads, mergedDeleted) === 0) {
        return true;
      }

      if (cleanCloudLeads.length > 0) {
        leadsToSave = mergeWorkspaceLeads(ws.leads || [], cleanCloudLeads, {
          workspaceId: ws.id,
          localWsUpdatedAt: ws.updatedAt,
          cloudWsUpdatedAt: existingRow.updated_at,
          deletedLeadIds: mergedDeleted,
          // A complete cloud copy decides which old leads still exist, so a stale device can't push
          // back leads removed elsewhere. An incomplete read keeps everything to repair the cloud.
          localOnlyCutoff: unionMerge ? undefined : localOnlyCutoffFor(ws, existingRow.updated_at, existingRow.sequence_config)
        });
      }
    }

    leadsToSave = (leadsToSave || [])
      .filter(l => l && !mergedDeletedSet.has(l.id))
      .map(l => sanitizeLeadForWorkspace(l, ws.id))
      .filter(Boolean);
    leadsToSave = refillFromBaseline(leadsToSave, ws.id, mergedDeletedSet);

    // Keep the order the cloud already stores (new leads go at the end). Each device holds its
    // leads in its own order, and saving in that order rewrote nearly every partition on every
    // save: slow, big uploads that kept other portals' reads out of step.
    if (Array.isArray(existingRow?.leads) && existingRow.leads.length > 0) {
      const cloudPos = new Map();
      existingRow.leads.forEach((l, i) => { if (l && l.id && !cloudPos.has(String(l.id))) cloudPos.set(String(l.id), i); });
      const rank = (l) => cloudPos.has(String(l.id)) ? cloudPos.get(String(l.id)) : Number.MAX_SAFE_INTEGER;
      leadsToSave = leadsToSave
        .map((l, i) => ({ l, i }))
        .sort((a, b) => (rank(a.l) - rank(b.l)) || (a.i - b.i))
        .map(x => x.l);
    }

    // One row per lead id, whatever the inputs held
    const savedIds = new Set();
    leadsToSave = leadsToSave.filter(l => {
      const id = String(l.id || '');
      if (!id) return true;
      if (savedIds.has(id)) return false;
      savedIds.add(id);
      return true;
    });

    // Compact all leads to strip redundant empty strings / defaults
    const compactedLeads = leadsToSave.map(compactLeadForCloud).filter(Boolean);

    // Split into safe chunks of CHUNK_SIZE (3,000 leads ~ 750 KB each)
    const chunks = [];
    for (let i = 0; i < compactedLeads.length; i += CHUNK_SIZE) {
      chunks.push(compactedLeads.slice(i, i + CHUNK_SIZE));
    }
    if (chunks.length === 0) chunks.push([]);

    const currentHashes = chunks.map(computeChunkHash);
    const storedChunkHashes = existingRow?.storedChunkHashes || {};
    const prevChunkCount = Number(existingRow?.sequence_config?.chunkCount) || 1;
    const existingChunkIds = new Set(existingRow?.existingChunkIds || []);

    // 🛡️ ANTI-DOWNGRADE SHIELD:
    // A save may only shrink the cloud by leads that were deliberately deleted (newly tombstoned).
    // Any bigger drop means this device is missing data (e.g. a 20,113 baseline boot), so refuse.
    // (This used to be a fixed 50,000 floor, which also blocked legitimate deletes below 50k.)
    if (existingRow) {
      const cloudDeletedSet = new Set(cloudDeleted.map(String));
      const newlyDeleted = mergedDeleted.filter(id => !cloudDeletedSet.has(id)).length;
      const storedTotal = (existingRow.leads || []).length;
      const claimedTotal = Number(existingRow.sequence_config?.totalLeads) || storedTotal;
      // Leads actually present in the cloud may only shrink by deliberate deletions
      const tooSmallVsStored = compactedLeads.length < storedTotal - newlyDeleted;
      // When partitions were lost, only a device holding (nearly) the whole set may rebuild it,
      // never e.g. a fresh 20,113-baseline boot
      const tooSmallForRepair = isRepair && compactedLeads.length < Math.floor(0.95 * (claimedTotal - newlyDeleted));
      if (tooSmallVsStored || tooSmallForRepair) {
        const shownTotal = isRepair ? claimedTotal : storedTotal;
        console.warn(`[ANTI-DOWNGRADE SHIELD] Blocked save: cloud holds ${shownTotal} leads, only ${newlyDeleted} newly deleted, but this device would write ${compactedLeads.length}.`);
        lastCloudErrorMsg = `Refused to shrink ${ws.id} from ${shownTotal} to ${compactedLeads.length} leads (only ${newlyDeleted} deletions)`;
        return false;
      }
      if (isRepair) {
        console.warn(`[CloudRepair] ${ws.id}: cloud partitions were missing (${storedTotal} of ${claimedTotal} leads stored); rebuilding from this device's ${compactedLeads.length} leads.`);
      }
    }

    const mergedActivity = mergeActivityLogs(ws.activityLog || [], existingRow?.activity_log || []);
    const nowIso = new Date().toISOString();

    const payload = {
      id: ws.id,
      name: ws.name,
      client_name: ws.clientName || ws.name,
      client_email: ws.clientEmail || '',
      campaign_name: ws.campaignName || 'Care Campaign',
      active_sending_account: ws.activeSendingAccount || ws.sendingAccounts?.[0] || '',
      sending_accounts: ws.sendingAccounts || [ws.activeSendingAccount],
      client_credentials: ws.clientCredentials || { username: ws.name, password: 'client2026' },
      sequence_config: {
        ...(existingRow?.sequence_config || {}),
        ...(ws.sequenceConfig || {}),
        deletedLeadIds: mergedDeleted,
        chunkCount: chunks.length,
        chunkSize: CHUNK_SIZE,
        totalLeads: compactedLeads.length,
        chunkHashes: currentHashes,
        // When the cloud copy was last rebuilt after losing partitions. Devices that synced
        // before this merge in union mode once, so leads only they still hold come back.
        repairedAt: isRepair ? nowIso : (existingRow?.sequence_config?.repairedAt || undefined)
      },
      activity_log: mergedActivity,
      leads: chunks[0], // Primary chunk stored in workspace main row
      updated_at: nowIso
    };

    // Nothing to write: the cloud already holds exactly this. Committing anyway bumped updated_at,
    // which made every other portal pull and (when it believed it had changes) save again, so
    // portals traded identical commits every few seconds.
    if (existingRow && !unionMerge) {
      const cfg = existingRow.sequence_config || {};
      const sameLeads = chunks.length === Number(cfg.chunkCount) &&
        Array.isArray(cfg.chunkHashes) && currentHashes.every((h, k) => cfg.chunkHashes[k] === h) &&
        currentHashes.every((h, k) => k === 0 || storedChunkHashes[`${CHUNK_PREFIX}${ws.id}__${String(k).padStart(4, '0')}`] === h);
      const comparable = (row) => JSON.stringify([
        row.name, row.client_name, row.client_email, row.campaign_name, row.active_sending_account,
        row.sending_accounts, row.client_credentials,
        (row.activity_log || []).map(a => a && (a.id || a.timestamp)),
        Object.keys(row.sequence_config || {}).filter(k => row.sequence_config[k] !== undefined).sort().map(k => [k, row.sequence_config[k]])
      ]);
      if (sameLeads && comparable(payload) === comparable(existingRow)) {
        lastSaveWasNoop = true;
        lastSavedRows.set(ws.id, {
          id: ws.id,
          leads: leadsToSave,
          activity_log: existingRow.activity_log || [],
          sequence_config: cfg,
          updated_at: existingRow.updated_at,
          savedLocalUpdatedAt: ws.updatedAt
        });
        return true;
      }
    }

    // Partitions 1..N-1 go up BEFORE the main row: the main row (with its chunkHashes) is the
    // commit point, so readers never see a committed copy whose partitions are still old. A
    // partition is skipped only when the row in the table already holds exactly this content.
    // (Partitions used to go up after the commit with errors ignored, so a failed upload left an
    // old partition behind for good: later saves trusted the claimed hash and never rewrote it.)
    let chunkUploadFailed = false;
    for (let k = 1; k < chunks.length; k++) {
      const chunkRowId = `${CHUNK_PREFIX}${ws.id}__${String(k).padStart(4, '0')}`;
      if (existingChunkIds.has(chunkRowId) && storedChunkHashes[chunkRowId] === currentHashes[k]) {
        continue;
      }
      const chunkPayload = {
        id: chunkRowId,
        name: `${ws.name || ws.id} (Partition ${k})`,
        client_name: 'ROS Chunk Partition',
        client_email: '',
        campaign_name: ws.campaignName || '',
        active_sending_account: 'system',
        sending_accounts: ['system'],
        client_credentials: {},
        sequence_config: { partitionIndex: k, workspaceId: ws.id, hash: currentHashes[k] },
        activity_log: [],
        leads: chunks[k],
        updated_at: nowIso
      };

      let chunkSaveErr = null;
      for (let tryNo = 0; tryNo < 2; tryNo++) {
        ({ error: chunkSaveErr } = await supabase
          .from('workspaces')
          .upsert(chunkPayload, { onConflict: 'id' }));
        if (!chunkSaveErr) break;
      }
      if (!chunkSaveErr) ownUncommittedPartitions.set(chunkRowId, currentHashes[k]);
      if (chunkSaveErr) {
        console.warn(`Error uploading chunk ${k} for ${ws.id}:`, chunkSaveErr);
        lastCloudErrorMsg = `Could not upload partition ${k} of ${ws.id}: ${chunkSaveErr.message || chunkSaveErr}`;
        chunkUploadFailed = true;
        break;
      }
    }
    // Nothing committed: the cloud still describes the previous save, and this one retries
    if (chunkUploadFailed) return false;

    let writeError = null;
    let conflict = false;

    if (existingRow) {
      // Compare-and-swap on main row
      let casQuery = supabase.from('workspaces').update(payload).eq('id', ws.id);
      casQuery = existingRow.updated_at
        ? casQuery.eq('updated_at', existingRow.updated_at)
        : casQuery.is('updated_at', null);
      const { data: updatedRows, error } = await casQuery.select('id');
      writeError = error;
      conflict = !error && (!Array.isArray(updatedRows) || updatedRows.length === 0);
    } else {
      const { error } = await supabase.from('workspaces').upsert(payload, { onConflict: 'id' });
      writeError = error;
    }

    if (writeError) {
      console.warn(`Error syncing workspace ${ws.id} to Supabase:`, writeError);
      lastCloudErrorMsg = writeError.message || writeError.details || String(writeError);
      return false;
    }

    if (conflict) {
      lastKnownCloudRows.delete(ws.id);
      if (attempt < MAX_SAVE_ATTEMPTS) {
        await new Promise(r => setTimeout(r, 150 * attempt + Math.random() * 200));
        continue;
      }
      lastSaveDeferred = true;
      lastCloudErrorMsg = `Workspace ${ws.id} kept changing in the cloud during save; will retry on next sync.`;
      return false;
    }
    // Committed: every partition written above is now part of the cloud copy
    Array.from(ownUncommittedPartitions.keys())
      .filter(id => id.startsWith(`${CHUNK_PREFIX}${ws.id}__`))
      .forEach(id => ownUncommittedPartitions.delete(id));

    // Cache Chunk 0 and all uploaded chunks in partition cache + IndexedDB by content hash
    const chunk0Id = `${CHUNK_PREFIX}${ws.id}__0000`;
    const chunk0Key = currentHashes[0] ? `hash:${currentHashes[0]}` : `ts:${nowIso}`;
    partitionCache.set(chunk0Id, { key: chunk0Key, leads: chunks[0] });
    saveCachedPartitionToLocal(chunk0Id, chunk0Key, chunks[0]).catch(() => {});

    const nextExistingChunkIds = [];
    const nextStoredChunkHashes = { [chunk0Id]: currentHashes[0] };
    for (let k = 1; k < chunks.length; k++) {
      const cId = `${CHUNK_PREFIX}${ws.id}__${String(k).padStart(4, '0')}`;
      nextExistingChunkIds.push(cId);
      nextStoredChunkHashes[cId] = currentHashes[k];
      if (!existingChunkIds.has(cId) || storedChunkHashes[cId] !== currentHashes[k]) {
        const cKey = currentHashes[k] ? `hash:${currentHashes[k]}` : `ts:${nowIso}`;
        partitionCache.set(cId, { key: cKey, leads: chunks[k] });
        saveCachedPartitionToLocal(cId, cKey, chunks[k]).catch(() => {});
      }
    }

    // Clean up partitions past the new chunk count (readers ignore them, but they'd linger forever)
    const staleChunkIds = Array.from(existingChunkIds).filter(id => {
      const k = parseInt(String(id).split('__').pop(), 10) || 0;
      return k >= chunks.length;
    });
    for (let c = chunks.length; c < prevChunkCount; c++) {
      const staleId = `${CHUNK_PREFIX}${ws.id}__${String(c).padStart(4, '0')}`;
      if (!staleChunkIds.includes(staleId)) staleChunkIds.push(staleId);
    }
    for (const staleId of staleChunkIds) {
      await supabase.from('workspaces').delete().eq('id', staleId);
    }

    const committedRow = {
      ...payload,
      leads: leadsToSave,
      existingChunkIds: nextExistingChunkIds,
      storedChunkHashes: nextStoredChunkHashes,
      incomplete: false,
      failedChunkIds: [],
      staleChunkIds: [],
      inProgressChunkIds: [],
      savedLocalUpdatedAt: ws.updatedAt
    };
    lastKnownCloudRows.set(ws.id, committedRow);
    lastSavedRows.set(ws.id, committedRow);
    return true;
  }
  return false;
}

// 3. Save / Sync Workspaces (including leads) to Supabase Cloud Database (Targeted & Efficient)
export async function saveWorkspacesToCloud(workspaces, targetWorkspaceId = null) {
  if (!workspaces || !Array.isArray(workspaces) || workspaces.length === 0) return false;

  const supabase = getSupabaseClient();
  if (!supabase) return false;

  const deletedIds = getLocalDeletedIds();
  lastCloudErrorMsg = null;
  lastSaveDeferred = false;
  lastSaveWasNoop = false;

  let hasError = false;
  for (const ws of workspaces) {
    if (!ws || !ws.id || ws.id.startsWith('__ros_') || PERMANENTLY_PURGED_WS_IDS.includes(ws.id) || deletedIds.includes(ws.id)) continue;
    if (targetWorkspaceId && ws.id !== targetWorkspaceId) continue;

    try {
      const ok = await enqueueWorkspaceSave(ws.id, () => saveSingleWorkspaceToCloud(supabase, ws, !!targetWorkspaceId));
      if (!ok) hasError = true;
    } catch (err) {
      console.warn(`Save exception for ${ws.id}:`, err);
      lastCloudErrorMsg = err.message || String(err);
      hasError = true;
    }
  }
  return !hasError;
}

// 3b. Delete Workspace from Supabase Cloud Database
export async function deleteWorkspaceFromCloud(wsId) {
  if (!wsId || wsId.startsWith('__ros_')) return false;
  const supabase = getSupabaseClient();
  if (!supabase) return false;

  try {
    const { error } = await supabase
      .from('workspaces')
      .delete()
      .eq('id', wsId);

    // Also delete this workspace's partition chunks, matched exactly (LIKE's '_' wildcard would also
    // hit other workspaces whose id starts with this one)
    const { data: rows } = await supabase.from('workspaces').select('id');
    for (const r of (rows || [])) {
      const rest = r?.id?.startsWith(`${CHUNK_PREFIX}${wsId}__`) ? r.id.slice(`${CHUNK_PREFIX}${wsId}__`.length) : null;
      if (rest !== null && /^\d{4}$/.test(rest)) {
        await supabase.from('workspaces').delete().eq('id', r.id);
      }
    }

    if (error) {
      console.warn(`Error deleting workspace ${wsId} from Supabase:`, error);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('Supabase delete workspace failed:', err);
    return false;
  }
}

/**
 * Purges all deprecated workspaces and their partition chunks from Supabase
 * to reclaim storage space, reduce table bloat, and prevent egress limits.
 * Guarantees 'ws_crewlixukltd' is NEVER touched.
 */
export async function purgeUnwantedWorkspacesFromCloud() {
  const supabase = getSupabaseClient();
  if (!supabase) return false;

  // Rows are matched by exact id only. This used to delete with LIKE '__ros_chunk__<id>__%', but
  // '_' is a LIKE wildcard, so the 'ws_crewlix' / 'ws_crewlixuk' patterns also matched every
  // '__ros_chunk__ws_crewlixukltd__NNNN' partition: each portal load wiped Crewlix's leads.
  const { data: rows, error: listErr } = await supabase.from('workspaces').select('id');
  if (listErr || !Array.isArray(rows)) return 0;
  const doomed = rows.map(r => r.id).filter(rowId => rowId && !isPrimaryWorkspaceRow(rowId) &&
    PERMANENTLY_PURGED_WS_IDS.some(id => rowId === id || rowId.startsWith(`${CHUNK_PREFIX}${id}__`) && /^\d{4}$/.test(rowId.slice(`${CHUNK_PREFIX}${id}__`.length))));

  let cleanedCount = 0;
  for (const rowId of doomed) {
    try {
      const { error } = await supabase.from('workspaces').delete().eq('id', rowId);
      if (!error) cleanedCount++;
    } catch (e) {
      console.warn(`[PurgeCloud] Could not delete ${rowId}:`, e.message);
    }
  }

  return cleanedCount;
}

// 4. Fetch System Metadata (Warriors, Daily Reports, Tasks, Timeline) from Supabase
export async function fetchSystemMetaFromSupabase(forceRefresh = false) {
  const supabase = getSupabaseClient();
  if (!supabase) return cachedSystemMeta;

  try {
    if (!forceRefresh && cachedSystemMeta && cachedSystemMetaUpdatedAt) {
      const { data: head } = await supabase
        .from('workspaces')
        .select('updated_at')
        .eq('id', SYSTEM_META_ID)
        .maybeSingle();
      if (head && head.updated_at === cachedSystemMetaUpdatedAt) {
        return cachedSystemMeta;
      }
    }

    const { data, error } = await supabase
      .from('workspaces')
      .select('id, client_credentials, sequence_config, activity_log, updated_at')
      .eq('id', SYSTEM_META_ID)
      .maybeSingle();

    if (error || !data) return cachedSystemMeta;

    const warriors = Array.isArray(data.client_credentials?.warriors) ? data.client_credentials.warriors : [];
    const seq = data.sequence_config || {};
    const dailyReports = Array.isArray(seq.dailyReports) ? seq.dailyReports : [];
    const tasks = Array.isArray(seq.tasks) ? seq.tasks : [];
    const rawPayments = Array.isArray(seq.payments) ? seq.payments : [];
    const payments = rawPayments.filter(p => p && !PERMANENTLY_PURGED_WS_IDS.includes(p.workspaceId) && !DEMO_INVOICE_IDS.includes(p.id));
    const emailCopies = Array.isArray(seq.emailCopies) ? seq.emailCopies : [];
    const importantNotes = Array.isArray(seq.importantNotes) ? seq.importantNotes : [];
    const todos = Array.isArray(seq.todos) ? seq.todos : [];
    const formSubmissions = Array.isArray(seq.formSubmissions) ? seq.formSubmissions : [];
    const mailMergeSheets = Array.isArray(seq.mailMergeSheets) ? seq.mailMergeSheets : [];
    const mailMergeScriptUrl = typeof seq.mailMergeScriptUrl === 'string' ? seq.mailMergeScriptUrl : '';
    const warriorTimeline = Array.isArray(data.activity_log) ? data.activity_log : [];

    cachedSystemMeta = {
      warriors,
      dailyReports,
      tasks,
      payments,
      emailCopies,
      importantNotes,
      todos,
      formSubmissions,
      mailMergeSheets,
      mailMergeScriptUrl,
      warriorTimeline,
      updatedAt: data.updated_at
    };
    cachedSystemMetaUpdatedAt = data.updated_at;

    return cachedSystemMeta;
  } catch (err) {
    console.warn('Failed to fetch system meta from Supabase:', err);
    return cachedSystemMeta;
  }
}

// 5. Save System Metadata (Warriors, Daily Reports, Tasks, Timeline) to Supabase
export async function saveSystemMetaToSupabase(meta) {
  const supabase = getSupabaseClient();
  if (!supabase || !meta) return false;

  try {
    // Fetch raw existing row to preserve client_credentials (chat, etc.) and sequence_config
    const { data: rawData } = await supabase
      .from('workspaces')
      .select('id, client_credentials, sequence_config, activity_log')
      .eq('id', SYSTEM_META_ID)
      .maybeSingle();

    const existingCreds = (rawData && typeof rawData.client_credentials === 'object' && rawData.client_credentials !== null)
      ? rawData.client_credentials
      : {};
    const existingSeq = (rawData && typeof rawData.sequence_config === 'object' && rawData.sequence_config !== null)
      ? rawData.sequence_config
      : {};

    const existingWarriors = Array.isArray(existingCreds.warriors) ? existingCreds.warriors : [];
    const mergedWarriors = meta.warriors !== undefined ? meta.warriors : existingWarriors;

    const mergedReports = meta.dailyReports !== undefined ? meta.dailyReports : (Array.isArray(existingSeq.dailyReports) ? existingSeq.dailyReports : []);
    const mergedTasks = meta.tasks !== undefined ? meta.tasks : (Array.isArray(existingSeq.tasks) ? existingSeq.tasks : []);
    const rawPayments = meta.payments !== undefined ? meta.payments : (Array.isArray(existingSeq.payments) ? existingSeq.payments : []);
    const mergedPayments = rawPayments.filter(p => p && !PERMANENTLY_PURGED_WS_IDS.includes(p.workspaceId) && !DEMO_INVOICE_IDS.includes(p.id));
    const mergedCopies = meta.emailCopies !== undefined ? meta.emailCopies : (Array.isArray(existingSeq.emailCopies) ? existingSeq.emailCopies : []);
    const mergedNotes = meta.importantNotes !== undefined ? meta.importantNotes : (Array.isArray(existingSeq.importantNotes) ? existingSeq.importantNotes : []);
    const mergedTodos = meta.todos !== undefined ? meta.todos : (Array.isArray(existingSeq.todos) ? existingSeq.todos : []);
    const mergedForms = meta.formSubmissions !== undefined ? meta.formSubmissions : (Array.isArray(existingSeq.formSubmissions) ? existingSeq.formSubmissions : []);
    const mergedMailMergeSheets = meta.mailMergeSheets !== undefined ? meta.mailMergeSheets : (Array.isArray(existingSeq.mailMergeSheets) ? existingSeq.mailMergeSheets : []);
    const mergedMailMergeScriptUrl = meta.mailMergeScriptUrl !== undefined ? meta.mailMergeScriptUrl : (typeof existingSeq.mailMergeScriptUrl === 'string' ? existingSeq.mailMergeScriptUrl : '');
    const mergedTimeline = meta.warriorTimeline !== undefined ? meta.warriorTimeline : (Array.isArray(rawData?.activity_log) ? rawData.activity_log : []);

    const nowIso = new Date().toISOString();
    const payload = {
      id: SYSTEM_META_ID,
      name: 'ROS System Cloud Database',
      client_name: 'ROS Internal Mission Control',
      client_email: 'admin@rosoutreach.com',
      campaign_name: 'Global System State',
      active_sending_account: 'system',
      sending_accounts: ['system'],
      client_credentials: {
        ...existingCreds,
        warriors: mergedWarriors
      },
      sequence_config: {
        ...existingSeq,
        dailyReports: mergedReports,
        tasks: mergedTasks,
        payments: mergedPayments,
        emailCopies: mergedCopies,
        importantNotes: mergedNotes,
        todos: mergedTodos,
        formSubmissions: mergedForms,
        mailMergeSheets: mergedMailMergeSheets,
        mailMergeScriptUrl: mergedMailMergeScriptUrl
      },
      activity_log: mergedTimeline.slice(0, 300),
      leads: [],
      updated_at: nowIso
    };

    const { error } = await supabase
      .from('workspaces')
      .upsert(payload, { onConflict: 'id' });

    if (error) {
      console.warn('Failed to save system meta to Supabase:', error);
      return false;
    }

    cachedSystemMeta = {
      warriors: mergedWarriors,
      dailyReports: mergedReports,
      tasks: mergedTasks,
      payments: mergedPayments,
      emailCopies: mergedCopies,
      importantNotes: mergedNotes,
      todos: mergedTodos,
      formSubmissions: mergedForms,
      mailMergeSheets: mergedMailMergeSheets,
      mailMergeScriptUrl: mergedMailMergeScriptUrl,
      warriorTimeline: mergedTimeline,
      updatedAt: nowIso
    };
    cachedSystemMetaUpdatedAt = nowIso;

    return true;
  } catch (err) {
    console.warn('Supabase system meta save failed:', err);
    return false;
  }
}

// 6. Direct Warrior Fetch & Save
export async function fetchWarriorsFromSupabase() {
  const meta = await fetchSystemMetaFromSupabase();
  return meta?.warriors || [];
}

export async function saveWarriorsToSupabase(warriors) {
  return saveSystemMetaToSupabase({ warriors });
}

// ============================================================================
// PARTITIONED CLOUD STORAGE (ISOLATED MICRO-ENTITIES)
// Prevents race conditions and overwrites between Chat, Forms, and System Meta
// ============================================================================
export const FORM_SUBMISSIONS_ID = '__ros_form_submissions_v1__';
export const CHAT_DATA_ID = '__ros_chat_messages_v1__';
export const SHEETS_CONFIG_ID = '__ros_sheets_config_v1__';

// 6b. Dedicated Google Sheets Config Partition (shared by Admin, Warrior & Client portals)
export async function fetchSheetsConfigFromCloud() {
  const supabase = getSupabaseClient();
  if (!supabase) return null;

  try {
    const { data, error } = await supabase
      .from('workspaces')
      .select('sequence_config, updated_at')
      .eq('id', SHEETS_CONFIG_ID)
      .maybeSingle();

    if (error || !data?.sequence_config) return null;
    const { url, token, updatedAt } = data.sequence_config;
    if (!url) return null;
    return { url, token, updatedAt: updatedAt || data.updated_at };
  } catch (err) {
    console.warn('fetchSheetsConfigFromCloud notice:', err);
    return null;
  }
}

export async function saveSheetsConfigToCloud({ url, token }) {
  const supabase = getSupabaseClient();
  if (!supabase) return false;

  try {
    const now = new Date().toISOString();
    const payload = {
      id: SHEETS_CONFIG_ID,
      name: 'ROS Google Sheets Config Partition',
      client_name: 'System Partition',
      client_email: 'sheets@rosoutreach.com',
      campaign_name: 'Google Sheets Config',
      active_sending_account: 'system',
      sending_accounts: ['system'],
      client_credentials: {},
      sequence_config: { url: (url || '').trim(), token: (token || '').trim(), updatedAt: now },
      activity_log: [],
      leads: [],
      updated_at: now
    };

    const { error } = await supabase
      .from('workspaces')
      .upsert(payload, { onConflict: 'id' });

    if (error) {
      console.warn('saveSheetsConfigToCloud error:', error);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('saveSheetsConfigToCloud exception:', err);
    return false;
  }
}

// 7. Dedicated Form Submissions Partition (with timestamp cache to prevent 311KB egress loop)
export async function fetchFormSubmissionsFromCloud(forceRefresh = false) {
  const supabase = getSupabaseClient();
  if (!supabase) return cachedFormSubmissions;

  try {
    if (!forceRefresh && cachedFormSubmissions.length > 0 && cachedFormSubmissionsUpdatedAt) {
      const { data: head } = await supabase
        .from('workspaces')
        .select('updated_at')
        .eq('id', FORM_SUBMISSIONS_ID)
        .maybeSingle();
      if (head && head.updated_at === cachedFormSubmissionsUpdatedAt) {
        return cachedFormSubmissions;
      }
    }

    // 1. Try dedicated partition row first
    const { data, error } = await supabase
      .from('workspaces')
      .select('sequence_config, updated_at')
      .eq('id', FORM_SUBMISSIONS_ID)
      .maybeSingle();

    if (!error && data?.sequence_config && Array.isArray(data.sequence_config.formSubmissions)) {
      cachedFormSubmissions = data.sequence_config.formSubmissions;
      cachedFormSubmissionsUpdatedAt = data.updated_at;
      return cachedFormSubmissions;
    }

    // 2. Fallback / migration check from legacy row
    const { data: legacyData } = await supabase
      .from('workspaces')
      .select('sequence_config, updated_at')
      .eq('id', SYSTEM_META_ID)
      .maybeSingle();

    const legacyForms = legacyData?.sequence_config?.formSubmissions;
    if (Array.isArray(legacyForms) && legacyForms.length > 0) {
      // Seed dedicated row
      saveFormSubmissionsToCloud(legacyForms).catch(() => {});
      cachedFormSubmissions = legacyForms;
      cachedFormSubmissionsUpdatedAt = legacyData.updated_at;
      return legacyForms;
    }
  } catch (err) {
    console.warn('fetchFormSubmissionsFromCloud notice:', err);
  }
  return cachedFormSubmissions;
}

export async function saveFormSubmissionsToCloud(formSubmissions) {
  const supabase = getSupabaseClient();
  if (!supabase || !Array.isArray(formSubmissions)) return false;

  try {
    const nowIso = new Date().toISOString();
    const payload = {
      id: FORM_SUBMISSIONS_ID,
      name: 'ROS Form Submissions Partition',
      client_name: 'System Partition',
      client_email: 'forms@rosoutreach.com',
      campaign_name: 'Form Submissions',
      active_sending_account: 'system',
      sending_accounts: ['system'],
      client_credentials: {},
      sequence_config: { formSubmissions },
      activity_log: [],
      leads: [],
      updated_at: nowIso
    };

    const { error } = await supabase
      .from('workspaces')
      .upsert(payload, { onConflict: 'id' });

    if (error) {
      console.warn('saveFormSubmissionsToCloud error:', error);
      return false;
    }

    cachedFormSubmissions = formSubmissions;
    cachedFormSubmissionsUpdatedAt = nowIso;
    return true;
  } catch (err) {
    console.warn('saveFormSubmissionsToCloud exception:', err);
    return false;
  }
}

// 7b. Ultra-Low-Bandwidth Global Metadata Fetcher (Checks headers in 1 tiny 160-byte query!)
export async function fetchGlobalMetaFromSupabase(forceRefresh = false) {
  const supabase = getSupabaseClient();
  if (!supabase) return cachedSystemMeta ? { ...cachedSystemMeta, formSubmissions: cachedFormSubmissions } : null;

  try {
    let needSystemFetch = forceRefresh || !cachedSystemMeta || !cachedSystemMetaUpdatedAt;
    let needFormFetch = forceRefresh || !cachedFormSubmissionsUpdatedAt;

    // Fast check: query only updated_at of both partitions (transfers ~160 bytes total!)
    if (!needSystemFetch || !needFormFetch) {
      const { data: headers, error: headErr } = await supabase
        .from('workspaces')
        .select('id, updated_at')
        .in('id', [SYSTEM_META_ID, FORM_SUBMISSIONS_ID]);

      if (!headErr && Array.isArray(headers)) {
        const headMap = new Map(headers.map(h => [h.id, h.updated_at]));
        if (!needSystemFetch && headMap.get(SYSTEM_META_ID) !== cachedSystemMetaUpdatedAt) {
          needSystemFetch = true;
        }
        if (!needFormFetch && headMap.get(FORM_SUBMISSIONS_ID) !== cachedFormSubmissionsUpdatedAt) {
          needFormFetch = true;
        }
      } else {
        needSystemFetch = true;
        needFormFetch = true;
      }
    }

    const fetches = [];
    if (needSystemFetch) fetches.push(fetchSystemMetaFromSupabase(true));
    if (needFormFetch) fetches.push(fetchFormSubmissionsFromCloud(true));
    if (fetches.length > 0) await Promise.all(fetches);

    if (cachedSystemMeta) {
      return {
        ...cachedSystemMeta,
        formSubmissions: cachedFormSubmissions
      };
    }
  } catch (err) {
    console.warn('fetchGlobalMetaFromSupabase error:', err);
  }
  return cachedSystemMeta ? { ...cachedSystemMeta, formSubmissions: cachedFormSubmissions } : null;
}

// 8. Dedicated Chat Data Partition
export async function fetchChatDataFromCloud() {
  const supabase = getSupabaseClient();
  if (!supabase) return { messages: [], conversations: [] };

  try {
    // 1. Try dedicated partition row first
    const { data, error } = await supabase
      .from('workspaces')
      .select('client_credentials')
      .eq('id', CHAT_DATA_ID)
      .maybeSingle();

    if (!error && data?.client_credentials) {
      const messages = Array.isArray(data.client_credentials.chat_messages) ? data.client_credentials.chat_messages : [];
      const conversations = Array.isArray(data.client_credentials.chat_conversations) ? data.client_credentials.chat_conversations : [];
      if (messages.length > 0 || conversations.length > 0) {
        return { messages, conversations };
      }
    }

    // 2. Fallback / migration check from legacy row
    const { data: legacyData } = await supabase
      .from('workspaces')
      .select('client_credentials')
      .eq('id', SYSTEM_META_ID)
      .maybeSingle();

    const legacyCreds = legacyData?.client_credentials;
    const legacyMsgs = Array.isArray(legacyCreds?.chat_messages) ? legacyCreds.chat_messages : [];
    const legacyConvs = Array.isArray(legacyCreds?.chat_conversations) ? legacyCreds.chat_conversations : [];

    if (legacyMsgs.length > 0 || legacyConvs.length > 0) {
      saveChatDataToCloud({ messages: legacyMsgs, conversations: legacyConvs }).catch(() => {});
      return { messages: legacyMsgs, conversations: legacyConvs };
    }
  } catch (err) {
    console.warn('fetchChatDataFromCloud notice:', err);
  }
  return { messages: [], conversations: [] };
}

export async function saveChatDataToCloud({ messages, conversations }) {
  const supabase = getSupabaseClient();
  if (!supabase) return false;

  try {
    const { data: existing } = await supabase
      .from('workspaces')
      .select('client_credentials')
      .eq('id', CHAT_DATA_ID)
      .maybeSingle();

    const existingCreds = existing?.client_credentials || {};
    const nextCreds = { ...existingCreds };
    if (messages !== undefined) nextCreds.chat_messages = messages;
    if (conversations !== undefined) nextCreds.chat_conversations = conversations;

    const payload = {
      id: CHAT_DATA_ID,
      name: 'ROS Chat Partition',
      client_name: 'Chat Partition',
      client_email: 'chat@rosoutreach.com',
      campaign_name: 'Chat Data',
      active_sending_account: 'system',
      sending_accounts: ['system'],
      client_credentials: nextCreds,
      sequence_config: {},
      activity_log: [],
      leads: [],
      updated_at: new Date().toISOString()
    };

    const { error } = await supabase
      .from('workspaces')
      .upsert(payload, { onConflict: 'id' });

    if (error) {
      console.warn('saveChatDataToCloud error:', error);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('saveChatDataToCloud exception:', err);
    return false;
  }
}


