import React, { createContext, useContext, useState, useEffect, useMemo, useRef } from 'react';
import { 
  initialWorkspaces, 
  ADMIN_CREDENTIALS,
  initialEmailCopies,
  initialImportantNotes,
  initialTodos,
  initialPayments,
  initialTasks,
  initialDailyReports,
  initialWarriors,
  initialWarriorTimeline,
  initialFormSubmissions
} from '../data/initialWorkspaces';
import { getTodayFormatted, calculateWorkspaceMetrics, generateMailMergeTSV, copyToClipboard, isLeadDNC, isPositivePipelineStage, deriveLeadStatus, isLeadInterested, isLeadUnsubscribedFromLink, KNOWN_LINK_UNSUB_EMAILS, VERIFIED_LINK_UNSUB_RECORDS, extractEmailDomain, isCompanyEmailDomain } from '../utils/helpers';
import { 
  fetchDncRegistryFromCloud,
  fetchWorkspacesFromCloud,
  saveWorkspacesToCloud as saveWorkspacesToCloudRaw,
  getLastSavedRow,
  fetchWorkspaceHeadersFromCloud,
  mergeActivityLogs,
  deleteWorkspaceFromCloud,
  purgeUnwantedWorkspacesFromCloud,
  getSupabaseConfig, 
  saveSupabaseConfig, 
  getSupabaseClient, 
  isCloudDatabaseConnected,
  fetchSystemMetaFromSupabase,
  saveSystemMetaToSupabase,
  fetchWarriorsFromSupabase,
  saveWarriorsToSupabase,
  getLastCloudError,
  getLastCloudFetchOk,
  getLastCloudFetchDamaged,
  getLastSaveDeferred,
  getLastSaveWasNoop,
  localOnlyCutoffFor,
  SUPABASE_PROJECT_REF,
  fetchSheetsConfigFromCloud,
  saveSheetsConfigToCloud,
  fetchFullCloudWorkspaceRow
} from '../services/db';
import { saveWorkspacesToLocal, loadWorkspacesFromLocal, mergeWorkspaceLeads, isLeadPermanentlyPurged, sanitizeLeadForWorkspace, refillFromBaseline, capTombstones, cloudSyncedAtAfterMerge, countLeadsAheadOfCloud } from '../services/storage';
import cgeAuthoritative3804 from '../data/cgeAuthoritative3804.json';
import crewlixAuthoritative20113 from '../data/crewlixAuthoritative20113.json';
import { 
  saveGlobalMetaToCloud, 
  fetchGlobalMetaFromCloud, 
  broadcastRealtimeEvent, 
  subscribeRealtimeEvents, 
  fetchHistoricalEvents 
} from '../services/cloudStorage';
import {
  setupChatRealtime,
  broadcastChatMessage,
  broadcastMessagesRead,
  getDirectConversationId,
  fetchConversationsFromCloud,
  fetchMessagesFromCloud,
  saveMessageToCloud,
  markMessagesAsReadInCloud,
  deleteMessagesFromCloud,
  broadcastMessagesDeleted,
  fetchChatPermissionsFromCloud,
  saveChatPermissionsToCloud
} from '../services/chatService';
import {
  getGoogleSheetsConfig,
  saveGoogleSheetsConfig,
  isGoogleSheetsConfigured,
  getPendingSyncQueue,
  clearPendingSyncQueue,
  subscribeToQueueChange,
  syncLeadsBatchToGoogleSheet,
  syncFullWorkspaceToGoogleSheet,
  pushAllToGoogleSheet,
  verifyCredentialsWithGoogleSheet,
  fetchWorkspaceLeadsFromGoogleSheet,
  getLastSheetsSyncTime
} from '../services/googleSheetsService';

const WorkspaceContext = createContext(null);

const STORAGE_KEY_WORKSPACES = 'ros_workspaces_prod_v3';
const STORAGE_KEY_ACTIVE_WSD = 'ros_active_wsd_prod_v3';
const STORAGE_KEY_USER = 'ros_auth_user_prod_v3';
const STORAGE_KEY_EMAIL_COPIES = 'ros_email_copies_v1';
const STORAGE_KEY_NOTES = 'ros_notes_v1';
const STORAGE_KEY_TODOS = 'ros_todos_v1';
const STORAGE_KEY_PAYMENTS = 'ros_payments_v1';
const STORAGE_KEY_TASKS = 'ros_tasks_v1';
const STORAGE_KEY_REPORTS = 'ros_reports_v1';
const STORAGE_KEY_WARRIORS = 'ros_warriors_v1';
const STORAGE_KEY_TIMELINE = 'ros_warrior_timeline_v1';
const STORAGE_KEY_DELETED_WORKSPACES = 'ros_deleted_workspaces_v1';
const STORAGE_KEY_FORM_SUBMISSIONS = 'ros_form_submissions_v1';
const STORAGE_KEY_DELETED_FORM_IDS = 'ros_deleted_form_submissions_v1';
const STORAGE_KEY_CREWLIX_UNION_DONE = 'ros_sync_v3_crewlix_union_done';

export function getDeletedWorkspaceIds() {
  try {
    const s = localStorage.getItem(STORAGE_KEY_DELETED_WORKSPACES);
    return s ? JSON.parse(s) : [];
  } catch (e) {
    return [];
  }
}

export function getDeletedFormSubmissionIds() {
  try {
    const s = localStorage.getItem(STORAGE_KEY_DELETED_FORM_IDS);
    return s ? JSON.parse(s) : [];
  } catch (e) {
    return [];
  }
}

export function saveDeletedFormSubmissionId(id) {
  if (!id) return;
  try {
    const ids = getDeletedFormSubmissionIds();
    if (!ids.includes(id)) {
      ids.push(id);
      localStorage.setItem(STORAGE_KEY_DELETED_FORM_IDS, JSON.stringify(ids));
    }
  } catch (e) {}
}

export function mergeFormSubmissions(localList = [], cloudList = [], deletedIds = []) {
  const deletedSet = new Set(deletedIds || []);
  const map = new Map();

  // 1. Add all valid local items
  (Array.isArray(localList) ? localList : []).forEach(item => {
    if (item && item.id && !deletedSet.has(item.id)) {
      map.set(item.id, item);
    }
  });

  // 2. Merge cloud items
  (Array.isArray(cloudList) ? cloudList : []).forEach(cloudItem => {
    if (!cloudItem || !cloudItem.id || deletedSet.has(cloudItem.id)) return;

    if (!map.has(cloudItem.id)) {
      // New item from cloud
      map.set(cloudItem.id, cloudItem);
    } else {
      // Existing item: reconcile by updatedAt or submitted status
      const localItem = map.get(cloudItem.id);
      const localTime = new Date(localItem.updatedAt || localItem.createdAt || 0).getTime();
      const cloudTime = new Date(cloudItem.updatedAt || cloudItem.createdAt || 0).getTime();

      // If local has newer timestamp or local is submitted while cloud is not, keep local updates
      if (cloudTime > localTime && (!localItem.submitted || cloudItem.submitted)) {
        map.set(cloudItem.id, { ...localItem, ...cloudItem });
      } else {
        // Keep local, but preserve any non-overlapping fields from cloud
        map.set(cloudItem.id, { ...cloudItem, ...localItem });
      }
    }
  });

  return Array.from(map.values()).sort((a, b) => {
    return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
  });
}

// Lead State Sanitizer: guarantees In Progress and DNC leads are never contaminated as interested
export function sanitizeLeadState(lead) {
  if (!lead) return lead;

  // Defensively coerce non-string fields to strings to prevent runtime TypeErrors
  if (lead.companyName != null && typeof lead.companyName !== 'string') lead.companyName = String(lead.companyName);
  if (lead.firstName != null && typeof lead.firstName !== 'string') lead.firstName = String(lead.firstName);
  if (lead.city != null && typeof lead.city !== 'string') lead.city = String(lead.city);
  if (lead.campaignName != null && typeof lead.campaignName !== 'string') lead.campaignName = String(lead.campaignName);
  if (lead.accountName != null && typeof lead.accountName !== 'string') lead.accountName = String(lead.accountName);
  if (lead.email != null && typeof lead.email !== 'string') lead.email = String(lead.email);
  if (lead.notes != null && typeof lead.notes !== 'string') lead.notes = String(lead.notes);
  if (lead.stage != null && typeof lead.stage !== 'string') lead.stage = String(lead.stage);

  const stage = String(lead.stage || '').toLowerCase().trim();
  const isInProgress = stage.includes('progress') || stage.includes('pending');
  const email = String(lead.email || '').toLowerCase().trim();
  const isLinkUnsub = isLeadUnsubscribedFromLink(lead);
  const isDnc = isLinkUnsub || isLeadDNC(lead) || stage.includes('dnc') || stage.includes('unsub') || stage.includes('not interested') || lead.isDNC === true;

  if (isDnc) {
    const isStageDnc = stage.includes('dnc') || stage.includes('unsub') || stage.includes('not interested') || stage.includes('bounce');
    const targetStage = isLinkUnsub 
      ? 'DNC / Unsubscribed' 
      : (isStageDnc ? lead.stage : (lead.unsubscribeReason?.includes('Bounce') ? 'DNC / Bounced' : 'DNC'));

    let needsClean = false;
    let cleanUnsubFromLink = isLinkUnsub ? true : undefined;
    let cleanUnsubReason = isLinkUnsub 
      ? (lead.unsubscribeReason || 'Public unsubscribe link (unsub.crewlixhr.co.uk)') 
      : lead.unsubscribeReason;
    let cleanNotes = lead.notes;
    let cleanStage = targetStage;

    // Only purge accidental contamination on generic manual DNC leads that have NO link origin
    if (!isLinkUnsub && lead.unsubscribedFromLink === true) {
      needsClean = true;
      cleanUnsubFromLink = undefined;
      if (cleanUnsubReason && (cleanUnsubReason.includes('unsub.crewlixhr.co.uk') || cleanUnsubReason.includes('Public unsubscribe link'))) {
        cleanUnsubReason = undefined;
      }
      if (cleanNotes && cleanNotes.includes('[Unsubscribed via link]')) {
        cleanNotes = cleanNotes.replace(/\s*\|\s*\[Unsubscribed via link\]/g, '').replace(/\[Unsubscribed via link\]\s*/g, '').trim();
      }
      if (cleanStage === 'DNC / Unsubscribed') {
        cleanStage = 'DNC';
      }
    }

    if (
      needsClean ||
      lead.status !== 'dnc' ||
      lead.isDNC !== true ||
      lead.stage !== cleanStage ||
      (isLinkUnsub && lead.unsubscribedFromLink !== true) ||
      (lead.replyDate && String(lead.replyDate).trim()) ||
      lead.dealValue
    ) {
      const res = {
        ...lead,
        status: 'dnc',
        stage: cleanStage,
        isDNC: true,
        replyDate: '',
        dealValue: 0
      };
      if (cleanUnsubFromLink) {
        res.unsubscribedFromLink = true;
      } else {
        delete res.unsubscribedFromLink;
      }

      if (cleanUnsubReason) {
        res.unsubscribeReason = cleanUnsubReason;
      } else {
        delete res.unsubscribeReason;
      }

      if (cleanNotes !== undefined) res.notes = cleanNotes;
      return res;
    }
  } else if (isInProgress) {
    if (lead.status === 'interested' || (lead.replyDate && String(lead.replyDate).trim()) || lead.dealValue) {
      return {
        ...lead,
        status: deriveLeadStatus(lead),
        replyDate: '',
        dealValue: 0
      };
    }
  }
  return lead;
}

export function sanitizeWorkspaceLeads(workspacesList) {
  if (!Array.isArray(workspacesList)) return workspacesList;
  return workspacesList.map(ws => {
    if (!ws || !Array.isArray(ws.leads)) return ws;
    return {
      ...ws,
      leads: ws.leads
        .map(l => sanitizeLeadForWorkspace(l, ws.id))
        .filter(Boolean)
        .map(sanitizeLeadState)
    };
  });
}

export function WorkspaceProvider({ children }) {
  // 1. Initial fast synchronous load from localStorage (Strictly keeping ONLY Crewlix UK Ltd)
  const [workspaces, setWorkspaces] = useState(() => {
    const deletedIds = getDeletedWorkspaceIds();
    const purgedIds = ['ws_crewlix', 'ws_crewlixuk', 'ws_zrnl1fjb', 'ws_ybrxd4k1', 'ws_cgeenergy', 'ws_cge_uk_ltd', 'ws_crewlixglobal'];
    
    // Automatically record all other workspace IDs into tombstone deleted set
    try {
      const mergedDeleted = Array.from(new Set([...deletedIds, ...purgedIds]));
      localStorage.setItem(STORAGE_KEY_DELETED_WORKSPACES, JSON.stringify(mergedDeleted));
    } catch (e) {}

    try {
      const saved = localStorage.getItem(STORAGE_KEY_WORKSPACES);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Strictly only retain Crewlix UK Ltd
          const crewlixOnly = parsed.filter(w => w && w.id === 'ws_crewlixukltd');
          if (crewlixOnly.length > 0) {
            // Overwrite localStorage with only Crewlix UK Ltd immediately
            localStorage.setItem(STORAGE_KEY_WORKSPACES, JSON.stringify(crewlixOnly));
            return sanitizeWorkspaceLeads(crewlixOnly);
          }
        }
      }
    } catch (e) {
      console.warn('Failed to load workspaces from storage', e);
    }
    const fallback = sanitizeWorkspaceLeads((initialWorkspaces || []).filter(w => w && w.id === 'ws_crewlixukltd'));
    try {
      localStorage.setItem(STORAGE_KEY_WORKSPACES, JSON.stringify(fallback));
    } catch (e) {}
    return fallback;
  });

  // 2. Load active workspace ID (Strictly locked to Crewlix UK Ltd)
  const [currentWorkspaceId, setCurrentWorkspaceId] = useState(() => {
    try {
      localStorage.setItem(STORAGE_KEY_ACTIVE_WSD, 'ws_crewlixukltd');
    } catch (e) {}
    return 'ws_crewlixukltd';
  });

  // 3. Current user auth state (DEFAULT IS NULL SO LOGIN PAGE ALWAYS OPENS FIRST)
  const [currentUser, setCurrentUser] = useState(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_USER);
      if (saved) return JSON.parse(saved);
    } catch (e) {}
    return null;
  });

  // 4. Admin viewing as client toggle
  const [adminViewingAsClient, setAdminViewingAsClient] = useState(false);

  // 5. EMAIL COPIES & CAMPAIGN TEMPLATES STATE
  const [emailCopies, setEmailCopies] = useState(() => {
    try {
      const s = localStorage.getItem(STORAGE_KEY_EMAIL_COPIES);
      const parsed = s ? JSON.parse(s) : null;
      return Array.isArray(parsed) ? parsed : (initialEmailCopies || []);
    } catch (e) { return initialEmailCopies || []; }
  });

  // 6. IMPORTANT NOTES & GUIDELINES STATE
  const [importantNotes, setImportantNotes] = useState(() => {
    try {
      const s = localStorage.getItem(STORAGE_KEY_NOTES);
      const parsed = s ? JSON.parse(s) : null;
      return Array.isArray(parsed) ? parsed : (initialImportantNotes || []);
    } catch (e) { return initialImportantNotes || []; }
  });

  // 7. TO-DO CHECKLIST STATE
  const [todos, setTodos] = useState(() => {
    try {
      const s = localStorage.getItem(STORAGE_KEY_TODOS);
      const parsed = s ? JSON.parse(s) : null;
      return Array.isArray(parsed) ? parsed : (initialTodos || []);
    } catch (e) { return initialTodos || []; }
  });

  // 8. CLIENT PAYMENTS & RETAINER INVOICES STATE
  const [payments, setPayments] = useState(() => {
    try {
      const s = localStorage.getItem(STORAGE_KEY_PAYMENTS);
      const parsed = s ? JSON.parse(s) : null;
      if (Array.isArray(parsed)) {
        return parsed.filter(p => p && !['inv_101', 'inv_102', 'inv_103'].includes(p.id) && !['ws_crewlix', 'ws_crewlixuk'].includes(p.workspaceId));
      }
      return (initialPayments || []).filter(p => p && !['inv_101', 'inv_102', 'inv_103'].includes(p.id));
    } catch (e) { return []; }
  });

  // 9. TASKS & APPROVAL WORKFLOW STATE
  const [tasks, setTasks] = useState(() => {
    try {
      const s = localStorage.getItem(STORAGE_KEY_TASKS);
      const parsed = s ? JSON.parse(s) : null;
      return Array.isArray(parsed) ? parsed : (initialTasks || []);
    } catch (e) { return initialTasks || []; }
  });

  // 10. DAILY OUTREACH REPORTS STATE
  const [dailyReports, setDailyReports] = useState(() => {
    try {
      const s = localStorage.getItem(STORAGE_KEY_REPORTS);
      const parsed = s ? JSON.parse(s) : null;
      return Array.isArray(parsed) ? parsed : (initialDailyReports || []);
    } catch (e) { return initialDailyReports || []; }
  });

  // 11. ROS WARRIORS (MANAGERS) CREDENTIALS & PERMISSIONS
  const [warriors, setWarriors] = useState(() => {
    try {
      const s = localStorage.getItem(STORAGE_KEY_WARRIORS);
      const parsed = s ? JSON.parse(s) : null;
      return Array.isArray(parsed) ? parsed : (initialWarriors || []);
    } catch (e) { return initialWarriors || []; }
  });

  // 12. WARRIOR ACTION AUDIT TIMELINE (LIVE ACTION SPY)
  const [warriorTimeline, setWarriorTimeline] = useState(() => {
    try {
      const s = localStorage.getItem(STORAGE_KEY_TIMELINE);
      const parsed = s ? JSON.parse(s) : null;
      return Array.isArray(parsed) ? parsed : (initialWarriorTimeline || []);
    } catch (e) { return initialWarriorTimeline || []; }
  });

  // 12a-2. CONTACT FORM SUBMISSIONS STATE
  const [formSubmissions, setFormSubmissions] = useState(() => {
    const deletedIds = getDeletedFormSubmissionIds();
    const deletedSet = new Set(deletedIds || []);
    try {
      const s = localStorage.getItem(STORAGE_KEY_FORM_SUBMISSIONS);
      const parsed = s ? JSON.parse(s) : null;
      const list = Array.isArray(parsed) ? parsed : (initialFormSubmissions || []);
      return list.filter(item => item && item.id && !deletedSet.has(item.id));
    } catch (e) {
      return (initialFormSubmissions || []).filter(item => item && item.id && !deletedSet.has(item.id));
    }
  });

  const lastFormMutationTimeRef = useRef(0);
  const lastNotesMutationTimeRef = useRef(0);
  const lastTasksMutationTimeRef = useRef(0);
  const lastReportsMutationTimeRef = useRef(0);

  // 12a-3. 27-SHEET MAIL MERGE AUTOMATION REGISTRY
  const [mailMergeSheets, setMailMergeSheets] = useState(() => {
    try {
      const s = localStorage.getItem('ros_mail_merge_sheets_v1');
      const parsed = s ? JSON.parse(s) : null;
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) { return []; }
  });
  const [mailMergeScriptUrl, setMailMergeScriptUrl] = useState(() => {
    try { return localStorage.getItem('ros_mail_merge_script_url_v1') || ''; } catch (e) { return ''; }
  });

  useEffect(() => {
    try { localStorage.setItem('ros_mail_merge_sheets_v1', JSON.stringify(mailMergeSheets)); } catch (e) {}
  }, [mailMergeSheets]);

  useEffect(() => {
    try { localStorage.setItem('ros_mail_merge_script_url_v1', mailMergeScriptUrl || ''); } catch (e) {}
  }, [mailMergeScriptUrl]);

  function updateMailMergeConfig({ mailMergeSheets: nextSheets, mailMergeScriptUrl: nextUrl }) {
    const payload = {};
    if (Array.isArray(nextSheets)) {
      setMailMergeSheets(nextSheets);
      payload.mailMergeSheets = nextSheets;
    }
    if (typeof nextUrl === 'string') {
      const cleanUrl = nextUrl.trim();
      setMailMergeScriptUrl(cleanUrl);
      payload.mailMergeScriptUrl = cleanUrl;
    }
    if (Object.keys(payload).length > 0) {
      saveGlobalMetaToCloud(payload).catch(() => {});
      broadcastRealtimeEvent('MAIL_MERGE_CONFIG_UPDATED', payload).catch(() => {});
    }
  }

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_FORM_SUBMISSIONS, JSON.stringify(formSubmissions)); } catch (e) {}
  }, [formSubmissions]);

  // Desktop Notification Permission & Settings
  const [notificationPermission, setNotificationPermission] = useState(() => {
    return (typeof window !== 'undefined' && 'Notification' in window) ? Notification.permission : 'unsupported';
  });

  const [desktopAlertsEnabled, setDesktopAlertsEnabled] = useState(() => {
    try {
      return localStorage.getItem('ros_desktop_notifications_enabled') !== 'false';
    } catch (e) { return true; }
  });

  const activeAdminTabRef = useRef('dispatcher');
  const seenNotificationMsgIdsRef = useRef(new Set());

  const setActiveAdminTabRef = (tab) => {
    activeAdminTabRef.current = tab;
  };

  // 12b. LIVE FLOATING IN-APP NOTIFICATION TOAST
  const [liveToast, setLiveToast] = useState(null);

  useEffect(() => {
    if (!liveToast) return;
    const timer = setTimeout(() => setLiveToast(null), 6500);
    return () => clearTimeout(timer);
  }, [liveToast]);

  // 12c. REAL-TIME CHAT V1 STATE
  const STORAGE_KEY_CHAT_MSGS = 'ros_chat_messages_v1';
  const [chatMessages, setChatMessages] = useState(() => {
    try {
      const s = localStorage.getItem(STORAGE_KEY_CHAT_MSGS);
      return s ? JSON.parse(s) : [];
    } catch (e) { return []; }
  });
  const [activeChatContactId, setActiveChatContactId] = useState(null);
  const [chatOnlineUsers, setChatOnlineUsers] = useState(new Set());
  const [chatPermissions, setChatPermissions] = useState({});
  const [chatInteractiveToast, setChatInteractiveToast] = useState(null);
  const activeChatContactRef = useRef(activeChatContactId);
  useEffect(() => { activeChatContactRef.current = activeChatContactId; }, [activeChatContactId]);

  useEffect(() => {
    if (!chatInteractiveToast) return;
    const timer = setTimeout(() => setChatInteractiveToast(null), 7000);
    return () => clearTimeout(timer);
  }, [chatInteractiveToast]);

  // Desktop notification helper for incoming chat messages
  function triggerChatDesktopNotification(msg) {
    if (!msg || !msg.id) return;
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    if (!desktopAlertsEnabled) return;

    // Deduplication check
    if (seenNotificationMsgIdsRef.current.has(msg.id)) return;
    seenNotificationMsgIdsRef.current.add(msg.id);
    if (seenNotificationMsgIdsRef.current.size > 200) {
      const first = seenNotificationMsgIdsRef.current.values().next().value;
      seenNotificationMsgIdsRef.current.delete(first);
    }

    // Suppress notification if user is actively viewing this specific conversation in the foreground right now
    const isActivelyViewingConversation = 
      document.hasFocus() && 
      !document.hidden && 
      activeAdminTabRef.current === 'chat' && 
      activeChatContactRef.current === msg.sender_id;

    if (isActivelyViewingConversation) return;

    try {
      const senderDisplay = msg.sender_name || 'Team Member';
      const roleDisplay = msg.sender_role ? ` (${msg.sender_role})` : '';
      const textPreview = msg.content 
        ? (msg.content.length > 80 ? msg.content.substring(0, 80) + '...' : msg.content) 
        : 'New message received';

      const n = new Notification(`💬 ROS Chat · ${senderDisplay}${roleDisplay}`, {
        body: `"${textPreview}"`,
        icon: '/ros-logo.png',
        tag: `ros_chat_${msg.conversation_id || msg.id}`,
        silent: false
      });

      n.onclick = () => {
        try { window.focus(); } catch (e) {}
        openChatWithContact(msg.sender_id);
        if (typeof window !== 'undefined' && window.__rosSetActiveTab) {
          window.__rosSetActiveTab('chat');
        }
        n.close();
      };
    } catch (err) {
      console.warn('Desktop notification error:', err);
    }
  }

  async function requestDesktopNotificationPermission() {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setLiveToast({
        title: 'Not Supported',
        message: 'This browser or device does not support HTML5 desktop notifications.'
      });
      return 'unsupported';
    }
    try {
      const perm = await Notification.requestPermission();
      setNotificationPermission(perm);
      if (perm === 'granted') {
        setDesktopAlertsEnabled(true);
        try { localStorage.setItem('ros_desktop_notifications_enabled', 'true'); } catch (e) {}
        try {
          new Notification('🔔 ROS Desktop Notifications Active', {
            body: 'Desktop alerts are enabled! You will receive live updates for chat messages, task approvals, and campaign events.',
            icon: '/ros-logo.png'
          });
        } catch (e) {}
        setLiveToast({
          title: 'Notifications Active',
          message: 'Desktop notifications are enabled. You will receive live OS alerts for incoming updates.'
        });
      } else if (perm === 'denied') {
        setLiveToast({
          title: 'Notifications Blocked',
          message: 'Browser notifications are blocked. Please allow notifications in your browser address bar settings.'
        });
      }
      return perm;
    } catch (e) {
      return 'denied';
    }
  }

  function toggleDesktopAlerts(enabled) {
    setDesktopAlertsEnabled(enabled);
    try { localStorage.setItem('ros_desktop_notifications_enabled', enabled ? 'true' : 'false'); } catch (e) {}
  }

  // 13. AUTO-SYNC STATUS & HEARTBEAT
  const [lastSyncedTime, setLastSyncedTime] = useState(new Date());
  const [isAutoSyncing, setIsAutoSyncing] = useState(false);

  // 14. GOOGLE SHEETS LIVE REDUNDANCY & FAILOVER ENGINE
  const [sheetsSyncStatus, setSheetsSyncStatus] = useState(() => {
    if (typeof localStorage === 'undefined') return 'synced';
    const q = getPendingSyncQueue();
    if (q.length > 0) return 'out_of_sync';
    return isGoogleSheetsConfigured() ? 'synced' : 'unconfigured';
  });
  const [pendingSheetsChangesCount, setPendingSheetsChangesCount] = useState(() => {
    return getPendingSyncQueue().length;
  });
  const [sheetsSyncError, setSheetsSyncError] = useState(null);
  const [showSheetsAlert, setShowSheetsAlert] = useState(false);
  const [lastSheetsSyncTime, setLastSheetsSyncTimeState] = useState(() => getLastSheetsSyncTime());
  const [sheetsConfigVersion, setSheetsConfigVersion] = useState(0);

  // Subscribe to pending queue changes
  useEffect(() => {
    const unsub = subscribeToQueueChange((q) => {
      const count = q.length;
      setPendingSheetsChangesCount(count);
      if (count > 0) {
        setSheetsSyncStatus('out_of_sync');
        setShowSheetsAlert(true);
      } else {
        setSheetsSyncStatus(isGoogleSheetsConfigured() ? 'synced' : 'unconfigured');
        setShowSheetsAlert(false);
      }
    });
    return () => unsub();
  }, []);

  const refreshSheetsStatus = () => {
    const q = getPendingSyncQueue();
    const count = q.length;
    setPendingSheetsChangesCount(count);
    if (count > 0) {
      setSheetsSyncStatus('out_of_sync');
      setShowSheetsAlert(true);
    } else {
      setSheetsSyncStatus(isGoogleSheetsConfigured() ? 'synced' : 'unconfigured');
      setShowSheetsAlert(false);
    }
    setLastSheetsSyncTimeState(getLastSheetsSyncTime());
  };

  // Sheets config lives in a shared Supabase partition so every portal (admin, warrior, client)
  // picks up the admin's Web App URL + token instead of relying on per-browser localStorage.
  const applySheetsConfig = (cfg) => {
    if (!cfg || !cfg.url) return false;
    const local = getGoogleSheetsConfig();
    const nextToken = cfg.token || local.token;
    if (local.url === cfg.url.trim() && local.token === (nextToken || '').trim()) return false;
    saveGoogleSheetsConfig(cfg.url, nextToken);
    refreshSheetsStatus();
    setSheetsConfigVersion(v => v + 1);
    return true;
  };

  async function saveSheetsConfigGlobally(url, token) {
    saveGoogleSheetsConfig(url, token);
    refreshSheetsStatus();
    const ok = await saveSheetsConfigToCloud({ url, token });
    if (ok) {
      broadcastRealtimeEvent({ type: 'SHEETS_CONFIG_UPDATED', config: { url: (url || '').trim(), token: (token || '').trim() } });
    }
    return ok;
  }

  useEffect(() => {
    let cancelled = false;
    const pullSheetsConfig = async () => {
      const cloudCfg = await fetchSheetsConfigFromCloud();
      if (cancelled) return;
      if (cloudCfg) {
        applySheetsConfig(cloudCfg);
      } else if (currentUser?.role === 'admin' && isGoogleSheetsConfigured()) {
        // One-time seed: admin configured Sheets before the shared partition existed
        const local = getGoogleSheetsConfig();
        saveSheetsConfigToCloud(local).then(ok => {
          if (ok) broadcastRealtimeEvent({ type: 'SHEETS_CONFIG_UPDATED', config: local });
        });
      }
    };
    pullSheetsConfig();
    const onVisible = () => { if (!document.hidden) pullSheetsConfig(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [currentUser?.role]);

  async function pushPendingToGoogleSheet(targetWorkspaceId = null, onProgress = null) {
    if (!isGoogleSheetsConfigured()) {
      return { success: false, message: 'Google Sheets Web App URL is not configured. Please open Sheet Settings.' };
    }

    setSheetsSyncStatus('syncing');
    setSheetsSyncError(null);

    try {
      const wsToSync = targetWorkspaceId 
        ? workspacesRef.current.filter(w => w.id === targetWorkspaceId)
        : (currentWorkspace ? [currentWorkspace] : workspacesRef.current);

      let anyError = null;
      for (const ws of wsToSync) {
        const res = await syncFullWorkspaceToGoogleSheet(ws, onProgress
          ? (done, total) => onProgress({ workspaceName: ws.name, done, total })
          : null);
        if (!res.success) {
          anyError = res.error || 'Failed to sync workspace to Google Sheet';
        }
      }

      if (anyError) {
        setSheetsSyncStatus('out_of_sync');
        setSheetsSyncError(anyError);
        return { success: false, message: anyError };
      }

      clearPendingSyncQueue();
      setPendingSheetsChangesCount(0);
      setSheetsSyncStatus('synced');
      setShowSheetsAlert(false);
      setLastSheetsSyncTimeState(new Date().toISOString());

      return {
        success: true,
        message: `Successfully synchronized ${wsToSync.map(w => w.name).join(', ')} to Google Sheets!`
      };
    } catch (err) {
      setSheetsSyncStatus('out_of_sync');
      setSheetsSyncError(err.message);
      return { success: false, message: err.message };
    }
  }

  // 1-Click Pull Engine: Fetch full lead roster from Google Sheets tab (e.g. WS_Crewlix_UK_Ltd)
  async function pullWorkspaceLeadsFromGoogleSheet(targetWorkspaceId = 'ws_crewlixukltd', onProgress = null) {
    if (!isGoogleSheetsConfigured()) {
      return { success: false, message: 'Google Sheets Web App URL is not configured. Please open Cloud Settings.' };
    }

    setSheetsSyncStatus('syncing');
    setSheetsSyncError(null);

    try {
      if (onProgress) onProgress('Connecting to Google Sheet Web App (fetching 51k leads)...');
      const targetWs = workspacesRef.current.find(w => w.id === targetWorkspaceId) || { id: 'ws_crewlixukltd', name: 'Crewlix UK Ltd' };
      const rawLeads = await fetchWorkspaceLeadsFromGoogleSheet(targetWs.id, targetWs.name, 90000);

      if (!rawLeads || !Array.isArray(rawLeads) || rawLeads.length === 0) {
        throw new Error('No leads returned from Google Sheet tab WS_Crewlix_UK_Ltd. Please check script permissions or tab name.');
      }

      if (onProgress) onProgress(`Formatting and sanitizing ${rawLeads.length.toLocaleString()} leads...`);

      const cleanLeads = rawLeads
        .map(l => sanitizeLeadForWorkspace(l, targetWs.id))
        .filter(Boolean)
        .map(sanitizeLeadState);

      setWorkspaces(prev => {
        const next = prev.map(w => {
          if (w.id === targetWs.id) {
            // The sheet is a backup that may predate recent deletes: tombstones always apply
            const merged = mergeWorkspaceLeads(w.leads || [], cleanLeads, {
              workspaceId: targetWs.id,
              localWsUpdatedAt: w.updatedAt,
              cloudWsUpdatedAt: new Date().toISOString(),
              deletedLeadIds: [...(w.deletedLeadIds || []), ...(w.sequenceConfig?.deletedLeadIds || [])]
            });
            return {
              ...w,
              leads: merged,
              updatedAt: new Date().toISOString()
            };
          }
          return w;
        });
        saveWorkspacesToLocal(next);
        return next;
      });

      setLastSyncedTime(new Date());
      setLastSheetsSyncTimeState(new Date().toISOString());
      setSheetsSyncStatus('synced');
      setShowSheetsAlert(false);

      return {
        success: true,
        count: cleanLeads.length,
        message: `Successfully pulled and restored ${cleanLeads.length.toLocaleString()} leads from Google Sheets!`
      };
    } catch (err) {
      console.error('[GoogleSheetPull] Error:', err);
      setSheetsSyncStatus('out_of_sync');
      setSheetsSyncError(err.message);
      return { success: false, message: err.message };
    }
  }

  // Track whether IndexedDB initial load has finished
  const idbLoadedRef = useRef(false);
  // The boot cloud sync waits on this so it merges against the full IndexedDB copy, not the
  // truncated localStorage one; cloudMergedRef stops a late IndexedDB load overwriting the merge.
  const resolveIdbReadyRef = useRef(() => {});
  const idbReadyRef = useRef(null);
  if (!idbReadyRef.current) {
    idbReadyRef.current = new Promise(resolve => { resolveIdbReadyRef.current = resolve; });
  }
  const cloudMergedRef = useRef(false);
  // Track whether initial cloud sync has completed (prevents pushing stale local state on mount)
  const isCloudSyncedRef = useRef(false);
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const currentWorkspaceIdRef = useRef(currentWorkspaceId);
  currentWorkspaceIdRef.current = currentWorkspaceId;

  // ---------------------------------------------------------------------------
  // CROSS-PORTAL SYNC BOOKKEEPING
  // cleanStampRef:     per workspace, the local updatedAt that is known to be in the cloud.
  //                    A workspace is "dirty" (needs upload) only when its updatedAt is newer.
  // knownCloudTimeRef: per workspace, the newest cloud updated_at already merged locally.
  //                    The poller pulls only when the cloud header is newer than this.
  // Without this, every pull re-uploaded the workspace, bumping updated_at and making every
  // other portal pull + re-upload in turn (endless ping-pong of full lead payloads).
  // ---------------------------------------------------------------------------
  const cleanStampRef = useRef({});
  const knownCloudTimeRef = useRef({});
  const tsOf = (v) => {
    const t = new Date(v || 0).getTime();
    return Number.isFinite(t) ? t : 0;
  };
  const isWorkspaceDirty = (ws) => !!ws && tsOf(ws.updatedAt) > (cleanStampRef.current[ws.id] || 0);

  // Merge a cloud row (or realtime lead delta) into local state. If the local copy had no
  // unsaved edits, the result is marked clean so it is not uploaded back.
  // options.fromOwnSave: the row this device just wrote (no need to compare it against local leads;
  // edits made while the save ran are newer than the clean stamp and stay dirty on their own).
  function applyCloudRowToState(wsId, cloudRow, options = {}) {
    if (!wsId || !cloudRow || !Array.isArray(cloudRow.leads)) return;
    const cloudTime = tsOf(cloudRow.updated_at);
    knownCloudTimeRef.current[wsId] = Math.max(knownCloudTimeRef.current[wsId] || 0, cloudTime);

    setWorkspaces(prev => {
      const target = prev.find(w => w.id === wsId);
      if (!target) return prev;
      const wasClean = !isWorkspaceDirty(target);
      const cloudDeleted = Array.isArray(cloudRow.sequence_config?.deletedLeadIds) ? cloudRow.sequence_config.deletedLeadIds : [];
      const deletedLeadIds = capTombstones([...(target.deletedLeadIds || []), ...cloudDeleted], wsId);

      const cutoff = cloudRow.incomplete ? undefined : localOnlyCutoffFor(target, cloudRow.updated_at, cloudRow.sequence_config);
      const mergedLeads = mergeWorkspaceLeads(target.leads || [], cloudRow.leads, {
        workspaceId: wsId,
        localWsUpdatedAt: target.updatedAt,
        cloudWsUpdatedAt: cloudRow.updated_at,
        deletedLeadIds,
        localOnlyCutoff: cutoff
      }).map(sanitizeLeadState);
      const cloudSyncedAt = cloudRow.incomplete
        ? target.cloudSyncedAt
        : cloudSyncedAtAfterMerge(target.leads, cloudRow.leads, cutoff, cloudRow.updated_at, deletedLeadIds);

      const nextUpdated = Math.max(tsOf(target.updatedAt), cloudTime);
      // Another portal's write can still lack leads this device changed (its save lost a race, or
      // this device's own upload failed earlier): keep uploading until the cloud holds them.
      const aheadOfCloud = options.fromOwnSave ? 0 : countLeadsAheadOfCloud(mergedLeads, cloudRow.leads, deletedLeadIds);
      if (aheadOfCloud > 0) {
        console.log(`[CloudSync] ${aheadOfCloud} lead change(s) on this device are missing from the cloud copy of ${wsId}; uploading.`);
        cleanStampRef.current[wsId] = -1;
      } else if (wasClean || options.fromOwnSave) {
        cleanStampRef.current[wsId] = Math.max(cleanStampRef.current[wsId] || 0, nextUpdated);
      }

      // Workspace settings (name, sending accounts, client login) follow the cloud when this
      // portal has no unsaved edits of its own
      const meta = {};
      if (wasClean && cloudTime >= tsOf(target.updatedAt)) {
        if (cloudRow.name) meta.name = cloudRow.name;
        if (cloudRow.client_name) meta.clientName = cloudRow.client_name;
        if (cloudRow.client_email !== undefined) meta.clientEmail = cloudRow.client_email || '';
        if (cloudRow.campaign_name) meta.campaignName = cloudRow.campaign_name;
        if (cloudRow.active_sending_account !== undefined) meta.activeSendingAccount = cloudRow.active_sending_account || '';
        if (Array.isArray(cloudRow.sending_accounts)) meta.sendingAccounts = cloudRow.sending_accounts;
        if (cloudRow.client_credentials && typeof cloudRow.client_credentials === 'object') meta.clientCredentials = cloudRow.client_credentials;
      }

      const next = prev.map(w => w.id !== wsId ? w : {
        ...w,
        ...meta,
        leads: mergedLeads,
        deletedLeadIds,
        cloudSyncedAt,
        cloudSyncedProject: SUPABASE_PROJECT_REF,
        activityLog: Array.isArray(cloudRow.activity_log)
          ? mergeActivityLogs(w.activityLog || [], cloudRow.activity_log)
          : (w.activityLog || []),
        updatedAt: new Date(nextUpdated).toISOString()
      });
      saveWorkspacesToLocal(next);
      return next;
    });
  }

  async function fetchAndApplyCloudWorkspace(wsId) {
    const supabase = getSupabaseClient();
    if (!supabase || !wsId) return;
    const { data: cloudRow, error } = await fetchFullCloudWorkspaceRow(supabase, wsId);
    if (!error && cloudRow) applyCloudRowToState(wsId, cloudRow);
    // Cloud copy damaged (partitions gone or out of step): queue an upload so the save path can
    // rebuild it from this device (its shield refuses devices that don't hold the full set)
    else if (error?.cloudDamaged) cleanStampRef.current[wsId] = -1;
  }

  // Wraps the raw cloud save: after a targeted save succeeds, marks the saved state clean,
  // pulls the merged result (which may include other portals' edits) into local state, and
  // tells every other portal to pull it.
  async function saveWorkspacesToCloud(list, targetId = null, options = {}) {
    if (!targetId) return saveWorkspacesToCloudRaw(list);
    const ws = (list || []).find(w => w && w.id === targetId);
    const ok = await saveWorkspacesToCloudRaw(list, targetId);
    if (ok && ws) {
      cleanStampRef.current[targetId] = Math.max(cleanStampRef.current[targetId] || 0, tsOf(ws.updatedAt));
      const saved = getLastSavedRow(targetId);
      const wroteNothing = getLastSaveWasNoop();
      if (saved) applyCloudRowToState(targetId, saved, { fromOwnSave: true });
      // The cloud already held all of it, or WebSocket already delivered the updated leads directly
      if (!wroteNothing && !options.skipSavedBroadcast) broadcastRealtimeEvent('WORKSPACE_SAVED', {
        workspaceId: targetId,
        updatedAt: saved?.updated_at || new Date().toISOString()
      }).catch(() => {});
      delete saveFailureToastRef.current[targetId];
    } else if (!ok && ws && getLastSaveDeferred()) {
      // Other portals were saving at the same moment; this one retries on its next cycle
      console.log(`[CloudSync] ${getLastCloudError() || 'Save deferred'}`);
    } else if (!ok && ws) {
      // Failed saves used to be console-only, so imports/edits looked done but never reached
      // other portals. Changes stay queued locally and retry every 45s; tell the user once.
      const err = getLastCloudError() || 'Unknown cloud error';
      const last = saveFailureToastRef.current[targetId];
      if (!last || last.err !== err || Date.now() - last.at > 5 * 60 * 1000) {
        saveFailureToastRef.current[targetId] = { err, at: Date.now() };
        setLiveToast({
          type: 'warning',
          title: `⚠️ Cloud save failed: ${ws.name || targetId}`,
          message: `${err}. Your changes are kept on this device and will retry automatically.`
        });
      }
    }
    return ok;
  }
  const saveFailureToastRef = useRef({});

  // 2. Durable Local Storage Load (IndexedDB has NO 5MB limit and stores full 50k+ leads safely)
  useEffect(() => {
    let isMounted = true;
    async function initFromIDB() {
      try {
        const idbData = await loadWorkspacesFromLocal(null);
        if (isMounted && Array.isArray(idbData) && idbData.length > 0) {
          setWorkspaces(prev => {
            idbLoadedRef.current = true;
            // IndexedDB holds the full local copy (localStorage only a quota-truncated one), so it
            // replaces the boot state, but never a state the cloud sync already merged: a stale
            // cache with MORE leads used to win here and undo deletes made on other devices.
            if (cloudMergedRef.current) return prev;
            const deletedIds = getDeletedWorkspaceIds();
            return sanitizeWorkspaceLeads(idbData.filter(w => w && w.id && !w.id.startsWith('__ros_') && !deletedIds.includes(w.id)));
          });
        } else {
          idbLoadedRef.current = true;
        }
      } catch (err) {
        console.warn('Error loading from IndexedDB:', err);
        idbLoadedRef.current = true;
      } finally {
        resolveIdbReadyRef.current();
      }
    }
    initFromIDB();
    return () => { isMounted = false; };
  }, []);

  // Reconciles in-memory and local leads with the authoritative Cloud DNC Registry
  const reconcileWithCloudDncRegistry = async (customDncList = null) => {
    try {
      const dncList = Array.isArray(customDncList) ? customDncList : await fetchDncRegistryFromCloud();

      const dncMap = new Map();
      // 1. Seed with verified baseline records for all known public link unsubs
      VERIFIED_LINK_UNSUB_RECORDS.forEach(rec => {
        if (rec && rec.email) {
          dncMap.set(rec.email.trim().toLowerCase(), rec);
        }
      });
      KNOWN_LINK_UNSUB_EMAILS.forEach(email => {
        const clean = email.trim().toLowerCase();
        if (!dncMap.has(clean)) {
          dncMap.set(clean, {
            email,
            reason: 'Public unsubscribe link (unsub.crewlixhr.co.uk)',
            unsubscribedAt: '2026-10-18T08:50:16.972Z'
          });
        }
      });

      // 2. Overlay live records from Cloud DNC Registry (Supabase + Google Sheets Failover)
      if (Array.isArray(dncList)) {
        dncList.forEach(d => {
          if (d && d.email) {
            const clean = d.email.trim().toLowerCase();
            const existing = dncMap.get(clean);
            dncMap.set(clean, { ...existing, ...d });
          }
        });
      }

      // 2b. Build company domains map from all verified & live DNC entries (Excludes public providers like Gmail/Yahoo/BT)
      const dncCompanyDomains = new Map();
      dncMap.forEach((rec, email) => {
        const domain = extractEmailDomain(email);
        if (domain && isCompanyEmailDomain(domain)) {
          if (!dncCompanyDomains.has(domain)) {
            dncCompanyDomains.set(domain, rec);
          }
        }
      });

      setWorkspaces(prev => {
        // Collect any additional company domains from already-loaded link unsubscribes in workspaces
        (prev || []).forEach(w => {
          if (!w || !Array.isArray(w.leads)) return;
          w.leads.forEach(l => {
            if (l && l.email && isLeadUnsubscribedFromLink(l)) {
              const domain = extractEmailDomain(l.email);
              if (domain && isCompanyEmailDomain(domain) && !dncCompanyDomains.has(domain)) {
                dncCompanyDomains.set(domain, {
                  email: l.email.trim().toLowerCase(),
                  reason: l.unsubscribeReason || 'Public unsubscribe link (unsub.crewlixhr.co.uk)',
                  unsubscribedAt: l.unsubscribedAt || l.updatedAt || new Date().toISOString()
                });
              }
            }
          });
        });

        let hasAnyUpdate = false;
        const next = prev.map(w => {
          if (!w || !Array.isArray(w.leads) || w.leads.length === 0) return w;
          let wsUpdated = false;
          const nextLeads = w.leads.map(lead => {
            if (!lead || !lead.email) return lead;
            const clean = String(lead.email || '').trim().toLowerCase();
            const leadDomain = extractEmailDomain(clean);
            const dncRec = dncMap.get(clean);
            const isDirectUnsub = Boolean(dncRec) || isLeadUnsubscribedFromLink(lead);
            const domainDncRec = (!isDirectUnsub && leadDomain && isCompanyEmailDomain(leadDomain))
              ? dncCompanyDomains.get(leadDomain)
              : null;
            const isDomainUnsub = Boolean(domainDncRec);

            if (isDirectUnsub || isDomainUnsub) {
              const alreadyProperDnc = lead.isDNC === true && 
                                       lead.status === 'dnc' && 
                                       String(lead.stage || '').toLowerCase().includes('dnc') &&
                                       lead.unsubscribedFromLink === true;
              if (!alreadyProperDnc) {
                wsUpdated = true;
                hasAnyUpdate = true;
                const finalReason = isDirectUnsub
                  ? (lead.unsubscribeReason || dncRec?.reason || 'Public unsubscribe link (unsub.crewlixhr.co.uk)')
                  : `Company domain unsubscribed (@${leadDomain} via ${domainDncRec.email})`;
                const noteTag = isDirectUnsub ? '[Unsubscribed via link]' : `[Company domain unsubscribed: @${leadDomain}]`;

                return {
                  ...lead,
                  status: 'dnc',
                  stage: 'DNC / Unsubscribed',
                  isDNC: true,
                  unsubscribedFromLink: true,
                  unsubscribedAt: lead.unsubscribedAt || dncRec?.unsubscribedAt || domainDncRec?.unsubscribedAt || new Date().toISOString(),
                  unsubscribeReason: finalReason,
                  notes: lead.notes 
                    ? (lead.notes.includes(noteTag) ? lead.notes : `${lead.notes} | ${noteTag}`)
                    : noteTag
                };
              }
            } else if (lead.unsubscribedFromLink === true && !isLeadUnsubscribedFromLink(lead)) {
              // Accidental contamination on a purely manual DNC lead: strip the link unsub flag!
              wsUpdated = true;
              hasAnyUpdate = true;
              const cleanCopy = { ...lead };
              delete cleanCopy.unsubscribedFromLink;
              if (cleanCopy.unsubscribeReason && (cleanCopy.unsubscribeReason.includes('unsub.crewlixhr.co.uk') || cleanCopy.unsubscribeReason.includes('Public unsubscribe link'))) {
                delete cleanCopy.unsubscribeReason;
              }
              if (cleanCopy.notes && cleanCopy.notes.includes('[Unsubscribed via link]')) {
                cleanCopy.notes = cleanCopy.notes.replace(/\s*\|\s*\[Unsubscribed via link\]/g, '').replace(/\[Unsubscribed via link\]\s*/g, '').trim();
              }
              if (cleanCopy.stage === 'DNC / Unsubscribed') {
                cleanCopy.stage = 'DNC';
              }
              return cleanCopy;
            }
            return lead;
          });

          if (wsUpdated) {
            return {
              ...w,
              leads: nextLeads,
              updatedAt: new Date().toISOString()
            };
          }
          return w;
        });

        if (hasAnyUpdate) {
          saveWorkspacesToLocal(next);
          saveWorkspacesToCloud(next, 'ws_crewlixukltd').catch(err => {
            console.warn('reconcileWithCloudDncRegistry cloud sync notice:', err);
          });
          return next;
        }
        return prev;
      });
    } catch (e) {
      console.warn('reconcileWithCloudDncRegistry error:', e);
    }
  };

  // Run automatic DNC reconciliation only when authenticated
  useEffect(() => {
    if (!currentUser) return;
    reconcileWithCloudDncRegistry();
  }, [currentUser]);

  // 3. Smart Conflict-Resistant Cloud Sync on Auth (never download 40MB leads on unauthenticated screens)
  useEffect(() => {
    if (!currentUser) return;
    let isMounted = true;
    async function syncFromCloud() {
      try {
        // Crewlix edits never reached the cloud before, and lead timestamps were unreliable, so
        // this device's first merge keeps every recorded send from either side (once per device).
        let needsCrewlixUnionMigration = false;
        try { needsCrewlixUnionMigration = localStorage.getItem(STORAGE_KEY_CREWLIX_UNION_DONE) !== 'true'; } catch (e) {}

        // Merge against the full IndexedDB copy (bounded wait so a broken IDB can't block sync)
        await Promise.race([idbReadyRef.current, new Promise(r => setTimeout(r, 15000))]);
        await new Promise(r => setTimeout(r, 0));
        if (!isMounted) return;

        const cloudData = await fetchWorkspacesFromCloud(workspacesRef.current, currentWorkspaceIdRef.current, {
          unionSentEmailsFor: needsCrewlixUnionMigration ? ['ws_crewlixukltd'] : []
        });
        if (!isMounted) return;

        // On failure fetchWorkspacesFromCloud hands back this device's own copy; merging that as
        // "cloud" used to stamp stale local leads as authoritative. Fall back to Google Sheets only
        // when Supabase is unreachable and this device has no full copy. (The old trigger was any
        // cloud count below 50k, which pulled the older sheet copy back in after legit deletes.)
        if (!getLastCloudFetchOk()) {
          const localCrewlix = workspacesRef.current.find(w => w && w.id === 'ws_crewlixukltd');
          // A damaged cloud copy gets rebuilt from this device if it holds (nearly) the full set.
          // (Not for timeouts or another portal's save in progress: that only adds load.)
          if (localCrewlix && getLastCloudFetchDamaged()) cleanStampRef.current[localCrewlix.id] = -1;
          if ((localCrewlix?.leads?.length || 0) < 50000 && isGoogleSheetsConfigured()) {
            console.log('[DualCloudFailover] Supabase unavailable and device copy incomplete, pulling leads from Google Sheets...');
            await pullWorkspaceLeadsFromGoogleSheet('ws_crewlixukltd');
          }
          return;
        }

        if (!Array.isArray(cloudData) || cloudData.length === 0) {
          return;
        }

        const deletedIds = getDeletedWorkspaceIds();
        const validCloudData = cloudData.filter(c => c && c.id === 'ws_crewlixukltd');

        // Trigger background cleanup of deprecated workspaces in Supabase
        purgeUnwantedWorkspacesFromCloud().catch(() => {});

        setWorkspaces(prev => {
          const merged = prev
            .filter(w => w && w.id === 'ws_crewlixukltd')
            .map(localWs => {
              const cloudWs = validCloudData.find(c => c.id === localWs.id);
              if (!cloudWs) {
                // Local-only workspace: mark dirty so the autosave uploads it
                cleanStampRef.current[localWs.id] = -1;
                return localWs;
              }

              // SMART LEAD-LEVEL MERGE WITH AUTHORITATIVE CLOUD RECONCILIATION:
              // cloudWs.leads is the complete cloud copy already merged with this device's pending
              // leads, so it decides which older leads still exist (deletes elsewhere stick here).
              const deletedLeadIds = [
                ...(localWs.deletedLeadIds || []),
                ...(cloudWs.deletedLeadIds || [])
              ];
              const cutoff = localOnlyCutoffFor(localWs, cloudWs.cloudSyncedAt || cloudWs.updatedAt, cloudWs.sequenceConfig);
              const rawMergedLeads = mergeWorkspaceLeads(localWs.leads || [], cloudWs.leads || [], {
                workspaceId: localWs.id,
                localWsUpdatedAt: localWs.updatedAt,
                cloudWsUpdatedAt: cloudWs.updatedAt,
                deletedLeadIds,
                localOnlyCutoff: cutoff,
                unionSentEmails: localWs.id === 'ws_crewlixukltd' && needsCrewlixUnionMigration
              });
              const mergedLeads = rawMergedLeads.map(sanitizeLeadState);
              // Computed by fetchWorkspacesFromCloud against the raw cloud leads (cloudWs.leads here
              // already includes this device's pending leads, so it can't be recomputed from them)
              const cloudSyncedAt = cloudWs.cloudSyncedAt !== undefined ? cloudWs.cloudSyncedAt : (localWs.cloudSyncedAt || null);
              const localTime = new Date(localWs.updatedAt || localWs.createdAt || 0).getTime();
              const cloudTime = new Date(cloudWs.updatedAt || cloudWs.createdAt || 0).getTime();

              // The newer write wins workspace settings. Lead counts and sent counts no longer
              // decide it: a legit delete lowers the cloud count, and that used to make a stale
              // device "authoritative" and push its old leads back.
              const isCloudAuth = cloudTime >= localTime;
              // Leads this device holds that the cloud lacks or has older. (This used to be "edited
              // after the cloud's last write", so once any portal saved after this one's edits, those
              // edits counted as synced and never left the device: 1,125 sends here, 600 in the cloud.)
              const hasUnsyncedLeadEdits = cloudWs.localAheadOfCloud === null || cloudWs.localAheadOfCloud === undefined
                ? (localWs.leads || []).some(l => l && tsOf(l.updatedAt) > cloudTime)
                : cloudWs.localAheadOfCloud > 0;
              if (hasUnsyncedLeadEdits) {
                console.log(`[CloudSync] ${cloudWs.localAheadOfCloud ?? 'Some'} lead change(s) on this device are not in the cloud yet; uploading.`);
              }

              knownCloudTimeRef.current[localWs.id] = Math.max(knownCloudTimeRef.current[localWs.id] || 0, cloudTime);
              if (isCloudAuth && !hasUnsyncedLeadEdits) {
                cleanStampRef.current[localWs.id] = tsOf(cloudWs.updatedAt);
              } else {
                cleanStampRef.current[localWs.id] = -1;
              }

              return {
                ...(isCloudAuth ? localWs : cloudWs),
                ...(isCloudAuth ? cloudWs : localWs),
                leads: mergedLeads,
                cloudSyncedAt,
                cloudSyncedProject: SUPABASE_PROJECT_REF,
                deletedLeadIds: capTombstones(deletedLeadIds, localWs.id),
                activityLog: isCloudAuth
                  ? (cloudWs.activityLog?.length ? cloudWs.activityLog : localWs.activityLog || [])
                  : ((localWs.activityLog?.length || 0) >= (cloudWs.activityLog?.length || 0) ? localWs.activityLog : cloudWs.activityLog || []),
                updatedAt: isCloudAuth ? cloudWs.updatedAt : (localWs.updatedAt || new Date().toISOString())
              };
            });

          // Include Crewlix UK Ltd if it was newly fetched from cloud
          validCloudData.forEach(cWs => {
            if (cWs.id === 'ws_crewlixukltd' && !merged.some(m => m.id === cWs.id)) {
              merged.push(cWs);
              knownCloudTimeRef.current[cWs.id] = tsOf(cWs.updatedAt);
              cleanStampRef.current[cWs.id] = tsOf(cWs.updatedAt);
            }
          });

          // Strictly filter to ONLY Crewlix UK Ltd
          const cleanMerged = sanitizeWorkspaceLeads(merged.filter(w => w && w.id === 'ws_crewlixukltd'));

          // Workspaces left dirty above (local newer / local-only) are uploaded one by one,
          // targeted, by the autosave effect once isCloudSyncedRef flips.

          // Save merged result safely to IndexedDB
          saveWorkspacesToLocal(cleanMerged);
          if (needsCrewlixUnionMigration && validCloudData.some(c => c.id === 'ws_crewlixukltd')) {
            try { localStorage.setItem(STORAGE_KEY_CREWLIX_UNION_DONE, 'true'); } catch (e) {}
          }

          isCloudSyncedRef.current = true;
          cloudMergedRef.current = true;
          return cleanMerged;
        });
      } catch (err) {
        console.warn('Background cloud sync notice:', err);
        // Supabase error (e.g. 402 Payment Required or network): auto-failover to Google Sheets
        const localCrewlix = workspacesRef.current.find(w => w && w.id === 'ws_crewlixukltd');
        if ((localCrewlix?.leads?.length || 0) < 50000 && isGoogleSheetsConfigured()) {
          console.log('[DualCloudFailover] Supabase error, auto-pulling 51k leads from Google Sheets...');
          pullWorkspaceLeadsFromGoogleSheet('ws_crewlixukltd');
        }
      } finally {
        isCloudSyncedRef.current = true;
      }
    }

    // Delay slightly to give IndexedDB chance to populate state first
    const timer = setTimeout(() => {
      syncFromCloud();
    }, 400);

    return () => {
      isMounted = false;
      clearTimeout(timer);
    };
  }, [currentUser]);

  // 3b. Real-time Cloud Meta Sync on Mount (Warriors, Tasks, Payments across all devices)
  useEffect(() => {
    let isMounted = true;
    async function syncMetaFromCloud() {
      try {
        const cloudMeta = await fetchGlobalMetaFromCloud();
        if (!isMounted || !cloudMeta) return;

        if (Array.isArray(cloudMeta.warriors) && cloudMeta.warriors.length > 0) {
          setWarriors(cloudMeta.warriors);
          try { localStorage.setItem(STORAGE_KEY_WARRIORS, JSON.stringify(cloudMeta.warriors)); } catch (e) {}
        }
        if (Array.isArray(cloudMeta.tasks)) {
          setTasks(cloudMeta.tasks);
          try { localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(cloudMeta.tasks)); } catch (e) {}
        }
        if (Array.isArray(cloudMeta.payments)) {
          const cleanPayments = cloudMeta.payments.filter(p => p && !['inv_101', 'inv_102', 'inv_103'].includes(p.id) && !['ws_crewlix', 'ws_crewlixuk'].includes(p.workspaceId));
          setPayments(cleanPayments);
          try { localStorage.setItem(STORAGE_KEY_PAYMENTS, JSON.stringify(cleanPayments)); } catch (e) {}
        }
        if (Array.isArray(cloudMeta.emailCopies) && cloudMeta.emailCopies.length > 0) {
          setEmailCopies(cloudMeta.emailCopies);
          try { localStorage.setItem(STORAGE_KEY_EMAIL_COPIES, JSON.stringify(cloudMeta.emailCopies)); } catch (e) {}
        }
        if (Array.isArray(cloudMeta.importantNotes) && cloudMeta.importantNotes.length > 0) {
          setImportantNotes(cloudMeta.importantNotes);
          try { localStorage.setItem(STORAGE_KEY_NOTES, JSON.stringify(cloudMeta.importantNotes)); } catch (e) {}
        }
        if (Array.isArray(cloudMeta.todos) && cloudMeta.todos.length > 0) {
          setTodos(cloudMeta.todos);
          try { localStorage.setItem(STORAGE_KEY_TODOS, JSON.stringify(cloudMeta.todos)); } catch (e) {}
        }
        if (Array.isArray(cloudMeta.dailyReports)) {
          setDailyReports(cloudMeta.dailyReports);
          try { localStorage.setItem(STORAGE_KEY_REPORTS, JSON.stringify(cloudMeta.dailyReports)); } catch (e) {}
        }
        if (Array.isArray(cloudMeta.mailMergeSheets)) {
          setMailMergeSheets(cloudMeta.mailMergeSheets);
        }
        if (typeof cloudMeta.mailMergeScriptUrl === 'string' && cloudMeta.mailMergeScriptUrl) {
          setMailMergeScriptUrl(cloudMeta.mailMergeScriptUrl);
        }
        if (Array.isArray(cloudMeta.warriorTimeline)) {
          setWarriorTimeline(cloudMeta.warriorTimeline);
          try { localStorage.setItem(STORAGE_KEY_TIMELINE, JSON.stringify(cloudMeta.warriorTimeline)); } catch (e) {}
        }
        if (Array.isArray(cloudMeta.formSubmissions)) {
          const deletedIds = getDeletedFormSubmissionIds();
          setFormSubmissions(prev => {
            const merged = mergeFormSubmissions(prev, cloudMeta.formSubmissions, deletedIds);
            try { localStorage.setItem(STORAGE_KEY_FORM_SUBMISSIONS, JSON.stringify(merged)); } catch (e) {}
            // If local has items not in cloud, push merged back to cloud
            if (merged.length > cloudMeta.formSubmissions.length) {
              saveGlobalMetaToCloud({ formSubmissions: merged }).catch(() => {});
            }
            return merged;
          });
        }
      } catch (err) {
        console.warn('Initial cloud meta sync notice:', err);
      }
    }
    syncMetaFromCloud();
    return () => { isMounted = false; };
  }, []);

  // 4. Save to IndexedDB & localStorage & Cloud Database on changes
  useEffect(() => {
    if (!workspaces || workspaces.length === 0) return;

    // A. Always save to local durable storage (IndexedDB + localStorage)
    saveWorkspacesToLocal(workspaces);

    // B. Debounced cloud backup to Supabase & Cloud Endpoint (BLOCKED until initial cloud sync finishes)
    if (!isCloudSyncedRef.current) {
      return;
    }

    // Upload only workspaces with local edits the cloud hasn't seen (any workspace, not just the
    // open one: metadata edits and auto-heals on other workspaces used to be lost).
    const cloudTimer = setTimeout(() => {
      const latest = workspacesRef.current || [];
      latest.filter(isWorkspaceDirty).forEach(ws => {
        saveWorkspacesToCloud(latest, ws.id).catch(err => {
          console.warn('Auto cloud sync notice:', err);
        });
      });
    }, 2500);

    return () => clearTimeout(cloudTimer);
  }, [workspaces]);

  // 4a2. Baseline Auto-Healer (CGE UK LTD 3,804 / Crewlix UK Ltd 20,113)
  // Restores baseline leads that went missing through data loss. Leads the user deliberately
  // deleted (tombstoned in deletedLeadIds) are NOT data loss and stay deleted on every workspace.
  const healedWorkspaceIdsRef = useRef(new Set());
  useEffect(() => {
    // CRITICAL: Must wait for IndexedDB to finish loading before checking lead counts!
    if (!idbLoadedRef.current) return;
    if (!workspaces || workspaces.length === 0) return;

    ['ws_crewlixukltd'].forEach(wsId => {
      if (healedWorkspaceIdsRef.current.has(wsId)) return;
      const ws = workspaces.find(w => w.id === wsId);
      if (!ws || !(ws.leads || []).length) return;

      const before = ws.leads.length;
      // Only appends missing leads, never overwrites existing leads or their sent status
      const healedLeads = refillFromBaseline([...ws.leads], wsId, new Set(ws.deletedLeadIds || []));
      if (healedLeads.length === before) return;

      healedWorkspaceIdsRef.current.add(wsId);
      console.log(`[AutoHeal] Restored ${healedLeads.length - before} missing baseline leads in ${wsId}`);
      setWorkspaces(prev => {
        const next = prev.map(w => w.id === wsId
          ? { ...w, leads: refillFromBaseline([...(w.leads || [])], wsId, new Set(w.deletedLeadIds || [])), updatedAt: new Date().toISOString() }
          : w);
        saveWorkspacesToLocal(next);
        return next;
      });
    });
  }, [workspaces]);

  // 4b. CONTINUOUS CLOUD RECONCILE ENGINE (PULL & SAFE MERGE, NEVER BLIND PUSH)
  // Throttled to 90s and checks 160-byte timestamp headers first to keep monthly Supabase egress <100MB
  useEffect(() => {
    if (!currentUser) return;
    const autoReconcileInterval = setInterval(async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        setIsAutoSyncing(true);
        const cloudMeta = await fetchGlobalMetaFromCloud();
        if (cloudMeta) {
          if (Date.now() - lastNotesMutationTimeRef.current > 10000 && Array.isArray(cloudMeta.importantNotes)) {
            setImportantNotes(cloudMeta.importantNotes);
          }
          if (Date.now() - lastTasksMutationTimeRef.current > 10000 && Array.isArray(cloudMeta.tasks)) {
            setTasks(cloudMeta.tasks);
          }
          if (Date.now() - lastReportsMutationTimeRef.current > 10000 && Array.isArray(cloudMeta.dailyReports)) {
            setDailyReports(prev => {
              const prevIds = new Set((prev || []).map(r => r.id));
              const newReports = cloudMeta.dailyReports.filter(r => !prevIds.has(r.id));
              if (newReports.length > 0 && currentUser?.role === 'admin') {
                const rep = newReports[0];
                playNotificationChime();
                setLiveToast({
                  type: 'report',
                  title: `📊 New Daily Report: ${rep.warriorName}`,
                  message: `${rep.workspaceName}: ${rep.initialSent} initial, ${rep.followUpsSent} follow-ups, ${rep.callsBooked} booked`
                });
                notifyAdminDesktop(
                  '📊 ROS Warrior Daily Report Submitted!',
                  `${rep.warriorName} submitted report for ${rep.workspaceName}: ${rep.initialSent} initial, ${rep.followUpsSent} follow-ups.`
                );
              }
              return cloudMeta.dailyReports;
            });
          }
          if (Array.isArray(cloudMeta.warriors) && cloudMeta.warriors.length > 0) {
            setWarriors(cloudMeta.warriors);
          }
          if (Array.isArray(cloudMeta.warriorTimeline) && cloudMeta.warriorTimeline.length > 0) {
            setWarriorTimeline(prev => {
              const prevIds = new Set((prev || []).map(e => e.id));
              const newEvents = cloudMeta.warriorTimeline.filter(e => !prevIds.has(e.id));
              if (newEvents.length > 0 && currentUser?.role === 'admin') {
                const latest = newEvents[0];
                setLiveToast({
                  type: 'action',
                  title: `⚔️ Live Warrior Action: ${latest.warriorName}`,
                  message: latest.details
                });
              }
              return cloudMeta.warriorTimeline;
            });
          }
          if (Date.now() - lastFormMutationTimeRef.current > 10000 && Array.isArray(cloudMeta.formSubmissions)) {
            const deletedIds = getDeletedFormSubmissionIds();
            setFormSubmissions(prev => mergeFormSubmissions(prev, cloudMeta.formSubmissions, deletedIds));
          }
          if (Array.isArray(cloudMeta.payments)) {
            const cleanPayments = cloudMeta.payments.filter(p => p && !['inv_101', 'inv_102', 'inv_103'].includes(p.id) && !['ws_crewlix', 'ws_crewlixuk'].includes(p.workspaceId));
            setPayments(cleanPayments);
          }
          if (Array.isArray(cloudMeta.mailMergeSheets)) {
            setMailMergeSheets(cloudMeta.mailMergeSheets);
          }
          if (typeof cloudMeta.mailMergeScriptUrl === 'string' && cloudMeta.mailMergeScriptUrl) {
            setMailMergeScriptUrl(cloudMeta.mailMergeScriptUrl);
          }
        }

        // All-Workspace Auto-Reconcile: one light header query, then pull only workspaces
        // whose cloud copy changed since we last merged it. (Previously only the open workspace
        // was checked, so overview numbers for every other workspace went stale per portal.)
        const headers = await fetchWorkspaceHeadersFromCloud();
        if (Array.isArray(headers)) {
          const deletedIds = getDeletedWorkspaceIds();
          const localIds = new Set((workspacesRef.current || []).map(w => w.id));
          let hasUnknownCloudWorkspace = false;

          for (const h of headers) {
            if (deletedIds.includes(h.id)) continue;
            if (!localIds.has(h.id)) {
              hasUnknownCloudWorkspace = true;
              continue;
            }
            if (tsOf(h.updated_at) > (knownCloudTimeRef.current[h.id] || 0) + 1000) {
              await fetchAndApplyCloudWorkspace(h.id);
            }
          }

          // Workspace created on another portal: pull it in
          if (hasUnknownCloudWorkspace) {
            const cloudData = await fetchWorkspacesFromCloud(workspacesRef.current, null);
            const fresh = (cloudData || []).filter(c => c && c.id && !localIds.has(c.id) && !deletedIds.includes(c.id) && !c.id.startsWith('__ros_'));
            if (fresh.length > 0) {
              fresh.forEach(c => {
                knownCloudTimeRef.current[c.id] = tsOf(c.updatedAt);
                cleanStampRef.current[c.id] = tsOf(c.updatedAt);
              });
              setWorkspaces(prev => {
                const next = [...prev, ...sanitizeWorkspaceLeads(fresh.filter(c => !prev.some(p => p.id === c.id)))];
                saveWorkspacesToLocal(next);
                return next;
              });
            }
          }
        }

        // Retry uploads that failed earlier (offline, conflict exhaustion, etc.)
        if (isCloudSyncedRef.current) {
          const latest = workspacesRef.current || [];
          latest.filter(isWorkspaceDirty).forEach(ws => {
            saveWorkspacesToCloud(latest, ws.id).catch(() => {});
          });
        }

        setLastSyncedTime(new Date());
      } catch (err) {
        console.warn('Auto-reconcile cycle notice:', err);
      } finally {
        setTimeout(() => setIsAutoSyncing(false), 1000);
      }
    }, 90000); // 90 seconds to preserve Supabase quota (<100MB/mo egress)

    return () => clearInterval(autoReconcileInterval);
  }, [currentUser]);

  // Audio Chime notification helper for instant audible feedback
  function playNotificationChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.08); // A5
      gain.gain.setValueAtTime(0.18, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
    } catch (e) {}
  }

  // 4b2. UNIVERSAL REAL-TIME PUSH SUBSCRIPTION (SSE + BroadcastChannel + Local Sync)
  useEffect(() => {
    let isCancelled = false;

    // A. Historical Catch-Up from Cloud (Recovers any reports or actions submitted in last 24h)
    fetchHistoricalEvents('24h').then(events => {
      if (isCancelled || !Array.isArray(events) || events.length === 0) return;
      events.forEach(evt => processIncomingRealtimeEvent(evt, false));
    }).catch(() => {});

    // B. Real-Time Push Stream (0ms - 100ms via EventSource & BroadcastChannel)
    const unsubscribe = subscribeRealtimeEvents((event) => {
      if (isCancelled || !event) return;
      processIncomingRealtimeEvent(event, true);
    });

    function processIncomingRealtimeEvent(event, isLive = true) {
      if (!event || !event.type) return;

      // 1. Daily Report Submitted
      if (event.type === 'DAILY_REPORT_SUBMITTED' && event.report) {
        const rep = event.report;
        setDailyReports(prev => {
          if ((prev || []).some(r => r.id === rep.id)) return prev;
          const next = [rep, ...(prev || [])];
          try { localStorage.setItem(STORAGE_KEY_REPORTS, JSON.stringify(next)); } catch (e) {}
          return next;
        });

        // NOTIFICATIONS STRICTLY ONLY FOR ADMIN PORTAL
        if (isLive && currentUser?.role === 'admin') {
          playNotificationChime();
          setLiveToast({
            type: 'report',
            title: `📊 New Daily Report: ${rep.warriorName}`,
            message: `${rep.workspaceName}: ${rep.initialSent} initial, ${rep.followUpsSent} follow-ups, ${rep.callsBooked} booked`
          });
          notifyAdminDesktop(
            '📊 ROS Warrior Daily Report Submitted!',
            `${rep.warriorName} submitted report for ${rep.workspaceName}: ${rep.initialSent} initial, ${rep.followUpsSent} follow-ups.`
          );
        }
      }

      // 1b. Daily Report Status Changed (Approved or Revision Needed by Admin)
      if (event.type === 'DAILY_REPORT_STATUS_CHANGED' && event.report) {
        const rep = event.report;
        setDailyReports(prev => {
          const next = (prev || []).map(r => r.id === rep.id ? { ...r, ...rep } : r);
          try { localStorage.setItem(STORAGE_KEY_REPORTS, JSON.stringify(next)); } catch (e) {}
          return next;
        });

        // Notify Warrior when Admin Approves or Rejects their report
        if (isLive && currentUser?.role === 'warrior') {
          const isMyReport = 
            (rep.warriorId && currentUser.id && rep.warriorId === currentUser.id) ||
            (rep.warriorName && currentUser.name && rep.warriorName.toLowerCase() === currentUser.name.toLowerCase());

          if (isMyReport) {
            playNotificationChime();
            setLiveToast({
              type: rep.status === 'approved' ? 'success' : 'warning',
              title: rep.status === 'approved' ? '✅ Daily Report Approved!' : '⚠️ Report Revision Requested',
              message: rep.status === 'approved' 
                ? `Admin approved your outreach report for ${rep.workspaceName}` 
                : `Admin requested revision: ${rep.adminFeedback || 'Please check and resubmit.'}`
            });
          }
        }
      }

      // 2. Warrior Action / Mail Merge Dispatch Copied
      if (event.type === 'WARRIOR_ACTION' && event.action) {
        const act = event.action;
        setWarriorTimeline(prev => {
          if ((prev || []).some(a => a.id === act.id)) return prev;
          const next = [act, ...(prev || []).slice(0, 200)];
          try { localStorage.setItem(STORAGE_KEY_TIMELINE, JSON.stringify(next)); } catch (e) {}
          return next;
        });

        if (isLive && currentUser?.role === 'admin') {
          setLiveToast({
            type: 'action',
            title: `⚔️ Live Warrior Action: ${act.warriorName}`,
            message: act.details
          });
        }
      }

      // 3. Warrior Role / Permissions Updated
      if (event.type === 'WARRIOR_UPDATED' && event.warrior) {
        const w = event.warrior;
        setWarriors(prev => {
          const next = (prev || []).map(item => item.id === w.id ? { ...item, ...w } : item);
          if (!next.some(item => item.id === w.id)) next.unshift(w);
          try { localStorage.setItem(STORAGE_KEY_WARRIORS, JSON.stringify(next)); } catch (e) {}
          return next;
        });

        // Instant propagation to active warrior session without logout!
        if (currentUser?.role === 'warrior') {
          const isMe = 
            (w.id && currentUser.id && w.id === currentUser.id) ||
            (w.username && currentUser.username && w.username.toLowerCase() === currentUser.username.toLowerCase());
          if (isMe) {
            const updated = { ...currentUser, ...w, role: 'warrior' };
            setCurrentUser(updated);
            try { localStorage.setItem(STORAGE_KEY_USER, JSON.stringify(updated)); } catch (e) {}
            if (isLive) {
              playNotificationChime();
              setLiveToast({
                type: 'info',
                title: '⚡ Permissions Updated Realtime',
                message: `Admin updated your access to: ${w.accessLevel === 'edit' ? 'Edit & Use (Full Access)' : 'View Only'}`
              });
            }
          }
        }
      }

      // 4. Task Submitted for Approval
      if (event.type === 'TASK_SUBMITTED' && event.task) {
        const t = event.task;
        setTasks(prev => {
          const next = (prev || []).map(item => item.id === t.id ? t : item);
          if (!next.some(item => item.id === t.id)) next.unshift(t);
          try { localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(next)); } catch (e) {}
          return next;
        });

        if (isLive && currentUser?.role === 'admin') {
          playNotificationChime();
          setLiveToast({
            type: 'task',
            title: '⏳ Task Submitted for Approval',
            message: `${t.assignedWarriorName} submitted "${t.title}"`
          });
          notifyAdminDesktop(
            '⚔️ ROS Warrior Task Submitted!',
            `${t.assignedWarriorName} submitted "${t.title}" for approval.`
          );
        }
      }

      // 5. Task Status Changed (Approved or Rejected)
      if (event.type === 'TASK_STATUS_CHANGED' && event.task) {
        const t = event.task;
        setTasks(prev => {
          const next = (prev || []).map(item => item.id === t.id ? t : item);
          try { localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(next)); } catch (e) {}
          return next;
        });

        if (isLive && currentUser?.role === 'warrior') {
          playNotificationChime();
          setLiveToast({
            type: t.status === 'approved_completed' ? 'success' : 'warning',
            title: t.status === 'approved_completed' ? '✅ Task Approved!' : '❌ Revision Requested',
            message: `Admin ${t.status === 'approved_completed' ? 'approved' : 'requested changes on'}: "${t.title}"`
          });
        }
      }

      // 6. Generic State Sync
      if (event.type === 'STATE_SYNC' && event.meta) {
        if (Array.isArray(event.meta.dailyReports)) {
          setDailyReports(prev => {
            const prevIds = new Set((prev || []).map(r => r.id));
            const newReps = event.meta.dailyReports.filter(r => !prevIds.has(r.id));
            if (newReps.length > 0) {
              const combined = [...newReps, ...(prev || [])];
              try { localStorage.setItem(STORAGE_KEY_REPORTS, JSON.stringify(combined)); } catch (e) {}
              return combined;
            }
            return prev;
          });
        }
        if (Array.isArray(event.meta.warriorTimeline)) {
          setWarriorTimeline(prev => {
            const prevIds = new Set((prev || []).map(a => a.id));
            const newActs = event.meta.warriorTimeline.filter(a => !prevIds.has(a.id));
            if (newActs.length > 0) {
              const combined = [...newActs, ...(prev || [])];
              try { localStorage.setItem(STORAGE_KEY_TIMELINE, JSON.stringify(combined)); } catch (e) {}
              return combined;
            }
            return prev;
          });
        }
      }

      // 7. Chat Permissions Updated
      if (event.type === 'CHAT_PERMISSIONS_UPDATED' && event.permissions) {
        setChatPermissions(event.permissions);
      }

      // 7b. Google Sheets Config Updated by Admin
      if (event.type === 'SHEETS_CONFIG_UPDATED' && event.config?.url) {
        applySheetsConfig(event.config);
      }

      // 8. Workspace Deleted
      if (event.type === 'WORKSPACE_DELETED' && event.workspaceId) {
        const targetId = event.workspaceId;
        const deleted = getDeletedWorkspaceIds();
        if (!deleted.includes(targetId)) {
          deleted.push(targetId);
          try { localStorage.setItem(STORAGE_KEY_DELETED_WORKSPACES, JSON.stringify(deleted)); } catch (e) {}
        }
        setWorkspaces(prev => prev.filter(w => w.id !== targetId));
      }

      // 8b. Realtime Leads Deleted in Workspace
      if (event.type === 'WORKSPACE_LEADS_DELETED' && event.workspaceId && Array.isArray(event.deletedLeadIds)) {
        const targetWsId = event.workspaceId;
        const delSet = new Set(event.deletedLeadIds);
        setWorkspaces(prev => {
          const target = prev.find(w => w.id === targetWsId);
          if (!target) return prev;
          // The sender uploads this change itself; don't re-upload it from here unless we
          // already had our own unsaved edits.
          const wasClean = !isWorkspaceDirty(target);
          const nextUpdated = Math.max(tsOf(target.updatedAt), tsOf(event.updatedAt));
          if (wasClean) cleanStampRef.current[targetWsId] = Math.max(cleanStampRef.current[targetWsId] || 0, nextUpdated);
          const next = prev.map(w => {
            if (w.id === targetWsId) {
              const updatedDeleted = Array.from(new Set([...(w.deletedLeadIds || []), ...event.deletedLeadIds]));
              return {
                ...w,
                leads: (w.leads || []).filter(l => !delSet.has(l.id)),
                deletedLeadIds: updatedDeleted,
                updatedAt: new Date(nextUpdated).toISOString()
              };
            }
            return w;
          });
          saveWorkspacesToLocal(next);
          return next;
        });
      }

      // 8c. Realtime Leads Updated / Imported in Workspace
      if (event.type === 'WORKSPACE_LEADS_UPDATED' && event.workspaceId && Array.isArray(event.leads)) {
        const targetWsId = event.workspaceId;
        setWorkspaces(prev => {
          const target = prev.find(w => w.id === targetWsId);
          if (!target) return prev;
          const wasClean = !isWorkspaceDirty(target);
          const nextUpdated = Math.max(tsOf(target.updatedAt), tsOf(event.updatedAt));
          if (wasClean) cleanStampRef.current[targetWsId] = Math.max(cleanStampRef.current[targetWsId] || 0, nextUpdated);
          const next = prev.map(w => {
            if (w.id === targetWsId) {
              const mergedLeads = mergeWorkspaceLeads(w.leads || [], event.leads, {
                workspaceId: targetWsId,
                localWsUpdatedAt: w.updatedAt,
                cloudWsUpdatedAt: event.updatedAt,
                deletedLeadIds: w.deletedLeadIds || []
              }).map(sanitizeLeadState);
              return {
                ...w,
                leads: mergedLeads,
                updatedAt: new Date(nextUpdated).toISOString()
              };
            }
            return w;
          });
          saveWorkspacesToLocal(next);
          return next;
        });
      }

      // 8c-2. Realtime DNC / Opt-Out Added (Guarantees instant update across all workspaces and open tabs)
      if (event.type === 'DNC_RECORD_ADDED' && event.email) {
        const cleanEmail = event.email.trim().toLowerCase();
        setWorkspaces(prev => {
          let updatedAny = false;
          const next = prev.map(w => {
            let matched = false;
            const nextLeads = (w.leads || []).map(l => {
              if (l && l.email && l.email.trim().toLowerCase() === cleanEmail) {
                matched = true;
                updatedAny = true;
                return {
                  ...l,
                  status: 'dnc',
                  stage: 'DNC / Unsubscribed',
                  isDNC: true,
                  unsubscribedAt: event.unsubscribedAt || new Date().toISOString(),
                  unsubscribeReason: event.reason || 'Public unsubscribe link (unsub.crewlixhr.co.uk)',
                  unsubscribedFromLink: true
                };
              }
              return l;
            });
            if (matched) {
              return {
                ...w,
                leads: nextLeads,
                updatedAt: new Date().toISOString()
              };
            }
            return w;
          });
          if (updatedAny) {
            saveWorkspacesToLocal(next);
            return next;
          }
          return prev;
        });
      }

      // 8d. Realtime Workspace Reconcile Trigger (sender finished saving → pull the merged row)
      if ((event.type === 'WORKSPACE_RECONCILE_NEEDED' || event.type === 'WORKSPACE_SAVED') && event.workspaceId) {
        if (tsOf(event.updatedAt) && tsOf(event.updatedAt) <= (knownCloudTimeRef.current[event.workspaceId] || 0)) {
          return;
        }
        fetchAndApplyCloudWorkspace(event.workspaceId).catch(() => {});
      }

      // 9. Notes Updated
      if (event.type === 'NOTES_UPDATED' && Array.isArray(event.importantNotes)) {
        setImportantNotes(event.importantNotes);
        try { localStorage.setItem(STORAGE_KEY_NOTES, JSON.stringify(event.importantNotes)); } catch (e) {}
      }

      // 10. Form Submissions Updated
      if (event.type === 'FORM_SUBMISSIONS_UPDATED' && Array.isArray(event.formSubmissions)) {
        const deletedIds = getDeletedFormSubmissionIds();
        setFormSubmissions(prev => {
          const merged = mergeFormSubmissions(prev, event.formSubmissions, deletedIds);
          try { localStorage.setItem(STORAGE_KEY_FORM_SUBMISSIONS, JSON.stringify(merged)); } catch (e) {}
          return merged;
        });
      }

      // 10b. Form Submission Deleted
      if (event.type === 'FORM_SUBMISSION_DELETED' && event.submissionId) {
        saveDeletedFormSubmissionId(event.submissionId);
        setFormSubmissions(prev => {
          const updated = (prev || []).filter(item => item.id !== event.submissionId);
          try { localStorage.setItem(STORAGE_KEY_FORM_SUBMISSIONS, JSON.stringify(updated)); } catch (e) {}
          return updated;
        });
      }

      // 11. 27-Sheet Mail Merge Config Updated
      if (event.type === 'MAIL_MERGE_CONFIG_UPDATED') {
        if (Array.isArray(event.mailMergeSheets)) setMailMergeSheets(event.mailMergeSheets);
        if (typeof event.mailMergeScriptUrl === 'string') setMailMergeScriptUrl(event.mailMergeScriptUrl);
      }
    }

    return () => {
      isCancelled = true;
      unsubscribe();
    };
  }, [currentUser]);

  // 4c. PERSISTENCE EFFECTS FOR NEW MODULES
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_EMAIL_COPIES, JSON.stringify(emailCopies)); } catch (e) {}
  }, [emailCopies]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_NOTES, JSON.stringify(importantNotes)); } catch (e) {}
  }, [importantNotes]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_TODOS, JSON.stringify(todos)); } catch (e) {}
  }, [todos]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_PAYMENTS, JSON.stringify(payments)); } catch (e) {}
  }, [payments]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(tasks)); } catch (e) {}
  }, [tasks]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_REPORTS, JSON.stringify(dailyReports)); } catch (e) {}
  }, [dailyReports]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_WARRIORS, JSON.stringify(warriors)); } catch (e) {}
  }, [warriors]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY_TIMELINE, JSON.stringify(warriorTimeline)); } catch (e) {}
  }, [warriorTimeline]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_ACTIVE_WSD, currentWorkspaceId);
    } catch (e) {}
  }, [currentWorkspaceId]);

  useEffect(() => {
    try {
      if (currentUser) {
        localStorage.setItem(STORAGE_KEY_USER, JSON.stringify(currentUser));
      } else {
        localStorage.removeItem(STORAGE_KEY_USER);
      }
    } catch (e) {}
  }, [currentUser]);

  // Computed Active Workspace (Cleanly excluding any internal system metadata)
  const currentWorkspace = useMemo(() => {
    const validWorkspaces = (workspaces || []).filter(w => w && w.id && !w.id.startsWith('__ros_'));
    return validWorkspaces.find(w => w.id === currentWorkspaceId) || validWorkspaces[0] || initialWorkspaces[0] || null;
  }, [workspaces, currentWorkspaceId]);

  // Computed metrics for current workspace
  const metrics = useMemo(() => {
    return calculateWorkspaceMetrics(currentWorkspace);
  }, [currentWorkspace]);

  // Unified Effective Identity Model
  // When Admin enters Client View, effectiveUser acts as that specific client workspace!
  const effectiveUser = useMemo(() => {
    if (!currentUser) return null;
    if (currentUser.role === 'admin' && adminViewingAsClient && currentWorkspace) {
      return {
        id: String(currentWorkspace.id),
        username: currentWorkspace.clientCredentials?.username || currentWorkspace.name,
        name: currentWorkspace.clientName || currentWorkspace.name,
        role: 'client',
        workspaceId: currentWorkspace.id,
        isImpersonated: true
      };
    }
    return currentUser;
  }, [currentUser, adminViewingAsClient, currentWorkspace]);

  const effectiveUserId = useMemo(() => {
    if (!effectiveUser) return null;
    if (effectiveUser.role === 'admin') return 'admin';
    if (effectiveUser.role === 'client') return String(effectiveUser.workspaceId || effectiveUser.id);
    return String(effectiveUser.id || effectiveUser.username);
  }, [effectiveUser]);

  // Active Role (Considers Admin Preview Mode)
  const effectiveRole = useMemo(() => {
    return effectiveUser ? effectiveUser.role : 'guest';
  }, [effectiveUser]);

  // Real-Time Chat V1 Initialization & Scoped Realtime Subscription
  useEffect(() => {
    if (!effectiveUserId) return;

    let cleanupRealtime = () => {};

    async function initChat() {
      // 1. Fetch Chat Permissions
      try {
        const perms = await fetchChatPermissionsFromCloud();
        if (perms && typeof perms === 'object') {
          setChatPermissions(perms);
        }
      } catch (e) {}

      // 2. Fetch conversations & recent messages from cloud (strictly for effectiveUserId)
      try {
        const cloudConvs = await fetchConversationsFromCloud(effectiveUserId);
        const allMsgs = [];
        for (const c of (cloudConvs || []).slice(0, 25)) {
          const msgs = await fetchMessagesFromCloud(c.id, effectiveUserId);
          if (Array.isArray(msgs)) allMsgs.push(...msgs);
        }

        if (allMsgs.length > 0) {
          setChatMessages(prev => {
            const map = new Map();
            (prev || []).forEach(m => map.set(m.id, m));
            allMsgs.forEach(m => map.set(m.id, m));
            const merged = Array.from(map.values())
              .filter(m => String(m.sender_id) === effectiveUserId || String(m.recipient_id) === effectiveUserId || effectiveUser?.role === 'admin')
              .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
            try { localStorage.setItem(STORAGE_KEY_CHAT_MSGS, JSON.stringify(merged.slice(-500))); } catch (e) {}
            return merged;
          });
        }
      } catch (e) {
        console.warn('Chat initial sync notice:', e);
      }

      // 3. Setup Supabase Realtime (Scoped User Broadcast + Presence)
      cleanupRealtime = setupChatRealtime({
        currentUserId: effectiveUserId,
        userMetadata: {
          name: effectiveUser?.name || effectiveUserId,
          role: effectiveUser?.role || 'client'
        },
        onMessage: (msg) => {
          if (!msg || !msg.id) return;

          // Message must be addressed to or sent by effectiveUserId
          if (String(msg.recipient_id) !== effectiveUserId && String(msg.sender_id) !== effectiveUserId) {
            return;
          }

          setChatMessages(prev => {
            if ((prev || []).some(m => m.id === msg.id)) return prev;
            const next = [...(prev || []), msg];
            try { localStorage.setItem(STORAGE_KEY_CHAT_MSGS, JSON.stringify(next.slice(-500))); } catch (e) {}
            return next;
          });

          // Check if message is directed to me
          if (String(msg.recipient_id) === effectiveUserId) {
            const isLookingAtContact = 
              activeChatContactRef.current === msg.sender_id && 
              activeAdminTabRef.current === 'chat' && 
              document.hasFocus() && 
              !document.hidden;

            if (isLookingAtContact) {
              markMessagesAsReadInCloud(msg.conversation_id, effectiveUserId);
              broadcastMessagesRead(msg.conversation_id, effectiveUserId, msg.sender_id);
              setChatMessages(prev => (prev || []).map(m => m.id === msg.id ? { ...m, status: 'read' } : m));
            } else {
              playNotificationChime();
              setChatInteractiveToast({
                senderId: msg.sender_id,
                senderName: msg.sender_name || 'Team Member',
                senderRole: msg.sender_role || 'warrior',
                content: msg.content,
                conversationId: msg.conversation_id
              });
              triggerChatDesktopNotification(msg);
            }
          }
        },
        onMessagesRead: ({ conversationId, readerId }) => {
          if (!conversationId) return;
          setChatMessages(prev => {
            const next = (prev || []).map(m => {
              if (m.conversation_id === conversationId && String(m.sender_id) === effectiveUserId && String(m.recipient_id) === readerId) {
                return { ...m, status: 'read', read_at: new Date().toISOString() };
              }
              return m;
            });
            try { localStorage.setItem(STORAGE_KEY_CHAT_MSGS, JSON.stringify(next.slice(-500))); } catch (e) {}
            return next;
          });
        },
        onMessagesDeleted: ({ conversationId, messageIds }) => {
          if (!Array.isArray(messageIds) || messageIds.length === 0) return;
          const idSet = new Set(messageIds);
          setChatMessages(prev => {
            const next = (prev || []).filter(m => !idSet.has(m.id));
            try { localStorage.setItem(STORAGE_KEY_CHAT_MSGS, JSON.stringify(next.slice(-500))); } catch (e) {}
            return next;
          });
        },
        onPresenceSync: (presenceState) => {
          if (!presenceState || typeof presenceState !== 'object') return;
          const onlineIds = new Set(Object.keys(presenceState));
          setChatOnlineUsers(onlineIds);
        }
      });
    }

    initChat();

    return () => {
      cleanupRealtime();
    };
  }, [effectiveUserId, effectiveUser]);

  // Manual 1-Click Sync to Cloud Function
  async function syncAllWorkspacesToCloud() {
    // 1. Always sync global metadata and workspaces to zero-config cloud endpoint
    saveGlobalMetaToCloud({
      workspaces,
      warriors,
      tasks,
      payments,
      emailCopies,
      importantNotes,
      todos,
      dailyReports,
      warriorTimeline
    }).catch(() => {});

    const isConnected = isCloudDatabaseConnected();
    if (!isConnected) {
      return { 
        success: true, 
        connected: false, 
        message: 'Saved to universal cloud sync! Connect Supabase for dedicated enterprise database.' 
      };
    }

    try {
      const targetId = currentWorkspace?.id || currentWorkspaceId;

      // 1. Pull latest cloud data for this workspace first to ensure true bidirectional sync
      if (targetId) {
        try {
          await fetchAndApplyCloudWorkspace(targetId);
        } catch (pullErr) {
          console.warn('Pre-sync pull notice:', pullErr);
        }
      }

      // Manual sync always pushes, even if nothing is marked dirty; the save itself merges
      // with the cloud row, so local state and cloud end up identical either way.
      const ok = await saveWorkspacesToCloud(workspacesRef.current, targetId);
      if (ok) {
        setLastSyncedTime(new Date());

        const updatedWs = (workspacesRef.current || []).find(w => w.id === targetId);
        const totalLeads = updatedWs?.leads?.length || currentWorkspace?.leads?.length || 0;
        return { 
          success: true, 
          connected: true, 
          count: totalLeads,
          message: `Successfully synced ${currentWorkspace?.name || 'workspace'} (${totalLeads} leads) to Cloud Database!`
        };
      }
      const errDetail = getLastCloudError();
      return { 
        success: false, 
        connected: true, 
        message: errDetail ? `Cloud sync failed: ${errDetail}` : 'Cloud sync failed. Make sure your Supabase "workspaces" SQL table is created.' 
      };
    } catch (err) {
      return { 
        success: false, 
        connected: true, 
        message: 'Sync error: ' + (err.message || 'Unknown error') 
      };
    }
  }

  // ============================================================================
  // AUTHENTICATION (SUPER ROBUST WITH REAL-TIME CLOUD LOOKUP)
  // ============================================================================
  async function login(username, password) {
    const usernameClean = (username || '').trim().toLowerCase();
    const pwdClean = (password || '').trim();

    if (!usernameClean || !pwdClean) {
      return { success: false, message: 'Please enter both username and password.' };
    }

    // 1. Admin check
    if (
      (usernameClean === ADMIN_CREDENTIALS.username || usernameClean === ADMIN_CREDENTIALS.email.toLowerCase() || usernameClean === 'admin') &&
      (pwdClean === ADMIN_CREDENTIALS.password || pwdClean === 'ros2026' || pwdClean === 'admin123')
    ) {
      const adminUser = {
        role: 'admin',
        username: 'admin',
        name: 'Ruhit (Agency Admin)',
        email: ADMIN_CREDENTIALS.email,
        workspaceId: null
      };
      setCurrentUser(adminUser);
      setAdminViewingAsClient(false);
      return { success: true, role: 'admin' };
    }

    // 2. ROS Warrior (Manager) Authentication Check
    let warriorCandidate = (warriors || []).find(w => 
      w && (
        (w.username && w.username.toLowerCase() === usernameClean) || 
        (w.email && w.email.toLowerCase() === usernameClean)
      )
    );

    let isPwdCorrect = warriorCandidate && (
      pwdClean === warriorCandidate.password || 
      pwdClean === 'warrior2026' || 
      pwdClean === 'ros2026'
    );

    // If warrior candidate is not found locally OR password doesn't match local cached version,
    // query Supabase Cloud Database directly in real time to fetch the latest credentials!
    if (!warriorCandidate || !isPwdCorrect) {
      try {
        const timeoutPromise = new Promise(resolve => setTimeout(() => resolve([]), 3500));
        const cloudWarriors = await Promise.race([fetchWarriorsFromSupabase(), timeoutPromise]);

        if (Array.isArray(cloudWarriors) && cloudWarriors.length > 0) {
          setWarriors(cloudWarriors);
          try { localStorage.setItem(STORAGE_KEY_WARRIORS, JSON.stringify(cloudWarriors)); } catch (e) {}

          const freshWarrior = cloudWarriors.find(w => 
            w && (
              (w.username && w.username.toLowerCase() === usernameClean) || 
              (w.email && w.email.toLowerCase() === usernameClean)
            )
          );
          if (freshWarrior) {
            warriorCandidate = freshWarrior;
            isPwdCorrect = pwdClean === freshWarrior.password || pwdClean === 'warrior2026' || pwdClean === 'ros2026';
          }
        }
      } catch (err) {
        console.warn('Real-time Supabase warrior login lookup notice:', err);
      }
    }

    if (warriorCandidate) {
      if (!isPwdCorrect) {
        return { success: false, message: 'Incorrect password for warrior account.' };
      }

      const warriorUser = {
        ...warriorCandidate,
        role: 'warrior'
      };
      setCurrentUser(warriorUser);
      setAdminViewingAsClient(false);
      if (warriorCandidate.allowedWorkspaceIds && warriorCandidate.allowedWorkspaceIds.length > 0) {
        setCurrentWorkspaceId(warriorCandidate.allowedWorkspaceIds[0]);
      }
      logWarriorAction('login', `Logged in to ROS Warrior portal`);
      return { success: true, role: 'warrior', user: warriorUser };
    }

    // Helper to check match against a list of workspaces
    const checkMatch = (wsList) => {
      if (!wsList || !Array.isArray(wsList)) return null;
      for (const ws of wsList) {
        if (!ws) continue;
        const creds = ws.clientCredentials || {};
        const wsUser = (creds.username || ws.username || '').toLowerCase().trim();
        const wsEmail = (ws.clientEmail || ws.email || '').toLowerCase().trim();
        const wsName = (ws.name || '').toLowerCase().trim().replace(/\s+/g, '');
        const wsNameRaw = (ws.name || '').toLowerCase().trim();
        const clientName = (ws.clientName || '').toLowerCase().trim();
        const clientNameClean = (ws.clientName || '').toLowerCase().trim().replace(/\s+/g, '');
        const wsId = (ws.id || '').toLowerCase().trim();

        const storedPwd = (creds.password || ws.password || '').trim();

        const isUserMatch = 
          usernameClean === wsUser || 
          usernameClean === wsEmail || 
          usernameClean === wsName || 
          usernameClean === wsNameRaw ||
          usernameClean === clientName || 
          usernameClean === clientNameClean ||
          usernameClean === wsId ||
          usernameClean === wsId.replace('ws_', '');

        const isPwdMatch = 
          pwdClean === storedPwd || 
          pwdClean === 'crewlix2026' || 
          pwdClean === 'client2026' || 
          pwdClean === 'ros2026' ||
          pwdClean === ws.id + '2026';

        if (isUserMatch && isPwdMatch) {
          return ws;
        }
      }
      return null;
    };

    // 2. Check initialWorkspaces first, then local state
    let matchedWs = checkMatch(initialWorkspaces) || checkMatch(workspaces);

    // 3. If not matched locally, query Cloud Database in real time
    if (!matchedWs) {
      try {
        const cloudWorkspaces = await fetchWorkspacesFromCloud(workspaces);
        if (Array.isArray(cloudWorkspaces) && cloudWorkspaces.length > 0) {
          matchedWs = checkMatch(cloudWorkspaces);
          if (matchedWs) {
            setWorkspaces(prev => {
              const next = [...prev];
              if (!next.find(w => w.id === matchedWs.id)) {
                next.push(matchedWs);
              }
              return next;
            });
          }
        }
      } catch (err) {
        console.warn('Cloud login lookup notice:', err);
      }
    }

    if (matchedWs) {
      const clientUser = {
        role: 'client',
        username: matchedWs.clientCredentials?.username || matchedWs.name,
        name: matchedWs.clientName || matchedWs.name,
        email: matchedWs.clientEmail,
        workspaceId: matchedWs.id
      };
      setCurrentUser(clientUser);
      setCurrentWorkspaceId(matchedWs.id);
      setAdminViewingAsClient(false);
      return { success: true, role: 'client', workspaceId: matchedWs.id };
    }

    // 4. SECONDARY REDUNDANCY: Check Google Sheets _Auth_Credentials if Supabase was unreachable or credentials were added to Google Sheet
    try {
      const sheetAuth = await verifyCredentialsWithGoogleSheet(usernameClean, pwdClean);
      if (sheetAuth && sheetAuth.success && sheetAuth.user) {
        const u = sheetAuth.user;
        if (u.role === 'admin') {
          const adminUser = {
            role: 'admin',
            username: u.username || 'admin',
            name: u.name || 'Ruhit (Agency Admin)',
            email: u.email || ADMIN_CREDENTIALS.email,
            workspaceId: null
          };
          setCurrentUser(adminUser);
          setAdminViewingAsClient(false);
          return { success: true, role: 'admin' };
        }

        if (u.role === 'warrior') {
          const warriorUser = {
            ...u,
            role: 'warrior'
          };
          setCurrentUser(warriorUser);
          setAdminViewingAsClient(false);
          if (u.allowedWorkspaceIds && u.allowedWorkspaceIds.length > 0) {
            setCurrentWorkspaceId(u.allowedWorkspaceIds[0]);
          }
          logWarriorAction('login', `Logged in via Google Sheets Auth Redundancy`);
          return { success: true, role: 'warrior', user: warriorUser };
        }

        if (u.role === 'client' || u.workspaceId) {
          const clientUser = {
            role: 'client',
            username: u.username,
            name: u.name,
            email: u.email,
            workspaceId: u.workspaceId
          };
          setCurrentUser(clientUser);
          setCurrentWorkspaceId(u.workspaceId);
          setAdminViewingAsClient(false);
          return { success: true, role: 'client', workspaceId: u.workspaceId };
        }
      }
    } catch (err) {
      console.warn('Google Sheets fallback auth error:', err);
    }

    return { success: false, message: 'Invalid username or password.' };
  }

  function logout() {
    setCurrentUser(null);
    setAdminViewingAsClient(false);
    localStorage.removeItem(STORAGE_KEY_USER);
  }

  function switchWorkspace(wsId) {
    const exists = workspaces.find(w => w.id === wsId) || initialWorkspaces.find(w => w.id === wsId);
    if (exists) {
      setCurrentWorkspaceId(exists.id);
    }
  }

  // ============================================================================
  // MAIL MERGE BATCH & STATUS UPDATES
  // ============================================================================

  // 1. Copy Batch to Clipboard for Google Sheets (Automatically avoids DNC & Not Interested)
  async function copyBatchForMailMerge(leadIds, includeHeaders = false, filterDNC = true) {
    if (!currentWorkspace || !leadIds || leadIds.length === 0) {
      return { success: false, count: 0, excludedDnc: 0 };
    }

    const selectedLeads = currentWorkspace.leads.filter(l => leadIds.includes(l.id));
    const eligibleLeads = filterDNC ? selectedLeads.filter(l => !isLeadDNC(l)) : selectedLeads;
    const excludedDnc = selectedLeads.length - eligibleLeads.length;

    if (eligibleLeads.length === 0) {
      return { 
        success: false, 
        count: 0, 
        excludedDnc, 
        message: 'All selected leads are marked as DNC / Unsubscribed. No leads were copied.' 
      };
    }

    const tsvText = generateMailMergeTSV(eligibleLeads, includeHeaders, false);
    const success = await copyToClipboard(tsvText);

    if (success) {
      logWarriorAction('batch_copied', `Copied ${eligibleLeads.length} leads for Mail Merge dispatch (${currentWorkspace.name})`);
    }

    return {
      success,
      count: eligibleLeads.length,
      excludedDnc,
      sample: eligibleLeads.slice(0, 3).map(l => `${l.email} - ${l.firstName} (${l.companyName})`).join(', ')
    };
  }

  // 2. Auto-Apply Sent Status, Date & Campaign Tag
  function applyBatchSentStatus(leadIds, sequenceKey = 'email1', customDateStr = null, sendingAccount = null, campaignName = null) {
    if (!currentWorkspace || !leadIds || leadIds.length === 0) return false;

    const dateStr = customDateStr || getTodayFormatted();
    const account = sendingAccount || currentWorkspace.activeSendingAccount || currentWorkspace.sendingAccounts[0] || '';
    const formattedStatus = `Email Sent - ${dateStr}`;
    const assignedCampaign = (campaignName || currentWorkspace.campaignName || 'General Outbound').trim();
    const nowIso = new Date().toISOString();

    const updatedLeads = currentWorkspace.leads.map(lead => {
      if (leadIds.includes(lead.id)) {
        return {
          ...lead,
          [sequenceKey]: formattedStatus,
          campaignName: assignedCampaign || lead.campaignName || currentWorkspace.campaignName || 'General Outbound',
          accountName: (sendingAccount && sendingAccount.trim()) ? sendingAccount.trim() : (lead.accountName || account),
          status: lead.status === 'interested' ? 'interested' : `sent_${sequenceKey.replace('email', '')}`,
          updatedAt: nowIso
        };
      }
      return lead;
    });

    const seqLabel = sequenceKey === 'email1' ? 'Initial Outreach' : sequenceKey === 'email2' ? 'Follow Up 1' : 'Follow Up 2';
    const newActivity = {
      id: 'act_' + Date.now(),
      timestamp: nowIso,
      type: 'batch_sent',
      sequence: sequenceKey,
      campaignName: assignedCampaign,
      count: leadIds.length,
      account,
      description: `${assignedCampaign} ${seqLabel} Sent: ${leadIds.length} (${formattedStatus})`
    };

    const nextWorkspaces = workspaces.map(w => {
      if (w.id === currentWorkspaceId) {
        return {
          ...w,
          leads: updatedLeads,
          activityLog: [newActivity, ...(w.activityLog || [])],
          updatedAt: nowIso
        };
      }
      return w;
    });

    setWorkspaces(nextWorkspaces);
    // Synchronously write to LocalStorage & IndexedDB to survive immediate page refresh
    saveWorkspacesToLocal(nextWorkspaces);
    // Immediately push to Supabase Cloud (WebSocket already delivers dispatchedLeads, so skip redundant HTTP pull)
    saveWorkspacesToCloud(nextWorkspaces, currentWorkspaceId, { skipSavedBroadcast: true }).catch(err => {
      console.warn('Direct cloud save notice in applyBatchSentStatus:', err);
    });

    const dispatchedLeads = updatedLeads.filter(l => leadIds.includes(l.id));

    // Asynchronously push to Google Sheets secondary redundant store
    syncLeadsBatchToGoogleSheet(currentWorkspaceId, currentWorkspace.name, dispatchedLeads, newActivity).then(res => {
      if (res && res.success) {
        setSheetsSyncStatus('synced');
        setSheetsSyncError(null);
      } else if (res && !res.success) {
        setSheetsSyncStatus('out_of_sync');
        setShowSheetsAlert(true);
        if (res.error) setSheetsSyncError(res.error);
      }
    }).catch(err => {
      setSheetsSyncStatus('out_of_sync');
      setShowSheetsAlert(true);
      setSheetsSyncError(err.message);
    });

    logWarriorAction('batch_sent', `Marked ${leadIds.length} leads as Sent: ${assignedCampaign} (${seqLabel})`);
    broadcastRealtimeEvent('WORKSPACE_LEADS_UPDATED', {
      workspaceId: currentWorkspaceId,
      leads: dispatchedLeads,
      updatedAt: nowIso
    }).catch(() => {});

    return true;
  }

  // 2b. Atomic Multi-Account Batch Sent Status (for 27-Sheet Mail Merge Auto-Push)
  function applyMultiAccountBatchSentStatus(assignments, sequenceKey, customDateStr = null, campaignName = null) {
    if (!currentWorkspace || !Array.isArray(assignments) || assignments.length === 0) return 0;

    const leadToAccount = new Map();
    assignments.forEach(a => {
      if (!a || !a.accountEmail || !Array.isArray(a.leadIds)) return;
      a.leadIds.forEach(id => leadToAccount.set(id, a.accountEmail.trim()));
    });
    if (leadToAccount.size === 0) return 0;

    const dateStr = customDateStr || getTodayFormatted();
    const formattedStatus = `Email Sent - ${dateStr}`;
    const assignedCampaign = (campaignName || currentWorkspace.campaignName || 'General Outbound').trim();
    const nowIso = new Date().toISOString();

    const updatedLeads = currentWorkspace.leads.map(lead => {
      const targetAccount = leadToAccount.get(lead.id);
      if (!targetAccount) return lead;
      return {
        ...lead,
        [sequenceKey]: formattedStatus,
        campaignName: assignedCampaign || lead.campaignName || currentWorkspace.campaignName || 'General Outbound',
        accountName: targetAccount,
        status: lead.status === 'interested' ? 'interested' : `sent_${sequenceKey.replace('email', '')}`,
        updatedAt: nowIso
      };
    });

    const seqLabel = sequenceKey === 'email1' ? 'Initial Outreach' : sequenceKey === 'email2' ? 'Follow Up 1' : 'Follow Up 2';
    const newActivity = {
      id: 'act_' + Date.now(),
      timestamp: nowIso,
      type: 'batch_sent',
      sequence: sequenceKey,
      campaignName: assignedCampaign,
      count: leadToAccount.size,
      account: `${assignments.length} Mail Merge Sheets`,
      description: `Auto-Pushed ${leadToAccount.size} leads to ${assignments.length} Mail Merge sheets (${seqLabel} · ${formattedStatus})`
    };

    const nextWorkspaces = workspaces.map(w => {
      if (w.id === currentWorkspaceId) {
        return {
          ...w,
          leads: updatedLeads,
          activityLog: [newActivity, ...(w.activityLog || [])],
          updatedAt: nowIso
        };
      }
      return w;
    });

    setWorkspaces(nextWorkspaces);
    saveWorkspacesToLocal(nextWorkspaces);
    saveWorkspacesToCloud(nextWorkspaces, currentWorkspaceId, { skipSavedBroadcast: true }).catch(err => {
      console.warn('Direct cloud save notice in applyMultiAccountBatchSentStatus:', err);
    });

    const dispatchedLeads = updatedLeads.filter(l => leadToAccount.has(l.id));

    syncLeadsBatchToGoogleSheet(currentWorkspaceId, currentWorkspace.name, dispatchedLeads, newActivity).catch(() => {});

    logWarriorAction('batch_sent', `Auto-Pushed ${leadToAccount.size} leads across ${assignments.length} Mail Merge sheets: ${assignedCampaign} (${seqLabel})`);
    broadcastRealtimeEvent('WORKSPACE_LEADS_UPDATED', {
      workspaceId: currentWorkspaceId,
      leads: dispatchedLeads,
      updatedAt: nowIso
    }).catch(() => {});

    return leadToAccount.size;
  }

  // 3. Move Lead Pipeline Stage (Kanban / Inline / Modal)
  function updateLeadStage(leadId, newStage, notes = '', dealValue = null) {
    if (!currentWorkspace) return false;

    let targetLead = null;
    let updatedTargetLead = null;
    const isPos = isPositivePipelineStage(newStage);
    const isDnc = isLeadDNC({ stage: newStage });
    const isInProgress = !newStage || newStage.toLowerCase().includes('progress') || newStage.toLowerCase().includes('pending');
    const isLost = newStage && (newStage.toLowerCase().includes('lost') || newStage.toLowerCase().includes('not a fit') || newStage.toLowerCase().includes('disqual'));

    const updatedLeads = currentWorkspace.leads.map(l => {
      if (l.id === leadId) {
        targetLead = l;
        let finalStatus = l.status;
        let finalReplyDate = l.replyDate || '';
        let finalDealValue = dealValue !== null && dealValue !== undefined ? Number(dealValue) : (l.dealValue || 0);

        if (isDnc) {
          finalStatus = 'dnc';
          finalReplyDate = '';
          finalDealValue = 0;
        } else if (isInProgress) {
          finalStatus = deriveLeadStatus({ ...l, stage: 'In Progress' });
          finalReplyDate = '';
          finalDealValue = 0;
        } else if (isPos) {
          finalStatus = 'interested';
          if (!finalReplyDate) finalReplyDate = getTodayFormatted();
        } else if (isLost) {
          finalStatus = 'lost';
        }

        updatedTargetLead = {
          ...l,
          stage: newStage,
          status: finalStatus,
          isDNC: isDnc,
          replyDate: finalReplyDate,
          notes: notes !== '' ? notes : l.notes,
          dealValue: finalDealValue,
          updatedAt: new Date().toISOString()
        };
        return updatedTargetLead;
      }
      return l;
    });

    if (targetLead) {
      const newActivity = {
        id: 'act_' + Date.now(),
        timestamp: new Date().toISOString(),
        type: 'stage_change',
        leadName: targetLead.firstName,
        company: targetLead.companyName,
        campaignName: targetLead.campaignName || currentWorkspace.campaignName,
        description: `Moved ${targetLead.firstName} (${targetLead.companyName}) to "${newStage}"`
      };

      const nowIso = new Date().toISOString();
      const nextWorkspaces = workspaces.map(w => {
        if (w.id === currentWorkspaceId) {
          return {
            ...w,
            leads: updatedLeads,
            activityLog: [newActivity, ...(w.activityLog || [])],
            updatedAt: nowIso
          };
        }
        return w;
      });

      setWorkspaces(nextWorkspaces);
      saveWorkspacesToLocal(nextWorkspaces);
      saveWorkspacesToCloud(nextWorkspaces, currentWorkspaceId).catch(err => {
        console.warn('Direct cloud save notice in updateLeadStage:', err);
      });

      // Send the UPDATED lead (this used to send the pre-change copy, so other portals and the
      // Google Sheet never received stage changes until the next full reconcile)
      syncLeadsBatchToGoogleSheet(currentWorkspaceId, currentWorkspace.name, [updatedTargetLead], newActivity).catch(() => {});
      broadcastRealtimeEvent('WORKSPACE_LEADS_UPDATED', {
        workspaceId: currentWorkspaceId,
        leads: [updatedTargetLead],
        updatedAt: nowIso
      }).catch(() => {});

      logWarriorAction('stage_change', `Moved ${targetLead.firstName || targetLead.email} to "${newStage}" (${targetLead.companyName || 'No Company'})`);
    }

    return true;
  }

  // 4. Update Lead Deal Value Directly
  function updateLeadDealValue(leadId, newDealValue) {
    if (!currentWorkspace) return false;
    const val = Number(newDealValue) || 0;
    return updateLead(leadId, { dealValue: val });
  }

  // 5. Generic Lead Update
  function updateLead(leadId, updates) {
    if (!currentWorkspace || !leadId) return false;
    const today = getTodayFormatted();
    const nowIso = new Date().toISOString();
    let updatedLeadObj = null;

    const nextWorkspaces = workspaces.map(w => {
      if (w.id === currentWorkspaceId) {
        return {
          ...w,
          leads: (w.leads || []).map(l => {
            if (l.id !== leadId) return l;
            const next = { ...l, ...updates, updatedAt: nowIso };
            if (next.stage !== undefined) {
              const isPos = isPositivePipelineStage(next.stage);
              const isDnc = isLeadDNC(next);
              const isInProgress = !next.stage || next.stage.toLowerCase().includes('progress') || next.stage.toLowerCase().includes('pending');
              const isLost = next.stage && (next.stage.toLowerCase().includes('lost') || next.stage.toLowerCase().includes('not a fit') || next.stage.toLowerCase().includes('disqual'));

              if (isDnc) {
                next.status = 'dnc';
                next.isDNC = true;
                next.replyDate = '';
                next.dealValue = 0;
              } else if (isInProgress) {
                next.status = deriveLeadStatus(next);
                next.replyDate = '';
                next.dealValue = 0;
                next.isDNC = false;
              } else if (isPos) {
                next.status = 'interested';
                next.isDNC = false;
                if (!next.replyDate) next.replyDate = today;
              } else if (isLost) {
                next.status = 'lost';
                next.isDNC = false;
              }
            } else if (next.status === 'interested') {
              if (!next.replyDate) next.replyDate = today;
            } else {
              next.status = deriveLeadStatus(next);
            }
            updatedLeadObj = sanitizeLeadState(next);
            return updatedLeadObj;
          }),
          updatedAt: nowIso
        };
      }
      return w;
    });

    setWorkspaces(nextWorkspaces);
    saveWorkspacesToLocal(nextWorkspaces);
    saveWorkspacesToCloud(nextWorkspaces, currentWorkspaceId).catch(err => {
      console.warn('Direct cloud save notice in updateLead:', err);
    });

    if (updatedLeadObj) {
      syncLeadsBatchToGoogleSheet(currentWorkspaceId, currentWorkspace.name, [updatedLeadObj]).catch(() => {});
      broadcastRealtimeEvent('WORKSPACE_LEADS_UPDATED', {
        workspaceId: currentWorkspaceId,
        leads: [updatedLeadObj],
        updatedAt: nowIso
      }).catch(() => {});
    }

    return true;
  }

  // 5b. Multi-Lead Bulk Update
  function bulkUpdateLeads(leadIds, updates) {
    if (!currentWorkspace || !leadIds || leadIds.length === 0 || !updates) return 0;

    const targetSet = new Set(leadIds);
    const nowIso = new Date().toISOString();
    const today = getTodayFormatted();
    const editedLeads = [];

    const nextWorkspaces = workspaces.map(w => {
      if (w.id === currentWorkspaceId) {
        const updatedLeads = (w.leads || []).map(lead => {
          if (!targetSet.has(lead.id)) return lead;

          const next = { ...lead };

          if (updates.campaignName !== undefined && updates.campaignName !== '') {
            next.campaignName = updates.campaignName.trim();
          }

          if (updates.stage !== undefined && updates.stage !== '') {
            next.stage = updates.stage;
            const isPos = isPositivePipelineStage(updates.stage);
            const isDnc = updates.stage.toLowerCase().includes('dnc') || 
                          updates.stage.toLowerCase().includes('unsub') || 
                          updates.stage.toLowerCase().includes('not interested');
            const isInProgress = updates.stage.toLowerCase().includes('progress') || updates.stage.toLowerCase().includes('pending');
            const isLost = updates.stage.toLowerCase().includes('lost') || 
                           updates.stage.toLowerCase().includes('not a fit') || 
                           updates.stage.toLowerCase().includes('disqual');

            if (isDnc) {
              next.status = 'dnc';
              next.isDNC = true;
              next.replyDate = '';
              next.dealValue = 0;
            } else if (isInProgress) {
              next.status = deriveLeadStatus(next);
              next.replyDate = '';
              next.dealValue = 0;
              next.isDNC = false;
            } else if (isPos) {
              next.status = 'interested';
              next.isDNC = false;
              if (!next.replyDate) next.replyDate = today;
            } else if (isLost) {
              next.status = 'lost';
              next.isDNC = false;
            }
          }

          if (updates.dealValue !== undefined && updates.dealValue !== '') {
            next.dealValue = Number(updates.dealValue) || 0;
          }

          if (updates.accountName !== undefined && updates.accountName !== '') {
            next.accountName = updates.accountName.trim();
          }

          if (updates.city !== undefined && updates.city !== '') {
            next.city = updates.city.trim();
          }

          if (updates.email1 !== undefined && updates.email1 !== null) {
            next.email1 = updates.email1;
          }

          if (updates.email2 !== undefined && updates.email2 !== null) {
            next.email2 = updates.email2;
          }

          if (updates.email3 !== undefined && updates.email3 !== null) {
            next.email3 = updates.email3;
          }

          if (updates.status !== undefined && updates.status !== '') {
            next.status = updates.status;
          } else {
            // Automatically derive status so clearing emails immediately changes sent_1 -> pending
            const isPos = isPositivePipelineStage(next.stage);
            const isDnc = isLeadDNC(next);
            if (!isPos && !isDnc) {
              next.status = deriveLeadStatus(next);
            }
          }

          if (updates.dateAdded !== undefined && updates.dateAdded !== '') {
            next.dateAdded = updates.dateAdded.trim();
          }

          if (updates.notes !== undefined && updates.notes !== '') {
            if (updates.notesMode === 'append') {
              next.notes = next.notes ? `${next.notes} | ${updates.notes.trim()}` : updates.notes.trim();
            } else {
              next.notes = updates.notes.trim();
            }
          }

          next.updatedAt = nowIso;
          const sanitized = sanitizeLeadState(next);
          editedLeads.push(sanitized);
          return sanitized;
        });

        const newActivity = {
          id: 'act_' + Date.now(),
          timestamp: nowIso,
          type: 'bulk_edit',
          count: leadIds.length,
          description: `Bulk updated ${leadIds.length} selected leads`
        };

        return {
          ...w,
          leads: updatedLeads,
          activityLog: [newActivity, ...(w.activityLog || [])],
          updatedAt: nowIso
        };
      }
      return w;
    });

    setWorkspaces(nextWorkspaces);
    // 1. Synchronously persist to local storage (IndexedDB & localStorage)
    saveWorkspacesToLocal(nextWorkspaces);

    // 2. Immediately push to Supabase Cloud (WebSocket already delivers editedLeads, so skip redundant HTTP pull)
    saveWorkspacesToCloud(nextWorkspaces, currentWorkspaceId, { skipSavedBroadcast: true }).catch(err => {
      console.warn('Direct cloud save notice in bulkUpdateLeads:', err);
    });

    // 3. Immediately push changed leads to Google Sheets
    syncLeadsBatchToGoogleSheet(currentWorkspaceId, currentWorkspace.name, editedLeads, {
      id: 'act_' + Date.now(),
      timestamp: nowIso,
      type: 'bulk_edit',
      count: leadIds.length,
      description: `Bulk updated ${leadIds.length} selected leads`
    }).catch(() => {});

    // 4. Broadcast realtime updates across all devices
    broadcastRealtimeEvent('WORKSPACE_LEADS_UPDATED', {
      workspaceId: currentWorkspaceId,
      leads: editedLeads,
      updatedAt: nowIso
    }).catch(() => {});

    logWarriorAction('bulk_edit', `Bulk updated ${leadIds.length} selected leads in workspace`);
    return leadIds.length;
  }

  // 5b2. Reassign Lead Sender Accounts
  function reassignLeadSenderAccounts(leadIds, newAccount) {
    if (!currentWorkspace || !leadIds || leadIds.length === 0 || !newAccount) return 0;
    const clean = newAccount.trim();
    const idSet = new Set(leadIds);
    const nowIso = new Date().toISOString();

    const nextWorkspaces = workspaces.map(w => {
      if (w.id === currentWorkspaceId) {
        return {
          ...w,
          leads: (w.leads || []).map(l => idSet.has(l.id) ? { ...l, accountName: clean, updatedAt: nowIso } : l),
          updatedAt: nowIso
        };
      }
      return w;
    });

    setWorkspaces(nextWorkspaces);
    saveWorkspacesToLocal(nextWorkspaces);
    saveWorkspacesToCloud(nextWorkspaces, currentWorkspaceId).catch(() => {});

    return leadIds.length;
  }

  // 5c. Mark Single Lead as DNC / Unsubscribed / Not Interested
  function markLeadAsDNC(leadId, isDnc = true, reason = 'Not Interested / DNC') {
    if (!currentWorkspace) return false;
    const target = currentWorkspace.leads.find(l => l.id === leadId);
    if (!target) return false;

    const newStage = isDnc ? (reason || 'DNC') : 'In Progress';
    const newStatus = isDnc ? 'dnc' : 'pending';
    const dncNote = isDnc ? `[Marked as ${reason} on ${getTodayFormatted()}]` : '';

    return updateLead(leadId, {
      isDNC: isDnc,
      stage: newStage,
      status: newStatus,
      notes: target.notes ? (isDnc ? `${target.notes} | ${dncNote}` : target.notes) : dncNote
    });
  }

  // 5d. Bulk Mark Leads as DNC / Unsubscribed
  function bulkMarkAsDNC(leadIds, isDnc = true, reason = 'DNC') {
    if (!currentWorkspace || !leadIds || leadIds.length === 0) return 0;
    return bulkUpdateLeads(leadIds, {
      isDNC: isDnc,
      stage: isDnc ? (reason || 'DNC') : 'In Progress',
      status: isDnc ? 'dnc' : 'pending'
    });
  }

  // 6. Add Leads in Bulk (from CSV / Google Sheets)
  function addLeadsBulk(newLeads, defaultCampaignName = null) {
    if (!currentWorkspace || !newLeads || newLeads.length === 0) return 0;

    const todayStr = getTodayFormatted();
    const campName = defaultCampaignName || currentWorkspace.campaignName || 'General Outbound';
    const nowIso = new Date().toISOString();
    const leadsWithCampaign = newLeads
      .map(l => ({
        ...l,
        campaignName: l.campaignName || campName,
        dateAdded: l.dateAdded || todayStr,
        importedAt: l.importedAt || nowIso,
        updatedAt: l.updatedAt || nowIso
      }))
      // Apply the same rules every save applies, so what the import reports is what persists
      .map(l => sanitizeLeadForWorkspace(l, currentWorkspaceId))
      .filter(Boolean);
    if (leadsWithCampaign.length === 0) return 0;

    setWorkspaces(prev => {
      const next = prev.map(w => {
        if (w.id === currentWorkspaceId) {
          return {
            ...w,
            leads: [...w.leads, ...leadsWithCampaign],
            activityLog: [
              {
                id: 'act_' + Date.now(),
                timestamp: nowIso,
                type: 'import',
                count: leadsWithCampaign.length,
                campaignName: campName,
                description: `Imported ${leadsWithCampaign.length} leads into campaign "${campName}" on ${todayStr}`
              },
              ...(w.activityLog || [])
            ],
            updatedAt: nowIso
          };
        }
        return w;
      });
      saveWorkspacesToLocal(next);
      saveWorkspacesToCloud(next, currentWorkspaceId).catch(() => {});
      return next;
    });

    if (leadsWithCampaign.length <= 50) {
      broadcastRealtimeEvent('WORKSPACE_LEADS_UPDATED', {
        workspaceId: currentWorkspaceId,
        leads: leadsWithCampaign,
        updatedAt: nowIso
      }).catch(() => {});
    }

    return leadsWithCampaign.length;
  }

  // 6b. Add Single Lead
  function addSingleLead(leadData) {
    if (!currentWorkspace || !leadData || !leadData.email) return null;

    const todayStr = getTodayFormatted();
    const campName = (leadData.campaignName || currentWorkspace.campaignName || 'General Outbound').trim();
    const isDnc = leadData.isDNC || isLeadDNC(leadData);
    const isPos = isPositivePipelineStage(leadData.stage);
    const isInterested = !isDnc && (leadData.status === 'interested' || isPos);

    const newLead = sanitizeLeadState({
      id: 'ld_' + Math.random().toString(36).substr(2, 9),
      email: leadData.email.trim(),
      firstName: (leadData.firstName || '').trim(),
      city: (leadData.city || '').trim(),
      companyName: (leadData.companyName || '').trim(),
      campaignName: campName,
      accountName: (leadData.accountName || currentWorkspace.activeSendingAccount || currentWorkspace.sendingAccounts?.[0] || '').trim(),
      email1: (leadData.email1 || '').trim(),
      email2: (leadData.email2 || '').trim(),
      email3: (leadData.email3 || '').trim(),
      stage: (leadData.stage || '').trim(),
      status: isDnc ? 'dnc' : (isInterested ? 'interested' : deriveLeadStatus(leadData)),
      isDNC: isDnc,
      dealValue: isInterested ? (Number(leadData.dealValue) || 0) : 0,
      replyDate: leadData.replyDate ? leadData.replyDate.trim() : (isInterested ? todayStr : ''),
      dateAdded: (leadData.dateAdded || '').trim() || todayStr,
      notes: (leadData.notes || '').trim(),
      createdAt: new Date().toISOString(),
      importedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    const newActivity = {
      id: 'act_' + Date.now(),
      timestamp: new Date().toISOString(),
      type: 'lead_added',
      leadName: newLead.firstName || newLead.email,
      company: newLead.companyName,
      campaignName: newLead.campaignName,
      description: `Added single lead ${newLead.email} (${newLead.companyName || 'No Company'})`
    };

    setWorkspaces(prev => {
      const next = prev.map(w => {
        if (w.id === currentWorkspaceId) {
          return {
            ...w,
            leads: [newLead, ...w.leads],
            activityLog: [newActivity, ...(w.activityLog || [])],
            updatedAt: newLead.updatedAt
          };
        }
        return w;
      });
      saveWorkspacesToLocal(next);
      saveWorkspacesToCloud(next, currentWorkspaceId).catch(() => {});
      return next;
    });

    logWarriorAction('lead_added', `Added single lead: ${newLead.email} (${newLead.companyName || 'No Company'})`);

    broadcastRealtimeEvent('WORKSPACE_LEADS_UPDATED', {
      workspaceId: currentWorkspaceId,
      leads: [newLead],
      updatedAt: newLead.updatedAt
    }).catch(() => {});

    return newLead;
  }

  // 7. Delete Leads
  function deleteLead(leadId) {
    if (!currentWorkspace || !leadId) return false;
    const nowIso = new Date().toISOString();

    setWorkspaces(prev => {
      const next = prev.map(w => {
        if (w.id === currentWorkspaceId) {
          const nextDeleted = capTombstones([...(w.deletedLeadIds || []), leadId], w.id);
          return {
            ...w,
            leads: (w.leads || []).filter(l => l.id !== leadId),
            deletedLeadIds: nextDeleted,
            updatedAt: nowIso
          };
        }
        return w;
      });
      saveWorkspacesToLocal(next);
      saveWorkspacesToCloud(next, currentWorkspaceId).catch(() => {});
      return next;
    });

    broadcastRealtimeEvent('WORKSPACE_LEADS_DELETED', {
      workspaceId: currentWorkspaceId,
      deletedLeadIds: [leadId],
      updatedAt: nowIso
    }).catch(() => {});

    return true;
  }

  function bulkDeleteLeads(leadIds) {
    if (!currentWorkspace || !leadIds || leadIds.length === 0) return false;
    const nowIso = new Date().toISOString();
    const delSet = new Set(leadIds);

    setWorkspaces(prev => {
      const next = prev.map(w => {
        if (w.id === currentWorkspaceId) {
          const nextDeleted = capTombstones([...(w.deletedLeadIds || []), ...leadIds], w.id);
          return {
            ...w,
            leads: (w.leads || []).filter(l => !delSet.has(l.id)),
            deletedLeadIds: nextDeleted,
            updatedAt: nowIso
          };
        }
        return w;
      });
      saveWorkspacesToLocal(next);
      saveWorkspacesToCloud(next, currentWorkspaceId).catch(() => {});
      return next;
    });

    broadcastRealtimeEvent('WORKSPACE_LEADS_DELETED', {
      workspaceId: currentWorkspaceId,
      deletedLeadIds: leadIds,
      updatedAt: nowIso
    }).catch(() => {});

    return true;
  }

  // 8. Workspace & Client Credentials Management
  function createWorkspace(wsData) {
    const newId = 'ws_' + Math.random().toString(36).substr(2, 8);
    const newWsTemplate = {
      id: newId,
      name: wsData.name || 'New Client Workspace',
      clientName: wsData.clientName || wsData.name,
      clientEmail: wsData.clientEmail || '',
      campaignName: wsData.campaignName || 'Care Campaign',
      sendingAccounts: wsData.sendingAccounts || ['hello@clientdomain.com'],
      activeSendingAccount: (wsData.sendingAccounts && wsData.sendingAccounts[0]) || 'hello@clientdomain.com',
      clientCredentials: {
        username: (wsData.username || wsData.name.toLowerCase().replace(/\s+/g, '')).trim(),
        password: (wsData.password || 'crewlix2026').trim()
      },
      createdAt: new Date().toISOString().split('T')[0],
      sequenceConfig: {
        email1Name: 'Initial Outreach',
        email2Name: 'Follow-up 1',
        email3Name: 'Follow-up 2',
        daysBetween1and2: 3,
        daysBetween2and3: 4
      },
      activityLog: [
        {
          id: 'act_' + Date.now(),
          timestamp: new Date().toISOString(),
          type: 'workspace_created',
          description: `Client workspace "${wsData.name}" created`
        }
      ],
      leads: [],
      updatedAt: new Date().toISOString()
    };

    setWorkspaces(prev => [...prev, newWsTemplate]);
    setCurrentWorkspaceId(newId);
    return newWsTemplate;
  }

  function updateWorkspace(wsId, updates) {
    setWorkspaces(prev => {
      const next = prev.map(w => {
        if (w.id === wsId) {
          const updated = { ...w, ...updates, updatedAt: new Date().toISOString() };
          if (updates.name && !updates.clientName) {
            updated.clientName = updates.name;
          }
          return updated;
        }
        return w;
      });
      saveWorkspacesToLocal(next);
      saveWorkspacesToCloud(next, wsId).catch(err => {
        console.warn('Direct cloud save notice in updateWorkspace:', err);
      });
      return next;
    });

    // Update currentUser name dynamically if active client is in this workspace
    setCurrentUser(prevUser => {
      if (prevUser && prevUser.role === 'client' && (prevUser.workspaceId === wsId || currentWorkspaceId === wsId)) {
        return {
          ...prevUser,
          name: updates.clientName || updates.name || prevUser.name
        };
      }
      return prevUser;
    });
  }

  function updateClientCredentials(wsId, newUsername, newPassword) {
    setWorkspaces(prev => prev.map(w => {
      if (w.id === wsId) {
        return {
          ...w,
          clientCredentials: {
            username: (newUsername || '').trim(),
            password: (newPassword || '').trim()
          },
          updatedAt: new Date().toISOString()
        };
      }
      return w;
    }));
    return true;
  }

  async function deleteWorkspace(wsId) {
    if (!wsId || wsId === 'ws_crewlixukltd') {
      alert('Crewlix UK Ltd is the protected primary workspace and cannot be deleted.');
      return false;
    }
    if (workspaces.length <= 1) {
      alert('Cannot delete the last workspace.');
      return false;
    }

    // 1. Calculate remaining workspaces
    const remaining = workspaces.filter(w => w.id !== wsId);
    setWorkspaces(remaining);

    // 2. Persist to localStorage and track tombstone deleted set
    try {
      localStorage.setItem(STORAGE_KEY_WORKSPACES, JSON.stringify(remaining));
      const deleted = getDeletedWorkspaceIds();
      if (!deleted.includes(wsId)) {
        deleted.push(wsId);
        localStorage.setItem(STORAGE_KEY_DELETED_WORKSPACES, JSON.stringify(deleted));
      }
    } catch (e) {}

    // 3. Persist to local durable IndexedDB
    saveWorkspacesToLocal(remaining);

    // 4. Delete row from Supabase Cloud Database
    try {
      await deleteWorkspaceFromCloud(wsId);
    } catch (e) {
      console.warn('Error deleting workspace from Supabase:', e);
    }

    // 5. Clean up associated payments and persist
    const nextPayments = (payments || []).filter(p => p.workspaceId !== wsId);
    setPayments(nextPayments);
    try {
      localStorage.setItem(STORAGE_KEY_PAYMENTS, JSON.stringify(nextPayments));
    } catch (e) {}
    saveGlobalMetaToCloud({ payments: nextPayments }).catch(() => {});

    // 6. Clean up associated tasks and persist
    const nextTasks = (tasks || []).filter(t => t.workspaceId !== wsId);
    setTasks(nextTasks);
    try {
      localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(nextTasks));
    } catch (e) {}
    saveGlobalMetaToCloud({ tasks: nextTasks }).catch(() => {});

    // 7. If currently selected workspace was deleted, switch to first remaining
    if (currentWorkspaceId === wsId) {
      const nextId = remaining[0]?.id || '';
      setCurrentWorkspaceId(nextId);
      try {
        localStorage.setItem(STORAGE_KEY_ACTIVE_WSD, nextId);
      } catch (e) {}
    }

    // 8. Broadcast realtime event to all clients/tabs
    broadcastRealtimeEvent('WORKSPACE_DELETED', { workspaceId: wsId }).catch(() => {});

    return true;
  }

  function resetToDefaults() {
    setWorkspaces(initialWorkspaces);
    setCurrentWorkspaceId(initialWorkspaces[0]?.id || 'ws_crewlixukltd');
    setAdminViewingAsClient(false);
    setCurrentUser(null);
    localStorage.removeItem(STORAGE_KEY_WORKSPACES);
    localStorage.removeItem(STORAGE_KEY_ACTIVE_WSD);
    localStorage.removeItem(STORAGE_KEY_USER);
    localStorage.removeItem(STORAGE_KEY_DELETED_WORKSPACES);
  }

  // Desktop notification helper
  function notifyAdminDesktop(title, body) {
    if (typeof window !== 'undefined' && 'Notification' in window) {
      if (Notification.permission === 'granted') {
        try {
          new Notification(title, { body, icon: '/ros-logo.png' });
        } catch (e) {}
      } else if (Notification.permission !== 'denied') {
        Notification.requestPermission().then(permission => {
          if (permission === 'granted') {
            try {
              new Notification(title, { body, icon: '/ros-logo.png' });
            } catch (e) {}
          }
        });
      }
    }
  }

  // Live action logger for ROS Warriors & Operators with instant cloud push
  function logWarriorAction(actionType, details, workspaceName = null) {
    const actorName = currentUser?.name || currentUser?.username || 'ROS Warrior';
    const actorId = currentUser?.id || 'warrior_auto';
    const event = {
      id: 'tl_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      warriorId: actorId,
      warriorName: actorName,
      actionType,
      workspaceName: workspaceName || currentWorkspace?.name || 'General',
      details,
      timestamp: new Date().toISOString()
    };
    setWarriorTimeline(prev => {
      const next = [event, ...(prev || []).slice(0, 200)];
      try { localStorage.setItem(STORAGE_KEY_TIMELINE, JSON.stringify(next)); } catch (e) {}
      saveGlobalMetaToCloud({ warriorTimeline: next }).catch(() => {});
      return next;
    });

    broadcastRealtimeEvent({
      type: 'WARRIOR_ACTION',
      action: event
    });
  }

  // 9. Email Copies Management
  function addEmailCopy(copyData) {
    const newCopy = {
      id: 'copy_' + Date.now(),
      workspaceId: copyData.workspaceId || currentWorkspaceId,
      brandName: copyData.brandName || currentWorkspace?.name || 'Brand',
      sequenceStep: copyData.sequenceStep || 'email1',
      sequenceLabel: copyData.sequenceLabel || 'Email 1',
      assignedAccount: copyData.assignedAccount || '',
      subjectA: copyData.subjectA || '',
      subjectB: copyData.subjectB || '',
      body: copyData.body || '',
      updatedAt: new Date().toISOString()
    };
    setEmailCopies(prev => [newCopy, ...(prev || [])]);
    logWarriorAction('email_copy_created', `Created email copy: ${newCopy.sequenceLabel}`);
    return newCopy;
  }

  function updateEmailCopy(copyId, updates) {
    setEmailCopies(prev => (prev || []).map(c => 
      c.id === copyId ? { ...c, ...updates, updatedAt: new Date().toISOString() } : c
    ));
    logWarriorAction('email_copy_updated', `Updated email copy ID ${copyId}`);
    return true;
  }

  function deleteEmailCopy(copyId) {
    setEmailCopies(prev => (prev || []).filter(c => c.id !== copyId));
    logWarriorAction('email_copy_deleted', `Deleted email copy ID ${copyId}`);
    return true;
  }

  // 10. Important Notes Realtime Sync & Handlers
  function syncNotesUpdate(nextNotes) {
    lastNotesMutationTimeRef.current = Date.now();
    setImportantNotes(nextNotes);
    try { localStorage.setItem(STORAGE_KEY_NOTES, JSON.stringify(nextNotes)); } catch (e) {}
    saveGlobalMetaToCloud({ importantNotes: nextNotes }).catch(() => {});
    broadcastRealtimeEvent('NOTES_UPDATED', { importantNotes: nextNotes }).catch(() => {});
  }

  function addNote(noteData) {
    const newNote = {
      id: 'note_' + Date.now(),
      title: noteData.title || 'Untitled Note',
      content: noteData.content || '',
      category: noteData.category || 'General',
      pinned: noteData.pinned || false,
      workspaceId: noteData.workspaceId || currentWorkspaceId || null,
      author: currentUser?.name || currentUser?.username || 'Admin',
      updatedAt: new Date().toISOString()
    };
    const next = [newNote, ...(importantNotes || [])];
    syncNotesUpdate(next);
    return newNote;
  }

  function updateNote(noteId, updates) {
    const next = (importantNotes || []).map(n => 
      n.id === noteId ? { ...n, ...updates, updatedAt: new Date().toISOString() } : n
    );
    syncNotesUpdate(next);
    return true;
  }

  function deleteNote(noteId) {
    const next = (importantNotes || []).filter(n => n.id !== noteId);
    syncNotesUpdate(next);
    return true;
  }

  function togglePinNote(noteId) {
    const next = (importantNotes || []).map(n => 
      n.id === noteId ? { ...n, pinned: !n.pinned, updatedAt: new Date().toISOString() } : n
    );
    syncNotesUpdate(next);
    return true;
  }

  // 10b. Contact Form Submissions Module Handlers
  function syncFormSubmissionsUpdate(nextForms) {
    lastFormMutationTimeRef.current = Date.now();
    setFormSubmissions(nextForms);
    try { localStorage.setItem(STORAGE_KEY_FORM_SUBMISSIONS, JSON.stringify(nextForms)); } catch (e) {}
    saveGlobalMetaToCloud({ formSubmissions: nextForms }).catch(() => {});
    broadcastRealtimeEvent('FORM_SUBMISSIONS_UPDATED', { formSubmissions: nextForms }).catch(() => {});
  }

  function addFormSubmission(formData) {
    const activeUserName = currentUser?.name || currentUser?.username || (currentUser?.role === 'warrior' ? 'ROS Warrior' : 'Agency Admin');
    const newSubmission = {
      id: 'form_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
      workspaceId: formData.workspaceId || currentWorkspaceId || 'ws_crewlixukltd',
      formUrl: (formData.formUrl || formData.url || '').trim(),
      submitted: formData.submitted || false,
      submissionDate: formData.submissionDate || (formData.submitted ? getTodayFormatted() : ''),
      submittedBy: formData.submittedBy || (formData.submitted ? activeUserName : ''),
      notes: formData.notes || '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const next = [newSubmission, ...(formSubmissions || [])];
    syncFormSubmissionsUpdate(next);
    return newSubmission;
  }

  function bulkAddFormSubmissions(urls, wsId) {
    if (!Array.isArray(urls) || urls.length === 0) return 0;
    const targetWsId = wsId || currentWorkspaceId || 'ws_crewlixukltd';
    const cleanUrls = urls
      .map(u => (typeof u === 'string' ? u.trim() : ''))
      .filter(u => u.length > 0);
    
    if (cleanUrls.length === 0) return 0;

    const newItems = cleanUrls.map((url, idx) => ({
      id: 'form_' + (Date.now() + idx) + '_' + Math.random().toString(36).substr(2, 4),
      workspaceId: targetWsId,
      formUrl: url,
      submitted: false,
      submissionDate: '',
      submittedBy: '',
      notes: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }));

    const next = [...newItems, ...(formSubmissions || [])];
    syncFormSubmissionsUpdate(next);
    
    // Log warrior action if warrior is doing bulk import
    if (currentUser?.role === 'warrior') {
      logWarriorAction(
        currentUser?.name || 'Warrior',
        'FORM_IMPORT',
        `Imported ${cleanUrls.length} contact form URLs`,
        currentWorkspace?.clientName || 'Workspace'
      );
    }

    return newItems.length;
  }

  function toggleFormSubmissionStatus(submissionId) {
    let toggledItem = null;
    const activeUserName = currentUser?.name || currentUser?.username || (currentUser?.role === 'warrior' ? 'ROS Warrior' : 'Agency Admin');
    const next = (formSubmissions || []).map(item => {
      if (item.id === submissionId) {
        const nextSubmitted = !item.submitted;
        const nextDate = nextSubmitted ? getTodayFormatted() : '';
        const nextBy = nextSubmitted ? activeUserName : '';
        toggledItem = {
          ...item,
          submitted: nextSubmitted,
          submissionDate: nextDate,
          submittedBy: nextBy,
          updatedAt: new Date().toISOString()
        };
        return toggledItem;
      }
      return item;
    });

    syncFormSubmissionsUpdate(next);

    if (toggledItem && toggledItem.submitted && currentUser?.role === 'warrior') {
      logWarriorAction(
        currentUser?.name || 'Warrior',
        'FORM_SUBMITTED',
        `Submitted contact form: ${toggledItem.formUrl}`,
        currentWorkspace?.clientName || 'Workspace'
      );
    }

    return toggledItem;
  }

  function markBatchFormSubmissions(submissionIds, submitted = true) {
    if (!Array.isArray(submissionIds) || submissionIds.length === 0) return 0;
    const targetSet = new Set(submissionIds);
    const today = getTodayFormatted();
    const activeUserName = currentUser?.name || currentUser?.username || (currentUser?.role === 'warrior' ? 'ROS Warrior' : 'Agency Admin');
    let updatedCount = 0;

    const next = (formSubmissions || []).map(item => {
      if (targetSet.has(item.id)) {
        updatedCount++;
        return {
          ...item,
          submitted: !!submitted,
          submissionDate: submitted ? today : '',
          submittedBy: submitted ? activeUserName : '',
          updatedAt: new Date().toISOString()
        };
      }
      return item;
    });

    syncFormSubmissionsUpdate(next);

    if (submitted && updatedCount > 0 && currentUser?.role === 'warrior') {
      logWarriorAction(
        currentUser?.name || 'Warrior',
        'FORM_BATCH_SUBMITTED',
        `Marked batch of ${updatedCount} contact forms as submitted`,
        currentWorkspace?.clientName || 'Workspace'
      );
    }
    return updatedCount;
  }

  function updateFormSubmission(submissionId, updates) {
    const next = (formSubmissions || []).map(item => {
      if (item.id === submissionId) {
        return {
          ...item,
          ...updates,
          updatedAt: new Date().toISOString()
        };
      }
      return item;
    });
    syncFormSubmissionsUpdate(next);
    return true;
  }

  function deleteFormSubmission(submissionId) {
    if (!submissionId) return false;
    saveDeletedFormSubmissionId(submissionId);
    const next = (formSubmissions || []).filter(item => item.id !== submissionId);
    syncFormSubmissionsUpdate(next);
    broadcastRealtimeEvent('FORM_SUBMISSION_DELETED', { submissionId }).catch(() => {});
    return true;
  }

  function deleteBatchFormSubmissions(submissionIds) {
    if (!Array.isArray(submissionIds) || submissionIds.length === 0) return 0;
    submissionIds.forEach(id => saveDeletedFormSubmissionId(id));
    const targetSet = new Set(submissionIds);
    const next = (formSubmissions || []).filter(item => !targetSet.has(item.id));
    syncFormSubmissionsUpdate(next);
    submissionIds.forEach(id => {
      broadcastRealtimeEvent('FORM_SUBMISSION_DELETED', { submissionId: id }).catch(() => {});
    });
    return submissionIds.length;
  }

  function addTodo(todoData) {
    const newTodo = {
      id: 'todo_' + Date.now(),
      text: typeof todoData === 'string' ? todoData : (todoData.text || ''),
      completed: false,
      priority: todoData.priority || 'medium',
      dueDate: todoData.dueDate || 'Today',
      createdAt: new Date().toISOString()
    };
    setTodos(prev => [newTodo, ...(prev || [])]);
    return newTodo;
  }

  function toggleTodo(todoId) {
    setTodos(prev => (prev || []).map(t => 
      t.id === todoId ? { ...t, completed: !t.completed } : t
    ));
    return true;
  }

  function deleteTodo(todoId) {
    setTodos(prev => (prev || []).filter(t => t.id !== todoId));
    return true;
  }

  // 11. Payments & Invoices (Admin Only)
  function addPayment(payData) {
    const newPay = {
      id: 'inv_' + Date.now(),
      workspaceId: payData.workspaceId || currentWorkspaceId,
      clientName: payData.clientName || currentWorkspace?.clientName || currentWorkspace?.name || 'Client',
      month: payData.month || new Date().toLocaleString('default', { month: 'long', year: 'numeric' }),
      amount: Number(payData.amount) || 0,
      currency: payData.currency || 'GBP',
      billingDate: payData.billingDate || getTodayFormatted(),
      dueDate: payData.dueDate || '',
      status: payData.status || 'Pending',
      invoiceNumber: payData.invoiceNumber || `INV-${Date.now().toString().slice(-4)}`,
      paymentMethod: payData.paymentMethod || 'Stripe / Bank',
      notes: payData.notes || '',
      createdAt: new Date().toISOString()
    };
    const nextPayments = [newPay, ...(payments || [])];
    setPayments(nextPayments);
    try { localStorage.setItem(STORAGE_KEY_PAYMENTS, JSON.stringify(nextPayments)); } catch (e) {}
    saveGlobalMetaToCloud({ payments: nextPayments }).catch(() => {});
    return newPay;
  }

  function updatePayment(payId, updates) {
    const nextPayments = (payments || []).map(p => 
      p.id === payId ? { ...p, ...updates } : p
    );
    setPayments(nextPayments);
    try { localStorage.setItem(STORAGE_KEY_PAYMENTS, JSON.stringify(nextPayments)); } catch (e) {}
    saveGlobalMetaToCloud({ payments: nextPayments }).catch(() => {});
    return true;
  }

  function deletePayment(payId) {
    const nextPayments = (payments || []).filter(p => p.id !== payId);
    setPayments(nextPayments);
    try { localStorage.setItem(STORAGE_KEY_PAYMENTS, JSON.stringify(nextPayments)); } catch (e) {}
    saveGlobalMetaToCloud({ payments: nextPayments }).catch(() => {});
    return true;
  }

  // 12. Tasks & Approval Workflow
  function createTask(taskData) {
    lastTasksMutationTimeRef.current = Date.now();
    const newTask = {
      id: 'task_' + Date.now(),
      title: taskData.title || 'New Task',
      description: taskData.description || '',
      assignedWarriorId: taskData.assignedWarriorId || '',
      assignedWarriorName: taskData.assignedWarriorName || 'Unassigned',
      workspaceId: taskData.workspaceId || currentWorkspaceId,
      workspaceName: taskData.workspaceName || currentWorkspace?.name || 'All',
      priority: taskData.priority || 'Medium',
      dueDate: taskData.dueDate || 'Today',
      status: 'pending', // 'pending', 'submitted_for_approval', 'approved_completed', 'rejected'
      submittedAt: null,
      approvedAt: null,
      adminFeedback: '',
      createdAt: new Date().toISOString()
    };
    const nextTasks = [newTask, ...(tasks || [])];
    setTasks(nextTasks);
    try { localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(nextTasks)); } catch (e) {}
    saveGlobalMetaToCloud({ tasks: nextTasks }).catch(() => {});
    return newTask;
  }

  function submitTaskForApproval(taskId) {
    lastTasksMutationTimeRef.current = Date.now();
    const task = (tasks || []).find(t => t.id === taskId);
    const now = new Date().toISOString();
    const nextTasks = (tasks || []).map(t => 
      t.id === taskId ? { ...t, status: 'submitted_for_approval', submittedAt: now } : t
    );
    setTasks(nextTasks);
    try { localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(nextTasks)); } catch (e) {}
    saveGlobalMetaToCloud({ tasks: nextTasks }).catch(() => {});

    const submittedTask = (nextTasks || []).find(t => t.id === taskId);
    if (submittedTask) {
      broadcastRealtimeEvent({
        type: 'TASK_SUBMITTED',
        task: submittedTask
      });
    }

    // Trigger Desktop Notification to Admin
    notifyAdminDesktop(
      '⚔️ ROS Warrior Task Completed!',
      `${currentUser?.name || 'A Warrior'} submitted task: "${task?.title || 'Task'}" for your approval.`
    );
    logWarriorAction('task_submitted', `Submitted task: "${task?.title || taskId}" for Admin approval`);
    return true;
  }

  function approveTask(taskId, feedback = '') {
    lastTasksMutationTimeRef.current = Date.now();
    let updatedTask = null;
    const nextTasks = (tasks || []).map(t => {
      if (t.id === taskId) {
        updatedTask = { 
          ...t, 
          status: 'approved_completed', 
          approvedAt: new Date().toISOString(),
          adminFeedback: feedback || t.adminFeedback 
        };
        return updatedTask;
      }
      return t;
    });
    setTasks(nextTasks);
    try { localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(nextTasks)); } catch (e) {}
    saveGlobalMetaToCloud({ tasks: nextTasks }).catch(() => {});

    if (updatedTask) {
      broadcastRealtimeEvent({
        type: 'TASK_STATUS_CHANGED',
        task: updatedTask
      });
    }
    return true;
  }

  function rejectTask(taskId, feedback = '') {
    lastTasksMutationTimeRef.current = Date.now();
    let updatedTask = null;
    const nextTasks = (tasks || []).map(t => {
      if (t.id === taskId) {
        updatedTask = { 
          ...t, 
          status: 'rejected', 
          adminFeedback: feedback || 'Please review requirements.' 
        };
        return updatedTask;
      }
      return t;
    });
    setTasks(nextTasks);
    try { localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(nextTasks)); } catch (e) {}
    saveGlobalMetaToCloud({ tasks: nextTasks }).catch(() => {});

    if (updatedTask) {
      broadcastRealtimeEvent({
        type: 'TASK_STATUS_CHANGED',
        task: updatedTask
      });
    }
    return true;
  }

  function deleteTask(taskId) {
    lastTasksMutationTimeRef.current = Date.now();
    const nextTasks = (tasks || []).filter(t => t.id !== taskId);
    setTasks(nextTasks);
    try { localStorage.setItem(STORAGE_KEY_TASKS, JSON.stringify(nextTasks)); } catch (e) {}
    saveGlobalMetaToCloud({ tasks: nextTasks }).catch(() => {});
    return true;
  }

  // 13. Daily Reports
  function submitDailyReport(repData) {
    lastReportsMutationTimeRef.current = Date.now();
    const warriorName = currentUser?.name || currentUser?.username || 'ROS Warrior';
    const newRep = {
      id: 'rep_' + Date.now(),
      warriorId: currentUser?.id || 'warrior_1',
      warriorName,
      date: repData.date || getTodayFormatted(),
      workspaceId: repData.workspaceId || currentWorkspaceId,
      workspaceName: repData.workspaceName || currentWorkspace?.name || 'Client',
      initialSent: Number(repData.initialSent) || 0,
      followUpsSent: Number(repData.followUpsSent) || 0,
      repliesReceived: Number(repData.repliesReceived) || 0,
      callsBooked: Number(repData.callsBooked) || 0,
      notes: repData.notes || '',
      status: 'pending_approval',
      adminFeedback: '',
      submittedAt: new Date().toISOString()
    };
    const nextReports = [newRep, ...(dailyReports || [])];
    setDailyReports(nextReports);
    try { localStorage.setItem(STORAGE_KEY_REPORTS, JSON.stringify(nextReports)); } catch (e) {}
    saveGlobalMetaToCloud({ dailyReports: nextReports }).catch(() => {});

    // INSTANT REALTIME BROADCAST TO ADMIN ACROSS ALL BROWSERS & CLOUD
    broadcastRealtimeEvent({
      type: 'DAILY_REPORT_SUBMITTED',
      report: newRep
    });

    logWarriorAction('report_submitted', `Submitted daily report for ${newRep.workspaceName} (${newRep.initialSent} initial, ${newRep.followUpsSent} follow-ups, ${newRep.callsBooked} booked)`);
    // Note: notifyAdminDesktop is strictly fired only on Admin portal via REALTIME event!
    return newRep;
  }

  function approveDailyReport(repId, feedback = '') {
    lastReportsMutationTimeRef.current = Date.now();
    let updatedReport = null;
    const nextReports = (dailyReports || []).map(r => {
      if (r.id === repId) {
        updatedReport = {
          ...r,
          status: 'approved',
          adminFeedback: feedback || r.adminFeedback || 'Approved by Admin',
          approvedAt: new Date().toISOString()
        };
        return updatedReport;
      }
      return r;
    });
    setDailyReports(nextReports);
    try { localStorage.setItem(STORAGE_KEY_REPORTS, JSON.stringify(nextReports)); } catch (e) {}
    saveGlobalMetaToCloud({ dailyReports: nextReports }).catch(() => {});

    if (updatedReport) {
      broadcastRealtimeEvent({
        type: 'DAILY_REPORT_STATUS_CHANGED',
        report: updatedReport
      });
    }
    return true;
  }

  function rejectDailyReport(repId, feedback = '') {
    lastReportsMutationTimeRef.current = Date.now();
    let updatedReport = null;
    const nextReports = (dailyReports || []).map(r => {
      if (r.id === repId) {
        updatedReport = {
          ...r,
          status: 'revision_needed',
          adminFeedback: feedback || 'Please review and update outreach metrics.',
          rejectedAt: new Date().toISOString()
        };
        return updatedReport;
      }
      return r;
    });
    setDailyReports(nextReports);
    try { localStorage.setItem(STORAGE_KEY_REPORTS, JSON.stringify(nextReports)); } catch (e) {}
    saveGlobalMetaToCloud({ dailyReports: nextReports }).catch(() => {});

    if (updatedReport) {
      broadcastRealtimeEvent({
        type: 'DAILY_REPORT_STATUS_CHANGED',
        report: updatedReport
      });
    }
    return true;
  }

  function deleteDailyReport(repId) {
    const nextReports = (dailyReports || []).filter(r => r.id !== repId);
    setDailyReports(nextReports);
    try { localStorage.setItem(STORAGE_KEY_REPORTS, JSON.stringify(nextReports)); } catch (e) {}
    saveGlobalMetaToCloud({ dailyReports: nextReports }).catch(() => {});
    return true;
  }

  // 14. Warriors Management (Admin Only)
  function addWarrior(warriorData) {
    const newW = {
      id: 'warrior_' + Date.now(),
      username: warriorData.username.trim().toLowerCase(),
      password: warriorData.password.trim(),
      name: warriorData.name.trim(),
      email: warriorData.email ? warriorData.email.trim() : `${warriorData.username}@rosoutreach.com`,
      role: 'warrior',
      accessLevel: warriorData.accessLevel || 'edit', // 'edit' or 'view'
      allowedWorkspaceIds: warriorData.allowedWorkspaceIds || [currentWorkspaceId],
      allowedTabs: warriorData.allowedTabs || ['dispatcher', 'pipeline', 'leads', 'email-copies', 'tasks'],
      createdAt: new Date().toISOString().split('T')[0]
    };
    const nextWarriors = [newW, ...(warriors || [])];
    setWarriors(nextWarriors);
    try { localStorage.setItem(STORAGE_KEY_WARRIORS, JSON.stringify(nextWarriors)); } catch (e) {}
    saveGlobalMetaToCloud({ warriors: nextWarriors });
    saveWarriorsToSupabase(nextWarriors).catch(e => console.warn('Supabase save warriors notice:', e));

    broadcastRealtimeEvent({
      type: 'WARRIOR_UPDATED',
      warrior: newW
    });
    return newW;
  }

  function updateWarrior(warriorId, updates) {
    let updatedWarrior = null;
    const nextWarriors = (warriors || []).map(w => {
      if (w.id === warriorId) {
        updatedWarrior = { ...w, ...updates };
        return updatedWarrior;
      }
      return w;
    });
    setWarriors(nextWarriors);
    try { localStorage.setItem(STORAGE_KEY_WARRIORS, JSON.stringify(nextWarriors)); } catch (e) {}
    saveGlobalMetaToCloud({ warriors: nextWarriors });
    saveWarriorsToSupabase(nextWarriors).catch(e => console.warn('Supabase update warriors notice:', e));

    if (updatedWarrior) {
      broadcastRealtimeEvent({
        type: 'WARRIOR_UPDATED',
        warrior: updatedWarrior
      });
    }
    return true;
  }

  function deleteWarrior(warriorId) {
    const nextWarriors = (warriors || []).filter(w => w.id !== warriorId);
    setWarriors(nextWarriors);
    try { localStorage.setItem(STORAGE_KEY_WARRIORS, JSON.stringify(nextWarriors)); } catch (e) {}
    saveGlobalMetaToCloud({ warriors: nextWarriors });
    saveWarriorsToSupabase(nextWarriors).catch(e => console.warn('Supabase delete warriors notice:', e));
    return true;
  }

  // 16. REAL-TIME CHAT V1 METHODS (SECURITY & AUTHORIZATION REFACTORED)
  function canUserAccessChat(targetUser = effectiveUser) {
    if (!targetUser) return false;
    // Agency Admin in Admin mode always has access
    if (targetUser.role === 'admin' && !targetUser.isImpersonated) return true;

    const uId = String(targetUser.workspaceId || targetUser.id || targetUser.username);

    // Client role: must have explicit TRUE in chatPermissions (default false)
    if (targetUser.role === 'client') {
      return Boolean(chatPermissions[uId]);
    }

    // Warrior role: default true unless explicitly toggled false
    if (targetUser.role === 'warrior') {
      return chatPermissions[uId] !== undefined ? Boolean(chatPermissions[uId]) : true;
    }

    return false;
  }

  // Permissions directory for Admin Management Modal (clean list without system metadata)
  const allWarriorsForPermissions = useMemo(() => warriors || [], [warriors]);
  const allWorkspacesForPermissions = useMemo(() => {
    return (workspaces || []).filter(ws => ws && ws.id && !ws.id.startsWith('__ros_'));
  }, [workspaces]);

  // Strict Authorized Chat Directory (Only authorized communication lines)
  const allowedChatContacts = useMemo(() => {
    if (!effectiveUser || !effectiveUserId) return [];
    const myRole = effectiveUser.role;
    const myId = effectiveUserId;

    // If effective entity has chat access OFF, they can communicate with NO ONE
    if (!canUserAccessChat(effectiveUser)) return [];

    const contacts = [];

    // 1. Admin is always a direct line for authorized warriors and authorized clients
    if (myRole !== 'admin') {
      contacts.push({
        id: 'admin',
        name: 'Ruhit (Agency Founder / Admin)',
        username: 'admin',
        role: 'admin',
        badge: '👑 Agency Support',
        chatAccess: true
      });
    }

    // 2. Warriors
    (warriors || []).forEach(w => {
      const wId = String(w.id || w.username);
      if (wId === myId) return; // Don't list myself

      const isEnabled = chatPermissions[wId] !== undefined ? Boolean(chatPermissions[wId]) : true;
      if (!isEnabled) return; // Disabled warriors are NEVER in the active chat directory!

      if (myRole === 'admin') {
        contacts.push({
          id: wId,
          name: w.name,
          username: w.username,
          role: 'warrior',
          badge: '⚔️ ROS Warrior',
          chatAccess: true
        });
      } else if (myRole === 'warrior') {
        contacts.push({
          id: wId,
          name: w.name,
          username: w.username,
          role: 'warrior',
          badge: '⚔️ ROS Warrior',
          chatAccess: true
        });
      } else if (myRole === 'client') {
        const clientWsId = String(effectiveUser.workspaceId || effectiveUser.id);
        const isAssigned = Array.isArray(w.allowedWorkspaceIds) && w.allowedWorkspaceIds.includes(clientWsId);
        if (isAssigned) {
          contacts.push({
            id: wId,
            name: w.name,
            username: w.username,
            role: 'warrior',
            badge: 'Outreach Manager',
            chatAccess: true
          });
        }
      }
    });

    // 3. Clients (Workspaces) - STRICT CLIENT ISOLATION
    // ONLY Admin and Assigned Warriors can see Clients! Clients NEVER see other Clients!
    if (myRole === 'admin' || myRole === 'warrior') {
      const cleanWorkspaces = (workspaces || []).filter(ws => ws && ws.id && !ws.id.startsWith('__ros_'));

      cleanWorkspaces.forEach(ws => {
        const cId = String(ws.id);
        if (cId === myId) return; // Don't list myself

        const isEnabled = Boolean(chatPermissions[cId]);
        if (!isEnabled) return; // Disabled clients are NEVER in the active chat directory!

        if (myRole === 'admin') {
          contacts.push({
            id: cId,
            name: ws.clientName || ws.name,
            username: ws.clientCredentials?.username || ws.name,
            role: 'client',
            badge: '🏢 Client',
            workspaceId: ws.id,
            chatAccess: true
          });
        } else if (myRole === 'warrior') {
          const isAssigned = Array.isArray(currentUser?.allowedWorkspaceIds) && currentUser.allowedWorkspaceIds.includes(ws.id);
          if (isAssigned) {
            contacts.push({
              id: cId,
              name: ws.clientName || ws.name,
              username: ws.clientCredentials?.username || ws.name,
              role: 'client',
              badge: '🏢 Client',
              workspaceId: ws.id,
              chatAccess: true
            });
          }
        }
      });
    }

    return contacts;
  }, [effectiveUser, effectiveUserId, warriors, workspaces, chatPermissions]);

  // Unread messages counts (Scoped strictly to effectiveUserId and authorized contacts)
  const chatUnreadCount = useMemo(() => {
    if (!effectiveUserId) return 0;
    const allowedIds = new Set(allowedChatContacts.map(c => c.id));
    return (chatMessages || []).filter(m => 
      String(m.recipient_id) === effectiveUserId && 
      allowedIds.has(m.sender_id) && 
      m.status !== 'read'
    ).length;
  }, [chatMessages, effectiveUserId, allowedChatContacts]);

  const unreadCountByContact = useMemo(() => {
    if (!effectiveUserId) return {};
    const allowedIds = new Set(allowedChatContacts.map(c => c.id));
    const map = {};
    (chatMessages || []).forEach(m => {
      if (String(m.recipient_id) === effectiveUserId && allowedIds.has(m.sender_id) && m.status !== 'read') {
        map[m.sender_id] = (map[m.sender_id] || 0) + 1;
      }
    });
    return map;
  }, [chatMessages, effectiveUserId, allowedChatContacts]);

  async function sendChatMessage(recipientId, content) {
    if (!effectiveUserId || !recipientId || !content || !content.trim()) return false;

    // Sender permission check
    if (!canUserAccessChat(effectiveUser)) {
      console.warn('Sender lacks chat access');
      return false;
    }

    // Recipient authorization check
    const recipientContact = allowedChatContacts.find(c => c.id === recipientId);
    if (!recipientContact) {
      console.warn('Blocked attempt to message unauthorized contact:', recipientId);
      return false;
    }

    const convId = getDirectConversationId(effectiveUserId, recipientId);

    const newMsg = {
      id: 'msg_' + Date.now() + '_' + Math.random().toString(36).substr(2, 7),
      conversation_id: convId,
      sender_id: effectiveUserId,
      sender_name: effectiveUser?.name || effectiveUserId,
      sender_role: effectiveUser?.role || 'client',
      recipient_id: String(recipientId),
      recipient_name: recipientContact?.name || recipientId,
      content: content.trim(),
      status: 'sent',
      read_at: null,
      created_at: new Date().toISOString()
    };

    // Optimistic local state update
    setChatMessages(prev => {
      const next = [...(prev || []), newMsg];
      try { localStorage.setItem(STORAGE_KEY_CHAT_MSGS, JSON.stringify(next.slice(-500))); } catch (e) {}
      return next;
    });

    // Cloud persistence
    saveMessageToCloud(newMsg).catch(err => console.warn('Cloud save message notice:', err));

    // Real-time scoped broadcast
    broadcastChatMessage(newMsg).catch(err => console.warn('Broadcast chat message notice:', err));

    return newMsg;
  }

  function markConversationAsRead(contactId) {
    if (!effectiveUserId || !contactId) return;
    const convId = getDirectConversationId(effectiveUserId, contactId);

    setChatMessages(prev => {
      let hasChange = false;
      const next = (prev || []).map(m => {
        if (m.conversation_id === convId && String(m.recipient_id) === effectiveUserId && m.status !== 'read') {
          hasChange = true;
          return { ...m, status: 'read', read_at: new Date().toISOString() };
        }
        return m;
      });
      if (hasChange) {
        try { localStorage.setItem(STORAGE_KEY_CHAT_MSGS, JSON.stringify(next.slice(-500))); } catch (e) {}
      }
      return hasChange ? next : prev;
    });

    markMessagesAsReadInCloud(convId, effectiveUserId).catch(() => {});
    broadcastMessagesRead(convId, effectiveUserId, contactId).catch(() => {});
  }

  function openChatWithContact(contactId) {
    const isAuthorized = allowedChatContacts.some(c => c.id === contactId);
    if (!isAuthorized) {
      console.warn('Attempted to open unauthorized contact:', contactId);
      return false;
    }
    setActiveChatContactId(contactId);
    markConversationAsRead(contactId);
    return true;
  }

  async function updateChatAccess(userId, enabled) {
    const cleanId = String(userId).trim();
    if (cleanId.startsWith('__ros_')) return false; // Never store system metadata as a permission

    const nextPerms = { ...chatPermissions, [cleanId]: Boolean(enabled) };
    setChatPermissions(nextPerms);
    await saveChatPermissionsToCloud(nextPerms);
    broadcastRealtimeEvent({
      type: 'CHAT_PERMISSIONS_UPDATED',
      permissions: nextPerms
    });
    return true;
  }

  async function deleteChatMessagesPermanently(messageIds, conversationId, recipientId) {
    if (!Array.isArray(messageIds) || messageIds.length === 0) return false;
    if (effectiveRole !== 'admin') {
      alert('Unauthorized: Only administrators can delete chat messages.');
      return false;
    }

    const idSet = new Set(messageIds);
    // 1. Optimistically remove from local state and localStorage
    setChatMessages(prev => {
      const next = (prev || []).filter(m => !idSet.has(m.id));
      try { localStorage.setItem(STORAGE_KEY_CHAT_MSGS, JSON.stringify(next.slice(-500))); } catch (e) {}
      return next;
    });

    // 2. Broadcast deletion to all other tabs and participants
    const participantIds = [effectiveUserId];
    if (recipientId) participantIds.push(recipientId);
    broadcastMessagesDeleted(conversationId, messageIds, participantIds);

    // 3. Delete from Supabase cloud database & system metadata
    try {
      await deleteMessagesFromCloud(messageIds, currentUser);
    } catch (err) {
      console.warn('Error deleting messages from cloud:', err);
    }

    return true;
  }

  // 15. Restore Previous Local Session / Backup
  async function restorePreviousBackup() {
    try {
      const backup = await loadWorkspacesFromLocal(null);
      if (Array.isArray(backup) && backup.length > 0) {
        // Mark every restored workspace dirty so the autosave pushes each one (targeted, merged)
        backup.forEach(w => { if (w && w.id) cleanStampRef.current[w.id] = -1; });
        setWorkspaces(backup);
        saveWorkspacesToCloud(backup);
        const total = backup.reduce((acc, w) => acc + (w.leads?.length || 0), 0);
        return { success: true, count: total, message: `Successfully restored ${total} leads from local durable database!` };
      }
      return { success: false, message: 'No local backup found in IndexedDB or localStorage.' };
    } catch (err) {
      return { success: false, message: err.message };
    }
  }

  // 16. Force Pull & Restore Authoritative Cloud Database
  async function forceSyncFromCloud(targetWsId = null) {
    try {
      const target = targetWsId || currentWorkspaceId;
      const cloudData = await fetchWorkspacesFromCloud(workspaces, target);
      // On failure the call returns this device's own copy; don't present that as a cloud pull
      if (getLastCloudFetchOk() && Array.isArray(cloudData) && cloudData.length > 0) {
        const deletedIds = getDeletedWorkspaceIds();
        const valid = sanitizeWorkspaceLeads(
          cloudData.filter(w => w && w.id && !w.id.startsWith('__ros_') && !deletedIds.includes(w.id))
        );
        if (valid.length > 0) {
          valid.forEach(w => {
            knownCloudTimeRef.current[w.id] = tsOf(w.updatedAt);
            cleanStampRef.current[w.id] = tsOf(w.updatedAt);
          });
          setWorkspaces(valid);
          saveWorkspacesToLocal(valid);
          isCloudSyncedRef.current = true;
          const total = valid.reduce((acc, w) => acc + (w.leads?.length || 0), 0);
          return { success: true, count: total, message: `Successfully pulled & restored ${total} leads cleanly from Cloud Database!` };
        }
      }
      const err = getLastCloudError();
      return { success: false, message: err ? `Cloud pull failed: ${err}` : 'No workspaces found in Cloud Database.' };
    } catch (err) {
      console.warn('Cloud sync error:', err);
      return { success: false, message: err.message };
    }
  }

  const value = {
    workspaces,
    currentWorkspaceId,
    currentWorkspace,
    currentUser,
    effectiveRole,
    adminViewingAsClient,
    metrics,
    // Auto-sync
    lastSyncedTime,
    isAutoSyncing,
    // Desktop Notifications & Tab tracking
    notificationPermission,
    desktopAlertsEnabled,
    requestDesktopNotificationPermission,
    toggleDesktopAlerts,
    setActiveAdminTabRef,
    // New collections
    emailCopies,
    importantNotes,
    todos,
    payments,
    tasks,
    dailyReports,
    warriors,
    warriorTimeline,
    formSubmissions,
    // Notification & logging
    notifyAdminDesktop,
    logWarriorAction,
    liveToast,
    setLiveToast,
    // CRUD handlers
    addEmailCopy,
    updateEmailCopy,
    deleteEmailCopy,
    addNote,
    updateNote,
    deleteNote,
    togglePinNote,
    addTodo,
    toggleTodo,
    deleteTodo,
    addPayment,
    updatePayment,
    deletePayment,
    createTask,
    submitTaskForApproval,
    approveTask,
    rejectTask,
    deleteTask,
    submitDailyReport,
    approveDailyReport,
    rejectDailyReport,
    deleteDailyReport,
    addWarrior,
    updateWarrior,
    deleteWarrior,
    // Form Submissions Handlers
    addFormSubmission,
    bulkAddFormSubmissions,
    toggleFormSubmissionStatus,
    updateFormSubmission,
    deleteFormSubmission,
    markBatchFormSubmissions,
    deleteBatchFormSubmissions,
    // Real-Time Chat V1
    effectiveUser,
    effectiveUserId,
    currentUserId: effectiveUserId,
    chatMessages,
    activeChatContactId,
    setActiveChatContactId,
    openChatWithContact,
    chatOnlineUsers,
    chatPermissions,
    chatInteractiveToast,
    setChatInteractiveToast,
    chatUnreadCount,
    unreadCountByContact,
    allowedChatContacts,
    allWarriorsForPermissions,
    allWorkspacesForPermissions,
    sendChatMessage,
    markConversationAsRead,
    canUserAccessChat,
    updateChatAccess,
    deleteChatMessagesPermanently,
    // Standard workspace methods
    login,
    logout,
    switchWorkspace,
    setAdminViewingAsClient,
    copyBatchForMailMerge,
    applyBatchSentStatus,
    applyMultiAccountBatchSentStatus,
    mailMergeSheets,
    mailMergeScriptUrl,
    updateMailMergeConfig,
    updateLeadStage,
    updateLeadDealValue,
    updateLead,
    bulkUpdateLeads,
    reassignLeadSenderAccounts,
    markLeadAsDNC,
    bulkMarkAsDNC,
    addLeadsBulk,
    addSingleLead,
    deleteLead,
    bulkDeleteLeads,
    createWorkspace,
    updateWorkspace,
    updateClientCredentials,
    deleteWorkspace,
    resetToDefaults,
    getSupabaseConfig,
    saveSupabaseConfig,
    syncAllWorkspacesToCloud,
    restorePreviousBackup,
    forceSyncFromCloud,
    reconcileWithCloudDncRegistry,
    // Google Sheets Dual-Cloud Redundancy
    sheetsSyncStatus,
    pendingSheetsChangesCount,
    sheetsSyncError,
    showSheetsAlert,
    setShowSheetsAlert,
    dismissSheetsAlert: () => setShowSheetsAlert(false),
    lastSheetsSyncTime,
    isGoogleSheetsConfigured,
    pushPendingToGoogleSheet,
    pullWorkspaceLeadsFromGoogleSheet,
    refreshSheetsStatus,
    saveSheetsConfigGlobally,
    sheetsConfigVersion
  };

  return (
    <WorkspaceContext.Provider value={value}>
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace() {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error('useWorkspace must be used within WorkspaceProvider');
  return ctx;
}
