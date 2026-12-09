import { createHash } from 'node:crypto';
import type { SumsubConfig } from './sumsub';
import { signedSumsubRequest, type SumsubRequester } from './sumsub-request';
import { HttpError } from './operator';

const legacyUploadLimit = 10 * 1024 * 1024;
const unavailable = () => new HttpError(503,'The document comparison is unavailable. Please try again shortly.');

async function readChunks(response:Response, limit:number, consume:(chunk:Uint8Array) => void) {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  let size = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); return false; }
      consume(value);
    }
    if (size === 0) throw unavailable();
    return true;
  } finally { reader.releaseLock(); }
}

/** Compare the original bytes of the approved ID sides with hashes of earlier
 * manual uploads. Only the hashes leave this function. A re-photographed ID
 * needs the independent signer-name and vendor duplicate checks. */
export async function approvedLegacyFileHashes(config:SumsubConfig, applicantId:string, request:SumsubRequester = fetch):Promise<string[]> {
  if (!/^[a-z0-9]{24}$/.test(applicantId)) throw unavailable();
  const base = '/resources/applicants/' + applicantId;
  const meta = await signedSumsubRequest(config,request,'GET',base + '/requiredIdDocsStatus');
  const chunks:Buffer[] = [];
  if (!await readChunks(meta,256 * 1024,chunk => chunks.push(Buffer.from(chunk)))) throw unavailable();
  let step;
  try { step = JSON.parse(Buffer.concat(chunks).toString('utf8')).IDENTITY; } catch { throw unavailable(); }
  if (step?.reviewResult?.reviewAnswer !== 'GREEN' || !Array.isArray(step.imageIds) || !step.imageIds.length || step.imageIds.length > 6) throw unavailable();
  const images = new Set<string>();
  for (const imageId of step.imageIds) {
    if (!['number','string'].includes(typeof imageId) || !/^[0-9]{1,18}$/.test(String(imageId))) throw unavailable();
    const review = step.imageReviewResults?.[String(imageId)]?.reviewAnswer;
    if (review === 'RED') continue;
    if (review !== undefined && review !== 'GREEN') throw unavailable();
    images.add(String(imageId));
  }
  if (!images.size) throw unavailable();
  const hashes:string[] = [];
  for (const id of images) {
    const photo = await signedSumsubRequest(config,request,'GET',base+'/resources/'+id);
    const digest = createHash('sha256');
    // A file larger than the original portal upload limit cannot match a legacy upload.
    if (await readChunks(photo,legacyUploadLimit,chunk => digest.update(chunk))) hashes.push(digest.digest('hex'));
  }
  return hashes;
}
