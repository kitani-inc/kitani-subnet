import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

// The provider service only accepts a forwarded peer claim from its own Caddy.
// Its container address can change on redeploy. DNS failures fail closed.
export function caddyPeers(host='caddy') {
  let until=0, peers=new Set<string>(), pending:Promise<void>|undefined;
  return async (peer:string)=>{
    if(Date.now()>=until) {
      pending??=lookup(host,{all:true}).then(
        rows=>{peers=new Set(rows.map(row=>row.address));until=Date.now()+15_000;},
        ()=>{peers.clear();until=Date.now()+2_000;},
      ).finally(()=>{pending=undefined;});
      await pending;
    }
    return peers.has(peer);
  };
}

export function sanitizeIngress(r:Request,socket:string|null,fromCaddy:boolean) {
  if(!fromCaddy) {
    // Substitute the actual socket peer and strip all forwarded claims. A bare
    // Cloudflare address by itself does not authenticate the private ingress.
    r.headers.delete('cf-connecting-ip');
    r.headers.delete('cf-ipcountry');
    r.headers.delete('x-forwarded-for');
    r.headers.delete('x-kitani-peer');
    if(socket && isIP(socket)) r.headers.set('x-kitani-peer',socket);
  }
}
