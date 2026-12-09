import type { SQL } from 'bun';
import { createHash } from 'node:crypto';

const digest = /^[a-f0-9]{64}$/;

/** Bind an exceptional namesake decision to exactly the reviewed document identities. */
export function legacyDocumentSetDigest(digests: readonly string[]) {
  if (!digests.length || digests.length>32 || digests.some(x => !digest.test(x))) throw Error('Invalid document evidence.');
  return createHash('sha256').update([...new Set(digests)].sort().join(',')).digest('hex');
}
export async function legacyIdentityReview(sql: SQL, coldkey: string, applicantId: string, legalNames: readonly string[], documentDigests: readonly string[]) {
  if (!legalNames.length || legalNames.length>64 || legalNames.some(n => !n || n.length>240)) return true;
  const [r] = await sql`SELECT public.kitani_legacy_name_review(${coldkey},${applicantId},${JSON.stringify(legalNames)}::text::jsonb,
    ${legacyDocumentSetDigest(documentDigests)}) AS needs_review`;
  return r?.needs_review !== false;
}
export async function legacyFileEvidenceExists(sql: SQL,coldkey: string) {
  const [r] = await sql`SELECT public.kitani_legacy_document_match(${coldkey},NULL) AS available`;
  return r?.available !== false;
}
export async function legacyFileConflict(sql: SQL,coldkey: string,approvedFileDigests: readonly string[]) {
  if (!approvedFileDigests.length || approvedFileDigests.length>40 || approvedFileDigests.some(x => !digest.test(x))) throw Error('Missing approved document file evidence.');
  const [r] = await sql`SELECT public.kitani_legacy_document_match(${coldkey},${JSON.stringify(approvedFileDigests)}::text::jsonb) AS conflict`;
  return r?.conflict !== false;
}
