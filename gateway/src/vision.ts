import {ApiError} from './lib/errors';
import {randomInt} from 'node:crypto';
import {deflateSync,crc32} from 'node:zlib';

export const grids=new Map([
  ['z-ai/glm-5.3-flash-uncensored',28],['qwen/qwen3.8-27b-uncensored',32],
  ...['','-uncensored','-abliterated'].map(s=>['qwen/qwen4-35b-a3b'+s,32] as [string,number])
] as [string,number][]);
export function hasImages(body:any):boolean{
  return body.messages?.some?.((m:any)=>Array.isArray(m.content)&&m.content.some((p:any)=>p?.type==='image_url'))??false;
}
let decoding=0;
export async function prepareImages(body:any,free=false){
  if(!hasImages(body))return 0;
  const grid=grids.get(body.model);
  if(!grid)throw new ApiError(422,'This model does not support images.');
  if(decoding>=4)throw new ApiError(429,'Image processing is busy.');
  decoding++;
  let bytes=0,tokens=0,count=0;
  try{
    for(const m of body.messages){
      if(!Array.isArray(m.content))continue;
      for(const [i,p] of m.content.entries()){
        if(p?.type==='text'&&typeof p.text==='string'){m.content[i]={type:'text',text:p.text};continue;}
        const url=p?.image_url?.url;
        if(m.role!=='user'||p?.type!=='image_url'||++count>(free?1:4)||typeof url!=='string'||url.length>8388700)throw Error();
        const match=/^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(url);
        if(!match||match[2].length%4)throw Error();
        const data=Buffer.from(match[2],'base64');
        if((bytes+=data.length)>(free?1048576:6291456))throw Error();
        const maxPixels=free?4194304:16777216;
        const image=new Bun.Image(data,{maxPixels});
        const {width,height,format}=await image.metadata();
        if(format!==match[1]||!width||!height||width*height>maxPixels||Math.max(width,height)>16*Math.min(width,height))throw Error();
        const scale=Math.min(1,(free?672:896)/Math.max(width,height));
        const units=(n:number)=>Math.max(2,Math.round(n*scale/grid));
        const w=units(width),h=units(height);
        const jpeg=await image.resize(w*grid,h*grid).jpeg({quality:90}).buffer();
        tokens+=w*h;
        m.content[i]={type:'image_url',image_url:{url:'data:image/jpeg;base64,'+jpeg.toString('base64')}};
      }
    }
    if(Buffer.byteLength(JSON.stringify(body))>3500000)throw Error();
    return tokens;
  }catch{throw new ApiError(422,free?'Send one inline PNG, JPEG or WebP up to 1 MiB and 4 MP.':'Send up to four inline PNG, JPEG or WebP images within the size limits.');}
  finally{decoding--;}
}

// Synthetic challenges never use customer content. Vary the colour and ordering.
const colors={red:[255,0,0],green:[0,230,0],blue:[0,0,255],yellow:[255,255,0],purple:[132,0,175],orange:[255,130,0]};
export function challenges(){
  const names=Object.keys(colors) as (keyof typeof colors)[];
  return Array.from({length:3},()=>{
    const answer=names.splice(randomInt(names.length),1)[0];
    const uint=(n:number)=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b;};
    function chunk(tag:string,b:Buffer){
      const data=Buffer.concat([Buffer.from(tag),b]);return Buffer.concat([uint(b.length),data,uint(crc32(data))]);
    }
    const row=Buffer.alloc(224*3+1);row.fill(Buffer.from(colors[answer]),1);
    const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',Buffer.concat([uint(224),uint(224),Buffer.from([8,2,0,0,0])])),
      chunk('IDAT',deflateSync(Buffer.concat(Array(224).fill(row)))),chunk('IEND',Buffer.alloc(0))]);
    return {answer,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+png.toString('base64')}},
      {type:'text',text:'What color is the square? Respond with only one word: red, green, blue, yellow, purple or orange.'}]}]};
  });
}

import {chunkPositions} from './verify';

export function visionFailure(chunks:unknown[],expected:string,patches:number){
  const answer=chunks.map((c:any)=>c?.choices?.[0]?.delta?.content??'').join('').trim().toLowerCase().replace(/[.!]$/,'');
  if(chunks.some((c:any)=>c?.choices?.[0]?.finish_reason==='length'))return 'truncated';
  if(!answer)return 'no_final_answer';
  if(answer!==expected)return 'wrong_answer';
  const usage=(chunks.find((c:any)=>c?.usage?.prompt_tokens) as any)?.usage;
  if(!Number.isSafeInteger(usage?.prompt_tokens)||usage.prompt_tokens<patches+15)return 'invalid_usage';
  if(!chunks.some(c=>chunkPositions(c).length>0))return 'missing_logprobs';
  return null;
}
