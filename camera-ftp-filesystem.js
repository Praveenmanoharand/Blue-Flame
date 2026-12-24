'use strict';
// FTP ingress publishes only completed JPEGs. The watcher never sees partial transfers.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Writable } = require('node:stream');
const { FileSystem } = require('./vendor/camera-ftp');
const MAX = 25_000_000;
let active = 0;
class CameraFileSystem extends FileSystem {
  _resolvePath(input = '.') {
    // Reject drive-qualified paths, traversal and Windows special filenames.
    const parts = String(input).replace(/\\/g, '/').split('/');
    if (parts.some(p => p === '..' || /[:*?"<>|\x00-\x1f]/.test(p) || /[. ]$/.test(p) && p !== '.' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw Error('Invalid camera path');
    const resolved = super._resolvePath(input);
    const rel = path.relative(this.root, resolved.fsPath);
    if (rel === '..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel)) throw Error('Path outside inbox');
    let cur = this.root;
    for (const part of rel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, part);
      try { if (fs.lstatSync(cur).isSymbolicLink()) throw Error('Symbolic links are not allowed'); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    return resolved;
  }
  async write(fileName, { append=false, start=0 }={}) {
    if (append || start) throw Error('Resume is unsupported; retry the complete JPEG');
    const { fsPath, clientPath } = this._resolvePath(fileName);
    if (!/\.jpe?g$/i.test(fsPath)) throw Error('JPEG only; configure camera transfer format');
    if (active >= 4) throw Error('Camera inbox busy; retry shortly');
    active++;
    const temp = path.join(path.dirname(fsPath), '.incoming-'+crypto.randomUUID()+'.part');
    let handle;
    try { handle=await fs.promises.open(temp,'wx'); }
    catch(e){ active--;throw e; }
    let size=0, first=Buffer.alloc(0), tail=Buffer.alloc(0), closed=false, released=false;
    const close=async()=>{if(!closed){closed=true;await handle.close()}};
    const cleanup=async()=>{try{await close()}finally{await fs.promises.unlink(temp).catch(()=>{});if(!released){released=true;active--}}};
    const stream = new Writable({
      write(chunk, _enc, done) {
        size+=chunk.length;
        if(size>MAX)return done(Error('JPEG exceeds 25 MB; use a smaller JPEG transfer size'));
        if(first.length<2)first=Buffer.concat([first,chunk.subarray(0,2-first.length)]);
        tail=Buffer.concat([tail,chunk.subarray(Math.max(0,chunk.length-2))]).subarray(-2);
        handle.writeFile(chunk).then(()=>done(),done);
      },
      final(done) {
        (async()=>{
          if(size<4||first[0]!==255||first[1]!==216||tail[0]!==255||tail[1]!==217)throw Error('Incomplete or invalid JPEG; retry the complete file');
          await handle.sync();await close();
          // Hard link creates a new name atomically without overwriting originals.
          let target=fsPath;
          try { await fs.promises.link(temp,target); }
          catch(e){if(e.code!=='EEXIST')throw e;const ext=path.extname(fsPath);target=fsPath.slice(0,-ext.length)+'-'+crypto.randomUUID().slice(0,8)+ext;await fs.promises.link(temp,target)}
          await cleanup();
        })().then(()=>done(),done);
      },
      destroy(err,done){cleanup().then(()=>done(err),e=>done(err||e))}
    });
    // ftp-srv pipes without end and manually ends on its data socket's end.
    const socket=this.connection?.connector?.socket;
    if(socket){
      const abort=()=>{if(!socket.readableEnded&&!stream.writableFinished)stream.destroy(Error('FTP transfer interrupted'))};
      socket.once('close',abort);
      stream.once('finish',()=>socket.removeListener('close',abort));
      socket.setTimeout(120000,()=>socket.destroy(Error('FTP data transfer timeout')));
    }
    return {stream,clientPath};
  }
}
module.exports={CameraFileSystem,MAX};
