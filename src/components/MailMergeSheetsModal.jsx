import React, { useState, useEffect, useMemo } from 'react';
import {
  X,
  Plus,
  Trash2,
  Copy,
  Check,
  RefreshCw,
  Code2,
  FileSpreadsheet,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Upload,
  Save,
  ExternalLink,
  Globe,
  CheckSquare,
  Square,
  Users
} from 'lucide-react';
import { useWorkspace } from '../context/WorkspaceContext';
import {
  MAIL_MERGE_APPS_SCRIPT_CODE,
  extractGoogleSheetId,
  checkMailMergeSheetsStatus,
  getEmailDomain
} from '../services/mailMergeService';

export default function MailMergeSheetsModal({ isOpen, onClose, sheetStatuses = {}, onUpdateStatuses }) {
  const { mailMergeSheets, mailMergeScriptUrl, updateMailMergeConfig, currentWorkspace, warriors } = useWorkspace();

  const [scriptUrl, setScriptUrl] = useState(mailMergeScriptUrl || '');
  const [sheets, setSheets] = useState([]);
  const [showScriptCode, setShowScriptCode] = useState(false);
  const [copiedScript, setCopiedScript] = useState(false);
  const [showBulkPaste, setShowBulkPaste] = useState(false);
  const [bulkText, setBulkText] = useState('');
  const [isChecking, setIsChecking] = useState(false);
  const [checkError, setCheckError] = useState(null);
  const [savedToast, setSavedToast] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setScriptUrl(mailMergeScriptUrl || '');
      if (Array.isArray(mailMergeSheets) && mailMergeSheets.length > 0) {
        setSheets(mailMergeSheets.map(s => ({ ...s, assignedTo: s.assignedTo || '' })));
      } else {
        const accs = Array.isArray(currentWorkspace?.sendingAccounts) ? currentWorkspace.sendingAccounts : [];
        if (accs.length > 0) {
          setSheets(accs.map((email, idx) => ({
            id: `mm_${idx}_${Date.now()}`,
            accountEmail: String(email).trim(),
            sheetUrl: '',
            sheetId: '',
            tabName: 'Recipients',
            batchSize: 25,
            enabled: true,
            assignedTo: ''
          })));
        } else {
          setSheets([]);
        }
      }
      setCheckError(null);
      setSavedToast(false);
    }
  }, [isOpen, mailMergeSheets, mailMergeScriptUrl, currentWorkspace]);

  const domainGroups = useMemo(() => {
    const groups = new Map();
    sheets.forEach((row, idx) => {
      const domain = getEmailDomain(row.accountEmail);
      if (!groups.has(domain)) groups.set(domain, []);
      groups.get(domain).push({ row, idx });
    });
    return Array.from(groups.entries()).sort((a, b) => {
      if (a[0] === 'other') return 1;
      if (b[0] === 'other') return -1;
      return a[0].localeCompare(b[0]);
    });
  }, [sheets]);

  const allSelected = sheets.length > 0 && sheets.every(s => s.enabled !== false);
  const configuredCount = sheets.filter(s => s.accountEmail && (s.sheetId || s.sheetUrl) && s.enabled !== false).length;

  if (!isOpen) return null;

  const handleCopyScript = async () => {
    try {
      await navigator.clipboard.writeText(MAIL_MERGE_APPS_SCRIPT_CODE);
      setCopiedScript(true);
      setTimeout(() => setCopiedScript(false), 2500);
    } catch (e) {}
  };

  const handleAddRow = () => {
    setSheets(prev => [
      ...prev,
      {
        id: `mm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        accountEmail: '',
        sheetUrl: '',
        sheetId: '',
        tabName: 'Recipients',
        batchSize: 25,
        enabled: true,
        assignedTo: ''
      }
    ]);
  };

  const handleUpdateRow = (idx, field, value) => {
    setSheets(prev => prev.map((row, i) => {
      if (i !== idx) return row;
      if (field === 'sheetUrl') {
        return { ...row, sheetUrl: value, sheetId: extractGoogleSheetId(value) };
      }
      if (field === 'batchSize') {
        return { ...row, batchSize: Math.max(1, parseInt(value, 10) || 25) };
      }
      return { ...row, [field]: value };
    }));
  };

  const handleRemoveRow = (idx) => {
    setSheets(prev => prev.filter((_, i) => i !== idx));
  };

  const handleToggleAll = () => {
    const nextEnabled = !allSelected;
    setSheets(prev => prev.map(s => ({ ...s, enabled: nextEnabled })));
  };

  const handleToggleDomain = (domain) => {
    const items = domainGroups.find(([d]) => d === domain)?.[1] || [];
    const domainAllSelected = items.length > 0 && items.every(({ row }) => row.enabled !== false);
    const nextEnabled = !domainAllSelected;
    setSheets(prev => prev.map(row => (
      getEmailDomain(row.accountEmail) === domain ? { ...row, enabled: nextEnabled } : row
    )));
  };

  const handleAssignDomain = (domain, assignee) => {
    setSheets(prev => prev.map(row => (
      getEmailDomain(row.accountEmail) === domain ? { ...row, assignedTo: assignee } : row
    )));
  };

  const handleBulkImport = () => {
    const lines = bulkText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) return;

    const next = [...sheets];
    lines.forEach(line => {
      const parts = line.split(/[\t,]+/).map(p => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        const email = parts[0];
        const urlOrId = parts[1];
        const id = extractGoogleSheetId(urlOrId);
        const existingIdx = next.findIndex(s => s.accountEmail.toLowerCase() === email.toLowerCase());
        if (existingIdx !== -1) {
          next[existingIdx] = { ...next[existingIdx], sheetUrl: urlOrId, sheetId: id };
        } else {
          next.push({
            id: `mm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            accountEmail: email,
            sheetUrl: urlOrId,
            sheetId: id,
            tabName: 'Recipients',
            batchSize: 25,
            enabled: true,
            assignedTo: ''
          });
        }
      }
    });
    setSheets(next);
    setBulkText('');
    setShowBulkPaste(false);
  };

  const handleSave = () => {
    const cleaned = sheets
      .map(s => ({
        ...s,
        accountEmail: String(s.accountEmail || '').trim(),
        sheetUrl: String(s.sheetUrl || '').trim(),
        sheetId: extractGoogleSheetId(s.sheetUrl || s.sheetId || ''),
        tabName: String(s.tabName || 'Recipients').trim() || 'Recipients',
        batchSize: Math.max(1, parseInt(s.batchSize, 10) || 25),
        enabled: s.enabled !== false,
        assignedTo: String(s.assignedTo || '').trim()
      }))
      .filter(s => s.accountEmail || s.sheetId);

    updateMailMergeConfig({
      mailMergeSheets: cleaned,
      mailMergeScriptUrl: scriptUrl.trim()
    });
    setSavedToast(true);
    setTimeout(() => setSavedToast(false), 2500);
  };

  const handleCheckStatuses = async () => {
    setCheckError(null);
    const cleaned = sheets.filter(s => s.accountEmail && (s.sheetId || s.sheetUrl) && s.enabled !== false);
    if (!scriptUrl.trim()) {
      setCheckError('Please paste your Google Apps Script Web App URL first.');
      return;
    }
    if (cleaned.length === 0) {
      setCheckError('Add at least one active sheet with an email and Google Sheet URL/ID.');
      return;
    }
    setIsChecking(true);
    try {
      const statusMap = { ...sheetStatuses };
      await checkMailMergeSheetsStatus(scriptUrl.trim(), cleaned, (chunkResults) => {
        chunkResults.forEach(r => {
          if (r.accountEmail) {
            statusMap[r.accountEmail.toLowerCase()] = r;
          }
        });
        if (typeof onUpdateStatuses === 'function') {
          onUpdateStatuses({ ...statusMap });
        }
      });
    } catch (err) {
      setCheckError(err.message || 'Failed to check sheet statuses');
    } finally {
      setIsChecking(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
      <div className="bg-[#0B0F17] border border-[#1E3A5F] rounded-2xl w-full max-w-6xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#1E3A5F]/60 bg-[#0F1623]">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-xl bg-[#00C2FF]/15 text-[#00C2FF]">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">27 Mail Merge Sheets Automation Setup</h2>
              <p className="text-xs text-gray-400">
                Synced across Admin &amp; all Warrior portals · {configuredCount} active sheet{configuredCount === 1 ? '' : 's'} across {domainGroups.length} domain{domainGroups.length === 1 ? '' : 's'}
              </p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-white/10 transition-colors">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {/* 1. Apps Script Web App URL */}
          <div className="p-4 rounded-xl bg-[#111827] border border-[#1E3A5F]/70 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-bold text-[#00C2FF] uppercase tracking-wider">
                1. Google Apps Script Web App URL (Deployed by hello@crewlixglobal.com)
              </label>
              <button
                type="button"
                onClick={() => setShowScriptCode(v => !v)}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#00C2FF]/10 border border-[#00C2FF]/30 text-[#00C2FF] text-xs font-semibold hover:bg-[#00C2FF]/20 transition-colors"
              >
                <Code2 className="w-3.5 h-3.5" />
                {showScriptCode ? 'Hide Apps Script Code' : 'View / Copy Apps Script Code'}
              </button>
            </div>

            <input
              type="url"
              value={scriptUrl}
              onChange={(e) => setScriptUrl(e.target.value)}
              placeholder="https://script.google.com/macros/s/.../exec"
              className="w-full px-3 py-2 bg-[#0A0E17] border border-[#1E3A5F] focus:border-[#00C2FF] rounded-lg text-white text-xs font-mono outline-none"
            />

            {showScriptCode && (
              <div className="mt-3 p-3 rounded-xl bg-[#070A10] border border-[#1E3A5F] space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-gray-300 font-semibold">
                    Paste into <a href="https://script.google.com" target="_blank" rel="noreferrer" className="text-[#00C2FF] underline inline-flex items-center gap-0.5">script.google.com <ExternalLink className="w-3 h-3" /></a> as <code className="text-[#00F59B]">hello@crewlixglobal.com</code> → Deploy → Web app (Execute as: <strong>Me</strong>, Who has access: <strong>Anyone</strong>)
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyScript}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#00F59B]/15 border border-[#00F59B]/40 text-[#00F59B] text-xs font-bold hover:bg-[#00F59B]/25"
                  >
                    {copiedScript ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedScript ? 'Copied!' : 'Copy Script'}
                  </button>
                </div>
                <pre className="max-h-56 overflow-y-auto p-3 rounded-lg bg-black/60 text-[11px] text-gray-300 font-mono whitespace-pre-wrap">
                  {MAIL_MERGE_APPS_SCRIPT_CODE}
                </pre>
              </div>
            )}
          </div>

          {/* 2. Domain-Grouped Mail Merge Sheets */}
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3">
                <span className="text-xs font-bold text-white uppercase tracking-wider">
                  2. Mail Merge Sheets ({sheets.length} rows)
                </span>
                {sheets.length > 0 && (
                  <button
                    type="button"
                    onClick={handleToggleAll}
                    className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-bold transition-colors ${
                      allSelected
                        ? 'bg-[#00F59B]/15 border-[#00F59B]/40 text-[#00F59B] hover:bg-[#00F59B]/25'
                        : 'bg-white/5 border-white/15 text-gray-200 hover:bg-white/10'
                    }`}
                  >
                    {allSelected ? <CheckSquare className="w-3.5 h-3.5" /> : <Square className="w-3.5 h-3.5" />}
                    {allSelected ? 'Deselect All' : 'Select All'}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowBulkPaste(v => !v)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/5 border border-white/15 text-gray-200 text-xs font-semibold hover:bg-white/10"
                >
                  <Upload className="w-3.5 h-3.5 text-[#00C2FF]" />
                  Bulk Paste (Email, Sheet URL)
                </button>
                <button
                  type="button"
                  onClick={handleCheckStatuses}
                  disabled={isChecking}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#00C2FF]/15 border border-[#00C2FF]/40 text-[#00C2FF] text-xs font-semibold hover:bg-[#00C2FF]/25 disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isChecking ? 'animate-spin' : ''}`} />
                  {isChecking ? 'Checking...' : 'Check Sheet Statuses'}
                </button>
                <button
                  type="button"
                  onClick={handleAddRow}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#00F59B]/15 border border-[#00F59B]/40 text-[#00F59B] text-xs font-semibold hover:bg-[#00F59B]/25"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Sheet
                </button>
              </div>
            </div>

            {checkError && (
              <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-300 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{checkError}</span>
              </div>
            )}

            {showBulkPaste && (
              <div className="p-3 rounded-xl bg-[#111827] border border-[#00C2FF]/40 space-y-2">
                <p className="text-xs text-gray-300">
                  Paste one per line: <code className="text-[#00C2FF]">hello@crewlixglobal.com, https://docs.google.com/spreadsheets/d/.../edit</code>
                </p>
                <textarea
                  rows={5}
                  value={bulkText}
                  onChange={(e) => setBulkText(e.target.value)}
                  placeholder="hello@crewlixglobal.com, https://docs.google.com/spreadsheets/d/1abc.../edit"
                  className="w-full p-2.5 rounded-lg bg-[#0A0E17] border border-[#1E3A5F] text-xs text-white font-mono outline-none"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowBulkPaste(false)}
                    className="px-3 py-1 rounded-lg text-xs text-gray-400 hover:text-white"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleBulkImport}
                    className="px-3 py-1 rounded-lg bg-[#00C2FF] text-black text-xs font-bold hover:opacity-90"
                  >
                    Import Lines
                  </button>
                </div>
              </div>
            )}

            {sheets.length === 0 ? (
              <div className="border border-[#1E3A5F]/60 rounded-xl bg-[#0D121D] px-4 py-8 text-center text-xs text-gray-500">
                No Mail Merge sheets added yet. Click <strong>Add Sheet</strong> or <strong>Bulk Paste</strong>.
              </div>
            ) : (
              <div className="space-y-4">
                {domainGroups.map(([domain, items]) => {
                  const domainAllSelected = items.every(({ row }) => row.enabled !== false);
                  const domainActiveCount = items.filter(({ row }) => row.enabled !== false).length;
                  return (
                    <div key={domain} className="border border-[#1E3A5F]/60 rounded-xl overflow-hidden bg-[#0D121D]">
                      {/* Domain Group Header */}
                      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-[#131C2E] border-b border-[#1E3A5F]/60">
                        <div className="flex items-center gap-2.5">
                          <button
                            type="button"
                            onClick={() => handleToggleDomain(domain)}
                            className="flex items-center gap-1.5 text-xs font-bold text-white hover:text-[#00F59B] transition-colors"
                            title={domainAllSelected ? `Deselect all @${domain}` : `Select all @${domain}`}
                          >
                            {domainAllSelected
                              ? <CheckSquare className="w-4 h-4 text-[#00F59B]" />
                              : <Square className="w-4 h-4 text-gray-400" />}
                          </button>
                          <Globe className="w-3.5 h-3.5 text-[#00C2FF]" />
                          <span className="text-xs font-bold text-white font-mono">
                            {domain === 'other' ? 'Unassigned / Other' : `@${domain}`}
                          </span>
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-[#00C2FF]/15 text-[#00C2FF] font-semibold">
                            {domainActiveCount}/{items.length} active
                          </span>
                        </div>

                        <div className="flex items-center gap-2">
                          <Users className="w-3.5 h-3.5 text-gray-400" />
                          <select
                            defaultValue=""
                            onChange={(e) => {
                              if (e.target.value !== '__noop__') {
                                handleAssignDomain(domain, e.target.value);
                                e.target.value = '__noop__';
                              }
                            }}
                            className="px-2.5 py-1 bg-[#0A0E17] border border-[#1E3A5F] rounded-lg text-[11px] text-gray-200 outline-none focus:border-[#00C2FF]"
                          >
                            <option value="__noop__" disabled>Assign entire domain to...</option>
                            <option value="">Everyone (Shared)</option>
                            <option value="admin">Ruhit (Admin)</option>
                            {(warriors || []).map(w => (
                              <option key={w.id} value={w.id}>{w.name} (@{w.username})</option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse min-w-[880px]">
                        <thead>
                          <tr className="bg-[#111827] text-[10px] uppercase tracking-wider text-gray-400 border-b border-[#1E3A5F]/60">
                            <th className="px-2.5 py-2 w-10 text-center">On</th>
                            <th className="px-2.5 py-2 min-w-[200px]">Sender Email</th>
                            <th className="px-2.5 py-2 min-w-[200px]">Google Sheet URL / ID</th>
                            <th className="px-2.5 py-2 w-28">Tab</th>
                            <th className="px-2.5 py-2 w-24 text-center">Vol</th>
                            <th className="px-2.5 py-2 w-44">Assigned To</th>
                            <th className="px-2.5 py-2 w-36">Sheet Status</th>
                            <th className="px-2.5 py-2 w-10"></th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#1E3A5F]/30 text-xs">
                          {items.map(({ row, idx }) => {
                            const st = row.accountEmail ? sheetStatuses[row.accountEmail.toLowerCase()] : null;
                            return (
                              <tr key={row.id || idx} className="hover:bg-white/[0.02]">
                                <td className="px-2.5 py-2 text-center">
                                  <input
                                    type="checkbox"
                                    checked={row.enabled !== false}
                                    onChange={(e) => handleUpdateRow(idx, 'enabled', e.target.checked)}
                                    className="accent-[#00F59B] w-3.5 h-3.5 cursor-pointer"
                                  />
                                </td>
                                <td className="px-2.5 py-2">
                                  <input
                                    type="email"
                                    value={row.accountEmail}
                                    onChange={(e) => handleUpdateRow(idx, 'accountEmail', e.target.value)}
                                    placeholder="hello@domain.com"
                                    className="w-full px-2.5 py-1.5 bg-[#0A0E17] border border-[#1E3A5F]/60 focus:border-[#00C2FF] rounded text-white font-mono text-[11px] outline-none"
                                  />
                                </td>
                                <td className="px-2.5 py-2">
                                  <input
                                    type="text"
                                    value={row.sheetUrl || row.sheetId || ''}
                                    onChange={(e) => handleUpdateRow(idx, 'sheetUrl', e.target.value)}
                                    placeholder="Paste Google Sheet URL or ID"
                                    className="w-full px-2.5 py-1.5 bg-[#0A0E17] border border-[#1E3A5F]/60 focus:border-[#00C2FF] rounded text-gray-200 font-mono text-[11px] outline-none"
                                  />
                                </td>
                                <td className="px-2.5 py-2">
                                  <input
                                    type="text"
                                    value={row.tabName || 'Recipients'}
                                    onChange={(e) => handleUpdateRow(idx, 'tabName', e.target.value)}
                                    className="w-full px-2.5 py-1.5 bg-[#0A0E17] border border-[#1E3A5F]/60 focus:border-[#00C2FF] rounded text-gray-200 text-[11px] outline-none"
                                  />
                                </td>
                                <td className="px-2.5 py-2">
                                  <input
                                    type="number"
                                    inputMode="numeric"
                                    min={1}
                                    max={500}
                                    aria-label={`Batch volume for ${row.accountEmail || 'sheet'}`}
                                    value={row.batchSize || 25}
                                    onChange={(e) => handleUpdateRow(idx, 'batchSize', e.target.value)}
                                    className="w-full min-w-[68px] px-2 py-1.5 bg-[#0A0E17] border border-[#1E3A5F]/60 focus:border-[#00C2FF] rounded text-white text-center font-mono font-semibold tabular-nums text-xs outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                  />
                                </td>
                                <td className="px-2.5 py-2">
                                  <select
                                    value={row.assignedTo || ''}
                                    onChange={(e) => handleUpdateRow(idx, 'assignedTo', e.target.value)}
                                    className="w-full px-2 py-1.5 bg-[#0A0E17] border border-[#1E3A5F]/60 focus:border-[#00C2FF] rounded text-gray-200 text-[11px] outline-none"
                                  >
                                    <option value="">Everyone (Shared)</option>
                                    <option value="admin">Ruhit (Admin)</option>
                                    {(warriors || []).map(w => (
                                      <option key={w.id} value={w.id}>{w.name} (@{w.username})</option>
                                    ))}
                                  </select>
                                </td>
                                <td className="px-2.5 py-2">
                                  {!st ? (
                                    <span className="text-[11px] text-gray-500">Not checked</span>
                                  ) : st.status === 'working' ? (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[10px] font-semibold whitespace-nowrap">
                                      <Clock className="w-3 h-3" />
                                      Working ({st.pendingCount})
                                    </span>
                                  ) : st.status === 'ready' || st.status === 'pushed' ? (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-semibold whitespace-nowrap">
                                      <CheckCircle2 className="w-3 h-3" />
                                      {st.status === 'pushed' ? `Pushed (${st.pushedCount})` : 'Ready'}
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/40 text-red-300 text-[10px] font-semibold whitespace-nowrap" title={st.message}>
                                      <AlertTriangle className="w-3 h-3" />
                                      Error
                                    </span>
                                  )}
                                </td>
                                <td className="px-2.5 py-2 text-center">
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveRow(idx)}
                                    className="p-1 text-gray-500 hover:text-red-400 transition-colors"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-4 border-t border-[#1E3A5F]/60 bg-[#0F1623]">
          <div className="text-xs text-gray-400">
            {savedToast ? (
              <span className="text-[#00F59B] font-semibold flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" />
                Saved &amp; synced to all portals!
              </span>
            ) : (
              'Changes sync automatically across Admin & Warrior portals.'
            )}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-white/10 text-xs font-semibold text-gray-300 hover:bg-white/5"
            >
              Close
            </button>
            <button
              type="button"
              onClick={handleSave}
              className="flex items-center gap-1.5 px-5 py-2 rounded-xl bg-gradient-to-r from-[#00C2FF] to-[#00F59B] text-black text-xs font-bold hover:opacity-90 transition-opacity"
            >
              <Save className="w-4 h-4" />
              Save 27-Sheet Config
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
