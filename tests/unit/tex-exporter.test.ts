import { describe, expect, it } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import {
  BUILTIN_PROFILES,
  computeAttachmentId,
  migrateSnapshot,
} from '@referat-ai/document-model';
import {
  escapeLatexText,
  escapeLatexUrl,
  exportProjectBundle,
  exportToLatex,
} from '@referat-ai/tex-exporter';

describe('tex-exporter', () => {
  it('escapes text, URLs, and arbitrary LaTeX commands in body text safely by context', () => {
    expect(escapeLatexText('100% & $5_0 \\input{hack}')).toBe(
      '100\\% \\& \\$5\\_0 \\textbackslash{}input\\{hack\\}',
    );
    expect(escapeLatexUrl('https://example.com/a_b?q=1&x=2#top')).toBe(
      'https://example.com/a_b?q=1\\&x=2\\#top',
    );
  });

  it('produces standalone main.tex when document has no attachments', () => {
    const profile = BUILTIN_PROFILES[0];
    const snapshot = migrateSnapshot({
      schemaVersion: 2,
      documentId: 'no-img-doc',
      revision: 4,
      language: 'ru',
      paperType: 'report',
      profileId: profile.id,
      profileVersion: profile.version,
      titlePage: {
        university: 'СПбПУ',
        title: 'Отчет без рисунков',
        authorName: 'А.Б. Ветров',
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
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Опасный текст \\write18{ls} и ' },
              {
                type: 'text',
                text: 'ссылка',
                marks: [{ type: 'link', attrs: { href: 'https://spbstu.ru/?a=1&b=2' } }],
              },
              { type: 'text', text: ', формула ' },
              { type: 'inlineMath', attrs: { id: 'm-1', latex: 'a^2 + b^2 = c^2' } },
              { type: 'footnote', attrs: { id: 'fn-1', text: 'Примечание 100%' } },
            ],
          },
        ],
      },
      sources: [],
      attachments: [],
    });

    const bundle = exportProjectBundle(snapshot, profile, new Map());
    expect(bundle.kind).toBe('tex');
    expect(bundle.filename).toBe('no-img-doc-rev4.tex');
    expect(bundle.tex).toContain('\\documentclass[a4paper,12pt]{report}');
    expect(bundle.tex).toContain('\\tableofcontents');
    expect(bundle.tex).toContain('\\textbackslash{}write18\\{ls\\}');
    expect(bundle.tex).toContain('\\href{https://spbstu.ru/?a=1\\&b=2}{ссылка}');
    expect(bundle.tex).toContain('$a^2 + b^2 = c^2$');
    expect(bundle.tex).toContain('\\footnote{Примечание 100\\%}');
  });

  it('produces deterministic ZIP bundle with main.tex, assets/, and BUILD.md when figures exist', () => {
    const profile = BUILTIN_PROFILES[0];
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const attId = computeAttachmentId(pngBytes);

    const snapshot = migrateSnapshot({
      schemaVersion: 2,
      documentId: 'zip-doc',
      revision: 18,
      language: 'ru',
      paperType: 'referat',
      profileId: profile.id,
      profileVersion: profile.version,
      titlePage: {
        university: 'СПбПУ',
        title: 'Отчет с рисунком',
        authorName: 'А.Б. Ветров',
        city: 'Санкт-Петербург',
        year: '2026',
      },
      content: {
        type: 'doc',
        content: [
          {
            type: 'heading',
            attrs: { id: 'h-1', level: 1, numbered: true },
            content: [{ type: 'text', text: 'Глава' }],
          },
          {
            type: 'figure',
            attrs: {
              id: 'fig-1',
              attachmentId: attId,
              caption: 'График',
              altText: 'График зависимости',
              widthPercent: 75,
            },
          },
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'См. ' },
              { type: 'crossRef', attrs: { id: 'r-1', targetId: 'fig-1', targetKind: 'figure' } },
              { type: 'text', text: ' ' },
              { type: 'citation', attrs: { id: 'c-1', sourceIds: ['src-1'] } },
            ],
          },
        ],
      },
      sources: [
        { id: 'src-1', type: 'book', authors: 'Кнут Д.', title: 'Искусство программирования', year: '2020' },
      ],
      attachments: [
        {
          id: attId,
          mimeType: 'image/png',
          byteLength: pngBytes.byteLength,
          originalFilename: 'user-file-name.png',
        },
      ],
    });

    const bundle = exportProjectBundle(snapshot, profile, new Map([[attId, pngBytes]]));
    expect(bundle.kind).toBe('zip');
    expect(bundle.zipBytes).toBeDefined();

    const files = unzipSync(bundle.zipBytes!);
    expect(Object.keys(files)).toContain('main.tex');
    expect(Object.keys(files)).toContain('BUILD.md');
    const assetKey = Object.keys(files).find((k) => k.startsWith('assets/'));
    expect(assetKey).toBe(`assets/${attId}.png`);
    expect(files[assetKey!]).toEqual(pngBytes);

    const texText = strFromU8(files['main.tex']);
    expect(texText).toContain(`\\includegraphics[width=0.75\\textwidth]{assets/${attId}.png}`);
    expect(texText).toContain('рис.~\\ref{fig:fig-1}');
    expect(texText).toContain('\\cite{src:src-1}');

    const buildText = strFromU8(files['BUILD.md']);
    expect(buildText).toContain('TeX Live 2024');
    expect(buildText).toContain('pdflatex');

    // Deterministic output check
    const second = exportToLatex(snapshot, profile);
    expect(second.tex).toBe(texText);
  });
});
