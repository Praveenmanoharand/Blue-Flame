package com.piccatchy.connect;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;

/** Fixed-origin transport. No bearer token is ever sent to object storage. */
final class WirelessClient {
    static final String LOCAL="http://127.0.0.1:18235", LIVE="https://blue-flame-rho.vercel.app";
    private static final String KEY="pc-mobile-wireless-v1";
    final String origin,token,event,eventName;final long expires;
    static boolean allowed(Context c,String origin){return LIVE.equals(origin)||LOCAL.equals(origin)&&(c.getApplicationInfo().flags&ApplicationInfo.FLAG_DEBUGGABLE)!=0;}
    WirelessClient(Context c,JSONObject j)throws Exception{
        origin=j.getString("origin");token=j.getString("token");event=j.getString("event");eventName=j.getString("eventName");expires=j.getLong("expires");
        if(!allowed(c,origin)||!token.matches("vlm_[a-f0-9]{48}")||!event.matches("[A-Za-z0-9_-]{1,64}"))throw new SecurityException("Invalid mobile credential");
    }
    private static javax.crypto.SecretKey key()throws Exception{
        KeyStore ks=KeyStore.getInstance("AndroidKeyStore");ks.load(null);
        if(!ks.containsAlias(KEY)){
            KeyGenerator kg=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
            kg.init(new KeyGenParameterSpec.Builder(KEY,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());return kg.generateKey();
        }
        return (javax.crypto.SecretKey)ks.getKey(KEY,null);
    }
    static String seal(JSONObject j)throws Exception{
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.ENCRYPT_MODE,key());
        return Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP)+":"+Base64.encodeToString(cipher.doFinal(j.toString().getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
    }
    static WirelessClient load(Context c,SharedPreferences p)throws Exception{
        String blob=p.getString("wirelessCredential","");if(blob.isEmpty())return null;
        String[] parts=blob.split(":",2);Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(parts[0],Base64.NO_WRAP)));
        return new WirelessClient(c,new JSONObject(new String(cipher.doFinal(Base64.decode(parts[1],Base64.NO_WRAP)),StandardCharsets.UTF_8)));
    }
    static JSONObject pair(Context c,String origin,String pairing)throws Exception{
        if(!allowed(c,origin)||!pairing.matches("cs_[a-f0-9]{24}:[a-f0-9]{64}"))throw new IllegalArgumentException("Invalid pairing");
        Reply r=request(origin+"/api/connect/mobile/redeem","POST",null,json(new JSONObject().put("pairing",pairing)),null,false);
        if(r.code!=200)throw new HttpFailure(r.code);
        JSONObject j=r.body.put("origin",origin);new WirelessClient(c,j);return j;
    }
    static final class HttpFailure extends IOException{final int code;HttpFailure(int code){super("HTTP "+code);this.code=code;}}
    static final class Reply{final int code;final JSONObject body;Reply(int code,JSONObject body){this.code=code;this.body=body;}}
    private static byte[] json(JSONObject value){return value.toString().getBytes(StandardCharsets.UTF_8);}
    private static Reply request(String url,String method,String token,byte[] bytes,String filename,boolean storage)throws Exception{
        URL u=new URL(url);
        if(storage){String host=u.getHost().toLowerCase(java.util.Locale.ROOT);if(!"https".equals(u.getProtocol())||u.getUserInfo()!=null||(u.getPort()!=-1&&u.getPort()!=443)||!(host.equals("storage.tigris.dev")||host.endsWith(".storage.tigris.dev")))throw new SecurityException("Unapproved cloud storage origin");}
        HttpURLConnection c=(HttpURLConnection)u.openConnection();
        try{
            c.setConnectTimeout(10000);c.setReadTimeout(20000);c.setInstanceFollowRedirects(false);c.setUseCaches(false);c.setRequestMethod(method);
            if(!storage){c.setRequestProperty("X-Requested-With","blueflame");if(token!=null)c.setRequestProperty("Authorization","Bearer "+token);c.setRequestProperty("Content-Type",filename==null?"application/json":"application/octet-stream");if(filename!=null)c.setRequestProperty("X-Filename",URLEncoder.encode(filename,"UTF-8").replace("+","%20"));}
            if(bytes!=null){c.setDoOutput(true);c.setFixedLengthStreamingMode(bytes.length);try(OutputStream out=c.getOutputStream()){for(int i=0;i<bytes.length;i+=8192){if(Thread.currentThread().isInterrupted())throw new InterruptedIOException();out.write(bytes,i,Math.min(8192,bytes.length-i));}}}
            int code=c.getResponseCode();if(storage)return new Reply(code,new JSONObject());
            InputStream in=code>=400?c.getErrorStream():c.getInputStream();if(in==null)return new Reply(code,new JSONObject());
            try(InputStream stream=in;ByteArrayOutputStream out=new ByteArrayOutputStream()){
                byte[] buf=new byte[4096];int n;while((n=stream.read(buf))!=-1){if(out.size()+n>65536)throw new IOException("Response too large");out.write(buf,0,n);}
                JSONObject j;try{j=new JSONObject(out.toString("UTF-8"));}catch(Exception e){j=new JSONObject();}return new Reply(code,j);
            }
        }finally{c.disconnect();}
    }
    private Reply api(String method,String suffix,JSONObject body)throws Exception{
        if(System.currentTimeMillis()>=expires)throw new HttpFailure(401);
        return request(origin+suffix,method,token,body==null?null:json(body),null,false);
    }
    private boolean duplicate(Reply r){return r.code==409&&"duplicate".equals(r.body.optString("error"));}
    void heartbeat(int queued)throws Exception{
        Reply r=api("POST","/api/ingest/heartbeat",new JSONObject().put("eventId",event).put("foldersOk",true).put("queued",queued));if(r.code!=200)throw new HttpFailure(r.code);
    }
    void upload(byte[] bytes,String hash,String filename)throws Exception{
        String base="/api/events/"+event;
        JSONObject meta=new JSONObject().put("hash",hash).put("size",bytes.length).put("mime","image/jpeg");
        Reply pre=api("POST",base+"/photos/presign",meta);
        if(duplicate(pre))return;if(pre.code!=200)throw new HttpFailure(pre.code);
        if(pre.body.optBoolean("direct")){
            Reply put=request(pre.body.getString("uploadUrl"),"PUT",null,bytes,null,true);
            if(put.code<200||put.code>=300)throw new HttpFailure(put.code);
            Reply done=api("POST",base+"/photos/complete",meta.put("photoId",pre.body.getString("photoId")).put("uploadTicket",pre.body.getString("uploadTicket")).put("name",filename));
            if(done.code!=201&&!duplicate(done))throw new HttpFailure(done.code);
        }else{
            Reply done=request(origin+base+"/photos","POST",token,bytes,filename,false);
            if(done.code!=201&&!duplicate(done))throw new HttpFailure(done.code);
        }
    }
}
