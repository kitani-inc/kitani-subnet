/** The agreement party is either a natural person or an entity represented by its signatory. */
export function individualOperator(entity: string): boolean {
  return /\b(individual|natural person|sole (?:trader|proprietor(?:ship)?)|self[ -]employed|private person)\b/i.test(entity);
}
const businessEntity = /\b(company|corporation|llc|ltd|inc|incorporated|gmbh|limited|partnership|association|foundation|nonprofit|non-profit|sarl|srl|plc|cooperative|enterprise|corporate|organization|organisation)\b/i;

export interface AgreementSigner { signer_name: string; legal_name: string; entity: string; }
function canonicalName(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 240) return null;
  // Remove optional Latin accents, leaving meaningful vowel signs in other scripts intact.
  const normalized = value.normalize('NFKD').toLowerCase().replace(/(\p{Script=Latin})\p{M}+/gu,'$1')
    .replace(/['’ʼʻ]/gu,'').normalize('NFC');
  if (/[^\p{L}\p{M}\p{P}\s]/u.test(normalized)) return null;
  const words = normalized.match(/[\p{L}\p{M}]+/gu);
  return words?.length ? words.sort().join(' ') : null;
}
export function namesOnApprovedDocument(info: Record<string,unknown>): string[] {
  const names = new Set<string>();
  // Only known single-field layouts with matching approved OCR forms.
  const minimum = info.country==='IND' && info.idDocType==='ID_CARD' ? 2
    : info.country==='VNM' && info.idDocType==='DRIVERS' ? 3 : 0;
  if (minimum &&
      ['lastName','lastNameEn','middleName','middleNameEn'].every(k=>info[k]==null || info[k]==='') &&
      typeof info.firstName==='string' && typeof info.firstNameEn==='string') {
    const native=canonicalName(info.firstName);
    if (native && native.split(' ').length>=minimum && native===canonicalName(info.firstNameEn)) {
      names.add(info.firstName);
      names.add(info.firstNameEn);
    }
  }
  const nativeHasMiddle = typeof info.middleName === 'string' && !!info.middleName.trim();
  for (const suffix of ['', 'En']) {
    const first=info['firstName'+suffix], middle=info['middleName'+suffix], last=info['lastName'+suffix];
    if (![first,last].every(s=>typeof s==='string' && s.trim()) || (suffix && nativeHasMiddle && !middle)) continue;
    const parts = [first,middle,last].filter((v):v is string=> typeof v==='string' && !!v.trim());
    const full=parts.join(' ');
    if (canonicalName(full)) names.add(full);
    // Chinese, Japanese and Korean ID names can be written without spaces, family name first.
    if (parts.every(s=>/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(s))) {
      for (const order of [parts,[parts.at(-1)!,...parts.slice(0,-1)]]) {
        const form = order.join(''); if (canonicalName(form)) names.add(form);
      }
    }
  }
  return [...names];
}
export function signerMismatch(agreement:AgreementSigner, verifiedInfo:Record<string,unknown> | undefined): 'identity_name_mismatch'|'identity_name_unavailable'|null {
  const names = new Set(namesOnApprovedDocument(verifiedInfo ?? {}).map(canonicalName));
  const personal=individualOperator(agreement.entity), business=businessEntity.test(agreement.entity);
  // Ambiguous free-form historical entity descriptions need a person to resolve them.
  if (!names.size || (!personal && !business)) return 'identity_name_unavailable';
  const declared = (personal ? [agreement.signer_name,agreement.legal_name] : [agreement.signer_name]).map(canonicalName);
  if (declared.some(name=>!name)) return 'identity_name_unavailable';
  return declared.every(name=>names.has(name!)) ? null : 'identity_name_mismatch';
}
