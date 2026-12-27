'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  V1Button,
  V1ConfirmButton,
  V1EmptyState,
  V1Notice,
} from '@/app/components/v1/v1-ui';

export interface PrivateKnowledgeItem {
  id: string;
  filename: string;
  fileType: string;
  fileSize: number;
  uploadedBy: string;
  uploadedByName: string;
  isOwn: boolean;
  createdAt: string;
}

interface Props {
  isAdmin: boolean;
}

const MAX_CLIENT_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = ['.txt', '.md', '.pdf'];

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export default function TeamKnowledgePanel({ isAdmin }: Props) {
  const [documents, setDocuments] = useState<PrivateKnowledgeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadDocuments = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/v1/private/knowledge', { cache: 'no-store' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(typeof data.error === 'string' ? data.error : 'Could not load shared files.');
        return;
      }
      const data = await res.json();
      setDocuments(Array.isArray(data.documents) ? data.documents : []);
      setError(null);
    } catch {
      setError('Could not load shared files. Please try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDocuments();
  }, [loadDocuments]);

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';

    setError(null);
    setSuccess(null);

    const lowerName = file.name.toLowerCase();
    const hasAllowedExt = ALLOWED_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
    if (!hasAllowedExt) {
      setError('Only .txt, .md, and .pdf files are supported.');
      return;
    }
    if (file.size > MAX_CLIENT_BYTES) {
      setError('File is too large. Maximum size is 20 MB.');
      return;
    }

    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await fetch('/api/v1/private/knowledge', {
        method: 'POST',
        body: formData,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Could not upload file.');
        return;
      }
      if (Array.isArray(data.documents)) {
        setDocuments(data.documents);
      } else {
        await loadDocuments();
      }
      setSuccess(`Uploaded "${file.name}". It is now searchable in team and personal chats.`);
    } catch {
      setError('Upload failed. Please try again.');
    } finally {
      setUploading(false);
    }
  };

  const handleDelete = async (doc: PrivateKnowledgeItem) => {
    setError(null);
    setSuccess(null);
    try {
      const res = await fetch(`/api/v1/private/knowledge/${encodeURIComponent(doc.id)}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Could not delete file.');
        return;
      }
      setDocuments((prev) => prev.filter((item) => item.id !== doc.id));
      setSuccess(`Deleted "${doc.filename}".`);
    } catch {
      setError('Could not delete file. Please try again.');
    }
  };

  return (
    <div
      data-testid="team-knowledge-panel"
      style={{
        flex: 1,
        overflowY: 'auto',
        padding: '24px 28px',
        maxWidth: 920,
        width: '100%',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 16,
          flexWrap: 'wrap',
          marginBottom: 14,
        }}
      >
        <div>
          <h2 style={{ fontSize: 18, fontWeight: 600, color: '#111827', margin: 0 }}>
            Shared knowledge
          </h2>
          <p style={{ fontSize: 12, color: '#6b7280', margin: '4px 0 0' }}>
            Supported formats: .txt, .md, .pdf (up to 20 MB per file)
          </p>
        </div>

        <div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".txt,.md,.pdf,text/plain,text/markdown,application/pdf"
            data-testid="team-knowledge-file-input"
            onChange={(e) => void handleFileChange(e)}
            style={{ display: 'none' }}
            disabled={uploading}
          />
          <V1Button
            variant="primary"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            data-testid="team-knowledge-upload-btn"
          >
            {uploading ? 'Uploading and indexing…' : 'Upload file'}
          </V1Button>
        </div>
      </div>

      <div style={{ marginBottom: 16 }}>
        <V1Notice tone="info">
          Shared with everyone in this workspace. New files are searchable right away.
        </V1Notice>
      </div>

      {error && (
        <div style={{ marginBottom: 14 }}>
          <V1Notice tone="bad" role="alert">
            {error}
          </V1Notice>
        </div>
      )}

      {success && (
        <div style={{ marginBottom: 14 }}>
          <V1Notice tone="ok">
            {success}
          </V1Notice>
        </div>
      )}

      {loading ? (
        <div style={{ fontSize: 13, color: '#6b7280', padding: '16px 0' }}>
          Loading shared files…
        </div>
      ) : documents.length === 0 ? (
        <V1EmptyState
          title="No shared files yet"
          description="Upload a .txt, .md, or .pdf document to make it searchable for everyone in this workspace."
        />
      ) : (
        <div
          style={{
            background: '#ffffff',
            border: '1px solid #e5e7eb',
            borderRadius: 10,
            overflow: 'hidden',
          }}
        >
          <table
            data-testid="team-knowledge-table"
            style={{
              width: '100%',
              borderCollapse: 'collapse',
              fontSize: 13,
            }}
          >
            <thead>
              <tr style={{ background: '#f9fafb', borderBottom: '1px solid #e5e7eb', textAlign: 'left' }}>
                <th style={{ padding: '10px 14px', fontWeight: 600, color: '#374151' }}>File</th>
                <th style={{ padding: '10px 14px', fontWeight: 600, color: '#374151', width: 180 }}>Uploaded by</th>
                <th style={{ padding: '10px 14px', fontWeight: 600, color: '#374151', width: 130 }}>Added</th>
                <th style={{ padding: '10px 14px', fontWeight: 600, color: '#374151', width: 220, textAlign: 'right' }}></th>
              </tr>
            </thead>
            <tbody>
              {documents.map((doc) => {
                const canDelete = isAdmin || doc.isOwn;
                const confirmPrompt = !doc.isOwn && isAdmin
                  ? `Delete file uploaded by ${doc.uploadedByName}?`
                  : 'Delete this file?';
                return (
                  <tr
                    key={doc.id}
                    data-testid={`team-knowledge-row-${doc.id}`}
                    style={{ borderBottom: '1px solid #f3f4f6' }}
                  >
                    <td style={{ padding: '10px 14px', color: '#111827', wordBreak: 'break-word' }}>
                      <span style={{ fontWeight: 500 }}>{doc.filename}</span>
                      <span style={{ marginLeft: 8, fontSize: 11, color: '#9ca3af' }}>
                        {formatFileSize(doc.fileSize)}
                      </span>
                    </td>
                    <td style={{ padding: '10px 14px', color: '#4b5563' }}>
                      {doc.isOwn ? 'You' : doc.uploadedByName}
                    </td>
                    <td style={{ padding: '10px 14px', color: '#6b7280', whiteSpace: 'nowrap' }}>
                      {formatDate(doc.createdAt)}
                    </td>
                    <td style={{ padding: '10px 14px', textAlign: 'right' }}>
                      {canDelete ? (
                        <V1ConfirmButton
                          label="Delete"
                          confirmPrompt={confirmPrompt}
                          confirmLabel="Delete"
                          onConfirm={() => handleDelete(doc)}
                        />
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
