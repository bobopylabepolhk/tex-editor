import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_PROFILES, migrateSnapshot } from '@referat-ai/document-model';
import { sanitizePastedHtml } from '../../src/editor/paste.ts';
import { EditorController } from '../../src/editor/controller.ts';
import { DraftStorage, StorageQuotaError } from '../../src/persistence/indexeddb.ts';
import { mountEditor } from '../../src/index.ts';

function createMinimalSnapshot(documentId: string, title = 'Тест') {
  return migrateSnapshot({
    schemaVersion: 2,
    documentId,
    revision: 1,
    language: 'ru',
    paperType: 'referat',
    profileId: BUILTIN_PROFILES[0].id,
    profileVersion: BUILTIN_PROFILES[0].version,
    titlePage: {
      university: 'СПбПУ',
      title,
      authorName: 'Студент',
      city: 'Санкт-Петербург',
      year: '2026',
    },
    content: {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { id: `h-${documentId}`, level: 1, numbered: false },
          content: [{ type: 'text', text: 'Введение' }],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Начальный текст.' }],
        },
      ],
    },
    sources: [],
    attachments: [],
  });
}

describe('paste sanitization & editor lifecycle', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('strips MS Word styles/fonts and warns on unsupported merged cells and VML shapes', () => {
    const wordHtml = `
      <!--[if gte mso 9]><xml><w:WordDocument></w:WordDocument></xml><![endif]-->
      <p class="MsoNormal" style="font-family: Calibri; margin-left: 36pt; mso-bidi-font-size: 11pt;">
        <span style="font-size: 14pt; color: red;"><b>Важный</b> <i>фрагмент</i></span>
        <v:shape><v:imagedata src="file:///C:/temp/img.png"/></v:shape>
      </p>
      <table style="border-collapse: collapse;">
        <tr><td colspan="2">Заголовок</td></tr>
        <tr><td>A</td><td>B</td></tr>
      </table>
    `;

    const res = sanitizePastedHtml(wordHtml);
    expect(res.html).not.toContain('Calibri');
    expect(res.html).not.toContain('MsoNormal');
    expect(res.html).not.toContain('style=');
    expect(res.html).toContain('<strong>Важный</strong>');
    expect(res.html).toContain('<em>фрагмент</em>');
    expect(res.html).toContain('<table>');
    expect(res.html).not.toContain('colspan');

    expect(res.warnings.length).toBeGreaterThanOrEqual(2);
    expect(res.warnings.some((w) => w.includes('объединенные ячейки'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('изображения'))).toBe(true);
  });

  it('isolates two editor instances on one page (no shared undo history or drafts)', async () => {
    const hostA = document.createElement('div');
    const hostB = document.createElement('div');
    document.body.append(hostA, hostB);

    const handleA = mountEditor(hostA, {
      initialSnapshot: createMinimalSnapshot('doc-A', 'Работа А'),
      storageNamespace: 'iso-test-A',
      autosaveDebounceMs: 5000,
    });
    const handleB = mountEditor(hostB, {
      initialSnapshot: createMinimalSnapshot('doc-B', 'Работа Б'),
      storageNamespace: 'iso-test-B',
      autosaveDebounceMs: 5000,
    });

    await new Promise((r) => setTimeout(r, 50));

    // Edit title in A only
    const titleInputA = hostA.querySelector('#tab-title') as HTMLButtonElement;
    titleInputA.click();
    await new Promise((r) => setTimeout(r, 20));
    const inputA = hostA.querySelector('#title-field-title') as HTMLInputElement;
    inputA.value = 'Измененная Работа А';
    inputA.dispatchEvent(new Event('input', { bubbles: true }));

    expect(handleA.getSnapshot().titlePage.title).toBe('Измененная Работа А');
    expect(handleB.getSnapshot().titlePage.title).toBe('Работа Б');

    handleA.destroy();
    handleB.destroy();
    hostA.remove();
    hostB.remove();
  });

  it('handles IndexedDB quota exhaustion gracefully without losing in-memory edits', async () => {
    vi.spyOn(DraftStorage.prototype, 'saveDraft').mockRejectedValue(
      new StorageQuotaError('Quota exceeded simulated'),
    );

    const savedEvents: Array<{ status: string; error?: string }> = [];
    const controller = new EditorController({
      initialSnapshot: createMinimalSnapshot('quota-doc'),
      storageNamespace: 'quota-test',
      autosaveDebounceMs: 10_000,
      onSaved: (info) => savedEvents.push(info),
    });

    const mountEl = document.createElement('div');
    await controller.initializeWithEditor(mountEl);

    controller.updateTitleField('title', 'Непотерянный текст');
    await controller.saveNow();

    const state = controller.getPersistenceState();
    expect(state.status).toBe('save_failed');
    expect(state.errorMessage).toContain('Quota exceeded');
    expect(controller.getSnapshot().titlePage.title).toBe('Непотерянный текст');
    expect(savedEvents.at(-1)?.status).toBe('save_failed');

    controller.destroy();
  });

  it('handles unmounting during an active save without throwing or firing post-destroy callbacks', async () => {
    let resolveServerSave!: (val: { serverRevision: number; savedAt: string }) => void;
    const serverPromise = new Promise<{ serverRevision: number; savedAt: string }>((resolve) => {
      resolveServerSave = resolve;
    });

    const onSaved = vi.fn();
    const controller = new EditorController({
      initialSnapshot: createMinimalSnapshot('unmount-doc'),
      storageNamespace: 'unmount-test',
      autosaveDebounceMs: 10_000,
      persistenceAdapter: {
        saveSnapshot: () => serverPromise,
      },
      onSaved,
    });

    const mountEl = document.createElement('div');
    await controller.initializeWithEditor(mountEl);
    controller.updateTitleField('title', 'Сохранение перед закрытием');

    const saveTask = controller.saveNow();
    // Unmount immediately while saveSnapshot is still pending
    controller.destroy();

    resolveServerSave({ serverRevision: 2, savedAt: new Date().toISOString() });
    await expect(saveTask).resolves.toBeUndefined();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('preserves local copy on revision conflict and captures immutable snapshot for PDF render', async () => {
    const serverSnap = createMinimalSnapshot('conflict-doc', 'Серверная версия');
    serverSnap.revision = 10;

    const controller = new EditorController({
      initialSnapshot: createMinimalSnapshot('conflict-doc', 'Локальная версия'),
      storageNamespace: 'conflict-test',
      autosaveDebounceMs: 10_000,
      persistenceAdapter: {
        saveSnapshot: async () => ({
          conflict: true,
          serverSnapshot: serverSnap,
        }),
      },
      pdfAdapter: {
        renderPdf: async ({ snapshot }) => {
          // Simulate editing while PDF is still rendering!
          controller.updateTitleField('title', 'Редактирование во время рендера');
          return {
            pdfBytes: new TextEncoder().encode('%PDF-1.4\n%%EOF'),
            revision: snapshot.revision,
          };
        },
      },
    });

    const mountEl = document.createElement('div');
    await controller.initializeWithEditor(mountEl);

    await controller.saveNow();
    expect(controller.getPersistenceState().status).toBe('conflict');
    expect(controller.getSnapshot().titlePage.title).toBe('Локальная версия');

    const revBeforeRender = controller.getSnapshot().revision;
    await controller.renderPrintLayout();
    const renderState = controller.getRenderState();
    expect(renderState.status).toBe('ready');
    expect(renderState.renderRevision).toBe(revBeforeRender);
    expect(renderState.currentRevision).toBe(revBeforeRender + 1);
    expect(renderState.summaryText).toContain(`PDF для ревизии ${revBeforeRender}`);
    expect(renderState.summaryText).toContain(`текущая ревизия: ${revBeforeRender + 1}`);

    controller.destroy();
  });

  it('starts blank when neither initialSnapshot nor exampleTemplate is provided, and loads exampleTemplate prop when passed', () => {
    const blankController = new EditorController({
      storageNamespace: 'blank-test',
    });
    expect(blankController.getSnapshot().titlePage.title).toBe('');
    expect(blankController.getSnapshot().sources).toEqual([]);
    blankController.destroy();

    const tpl = createMinimalSnapshot('tpl-doc', 'Шаблон из пропа');
    const tplController = new EditorController({
      exampleTemplate: { snapshot: tpl },
      storageNamespace: 'tpl-test',
    });
    expect(tplController.getSnapshot().titlePage.title).toBe('Шаблон из пропа');
    expect(tplController.hasExampleTemplate()).toBe(true);
    tplController.destroy();
  });

  it('inserts a figure and replaces its src attachment in place while keeping stable figure ID', async () => {
    const controller = new EditorController({
      initialSnapshot: createMinimalSnapshot('fig-replace-doc'),
      storageNamespace: 'fig-replace-test',
      autosaveDebounceMs: 10_000,
    });
    const mountEl = document.createElement('div');
    await controller.initializeWithEditor(mountEl);

    const bytes1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 1, 1]);
    const bytes2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 2, 2]);

    const attId1 = await controller.addImageAttachmentAndInsertFigure({
      bytes: bytes1,
      mimeType: 'image/png',
      originalFilename: 'first.png',
      caption: 'Первый вариант',
      widthPercent: 75,
    });

    const figNodeBefore = controller
      .getSnapshot()
      .content.content?.find((n) => n.type === 'figure');
    expect(figNodeBefore?.attrs?.attachmentId).toBe(attId1);
    const stableFigId = String(figNodeBefore?.attrs?.id);

    const attId2 = await controller.replaceFigureImageAttachment(stableFigId, {
      bytes: bytes2,
      mimeType: 'image/png',
      originalFilename: 'second.png',
      caption: 'Обновленный вариант',
      widthPercent: 80,
    });
    expect(attId2).not.toBe(attId1);

    const figNodeAfter = controller
      .getSnapshot()
      .content.content?.find((n) => n.type === 'figure');
    expect(figNodeAfter?.attrs?.id).toBe(stableFigId);
    expect(figNodeAfter?.attrs?.attachmentId).toBe(attId2);
    expect(figNodeAfter?.attrs?.caption).toBe('Обновленный вариант');

    controller.destroy();
  });
});
