import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PROFILES,
  computeAttachmentId,
  migrateSnapshot,
  sha256Hex,
  type DocumentSnapshot,
} from '@referat-ai/document-model';
import {
  DocumentApiError,
  createDocumentApiClient,
  createHttpPdfRenderAdapter,
  createHttpPersistenceAdapter,
} from '../../src/api/index.ts';

function makeSnapshot(documentId = 'doc-api-1', revision = 1): {
  snapshot: DocumentSnapshot;
  attachments: Map<string, Uint8Array>;
  attId: string;
  pngBytes: Uint8Array;
} {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 20, 30]);
  const attId = computeAttachmentId(pngBytes);
  const snapshot = migrateSnapshot({
    schemaVersion: 2,
    documentId,
    revision,
    language: 'ru',
    paperType: 'referat',
    profileId: BUILTIN_PROFILES[0].id,
    profileVersion: BUILTIN_PROFILES[0].version,
    titlePage: {
      university: 'СПбПУ',
      title: 'Проверка API',
      authorName: 'И.И. Иванов',
      city: 'Санкт-Петербург',
      year: '2026',
    },
    content: {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { id: 'h-1', level: 1, numbered: false },
          content: [{ type: 'text', text: 'Введение' }],
        },
      ],
    },
    sources: [],
    attachments: [
      {
        id: attId,
        mimeType: 'image/png',
        byteLength: pngBytes.byteLength,
        originalFilename: 'diagram.png',
      },
    ],
  });
  return { snapshot, attachments: new Map([[attId, pngBytes]]), attId, pngBytes };
}

describe('DocumentApiClient (/save and /render)', () => {
  it('sends POST /save with canonical DocumentSnapshot, Idempotency-Key, sha256 attachments, and handles documentSecret', async () => {
    const { snapshot, attachments, attId, pngBytes } = makeSnapshot('doc-save-1', 1);
    const fetchMock = vi.fn<typeof fetch>();

    // First save -> 201 Created with documentSecret
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          documentId: snapshot.documentId,
          revision: 1,
          parentRevision: null,
          snapshotHash: 'sha256:abc',
          profileId: snapshot.profileId,
          profileVersion: snapshot.profileVersion,
          savedAt: '2026-12-06T12:00:00.000Z',
          state: 'saved',
          documentSecret: 'sec-initial-123',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    // Second save -> 200 OK with X-Document-Secret verified
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          documentId: snapshot.documentId,
          revision: 2,
          parentRevision: 1,
          snapshotHash: 'sha256:def',
          profileId: snapshot.profileId,
          profileVersion: snapshot.profileVersion,
          savedAt: '2026-12-06T12:01:00.000Z',
          state: 'saved',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = createDocumentApiClient({
      baseUrl: 'http://localhost:3000/',
      renderPollIntervalMs: 10,
      fetchImpl: fetchMock,
    });
    const adapter = createHttpPersistenceAdapter(client);

    const firstRes = await adapter.saveSnapshot(snapshot, {
      baseRevision: null,
      attachments,
    });
    expect(firstRes.conflict).toBeFalsy();
    if (!firstRes.conflict) {
      expect(firstRes.serverRevision).toBe(1);
      expect(firstRes.documentSecret).toBe('sec-initial-123');
    }

    const [firstUrl, firstInit] = fetchMock.mock.calls[0];
    expect(firstUrl).toBe('http://localhost:3000/save');
    expect(firstInit?.method).toBe('POST');
    const firstHeaders = firstInit?.headers as Record<string, string>;
    expect(firstHeaders['Content-Type']).toBe('application/json');
    expect(firstHeaders['Idempotency-Key']).toBeTruthy();
    expect(firstHeaders['X-Document-Secret']).toBeUndefined();

    const parsedBody = JSON.parse(String(firstInit?.body));
    expect(parsedBody.documentId).toBe('doc-save-1');
    expect(parsedBody.baseRevision).toBeNull();
    expect(parsedBody.snapshot.schemaVersion).toBe(2);
    expect(parsedBody.snapshot.profileId).toBe('spbstu-gost-report');
    expect(parsedBody.attachments).toHaveLength(1);
    expect(parsedBody.attachments[0].id).toBe(attId);
    expect(parsedBody.attachments[0].mimeType).toBe('image/png');
    expect(parsedBody.attachments[0].sha256).toBe(sha256Hex(pngBytes));

    const secondRes = await adapter.saveSnapshot(
      { ...snapshot, revision: 2 },
      {
        baseRevision: 1,
        attachments,
        documentSecret: 'sec-initial-123',
      },
    );
    expect(secondRes.conflict).toBeFalsy();
    const [, secondInit] = fetchMock.mock.calls[1];
    const secondHeaders = secondInit?.headers as Record<string, string>;
    expect(secondHeaders['X-Document-Secret']).toBe('sec-initial-123');
  });

  it('maps 409 REVISION_CONFLICT to conflict result and throws DocumentApiError for 422', async () => {
    const { snapshot, attachments } = makeSnapshot('doc-conflict', 4);
    const serverSnapshot = { ...snapshot, revision: 5 };
    const fetchMock = vi.fn<typeof fetch>();

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 'REVISION_CONFLICT',
          message: 'Stale baseRevision',
          documentId: snapshot.documentId,
          clientBaseRevision: 4,
          serverRevision: 5,
          currentSnapshot: serverSnapshot,
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 'INVALID_DOCUMENT',
          message: 'Unresolved cross-reference',
          requestId: 'req-422',
        }),
        { status: 422, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = createDocumentApiClient({
      baseUrl: 'http://localhost:3000',
      fetchImpl: fetchMock,
    });

    const conflict = await client.save({
      snapshot,
      baseRevision: 4,
      attachments,
    });
    expect(conflict.conflict).toBe(true);
    if (conflict.conflict) {
      expect(conflict.serverRevision).toBe(5);
      expect(conflict.serverSnapshot.revision).toBe(5);
    }

    await expect(
      client.save({
        snapshot,
        baseRevision: 5,
        attachments,
      }),
    ).rejects.toMatchObject({
      name: 'DocumentApiError',
      status: 422,
      code: 'INVALID_DOCUMENT',
      requestId: 'req-422',
    });
  });

  it('executes async POST /render (submit -> status polling -> result PDF bytes) with separate X-Job-Secret', async () => {
    const { snapshot, attachments } = makeSnapshot('doc-render', 7);
    const pdfPayload = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n%%EOF');
    const fetchMock = vi.fn<typeof fetch>();

    // 1. submit -> 202
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jobId: 'job-99',
          documentId: snapshot.documentId,
          revision: 7,
          status: 'queued',
          jobSecret: 'job-secret-xyz',
        }),
        { status: 202, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    // 2. status -> processing
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jobId: 'job-99',
          documentId: snapshot.documentId,
          revision: 7,
          status: 'processing',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    // 3. status -> succeeded
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jobId: 'job-99',
          documentId: snapshot.documentId,
          revision: 7,
          status: 'succeeded',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    // 4. result -> application/pdf
    fetchMock.mockResolvedValueOnce(
      new Response(pdfPayload, {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      }),
    );

    const client = createDocumentApiClient({
      baseUrl: 'http://localhost:3000',
      renderPollIntervalMs: 5,
      fetchImpl: fetchMock,
    });
    const pdfAdapter = createHttpPdfRenderAdapter(client);
    const onStatusChange = vi.fn();

    const result = await pdfAdapter.renderPdf({
      snapshot,
      tex: '',
      attachments,
      profile: BUILTIN_PROFILES[0],
      documentSecret: 'doc-secret-abc',
      onStatusChange,
    });

    expect(onStatusChange).toHaveBeenCalledWith('preparing');
    expect(result.revision).toBe(7);
    expect(Array.from(result.pdfBytes)).toEqual(Array.from(pdfPayload));

    // Verify submit used X-Document-Secret and status/result used X-Job-Secret
    const submitHeaders = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(submitHeaders['X-Document-Secret']).toBe('doc-secret-abc');
    expect(submitHeaders['X-Job-Secret']).toBeUndefined();

    const statusHeaders = fetchMock.mock.calls[1][1]?.headers as Record<string, string>;
    expect(statusHeaders['X-Job-Secret']).toBe('job-secret-xyz');
    expect(statusHeaders['X-Document-Secret']).toBeUndefined();

    const resultHeaders = fetchMock.mock.calls[3][1]?.headers as Record<string, string>;
    expect(resultHeaders['X-Job-Secret']).toBe('job-secret-xyz');
  });

  it('throws DocumentApiError when /render status returns failed', async () => {
    const { snapshot, attachments } = makeSnapshot('doc-fail', 2);
    const fetchMock = vi.fn<typeof fetch>();

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jobId: 'job-err',
          documentId: snapshot.documentId,
          revision: 2,
          status: 'queued',
        }),
        { status: 202, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jobId: 'job-err',
          documentId: snapshot.documentId,
          revision: 2,
          status: 'failed',
          error: { code: 'TEX_COMPILE_FAILED', message: 'Compilation failed' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = createDocumentApiClient({
      baseUrl: 'http://localhost:3000',
      renderPollIntervalMs: 5,
      fetchImpl: fetchMock,
    });

    await expect(
      client.render({ snapshot, attachments }),
    ).rejects.toBeInstanceOf(DocumentApiError);
  });
});
