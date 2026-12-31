(function(root){
  'use strict';
  // Manufacturer-documented SFTP support is not PicCatchy hardware certification.
  const models=Object.freeze([
    {id:'ILCE-7M5',name:'Sony A7 V',firmware:'SFTP menu required',manual:'https://helpguide.sony.net/di/ftp_2540/v1/en/contents/FTP_server_connection.html'},
    {id:'ILCE-1M2',name:'Sony A1 II',firmware:'SFTP menu required',manual:'https://helpguide.sony.net/di/ftp_2440/v1/en/contents/FTP_server_connection.html'},
    {id:'ILCE-9M3',name:'Sony A9 III',firmware:'SFTP menu required',manual:'https://helpguide.sony.net/di/ftp_2380/v1/en/contents/FTP_server_connection.html'},
    {id:'ILCE-1',name:'Sony A1',firmware:'Firmware 2 or later; SFTP menu required',manual:'https://helpguide.sony.net/di/ftp_2420/v1/en/contents/FTP_server_connection.html'},
    {id:'ILCE-7SM3',name:'Sony A7S III',firmware:'Firmware 3 or later; SFTP menu required',manual:'https://helpguide.sony.net/di/ftp_2410/v1/en/contents/FTP_server_connection.html'}
  ].map(Object.freeze));
  const find=q=>{const s=String(q||'').toLowerCase().replace(/[^a-z0-9]/g,'');return models.filter(m=>(m.name+' '+m.id).toLowerCase().replace(/[^a-z0-9]/g,'').includes(s));};
  const api=Object.freeze({models,find});if(typeof module==='object'&&module.exports)module.exports=api;else root.PicCatchySftpModels=api;
})(typeof globalThis==='object'?globalThis:this);
