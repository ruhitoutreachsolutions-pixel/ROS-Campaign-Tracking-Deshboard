// ============================================================================
// GOOGLE MAIL MERGE 27-SHEET AUTOMATION SERVICE
// Bridges the ROS Portal directly to 27 Mail Merge Google Sheets via a single
// Google Apps Script Web App deployed under hello@crewlixglobal.com.
// ============================================================================

export const MAIL_MERGE_SCRIPT_TOKEN = 'ROS_MAIL_MERGE_2026';

export const MAIL_MERGE_APPS_SCRIPT_CODE = `/**
 * ROS Outreach Portal — 27-Sheet Mail Merge Bridge
 * Deploy as: Web App
 * Execute as: Me (hello@crewlixglobal.com)
 * Who has access: Anyone
 */
const SECRET_TOKEN = '${MAIL_MERGE_SCRIPT_TOKEN}';

function doGet(e) {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true, service: 'ROS Mail Merge Bridge', version: '1.0' }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    if (body.token !== SECRET_TOKEN) {
      return jsonResponse({ ok: false, error: 'Invalid security token' });
    }

    const action = body.action || 'push_batches';
    const batches = Array.isArray(body.batches) ? body.batches : [];
    const results = [];

    for (let i = 0; i < batches.length; i++) {
      const b = batches[i];
      try {
        results.push(processSingleSheet(b, action));
      } catch (sheetErr) {
        results.push({
          accountEmail: b.accountEmail || '',
          sheetId: b.sheetId || '',
          status: 'error',
          message: sheetErr.message || String(sheetErr)
        });
      }
    }

    SpreadsheetApp.flush();
    return jsonResponse({ ok: true, results: results });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message || String(err) });
  }
}

function processSingleSheet(batch, action) {
  const sheetId = String(batch.sheetId || '').trim();
  const tabName = String(batch.tabName || 'Recipients').trim();
  const accountEmail = String(batch.accountEmail || '').trim();
  const rows = Array.isArray(batch.rows) ? batch.rows : [];

  if (!sheetId) {
    return { accountEmail: accountEmail, sheetId: sheetId, status: 'error', message: 'Missing Sheet ID' };
  }

  const ss = SpreadsheetApp.openById(sheetId);
  const sheet = ss.getSheetByName(tabName) || ss.getSheets()[0];
  if (!sheet) {
    return { accountEmail: accountEmail, sheetId: sheetId, status: 'error', message: 'Tab "' + tabName + '" not found' };
  }

  const lastRow = sheet.getLastRow();
  let existingCount = 0;
  let unsentCount = 0;

  if (lastRow >= 2) {
    // Read Columns A..E (Email Address, FirstName, LastName, Company, Status)
    const existing = sheet.getRange(2, 1, lastRow - 1, 5).getValues();
    for (let r = 0; r < existing.length; r++) {
      const hasLead = String(existing[r][0] || '').trim() !== '' ||
                      String(existing[r][1] || '').trim() !== '' ||
                      String(existing[r][3] || '').trim() !== '';
      if (hasLead) {
        existingCount++;
        const statusVal = String(existing[r][4] || '').trim();
        if (!statusVal) {
          unsentCount++;
        }
      }
    }
  }

  // Rule 1: If existing leads exist AND any lead lacks a Sent Status in Column E, mark as "working"
  if (existingCount > 0 && unsentCount > 0) {
    return {
      accountEmail: accountEmail,
      sheetId: sheetId,
      status: 'working',
      existingCount: existingCount,
      pendingCount: unsentCount,
      message: 'Working (' + unsentCount + ' unsent lead' + (unsentCount === 1 ? '' : 's') + ' still in Recipients)'
    };
  }

  if (action === 'check_status') {
    return {
      accountEmail: accountEmail,
      sheetId: sheetId,
      status: 'ready',
      existingCount: existingCount,
      pendingCount: 0,
      message: existingCount > 0 ? 'Ready (' + existingCount + ' completed rows will clear)' : 'Ready (Empty)'
    };
  }

  // Rule 2: Empty sheet or all existing rows already have Status in Column E -> clear A2:E and write plain values
  if (lastRow >= 2) {
    sheet.getRange(2, 1, lastRow - 1, 5).clearContent();
  }

  if (rows.length > 0) {
    // Write raw values only (Ctrl+Shift+V equivalent, zero formatting)
    const cleanRows = rows.map(function(row) {
      return [
        String(row[0] || ''),
        String(row[1] || ''),
        String(row[2] || ''),
        String(row[3] || '')
      ];
    });
    sheet.getRange(2, 1, cleanRows.length, 4).setValues(cleanRows);
  }

  return {
    accountEmail: accountEmail,
    sheetId: sheetId,
    status: 'pushed',
    pushedCount: rows.length,
    clearedCount: existingCount,
    message: 'Pushed ' + rows.length + ' leads'
  };
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
`;

/**
 * Extract domain from a sender email address (e.g. "hello@crewlixglobal.com" -> "crewlixglobal.com").
 */
export function getEmailDomain(email) {
  if (!email || typeof email !== 'string') return 'other';
  const atIdx = email.indexOf('@');
  if (atIdx === -1) return 'other';
  const domain = email.slice(atIdx + 1).trim().toLowerCase();
  return domain || 'other';
}

/**
 * Determine whether a Mail Merge sheet is assigned to the given user (Admin or Warrior).
 * Unassigned sheets (assignedTo === '' or 'all') are visible/active for everyone.
 */
export function isSheetAssignedToUser(sheet, user) {
  if (!sheet) return false;
  const assignee = String(sheet.assignedTo || '').trim();
  if (!assignee || assignee.toLowerCase() === 'all') return true;
  if (!user) return false;
  if (user.role === 'admin') {
    return assignee.toLowerCase() === 'admin';
  }
  const assigneeLower = assignee.toLowerCase();
  return (
    (user.id && String(user.id).toLowerCase() === assigneeLower) ||
    (user.username && String(user.username).toLowerCase() === assigneeLower) ||
    (user.name && String(user.name).toLowerCase() === assigneeLower) ||
    (user.email && String(user.email).toLowerCase() === assigneeLower)
  );
}

/**
 * Extract Google Sheet ID from a full URL or raw ID string.
 */
export function extractGoogleSheetId(input) {
  if (!input || typeof input !== 'string') return '';
  const trimmed = input.trim();
  const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match && match[1]) return match[1];
  return trimmed;
}

/**
 * Format leads into 4 plain-text columns matching generateMailMergeTSV:
 * [Email Address, First Name, City, Company Name]
 */
export function formatLeadsForMailMergeRows(leads) {
  if (!Array.isArray(leads)) return [];
  return leads.map(l => [
    String(l?.email || '').trim(),
    String(l?.firstName || '').trim(),
    String(l?.city || '').trim(),
    String(l?.companyName || '').trim()
  ]);
}

async function postToAppsScript(scriptUrl, payload) {
  const res = await fetch(scriptUrl.trim(), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      token: MAIL_MERGE_SCRIPT_TOKEN,
      ...payload
    })
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error('Invalid response from Apps Script (check deployment URL & "Anyone" access)');
  }
  if (!json || !json.ok) {
    throw new Error(json?.error || 'Apps Script returned an error');
  }
  return Array.isArray(json.results) ? json.results : [];
}

/**
 * Check status ("ready" vs "working") across all configured Mail Merge sheets
 * in parallel chunks of 6 sheets per request.
 */
export async function checkMailMergeSheetsStatus(scriptUrl, sheets, onChunkResult = null) {
  if (!scriptUrl || !scriptUrl.trim()) {
    throw new Error('Apps Script Web App URL is not configured.');
  }
  const validSheets = (sheets || []).filter(s => s && s.sheetId && s.enabled !== false);
  const allResults = [];
  const CHUNK = 6;

  for (let i = 0; i < validSheets.length; i += CHUNK) {
    const slice = validSheets.slice(i, i + CHUNK).map(s => ({
      accountEmail: s.accountEmail,
      sheetId: extractGoogleSheetId(s.sheetId),
      tabName: s.tabName || 'Recipients'
    }));
    const chunkResults = await postToAppsScript(scriptUrl, {
      action: 'check_status',
      batches: slice
    });
    allResults.push(...chunkResults);
    if (typeof onChunkResult === 'function') {
      onChunkResult(chunkResults, allResults.length, validSheets.length);
    }
  }
  return allResults;
}

/**
 * Push lead batches to Mail Merge sheets in chunks of 4 sheets per request
 * so progress updates live and requests never time out.
 */
export async function pushBatchesToMailMergeScript(scriptUrl, batches, onProgress = null) {
  if (!scriptUrl || !scriptUrl.trim()) {
    throw new Error('Apps Script Web App URL is not configured.');
  }
  const validBatches = (batches || []).filter(b => b && b.sheetId && Array.isArray(b.rows) && b.rows.length > 0);
  const allResults = [];
  const CHUNK = 4;

  for (let i = 0; i < validBatches.length; i += CHUNK) {
    const slice = validBatches.slice(i, i + CHUNK).map(b => ({
      accountEmail: b.accountEmail,
      sheetId: extractGoogleSheetId(b.sheetId),
      tabName: b.tabName || 'Recipients',
      rows: b.rows
    }));
    const chunkResults = await postToAppsScript(scriptUrl, {
      action: 'push_batches',
      batches: slice
    });
    allResults.push(...chunkResults);
    if (typeof onProgress === 'function') {
      onProgress(chunkResults, Math.min(i + CHUNK, validBatches.length), validBatches.length);
    }
  }
  return allResults;
}
