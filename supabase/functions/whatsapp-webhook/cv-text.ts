// cv-text.ts
// Turns a CV file's bytes into plain text. Supports PDF and DOCX.
// Anything else (old .doc files, images/scans) returns an empty string:
// the CV is still saved, it just isn't auto-filled.

import { extractText, getDocumentProxy } from 'npm:unpdf@2.1.0';
import { strFromU8, unzipSync } from 'npm:fflate@0.8.3';

export const PDF_MIME = 'application/pdf';
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// Parsing a very large file can exhaust the function's memory, so skip
// auto-fill above this size. The file itself is still saved.
export const MAX_PARSE_BYTES = 6 * 1024 * 1024;

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&');
}

function docxToText(bytes: Uint8Array): string {
  const files = unzipSync(bytes, { filter: (file) => file.name === 'word/document.xml' });
  const xmlBytes = files['word/document.xml'];
  if (!xmlBytes) return '';

  const xml = strFromU8(xmlBytes);
  const withBreaks = xml
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<w:tab[^>]*\/>/g, ' ');
  return decodeXmlEntities(withBreaks.replace(/<[^>]+>/g, ''));
}

async function pdfToText(bytes: Uint8Array): Promise<string> {
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: true });
  return Array.isArray(text) ? text.join('\n') : text;
}

export async function extractCvText(bytes: Uint8Array, mimeType: string): Promise<string> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PARSE_BYTES) return '';

  if (mimeType === PDF_MIME) return (await pdfToText(bytes)).slice(0, 30000);
  if (mimeType === DOCX_MIME) return docxToText(bytes).slice(0, 30000);
  return '';
}