'use strict';
const {transformFile}=require('../backup-envelope');
const [mode,input,output]=process.argv.slice(2);
if(!['encrypt','decrypt'].includes(mode)||!input||!output){console.error('Usage: node scripts/backup-file.js encrypt|decrypt input output');process.exit(2);}
transformFile(mode,input,output,process.env.PICCATCHY_BACKUP_PASSPHRASE).then(()=>console.log('Backup file operation completed.')).catch(()=>{console.error('Backup operation failed; output was not replaced. Check passphrase, format, and destination.');process.exitCode=1;});
