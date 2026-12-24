'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {samePeer}=require('../vendor/camera-ftp/src/helpers/same-peer');
for(const [a,b] of [['192.168.1.2','192.168.1.2'],['127.0.0.1','::ffff:127.0.0.1'],['::FFFF:7f00:1','127.0.0.1'],['2001:db8::1','2001:0db8:0:0:0:0:0:1']])assert.equal(samePeer(a,b),true);
for(const [a,b] of [['192.168.1.2','192.168.1.3'],['127.0.0.1','::1'],['127.1','127.0.0.1'],['0127.0.0.1','127.0.0.1'],['127.0.0.1:21','127.0.0.1'],['::ffff:127.0.0.2','127.0.0.1'],['invalid','invalid'],['',''],[null,null],['fe80::1%eth0','fe80::1%eth0']])assert.equal(samePeer(a,b),false);
const lock=require('../package-lock.json');
assert.equal(Object.keys(lock.packages).some(p=>['ip','uuid','ftp-srv'].includes(p.split('/').pop())),false);
const vendor=path.join(__dirname,'../vendor/camera-ftp/src');
function inspect(dir){for(const e of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())inspect(p);else if(p.endsWith('.js'))assert.doesNotMatch(fs.readFileSync(p,'utf8'),/require\(['"](?:ip|uuid)['"]\)/);}}
inspect(vendor);
assert.equal(typeof require('../vendor/camera-ftp').FtpSrv,'function');
assert.equal(typeof require('../vendor/camera-ftp').FileSystem,'function');
const ids=new Set(Array.from({length:1000},()=>crypto.randomUUID()));assert.equal(ids.size,1000);
console.log('PASS FTP peer comparison: canonical IPv4 and IPv6, mapped addresses, malformed and mismatched addresses rejected; vulnerable package imports and lock entries removed.');
