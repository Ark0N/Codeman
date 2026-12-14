/**
 * @fileoverview Pure policy for the LibreOffice document converter.
 *
 * Two surfaces used to disagree about which LibreOffice to run: the preview
 * converter spawned the bare name `soffice` (whatever the PATH finds first),
 * while `codeman doctor` checked `libreoffice` then `soffice`. On a host with
 * both, doctor reported one binary green while previews ran a different one.
 * This module is the ONE ordered candidate list both read, plus the probe
 * budget and the failure wording. No IO here: the runtime half is
 * `src/office-converter-runtime.ts`.
 *
 * @module config/office-converter
 */

/** Candidate binaries, in order. The doctor registry and the converter both read this list. */
export const OFFICE_CONVERTER_BINS = ['libreoffice', 'soffice'] as const;

/**
 * Budget for the doctor's test conversion. Far below the 5-minute document
 * conversion timeout, and inside the 30 s `GET /api/doctor` budget, so a
 * converter that hangs is reported instead of stalling the report.
 */
export const OFFICE_PROBE_TIMEOUT_MS = 15_000;

/**
 * Why a LibreOffice that is on the PATH cannot be used. LibreOffice exits 0
 * even when a conversion fails, so this verdict comes from "no PDF was
 * produced", never from an exit code. The test file is plain text, so the
 * check exercises Writer only: an install with Impress but no Writer reads as
 * not usable, which is right for `.docx` previews (they need Writer).
 */
export function officeConverterUnusableReason(bin: string, detail?: string): string {
  const because = detail?.trim() ? ` (${detail.trim()})` : '';
  return `LibreOffice at ${bin} could not convert a test text document${because}`;
}

/** Why no converter binary could be resolved at all. */
export function officeConverterMissingReason(): string {
  return `No LibreOffice converter found on the PATH (tried: ${OFFICE_CONVERTER_BINS.join(', ')})`;
}
