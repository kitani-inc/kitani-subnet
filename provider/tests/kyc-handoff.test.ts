import {SQL} from 'bun';
import {test,expect} from 'bun:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {logPreview} from '../src/fraud-events';
import {kycHandoffRoute} from '../src/kyc-handoff';
import {sha256hex} from '../src/crypto';
import {HttpError} from '../src/operator';
import {encodeAddress} from '@polkadot/util-crypto';

test('mobile KYC pairs once, requires desktop consent and expires with the parent session',async()=>{
  const sql=new SQL(process.env.TEST_DATABASE_URL!);
  for(const schema of ['gateway/schema/100-subnet','gateway/schema/101-subnet-zdr','provider/schema/103-provider','gateway/schema/104-coldkey-zdr','provider/schema/104-provider-coldkeys','provider/schema/105-sumsub','provider/schema/108-kyc-sessions','provider/schema/110-kyc-handoffs','provider/schema/111-fraud-events'])
    await sql.unsafe(readFileSync(join(import.meta.dir,'../..',schema+'.sql'),'utf8'));
  const coldkey=encodeAddress(randomBytes(32),42),id=randomUUID(), desktop=randomBytes(32).toString('base64url');
  const actor={coldkey,message:randomUUID(),signature:'fixture'};
  const binding=sha256hex(actor.message);
  const ctx={sql,entryKey:randomBytes(32),origin:'https://provider.kitani.ai',environment:'sandbox',actor:async()=>actor,checkWrite:()=>{},
    kyc:{requireActive:async()=>({id})},sumsub:{start:async(c:string,a:string)=>{
      expect([c,a]).toEqual([coldkey,id]);return {token:'fixture-sdk'};
    }}};
  await sql`INSERT INTO provider_operator_sessions(digest,coldkey,message,signature,expires_at) VALUES(${sha256hex(desktop)},${coldkey},${actor.message},'fixture',now()+interval '1 hour')`;
  await sql`INSERT INTO provider_kyc_attempts(id,environment,coldkey,session_binding,expires_at) VALUES(${id},'sandbox',${coldkey},${binding},now()+interval '1 hour')`;
  const base='/api/operator/verification/handoff';
  let entry='';
  async function call(path:string,body:any,extra:Record<string,string>={}) {
    return (await kycHandoffRoute(new Request(ctx.origin+path,{method:body===null?'GET':'POST',
      headers:{origin:path.startsWith(base)?ctx.origin:'https://kitani.ai','x-kitani-mobile':'1',cookie:'kp_operator='+desktop+'; '+entry,
        'x-kitani-peer':'104.16.0.2','cf-connecting-ip':'192.0.2.20','cf-ipcountry':'US',...extra},...(body===null?{}:{body:JSON.stringify(body)})}),ctx))!;
  }
  try {
    const target=await call('/kyc/pair',null);
    expect(target.headers.get('location')).toBe('https://kitani.ai/kyc-mobile');
    entry=target.headers.get('set-cookie')!.split(';')[0];
    const newQr=async()=> (await call(base,{sessionBinding:binding})).json();
    const qr=await newQr();
    expect(qr.token).toHaveLength(43);
    expect(+new Date(qr.expiresAt)-Date.now()).toBeLessThanOrEqual(60000);
    expect((await call('/api/kyc-mobile/claim',{token:qr.token},{origin:'https://unrelated.example'})).status).toBe(403);
    const preview=new Request(ctx.origin+'/kyc/pair?ref='+qr.id,{headers:{'user-agent':'TelegramBot (like TwitterBot)',referer:'https://t.me/test?secret=redacted'}});
    await logPreview(sql,preview,'telegram_preview');
    const [previewEvent]=await sql`SELECT * FROM public.kitani_fraud_events WHERE coldkey=${coldkey} AND event_type='kyc_link_preview'`;
    expect(previewEvent).toMatchObject({risk_labels:['telegram_preview'],referrer:'https://t.me',device_id:null,session_id:null});
    const claim=await call('/api/kyc-mobile/claim',{token:qr.token},{'cf-ipcountry':'CA'});
    const mobile={cookie:claim.headers.get('set-cookie')!.split(';')[0]};
    const {code}=await claim.json();
    expect((await call('/api/kyc-mobile/claim',{token:qr.token})).status).toBe(403);
    expect((await call('/api/kyc-mobile/token',{},mobile)).status).toBe(409);
    const state=await (await call(base+'/'+qr.id,null)).json();
    expect(state).toEqual({state:'claimed',country:'CA',geoReview:true});
    expect((await call(base+'/'+qr.id+'/approve',{sessionBinding:binding,code})).status).toBe(200);
    expect(await (await call('/api/kyc-mobile/token',{},mobile)).json()).toEqual({token:'fixture-sdk'});
    expect((await call('/api/kyc-mobile/token',{},mobile)).status).toBe(429);
    const flow:{event_type:string;correlation_id:string;session_id:string}[]=await sql`SELECT event_type,correlation_id,session_id,device_id,client_ip,country,risk_labels FROM public.kitani_fraud_events WHERE coldkey=${coldkey} ORDER BY id`;
    expect(flow.map(e=>e.event_type)).toEqual(['handoff_created','kyc_link_preview','handoff_claimed','handoff_approved']);
    expect(new Set(flow.map(e=>e.correlation_id)).size).toBe(1);
    expect(flow[2]).toMatchObject({country:'CA',risk_labels:['country_change']});
    expect(flow[2].session_id).not.toBe(flow[0].session_id);
    for(const secret of [id,qr.id,qr.token,code,desktop]) expect(JSON.stringify(flow)).not.toContain(secret);

    await sql`INSERT INTO provider_sumsub_enrollments(environment,coldkey,external_user_id) VALUES('sandbox',${coldkey},${id})`;
    const leaked=await newQr();
    const messenger=await call('/kyc/pair',null,{referer:'https://t.me/a'});
    const seen=await call('/api/kyc-mobile/claim',{token:leaked.token},{cookie:messenger.headers.get('set-cookie')!.split(';')[0]});
    const seenCode=(await seen.json()).code;
    await expect(call(base+'/'+leaked.id+'/approve',{sessionBinding:binding,code:seenCode})).rejects.toThrow('messaging service');
    const [held]=await sql`SELECT reason,status FROM provider_sumsub_enrollments WHERE external_user_id=${id}`;
    expect(held).toMatchObject({reason:'external_link_review',status:'review'});
    const expired=await newQr();
    await sql`UPDATE provider_kyc_handoffs SET expires_at=now()-interval '1 second' WHERE id=${expired.id}`;
    expect((await call('/api/kyc-mobile/claim',{token:expired.token})).status).toBe(403);
    const next=await newQr();
    const second=await call('/api/kyc-mobile/claim',{token:next.token});
    const secondCode=(await second.json()).code;
    await expect(call(base+'/'+next.id+'/approve',{sessionBinding:binding,code:secondCode==='000000'?'000001':'000000'})).rejects.toBeInstanceOf(HttpError);
    const fresh=await newQr();
    const final=await call('/api/kyc-mobile/claim',{token:fresh.token});
    await call(base+'/'+fresh.id+'/approve',{sessionBinding:binding,code:(await final.json()).code});
    await sql`DELETE FROM provider_operator_sessions WHERE digest=${sha256hex(desktop)}`;
    expect((await call('/api/kyc-mobile/token',{},{cookie:final.headers.get('set-cookie')!.split(';')[0]})).status).toBe(403);
  } finally {
    await sql`DELETE FROM public.kitani_fraud_events WHERE coldkey=${coldkey}`;
    await sql`DELETE FROM provider_sumsub_enrollments WHERE external_user_id=${id}`;
    await sql`DELETE FROM provider_kyc_activity WHERE attempt_id=${id}`;
    await sql`DELETE FROM provider_kyc_attempts WHERE id=${id}`;
    await sql`DELETE FROM provider_operator_sessions WHERE digest=${sha256hex(desktop)}`;
    await sql.close();
  }
});
