'use client';

import { Suspense, useEffect, useRef, useState, useMemo, useCallback } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { formatFileSize } from '@/lib/utils';
import SearchableSelect from '@/components/admin/SearchableSelect';
import { createUploader, forgetUploads, recentUploads, runUploadWorkers, saveUploads } from '@/lib/uploads/client';
import { uploadFormat, type UploadTarget } from '@/lib/uploads/protocol';

interface Event {
  _id: string;
  name: string;
}

interface Edition {
  _id: string;
  name: string;
  status: string;
}

interface ExistingFolder {
  _id: string;
  name: string;
  email?: string;
  mediaCount?: number;
  downloadPin?: string;
}

interface FileEntry {
  id: string;
  name: string;
  type: string;
  size: number;
  lastModified: number;
  file?: File;
  target?: UploadTarget;
  status: 'pending' | 'uploading' | 'confirming' | 'done' | 'error' | 'reselect';
  progress: number;
  error?: string;
}

function MediaUploadInner() {
  const searchParams = useSearchParams();
  const urlEventId = searchParams.get('eventId') || '';
  const urlFolderId = searchParams.get('folderId') || searchParams.get('attendeeId') || '';
  const urlEditionId = searchParams.get('editionId') || '';

  const [events, setEvents] = useState<Event[]>([]);
  const [editions, setEditions] = useState<Edition[]>([]);
  const [selectedEvent, setSelectedEvent] = useState(urlEventId);
  const [selectedEdition, setSelectedEdition] = useState(urlEditionId);

  // Folder selection mode: 'existing' or 'new'
  const [folderMode, setFolderMode] = useState<'existing' | 'new'>(urlFolderId ? 'existing' : 'existing');
  const [existingFolders, setExistingFolders] = useState<ExistingFolder[]>([]);
  const [selectedFolderId, setSelectedFolderId] = useState(urlFolderId);

  // New folder fields
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderEmail, setNewFolderEmail] = useState('');
  const [newFolderPin, setNewFolderPin] = useState('');

  const [files, setFiles] = useState<FileEntry[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState('');
  const [lastDestination, setLastDestination] = useState<UploadTarget>();
  const [loadingFolders, setLoadingFolders] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadController = useRef<AbortController | null>(null);
  const folderRequest = useRef<AbortController | null>(null);
  const waitingFiles = files.filter(entry => entry.file && (entry.status === 'pending' || entry.status === 'error'));
  const needsTarget = waitingFiles.some(entry => !entry.target);
  const failedCount = waitingFiles.filter(entry => entry.status === 'error').length;
  const reselectCount = files.filter(entry => entry.status === 'reselect').length;
  const successCount = files.filter(entry => entry.status === 'done').length;

  useEffect(() => {
    const saved = recentUploads();
    if (saved.length) {
      // Browser storage is available only after the upload screen mounts.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setFiles(saved.map(item => ({ ...item, status: 'reselect', progress: 0 })));
    }
    return () => uploadController.current?.abort();
  }, []);

  // Fetch all events on mount for autocomplete
  useEffect(() => {
    fetch('/api/events?all=true')
      .then(r => r.json())
      .then(data => {
        const evList = data.events || [];
        setEvents(evList);
        if (!urlEventId && evList.length > 0) {
          setSelectedEvent(evList[0]._id);
        }
      });
  }, [urlEventId]);

  // Fetch existing folders when event or edition changes (all=true for dropdown autocomplete)
  const loadFolders = useCallback((eventId: string, editionId: string) => {
    if (!eventId || !editionId) return;
    folderRequest.current?.abort();
    const controller = new AbortController();
    folderRequest.current = controller;
    setLoadingFolders(true);
    fetch(`/api/attendees?eventId=${eventId}&editionId=${editionId}&all=true`, { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error('Could not load folders.');
        return response.json();
      })
      .then(data => {
        if (controller.signal.aborted) return;
        const folders: ExistingFolder[] = data.attendees || [];
        setExistingFolders(folders);

        if (urlFolderId && folders.some(f => f._id === urlFolderId)) {
          setSelectedFolderId(urlFolderId);
          setFolderMode('existing');
        } else if (folders.length > 0) {
          setSelectedFolderId(prev => (folders.some(f => f._id === prev) ? prev : folders[0]._id));
          setFolderMode('existing');
        } else {
          setSelectedFolderId('');
          setFolderMode('new');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Could not load folders. Check the connection and reselect the edition.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingFolders(false);
      });
  }, [urlFolderId]);

  // Load editions when selectedEvent changes
  useEffect(() => {
    if (!selectedEvent) return;
    const controller = new AbortController();
    fetch(`/api/editions?eventId=${selectedEvent}&all=true`, { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error('Could not load editions.');
        return response.json();
      })
      .then(data => {
        if (controller.signal.aborted) return;
        const listed: Edition[] = data.editions || [];
        const active = listed.filter(edition => edition.status === 'active');
        setEditions(active);
        if (urlEditionId && active.some(edition => edition._id === urlEditionId)) {
          setSelectedEdition(urlEditionId);
        } else if (active.length > 0) {
          setSelectedEdition(active[0]._id);
        } else {
          setSelectedEdition('');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Could not load editions. Check the connection and reselect the event.');
      });
    return () => controller.abort();
  }, [selectedEvent, urlEditionId]);

  // Load folders when selectedEvent or selectedEdition changes
  useEffect(() => {
    if (!selectedEvent || !selectedEdition) return;
    const timer = setTimeout(() => loadFolders(selectedEvent, selectedEdition), 0);
    return () => {
      clearTimeout(timer);
      folderRequest.current?.abort();
    };
  }, [selectedEvent, selectedEdition, loadFolders]);

  const activeSelectedFolder = useMemo(() => {
    return existingFolders.find(f => f._id === selectedFolderId) || null;
  }, [existingFolders, selectedFolderId]);

  function addFiles(newFiles: FileList | null) {
    if (!newFiles || uploadController.current) return;
    const selected = Array.from(newFiles).map(file => ({
      id: crypto.randomUUID(), file, name: file.name, size: file.size, type: file.type,
      lastModified: file.lastModified,
    }));
    setFiles(previous => {
      const next = [...previous];
      for (const entry of selected) {
        const restore = next.findIndex(item => item.status === 'reselect' && item.name === entry.name
          && item.size === entry.size && item.lastModified === entry.lastModified && item.type === entry.type);
        if (restore >= 0) {
          next[restore] = { ...next[restore], file: entry.file, status: 'pending' };
          continue;
        }
        const format = uploadFormat(entry.name, entry.type, entry.size);
        next.push('error' in format
          ? { ...entry, file: undefined, status: 'error', progress: 0, error: format.error }
          : { ...entry, status: 'pending', progress: 0 });
      }
      return next;
    });
  }

  function updateFile(id: string, changes: Partial<FileEntry>) {
    setFiles(previous => previous.map(item => item.id === id ? { ...item, ...changes } : item));
  }

  async function handleUpload(only?: string, failedOnly = false) {
    if (uploadController.current) return;
    const entries = waitingFiles.filter(item => (!only || item.id === only) && (!failedOnly || item.status === 'error'));
    if (!entries.length) return;
    const needsDestination = entries.some(item => !item.target);
    if (needsDestination && (!selectedEvent || !selectedEdition || (folderMode === 'existing' && !selectedFolderId))) {
      setError('Select an event, edition and folder for new files.');
      return;
    }
    if (needsDestination && folderMode === 'new' && !newFolderName.trim()) {
      setError('Enter a name for the new folder.');
      return;
    }

    const controller = new AbortController();
    uploadController.current = controller;
    setError('');
    setUploading(true);
    try {
      let target: UploadTarget = { eventId: selectedEvent, editionId: selectedEdition, attendeeId: selectedFolderId };
      if (needsDestination && folderMode === 'new') {
        const response = await fetch('/api/attendees', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            eventId: selectedEvent, editionId: selectedEdition, name: newFolderName.trim(),
            email: newFolderEmail.trim(), downloadPin: newFolderPin.trim(),
          }),
          signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Failed to create folder.');
        target = { ...target, attendeeId: data.attendee._id };
        setSelectedFolderId(target.attendeeId);
        setFolderMode('existing');
        setNewFolderName('');
        setNewFolderEmail('');
        setNewFolderPin('');
      }

      const assigned = entries.map(item => ({ ...item, target: item.target ?? target, recover: Boolean(item.target) }));
      saveUploads(assigned.map(({ id, name, type, size, lastModified, target }) => ({
        id, name, type, size, lastModified, target,
      })));
      const destinations = new Map(assigned.map(item => [item.id, item.target]));
      setFiles(previous => previous.map(item => {
        const destination = destinations.get(item.id);
        return destination ? { ...item, target: destination, status: 'pending', error: undefined } : item;
      }));
      const upload = createUploader(controller.signal);
      await runUploadWorkers(assigned, async entry => {
        if (!entry.file || controller.signal.aborted) return;
        updateFile(entry.id, { status: 'uploading', progress: 0 });
        let previousPercent = 0;
        try {
          await upload({ id: entry.id, file: entry.file, target: entry.target, recover: entry.recover }, percent => {
            if (percent === previousPercent) return;
            previousPercent = percent;
            updateFile(entry.id, { progress: percent });
          }, () => updateFile(entry.id, { status: 'confirming', progress: 99 }));
          forgetUploads([entry.id]);
          updateFile(entry.id, { status: 'done', progress: 100, file: undefined });
          setLastDestination(entry.target);
        } catch (error) {
          if (controller.signal.aborted) {
            updateFile(entry.id, { status: 'pending' });
            return;
          }
          updateFile(entry.id, { status: 'error', error: error instanceof Error ? error.message : 'Upload failed.' });
        }
      });
      if (!controller.signal.aborted) loadFolders(selectedEvent, selectedEdition);
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'Could not start uploads.');
    } finally {
      uploadController.current = null;
      setUploading(false);
    }
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragging(false);
    addFiles(e.dataTransfer.files);
  }

  function removeFiles(ids: string[]) {
    forgetUploads(ids);
    const removed = new Set(ids);
    setFiles(previous => previous.filter(item => !removed.has(item.id)));
  }

  return (
    <>
      <div className="admin-topbar">
        <div>
          <h2 className="admin-topbar-title">Upload Media</h2>
          <p style={{ fontFamily: 'var(--font-ui)', fontSize: '0.78rem', color: 'var(--color-dark-grey)', marginTop: 2 }}>
            Add photos & videos with searchable autocomplete folders
          </p>
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <Link href="/admin/attendees" className="btn btn-outline btn-sm">
            📁 View All Folders
          </Link>
          <Link href="/admin/media" className="btn btn-outline btn-sm">
            🖼️ View All Media
          </Link>
        </div>
      </div>

      <div className="admin-content">
        <div style={{ maxWidth: 780 }}>
          <div className="card">
            <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 className="card-title">Upload Photos & Videos</h3>
              <span className="badge badge-photo" style={{ fontSize: '0.75rem' }}>
                Full Autocomplete Enabled
              </span>
            </div>

            <div className="card-body">
              {/* Event / Edition Selection with Autocomplete */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 24 }}>
                <div className="form-group" style={{ margin: 0 }}>
                  <label className="form-label">Event *</label>
                  <SearchableSelect
                    id="upload-event"
                    value={selectedEvent}
                    disabled={uploading}
                    onChange={val => {
                      if (val === selectedEvent) return;
                      setSelectedEvent(val);
                      setEditions([]);
                      setSelectedEdition('');
                      setExistingFolders([]);
                      setSelectedFolderId('');
                      setLoadingFolders(false);
                    }}
                    placeholder="Select an Event..."
                    searchPlaceholder="Search event by name..."
                    options={events.map(ev => ({
                      value: ev._id,
                      label: ev.name,
                      icon: '📅',
                    }))}
                  />
                </div>

                <div className="form-group" style={{ margin: 0 }}>
                  <label className="form-label">Edition *</label>
                  <SearchableSelect
                    id="upload-edition"
                    value={selectedEdition}
                    onChange={val => {
                      if (val === selectedEdition) return;
                      setSelectedEdition(val);
                      setExistingFolders([]);
                      setSelectedFolderId('');
                      setLoadingFolders(false);
                    }}
                    placeholder={editions.length === 0 ? 'No editions available' : 'Select an Edition...'}
                    searchPlaceholder="Search editions..."
                    disabled={uploading || editions.length === 0}
                    options={editions.map(ed => ({
                      value: ed._id,
                      label: ed.name,
                      icon: '📑',
                    }))}
                  />
                </div>
              </div>

              {/* Destination: Existing Folder vs New Folder */}
              <div style={{
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: 'var(--radius-md)',
                padding: 16,
                marginBottom: 24,
              }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                  <label className="form-label" style={{ margin: 0, fontWeight: 600, color: '#1e293b' }}>
                    Destination Folder *
                  </label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className={`btn btn-sm ${folderMode === 'existing' ? 'btn-accent' : 'btn-outline'}`}
                      style={{ fontSize: '0.75rem', padding: '4px 10px' }}
                      onClick={() => setFolderMode('existing')}
                    >
                      📁 Existing Folder ({existingFolders.length})
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${folderMode === 'new' ? 'btn-accent' : 'btn-outline'}`}
                      style={{ fontSize: '0.75rem', padding: '4px 10px' }}
                      onClick={() => setFolderMode('new')}
                    >
                      ➕ Create New Folder
                    </button>
                  </div>
                </div>

                {/* MODE 1: Select Existing Folder with Autocomplete */}
                {folderMode === 'existing' && (
                  <div>
                    {loadingFolders ? (
                      <p style={{ fontSize: '0.82rem', color: '#64748b' }}>Loading existing folders...</p>
                    ) : existingFolders.length === 0 ? (
                      <div style={{ padding: 16, background: '#fffbeb', border: '1px dashed #fcd34d', borderRadius: 8, textAlign: 'center' }}>
                        <p style={{ margin: '0 0 8px', fontSize: '0.85rem', color: '#92400e', fontWeight: 500 }}>
                          No folders found for this edition yet.
                        </p>
                        <button
                          type="button"
                          className="btn btn-accent btn-sm"
                          onClick={() => setFolderMode('new')}
                        >
                          ➕ Create First Folder
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="form-group" style={{ margin: 0 }}>
                          <SearchableSelect
                            id="select-existing-folder"
                            value={selectedFolderId}
                            disabled={uploading}
                            onChange={val => setSelectedFolderId(val)}
                            placeholder="-- Type or choose an existing folder --"
                            searchPlaceholder="Type folder name or email..."
                            options={existingFolders.map(folder => ({
                              value: folder._id,
                              label: folder.name,
                              badge: `${folder.mediaCount ?? 0} files`,
                              sublabel: folder.email || (folder.downloadPin ? 'PIN Protected' : undefined),
                              icon: '📁',
                            }))}
                          />
                        </div>

                        {/* Selected Folder Details Card */}
                        {activeSelectedFolder && (
                          <div style={{
                            marginTop: 12,
                            padding: '12px 14px',
                            background: '#f0fdf4',
                            border: '1px solid #bbf7d0',
                            borderRadius: 'var(--radius-md)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                          }}>
                            <div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <span style={{
                                  fontSize: '0.68rem',
                                  fontWeight: 600,
                                  background: '#22c55e',
                                  color: 'white',
                                  padding: '2px 8px',
                                  borderRadius: 12,
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.04em',
                                }}>
                                  Target Folder
                                </span>
                                <strong style={{ color: '#166534', fontSize: '0.95rem' }}>
                                  📁 {activeSelectedFolder.name}
                                </strong>
                              </div>
                              <p style={{ margin: '4px 0 0', fontSize: '0.78rem', color: '#15803d' }}>
                                Currently has <strong>{activeSelectedFolder.mediaCount ?? 0}</strong> media files.
                                {activeSelectedFolder.email && ` · Email: ${activeSelectedFolder.email}`}
                                {activeSelectedFolder.downloadPin && ' · PIN Protected'}
                                {' — All uploaded media will be added directly into this folder.'}
                              </p>
                            </div>
                            <Link
                              href={`/admin/media?eventId=${selectedEvent}&attendeeId=${activeSelectedFolder._id}`}
                              className="btn btn-ghost btn-sm"
                              style={{ color: '#166534', fontSize: '0.75rem', textDecoration: 'underline' }}
                              target="_blank"
                            >
                              Browse Folder ↗
                            </Link>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* MODE 2: Create New Folder */}
                {folderMode === 'new' && (
                  <div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr', gap: 12, marginBottom: 12 }}>
                      <div className="form-group" style={{ margin: 0 }}>
                        <label className="form-label">New Folder Name *</label>
                        <input
                          id="new-folder-name"
                          className="form-input"
                          placeholder="e.g. Stage Highlights, Dr. Anas, Awards..."
                          value={newFolderName}
                          onChange={e => setNewFolderName(e.target.value)}
                        />
                      </div>
                      <div className="form-group" style={{ margin: 0 }}>
                        <label className="form-label">Contact Email (Optional)</label>
                        <input
                          id="new-folder-email"
                          className="form-input"
                          type="email"
                          placeholder="attendee@example.com"
                          value={newFolderEmail}
                          onChange={e => setNewFolderEmail(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="form-group" style={{ margin: 0 }}>
                      <label className="form-label">Download PIN (Optional)</label>
                      <input
                        id="new-folder-pin"
                        className="form-input"
                        placeholder="e.g. 1234 (leaves public if blank)"
                        value={newFolderPin}
                        onChange={e => setNewFolderPin(e.target.value)}
                        style={{ maxWidth: 260 }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Drop Zone */}
              <div
                className={`upload-zone ${dragging ? 'dragging' : ''}`}
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
              >
                <div className="upload-zone-icon">
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/>
                    <polyline points="17 8 12 3 7 8"/>
                    <line x1="12" y1="3" x2="12" y2="15"/>
                  </svg>
                </div>
                <p style={{ fontFamily: 'var(--font-ui)', fontWeight: 500, color: 'var(--color-charcoal)', marginBottom: 4 }}>
                  Drop files here or click to browse
                </p>
                <p style={{ fontSize: '0.8rem', color: 'var(--color-dark-grey)' }}>
                  Photos: JPG, PNG, WEBP, HEIC (max 50 MB) · Videos: MP4, MOV (max 2 GB)
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="image/jpeg,image/png,image/webp,image/heic,video/mp4,video/mov,video/quicktime,video/avi,video/webm"
                  style={{ display: 'none' }}
                  disabled={uploading}
                  onChange={event => {
                    addFiles(event.target.files);
                    event.target.value = '';
                  }}
                />
              </div>

              {/* Selected Files List */}
              {files.length > 0 && (
                <div style={{ marginTop: 16, border: '1px solid var(--color-light-grey)', borderRadius: 'var(--radius-md)', overflow: 'hidden' }}>
                  <div style={{ padding: '8px 14px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#475569', fontFamily: 'var(--font-ui)' }}>
                      Selected Files ({files.length})
                    </span>
                    {!uploading && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ fontSize: '0.75rem', padding: '2px 8px' }}
                        onClick={() => removeFiles(files.map(file => file.id))}
                      >
                        Clear All
                      </button>
                    )}
                  </div>
                  {reselectCount > 0 && (
                    <p style={{ padding: '10px 14px' }}>
                      Reselect the original files for {reselectCount} saved uploads, then select Upload Files to resume.
                    </p>
                  )}
                  <div style={{ maxHeight: 280, overflowY: 'auto' }}>
                    {files.map((f, idx) => (
                      <div key={f.id} style={{
                        display: 'flex', alignItems: 'center', gap: 12, padding: '10px 14px',
                        borderBottom: idx < files.length - 1 ? '1px solid var(--color-cream)' : 'none',
                        background: f.status === 'done' ? '#f0faf4' : f.status === 'error' ? '#fef2f2' : 'white',
                      }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <p style={{ fontFamily: 'var(--font-ui)', fontSize: '0.85rem', fontWeight: 500, color: 'var(--color-charcoal)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {f.name}
                          </p>
                          <p style={{ fontSize: '0.75rem', color: 'var(--color-dark-grey)' }}>
                            {formatFileSize(f.size)} · {f.type || 'file'}
                          </p>
                          {(f.status === 'uploading' || f.status === 'confirming') && (
                            <div className="progress-bar" style={{ marginTop: 6 }}>
                              <div className="progress-bar-fill" style={{ width: `${f.progress}%` }} />
                            </div>
                          )}
                          {f.status === 'error' && <p style={{ fontSize: '0.75rem', color: 'var(--color-error)', marginTop: 2 }}>{f.error}</p>}
                        </div>
                        <span style={{
                          fontSize: '0.75rem',
                          fontFamily: 'var(--font-ui)',
                          fontWeight: 600,
                          color: f.status === 'done' ? 'var(--color-success)' : f.status === 'error' ? 'var(--color-error)' : f.status === 'uploading' ? 'var(--color-accent)' : 'var(--color-dark-grey)',
                          whiteSpace: 'nowrap',
                        }}>
                          {{ pending: 'Ready', uploading: `${f.progress}%`, confirming: 'Verifying',
                            done: '✓ Uploaded', error: '✗ Failed', reselect: 'Reselect file' }[f.status]}
                        </span>
                        {!uploading && f.status === 'error' && f.file && (
                          <button type="button" className="btn btn-outline btn-sm" onClick={() => handleUpload(f.id)}>Retry</button>
                        )}
                        {!uploading && (
                          <button type="button" className="btn btn-ghost btn-icon" aria-label={`Remove ${f.name}`} onClick={() => removeFiles([f.id])}>✕</button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {error && <p className="error-text" style={{ marginTop: 14 }}>{error}</p>}

              {successCount > 0 && (
                <div style={{
                  marginTop: 14,
                  padding: 12,
                  background: '#f0fdf4',
                  border: '1px solid #bbf7d0',
                  borderRadius: 8,
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}>
                  <p style={{ margin: 0, fontFamily: 'var(--font-ui)', fontSize: '0.85rem', color: 'var(--color-success)', fontWeight: 500 }}>
                    ✓ {successCount} of {files.length} files verified
                  </p>
                  {lastDestination && (
                    <Link
                      href={`/admin/media?eventId=${lastDestination.eventId}&editionId=${lastDestination.editionId}&attendeeId=${lastDestination.attendeeId}`}
                      className="btn btn-sm btn-outline"
                      style={{ fontSize: '0.75rem' }}
                    >
                      View Folder Media ↗
                    </Link>
                  )}
                </div>
              )}

              {/* Upload Action Button */}
              <div style={{ marginTop: 24, display: 'flex', gap: 12, alignItems: 'center' }}>
                <button
                  id="upload-btn"
                  className="btn btn-accent btn-lg"
                  onClick={() => handleUpload()}
                  disabled={
                    uploading ||
                    waitingFiles.length === 0 ||
                    (needsTarget && (!selectedEvent || !selectedEdition ||
                      (folderMode === 'existing' ? !selectedFolderId : !newFolderName.trim())))
                  }
                >
                  {uploading ? 'Uploading and verifying…' : `Upload ${waitingFiles.length} file(s)`}
                </button>

                {uploading && (
                  <button type="button" className="btn btn-outline" onClick={() => uploadController.current?.abort()}>Pause Uploads</button>
                )}
                {!uploading && failedCount > 0 && (
                  <button type="button" className="btn btn-outline" onClick={() => handleUpload(undefined, true)}>
                    Retry Failed ({failedCount})
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

export default function MediaUploadPage() {
  return (
    <Suspense fallback={<div className="admin-content"><p>Loading upload console...</p></div>}>
      <MediaUploadInner />
    </Suspense>
  );
}
