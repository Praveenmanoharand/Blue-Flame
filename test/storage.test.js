'use strict';
const assert = require('assert'), http = require('http');
const s3 = require('../s3'), pgkv = require('../pgkv');
const offline=process.argv.includes('--offline');
const {createTransport}=require('./offline-transport');

(async () => {
  console.log('Testing S3 and PGKV storage modules:');

  // 1. S3 AWS SigV4 signer test
  {
    const date = new Date('2026-11-27T12:00:00Z');
    const h = s3.sign({
      method: 'GET',
      url: 'https://test-bucket.s3.us-east-1.amazonaws.com/photo.jpg',
      region: 'us-east-1',
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      date
    });
    assert.ok(h.authorization, 'Authorization header must be present');
    assert.ok(h.authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261127/us-east-1/s3/aws4_request'));
    assert.ok(h['x-amz-date'] === '20261127T120000Z');
    console.log('  ok  S3 AWS SigV4 signing generates correct authorization header');
  }

  // 2. S3 createStore integration test against a local mock S3 HTTP server
  {
    let uploadedData = null;
    let deletedPath = null, batchResponse=200;
    const mockS3 = http.createServer((req, res) => {
      const u = req.url;
      if (req.method === 'PUT') {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          uploadedData = Buffer.concat(chunks);
          res.writeHead(200);
          res.end();
        });
      } else if (req.method === 'GET') {
        if (uploadedData) {
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': uploadedData.length });
          res.end(uploadedData);
        } else {
          res.writeHead(404);
          res.end('Not Found');
        }
      } else if(req.method==='POST'){
        const chunks=[];req.on('data',c=>chunks.push(c));req.on('end',()=>{
          const body=Buffer.concat(chunks).toString();assert.equal(u,'/test-bucket?delete=');assert.ok(body.includes('<Key>events/p_1234567890abcdef</Key>'));
          res.writeHead(batchResponse);res.end(batchResponse===200?'<DeleteResult><Deleted><Key>events/p_1234567890abcdef</Key></Deleted><Error><Key>events/p_1234567890abcdef.t</Key><Code>AccessDenied</Code></Error></DeleteResult>':'');
        });
      } else if (req.method === 'DELETE') {
        deletedPath = u;
        uploadedData = null;
        res.writeHead(204);
        res.end();
      }
    });

    const originalFetch=global.fetch;
    if(offline)global.fetch=createTransport((req,res)=>mockS3.emit('request',req,res));
    else await new Promise((resolve,reject)=>{mockS3.once('error',reject);mockS3.listen(19099,'127.0.0.1',resolve)});

    try {
      const store = s3.createStore({
        endpoint: 'http://127.0.0.1:19099',
        bucket: 'test-bucket',
        prefix: 'events/',
        region: 'us-east-1',
        accessKey: 'testkey',
        secretKey: 'testsecret'
      });

      assert.equal(store.kind, 's3');

      // Test PUT
      const testBuf = Buffer.from('TEST_IMAGE_DATA_12345');
      await store.put('p_1234.jpg', testBuf);
      assert.deepEqual(uploadedData, testBuf);
      console.log('  ok  S3 store put successfully uploads buffer');

      // Test OPEN (GET)
      const obj = await store.open('p_1234.jpg');
      assert.ok(obj && obj.stream, 'Store open returns readable stream');
      const chunks = [];
      for await (const c of obj.stream) chunks.push(c);
      assert.deepEqual(Buffer.concat(chunks), testBuf);
      console.log('  ok  S3 store open successfully streams buffer');

      // Test DEL
      await store.del('p_1234.jpg');
      assert.ok(deletedPath.includes('p_1234.jpg'));
      const objAfter = await store.open('p_1234.jpg');
      assert.equal(objAfter, null);
      console.log('  ok  S3 store del successfully deletes object');
      const names=['p_1234567890abcdef','p_1234567890abcdef.t'];
      assert.deepEqual(await store.delMany(names),new Set([names[0]]));
      batchResponse=501;assert.equal(await store.delMany(names),null);
      assert.equal(await store.delMany(['unmanaged-photo']),null);
      console.log('  ok  S3 batch delete scopes keys to prefix, reports per-object failure, rejects unmanaged keys and supports fallback');
    } finally {
      global.fetch=originalFetch;mockS3.close();
    }
  }

  // 3. PGKV error guidance check (when pg package is not installed)
  if(!offline){
    try {
      const db=await pgkv.open('postgres://user:pass@localhost:5432/vowlens');await db.close();
      console.log('  ok  pg package is installed and connected');
    } catch (err) {
      assert.match(err.message, /DATABASE_URL is set but the "pg" package is missing|connect ECONNREFUSED/);
      console.log('  ok  pgkv provides clear error message when pg package is required');
    }
  }

  console.log('\nAll storage adapter tests passed successfully!');
})().catch(e=>{console.error(e);process.exit(1)});
