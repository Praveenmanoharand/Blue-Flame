'use strict';
const {isIP, SocketAddress} = require('node:net');
// Use the OS-backed Node IP parser, never classify input as public/private.
// Only valid numeric IPs are accepted. IPv4-mapped IPv6 is normalized to IPv4.
function canonical(address) {
  if(typeof address!=='string'||address.includes('%'))return null;
  const family=isIP(address);
  if(!family)return null;
  try {
    const value=new SocketAddress({address,family:family===4?'ipv4':'ipv6'}).address;
    return value.startsWith('::ffff:')?value.slice(7):value;
  } catch {return null;}
}
function samePeer(a,b) {
  const left=canonical(a),right=canonical(b);
  return left!==null&&right!==null&&left===right;
}
module.exports={samePeer};
