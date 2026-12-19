import {expect,test} from 'bun:test';
import {signerMismatch} from '../src/identity-name';
const business={signer_name:'Díaz García, María José',legal_name:'Empresa SL',entity:'limited company'};
test('complete approved name includes middle names and allows accents, case, punctuation and family-first order',()=>{
  const doc={firstName:'Maria',middleName:'Jose',lastName:'Diaz-Garcia'};
  expect(signerMismatch(business,doc)).toBeNull();
  for (const signer_name of ['Maria Diaz','M Jose Diaz Garcia','Maria Jose Diaz Garcia Garcia','MariaJose DiazGarcia','Other Person'])
    expect(signerMismatch({...business,signer_name},doc)).toBe('identity_name_mismatch');
  expect(signerMismatch(business,{firstName:'Maria'})).toBe('identity_name_unavailable');
});
test('an individual must match both the agreement party and signatory; company names do not identify the representative',()=>{
  const doc={firstName:'Jane',lastName:'Smith'};
  expect(signerMismatch({...business,entity:'an individual',signer_name:'Jane Smith',legal_name:'Other Person'},doc)).toBe('identity_name_mismatch');
  expect(signerMismatch({...business,entity:'family ???',signer_name:'Jane Smith'},doc)).toBe('identity_name_unavailable');
  expect(signerMismatch({...business,signer_name:'Jane Smith'},doc)).toBeNull();
});
test('native unspaced family-first and complete document transliterations work',()=>{
  const doc={firstName:'小明',lastName:'王',firstNameEn:'Xiaoming',lastNameEn:'Wang'};
  for (const signer_name of ['王小明','小明 王','Wang Xiaoming']) expect(signerMismatch({...business,signer_name},doc)).toBeNull();
  expect(signerMismatch({...business,signer_name:'Wang Xiaoming'},{...doc,middleName:'明'})).toBe('identity_name_mismatch');
});

test('incomplete or conflicting OCR fields remain on hold',()=>{
  const doc={country:'VNM',idDocType:'DRIVERS',firstName:'TRẦN MINH AN',firstNameEn:'TRAN MINH AN'};
  const party={entity:'individual',legal_name:'Tran An',signer_name:'Tran Minh An'};
  expect(signerMismatch(party,doc)).toBe('identity_name_mismatch');
  for(const patch of [{country:'USA'},{idDocType:'PASSPORT'},{firstNameEn:undefined},{firstNameEn:'Tran Minh Anh'},
    {firstName:'Tran An',firstNameEn:'Tran An'},{middleName:'Minh'}])
    expect(signerMismatch(party,{...doc,...patch})).toBe('identity_name_unavailable');
});

test('Indian ID card full-name field needs both complete OCR forms and both individual names',()=>{
  const doc={country:'IND',idDocType:'ID_CARD',firstName:'Asha Singh',firstNameEn:'ASHA SINGH'};
  const party={entity:'individual',legal_name:'Asha Singh',signer_name:'Asha Singh'};
  expect(signerMismatch(party,doc)).toBeNull();
  for(const patch of [{signer_name:'Asha'},{legal_name:'Asha'},{legal_name:'Asha K Singh'}])
    expect(signerMismatch({...party,...patch},doc)).toBe('identity_name_mismatch');
  for(const patch of [{country:'USA'},{idDocType:'PASSPORT'},{firstNameEn:undefined},{firstNameEn:'Asha Raj'},
    {firstName:'Asha',firstNameEn:'Asha'},{middleNameEn:'Devi'}])
    expect(signerMismatch(party,{...doc,...patch})).toBe('identity_name_unavailable');
});
