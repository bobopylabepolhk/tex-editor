import { describe, expect, it } from 'vitest';
import {
  BUILTIN_PROFILES,
  computeAttachmentId,
  computeDocumentNumbers,
  diffProfiles,
  extractOutline,
  migrateSnapshot,
  moveSectionInDoc,
  moveSectionRelative,
  validateMathExpression,
  validateSnapshot,
  type DocNode,
  type DocumentSnapshot,
} from '@referat-ai/document-model';

function createBaseSnapshot(): DocumentSnapshot {
  return migrateSnapshot({
    schemaVersion: 1,
    documentId: 'test-doc-1',
    revision: 3,
    language: 'ru',
    paperType: 'referat',
    profileId: 'spbstu-gost-report',
    profileVersion: '1.0.0',
    titlePage: {
      university: 'СПбПУ',
      title: 'Исследование алгоритмов',
      authorName: 'И.И. Иванов',
      city: 'Санкт-Петербург',
      year: '2026',
      department: '',
    },
    content: {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { id: 'h-intro', level: 1, numbered: false },
          content: [{ type: 'text', text: 'Введение' }],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Текст введения.' }],
        },
        {
          type: 'heading',
          attrs: { id: 'h-ch1', level: 1, numbered: true },
          content: [{ type: 'text', text: 'Глава первая' }],
        },
        {
          type: 'heading',
          attrs: { id: 'h-ch1-sub1', level: 2, numbered: true },
          content: [{ type: 'text', text: 'Подраздел 1.1' }],
        },
        {
          type: 'figure',
          attrs: {
            id: 'fig-1',
            attachmentId: 'sha256-abc',
            caption: 'Первый рисунок',
            altText: 'Описание 1',
          },
        },
        {
          type: 'heading',
          attrs: { id: 'h-ch2', level: 1, numbered: true },
          content: [{ type: 'text', text: 'Глава вторая' }],
        },
        {
          type: 'figure',
          attrs: {
            id: 'fig-2',
            attachmentId: 'sha256-def',
            caption: 'Второй рисунок',
            altText: 'Описание 2',
          },
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'См. ' },
            { type: 'crossRef', attrs: { id: 'ref-1', targetId: 'fig-1', targetKind: 'figure' } },
          ],
        },
      ],
    },
    sources: [
      { id: 's1', type: 'book', authors: 'Иванов И.И.', title: 'Книга', year: '2022' },
    ],
    attachments: [
      { id: 'sha256-abc', mimeType: 'image/png', byteLength: 10, originalFilename: 'a.png' },
      { id: 'sha256-def', mimeType: 'image/png', byteLength: 12, originalFilename: 'b.png' },
    ],
  });
}

describe('document-model', () => {
  it('migrates schemaVersion 1 snapshots to v2 and preserves stable IDs', () => {
    const snap = createBaseSnapshot();
    expect(snap.schemaVersion).toBe(2);
    expect(snap.abstract.enabled).toBe(false);
    expect(snap.acknowledgedWarnings).toEqual([]);
  });

  it('computes identical content-addressed attachment IDs regardless of filename', () => {
    const bytesA = new Uint8Array([1, 2, 3, 4, 5]);
    const bytesB = new Uint8Array([1, 2, 3, 4, 5]);
    const bytesC = new Uint8Array([9, 8, 7]);
    expect(computeAttachmentId(bytesA)).toBe(computeAttachmentId(bytesB));
    expect(computeAttachmentId(bytesA)).not.toBe(computeAttachmentId(bytesC));
    expect(computeAttachmentId(bytesA)).toMatch(/^sha256-[0-9a-f]{32}$/);
  });

  it('moves a section together with its subsections and updates dynamic figure numbering', () => {
    const snap = createBaseSnapshot();
    const beforeNums = computeDocumentNumbers(snap.content, snap.sources);
    expect(beforeNums.figures.get('fig-1')).toBe(1);
    expect(beforeNums.figures.get('fig-2')).toBe(2);

    const moved = moveSectionInDoc(snap.content, 'h-ch1', 'down');
    expect(moved.moved).toBe(true);

    const outline = extractOutline(moved.doc);
    expect(outline.map((o) => o.id)).toEqual(['h-intro', 'h-ch2', 'h-ch1', 'h-ch1-sub1']);

    // Figure fig-1 moved with Chapter 1 after Chapter 2, so fig-2 becomes #1 and fig-1 becomes #2!
    const afterNums = computeDocumentNumbers(moved.doc, snap.sources);
    expect(afterNums.figures.get('fig-2')).toBe(1);
    expect(afterNums.figures.get('fig-1')).toBe(2);

    // Drag-and-drop relative move back before Chapter 2
    const movedBack = moveSectionRelative(moved.doc, 'h-ch1', 'h-ch2', 'before');
    expect(movedBack.moved).toBe(true);
    expect(extractOutline(movedBack.doc).map((o) => o.id)).toEqual([
      'h-intro',
      'h-ch1',
      'h-ch1-sub1',
      'h-ch2',
    ]);

    // Cross-level relative move is rejected
    const invalidMove = moveSectionRelative(moved.doc, 'h-ch1-sub1', 'h-ch2', 'after');
    expect(invalidMove.moved).toBe(false);
  });

  it('validates supported math grammar and rejects unsafe commands or unmatched braces', () => {
    expect(validateMathExpression('\\frac{1}{n} \\sum_{i=1}^{n} x_i').valid).toBe(true);
    expect(validateMathExpression('\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}').valid).toBe(
      true,
    );

    const unsafe = validateMathExpression('\\write18{rm -rf /}');
    expect(unsafe.valid).toBe(false);
    expect(unsafe.error).toContain('forbidden');

    const unmatched = validateMathExpression('\\frac{a}{b');
    expect(unmatched.valid).toBe(false);
    expect(unmatched.error).toContain('Unclosed');
  });

  it('enforces profile-specific rules and diffs profile versions', () => {
    const snap = createBaseSnapshot();
    const v1 = BUILTIN_PROFILES.find((p) => p.id === 'spbstu-gost-report' && p.version === '1.0.0')!;
    const v11 = BUILTIN_PROFILES.find((p) => p.id === 'spbstu-gost-report' && p.version === '1.1.0')!;

    // Missing department in v1.0.0 is only a warning, not an error
    const diagsV1 = validateSnapshot(snap, v1);
    const deptWarn = diagsV1.find((d) => d.id === 'title.recommended.department');
    expect(deptWarn?.severity).toBe('warning');
    expect(diagsV1.some((d) => d.severity === 'error')).toBe(false);

    // Switching to v1.1.0 makes missing department, supervisor, abstract, conclusion, minSources errors
    const diagsV11 = validateSnapshot(snap, v11);
    expect(diagsV11.find((d) => d.id === 'title.missing.department')?.severity).toBe('error');

    const diffs = diffProfiles(v1, v11);
    expect(diffs.some((d) => d.key === 'fontSizePt' && d.after === '14 pt')).toBe(true);
    expect(diffs.some((d) => d.key === 'department')).toBe(true);
  });

  it('points invalid math diagnostics to the specific math node ID and flags broken refs/citations', () => {
    const snap = createBaseSnapshot();
    const doc = snap.content as DocNode;
    doc.content!.push(
      {
        type: 'displayMath',
        attrs: { id: 'eq-bad', latex: '\\input{secret}' },
      },
      {
        type: 'paragraph',
        content: [
          { type: 'citation', attrs: { id: 'cit-broken', sourceIds: ['deleted-src'] } },
          { type: 'crossRef', attrs: { id: 'ref-broken', targetId: 'missing-fig', targetKind: 'figure' } },
        ],
      },
    );

    const v1 = BUILTIN_PROFILES[0];
    const diags = validateSnapshot(snap, v1);
    const mathDiag = diags.find((d) => d.target.kind === 'node' && d.target.nodeId === 'eq-bad');
    expect(mathDiag?.severity).toBe('error');
    expect(diags.some((d) => d.id.startsWith('citation.broken'))).toBe(true);
    expect(diags.some((d) => d.id.startsWith('ref.broken'))).toBe(true);
  });
});
