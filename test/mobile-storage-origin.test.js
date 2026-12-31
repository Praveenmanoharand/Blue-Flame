'use strict';
const assert=require('node:assert/strict');
const {isTigrisHttpsOrigin}=require('../s3');
for(const u of ["https://t3.storage.dev","https://t3.storage.dev:443/bucket/object","https://storage.tigris.dev","https://bucket.storage.tigris.dev"])assert.equal(isTigrisHttpsOrigin(u),true,u);
for(const u of ["http://t3.storage.dev","https://t3.storage.dev:444","https://user@t3.storage.dev","https://t3.storage.dev.evil.test","https://evil-t3.storage.dev","https://storage.tigris.dev.evil.test","https://example.test"])assert.equal(isTigrisHttpsOrigin(u),false,u);
console.log('PASS current Tigris host and legacy hosts; unsafe origins rejected');
