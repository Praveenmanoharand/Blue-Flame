package com.piccatchy.connect;
import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.*;
import android.provider.DocumentsContract;
import java.io.*;
import org.json.*;
import java.util.*;
import java.util.concurrent.*;

/** User-started file discovery and optional event-scoped delivery. */
public final class WatchService extends Service {
    static final String START="com.piccatchy.connect.START", STOP="com.piccatchy.connect.STOP";
    static final String CHANNEL="local-photo-watch";
    private static final int NOTICE=71,LIMIT=10000;
    private static final Object COMMIT_LOCK=new Object();
    static volatile boolean running,busy,starting;
    static volatile String status="Ready. No photos will leave this phone.";
    private volatile boolean live;
    private volatile long generation;
    private final Handler main=new Handler(Looper.getMainLooper());
    private final ScheduledExecutorService worker=Executors.newSingleThreadScheduledExecutor();
    private final Map<String,String> stable=new HashMap<>();
    private SharedPreferences data;
    private String lastNotice="";
    private final PendingDelivery.Retry retry=new PendingDelivery.Retry();
    private String lastAttempted;
    private static final String[] COLS={DocumentsContract.Document.COLUMN_DOCUMENT_ID,DocumentsContract.Document.COLUMN_DISPLAY_NAME,DocumentsContract.Document.COLUMN_MIME_TYPE,DocumentsContract.Document.COLUMN_SIZE,DocumentsContract.Document.COLUMN_LAST_MODIFIED};
    @Override public void onCreate(){super.onCreate();data=getSharedPreferences("local-pilot",MODE_PRIVATE);channel(this);}
    static void channel(Context c){
        NotificationManager manager=c.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL,"Photo monitoring",NotificationManager.IMPORTANCE_LOW));
    }
    static boolean notificationsAllowed(Context c){
        NotificationManager manager=c.getSystemService(NotificationManager.class);
        NotificationChannel channel=manager.getNotificationChannel(CHANNEL);
        return manager.areNotificationsEnabled()&&channel!=null&&channel.getImportance()!=NotificationManager.IMPORTANCE_NONE;
    }
    @Override public IBinder onBind(Intent intent){return null;}
    @Override public int onStartCommand(Intent intent,int flags,int startId){
        if(intent!=null&&STOP.equals(intent.getAction())){finish("Stopped. Originals and history retained.");return START_NOT_STICKY;}
        if(live){starting=false;return START_NOT_STICKY;}
        if(worker.isShutdown()){finish("Monitoring is stopping. Press Start again.");return START_NOT_STICKY;}
        try{
            Notification note=notice("Preparing selected folder");
            if(Build.VERSION.SDK_INT>=29)startForeground(NOTICE,note,ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            else startForeground(NOTICE,note);
            starting=false;
            String tree=data.getString("tree","");
            if(tree.isEmpty()||busy||!notificationsAllowed(this)){finish("Cannot start. Check photo folder and notification permission.");return START_NOT_STICKY;}
            live=true;running=true;status="Checking selected folder.";
            long run=++generation;updateNotice();schedule(Uri.parse(tree),run,0);
        }catch(RuntimeException ex){starting=false;finish("Android did not allow background monitoring. Open the app and try again.");}
        return START_NOT_STICKY;
    }
    private Notification notice(String text){
        int flags=PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE;
        PendingIntent open=PendingIntent.getActivity(this,1,new Intent(this,MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),flags);
        PendingIntent stop=PendingIntent.getService(this,2,new Intent(this,WatchService.class).setAction(STOP),flags);
        return new Notification.Builder(this,CHANNEL).setSmallIcon(android.R.drawable.ic_menu_camera)
            .setContentTitle("PicCatchy monitoring").setContentText(text).setContentIntent(open)
            .setOngoing(true).setOnlyAlertOnce(true).setVisibility(Notification.VISIBILITY_PRIVATE)
            .addAction(new Notification.Action.Builder(android.R.drawable.ic_menu_close_clear_cancel,"Stop",stop).build()).build();
    }
    private void updateNotice(){
        if(!live)return;
        if(!notificationsAllowed(this)){finish("Monitoring stopped: notifications disabled.");return;}
        String text=data.getString("wirelessCredential","").isEmpty()?saved("pendingHashes").size()+" unique photos - local only":data.getInt("wirelessSent",0)+" confirmed; "+queueSize(data)+" pending";
        if(!text.equals(lastNotice)){getSystemService(NotificationManager.class).notify(NOTICE,notice(text));lastNotice=text;}
    }
    private void finish(String message){
        synchronized(COMMIT_LOCK){live=false;generation++;running=false;starting=false;status=message;}
        worker.shutdownNow();stopForeground(STOP_FOREGROUND_REMOVE);stopSelf();
    }
    @Override public void onTimeout(int startId,int fgsType){finish("Android background time limit reached. Open app and press Start to resume.");}
    @Override public void onTaskRemoved(Intent rootIntent){finish("Monitoring stopped when app task was closed. Press Start to resume.");super.onTaskRemoved(rootIntent);}
    @Override public void onDestroy(){
        synchronized(COMMIT_LOCK){if(live){live=false;generation++;running=false;status="Monitoring stopped by Android. Press Start to resume.";}}
        worker.shutdownNow();super.onDestroy();
    }
    private Set<String> saved(String key){return data.getStringSet(key,Collections.emptySet());}
    private boolean active(long run){return live&&generation==run&&!Thread.currentThread().isInterrupted();}
    private void schedule(Uri tree,long run,long delay){try{worker.schedule(()->scan(tree,run),delay,TimeUnit.MILLISECONDS);}catch(RejectedExecutionException ignored){}}
    private void scan(Uri tree,long run){
        synchronized(COMMIT_LOCK){if(!active(run)||busy)return;busy=true;}
        String message;
        try{
            Map<String,String> files=readFolder(tree);
            PhotoLedger ledger=new PhotoLedger(saved("baseline"),saved("baselineHashes"),saved("pendingHashes"),saved("processed"),saved("duplicates"));
            boolean initial=!data.getBoolean("initialized",false);
            boolean migration=!data.getBoolean("hashSchema",false);
            if(initial||migration){
                // Rebuild legacy pending entries by content, not document ID. Commit only
                // after every previous pending item can be verified; originals stay untouched.
                Set<String> baseline=initial?files.keySet():ledger.baselineIds;
                for(String id:new HashSet<>(baseline)){
                    if(!active(run))return;
                    String sig=files.get(id);
                    ledger.exclude(id,sig==null?null:hashFile(tree,id,sig));
                }
                if(!initial){
                    for(String id:new TreeSet<>(saved("pending"))){
                        if(!active(run))return;
                        String sig=files.get(id),hash=sig==null?null:hashFile(tree,id,sig);
                        if(hash==null)throw new IllegalStateException("Previous photo unavailable");
                        ledger.accept(id,sig,hash);
                    }
                }
                message=initial?"Baseline saved. Capture a new JPEG in the selected folder.":"Previous photos verified. Identical copies are counted once.";
            }else{
                for(Map.Entry<String,String> file:files.entrySet()){
                    if(!active(run))return;
                    String id=file.getKey(),sig=file.getValue();
                    if(ledger.needsCheck(id,sig)&&sig.equals(stable.get(id)))
                        ledger.accept(id,sig,hashFile(tree,id,sig));
                }
                message="Watching new JPEGs. Identical copies are skipped; no photos are uploaded.";
            }
            ledger.checkBounds();
            if(!data.getString("wirelessCredential","").isEmpty())message=wirelessScan(tree,files,run);
            stable.clear();stable.putAll(files);
            synchronized(COMMIT_LOCK){if(active(run)&&(initial||migration||ledger.processed.size()!=saved("processed").size())){
                if(!data.edit().putStringSet("baseline",ledger.baselineIds)
                        .putStringSet("baselineHashes",ledger.baselineHashes)
                        .putStringSet("pendingHashes",ledger.pendingHashes)
                        .putStringSet("processed",ledger.processed)
                        .putStringSet("duplicates",ledger.duplicates)
                        .putBoolean("initialized",true).putBoolean("hashSchema",true)
                        .remove("pending").commit())throw new IllegalStateException("Could not save queue");
            }}
        }catch(Exception e){
            message="Could not verify folder or previous entries. Restore any missing test photos, check folder access and press Start. Existing history is retained.";
            if(active(run)){final String failure=message;main.post(()->{if(active(run))finish(failure);});}
            return;
        }finally{synchronized(COMMIT_LOCK){busy=false;}}
        final String outcome=message;
        main.post(()->{if(active(run)){status=outcome;updateNotice();}});
        if(active(run))schedule(tree,run,5000);
    }
    static int queueSize(SharedPreferences p){try{return new JSONObject(p.getString("wirelessQueue","{}")).length();}catch(Exception ex){return 0;}}
    private Map<String,PendingDelivery.Source> decodeQueue()throws JSONException{
        JSONObject json=new JSONObject(data.getString("wirelessQueue","{}"));Map<String,PendingDelivery.Source> result=new LinkedHashMap<>();
        Iterator<String> keys=json.keys();while(keys.hasNext()){
            String hash=keys.next();JSONObject item=json.getJSONObject(hash);
            if(!hash.matches("[a-f0-9]{64}"))throw new JSONException("Invalid queue hash");
            result.put(hash,new PendingDelivery.Source(item.getString("id"),item.getString("sig")));
        }
        return result;
    }
    private String encodeQueue(Map<String,PendingDelivery.Source> queue)throws JSONException{
        JSONObject json=new JSONObject();for(Map.Entry<String,PendingDelivery.Source> item:queue.entrySet())
            json.put(item.getKey(),new JSONObject().put("id",item.getValue().id).put("sig",item.getValue().signature));
        return json.toString();
    }
    private String wirelessScan(Uri tree,Map<String,String> files,long run)throws Exception{
        WirelessClient client=WirelessClient.load(this,data);
        if(client==null)return "Local monitoring.";
        Map<String,PendingDelivery.Source> queue=decodeQueue();
        Set<String> excluded=new HashSet<>(saved("wirelessExcluded")), hashes=new HashSet<>(saved("wirelessHashes")), seen=new HashSet<>(saved("wirelessSeen"));
        boolean init=!data.getBoolean("wirelessReady",false), changed=init;
        for(Map.Entry<String,String> file:files.entrySet()){
            if(!active(run))return "Stopped.";
            String id=file.getKey(),sig=file.getValue(),key=PhotoLedger.key(id,sig);
            if(init){
                excluded.add(id);String hash=hashFile(tree,id,sig);if(hash!=null)hashes.add(hash);
            }else if(!excluded.contains(id)&&!seen.contains(key)&&sig.equals(stable.get(id))){
                String hash=hashFile(tree,id,sig);
                if(hash!=null){seen.add(key);changed=true;PendingDelivery.observe(queue,hashes,hash,new PendingDelivery.Source(id,sig),files);}
            }
        }
        if(excluded.size()+seen.size()>LIMIT||queue.size()>LIMIT)throw new IOException("Wireless history limit reached");
        synchronized(COMMIT_LOCK){
            if(!active(run))return "Stopped.";
            if(changed&&!data.edit().putBoolean("wirelessReady",true).putStringSet("wirelessExcluded",excluded).putStringSet("wirelessHashes",hashes).putStringSet("wirelessSeen",seen).putString("wirelessQueue",encodeQueue(queue)).commit())throw new IOException("Queue save failed");
        }
        if(init)return "Wireless baseline saved. Only new JPEGs will be sent.";
        if(retry.waiting(SystemClock.elapsedRealtime()))return "Waiting to retry. Pending photos retained.";
        try{
            if(!active(run))return "Stopped.";
            if(retry.heartbeatDue(SystemClock.elapsedRealtime())){client.heartbeat(queue.size());retry.heartbeatConfirmed(SystemClock.elapsedRealtime());}
            String hash=PendingDelivery.next(queue,files,lastAttempted);
            if(hash!=null){
                lastAttempted=hash;PendingDelivery.Source source=queue.get(hash);
                byte[] bytes;
                // A missing or changed file must not block every other pending item.
                // The failed item stays pending and the next scan rotates to another.
                try{bytes=readPending(tree,source,hash,run);}catch(IOException e){
                    return active(run)?"A pending source is unreadable or changed. Other available photos will continue.":"Stopped.";
                }
                if(!active(run))return "Stopped.";
                client.upload(bytes,hash,hash.substring(0,16)+".jpg");
                synchronized(COMMIT_LOCK){
                    if(!active(run))return "Stopped.";
                    queue.remove(hash);
                    if(!data.edit().putString("wirelessQueue",encodeQueue(queue)).putInt("wirelessSent",data.getInt("wirelessSent",0)+1).commit())throw new IOException("Delivery status save failed");
                }
            }
            retry.succeeded();
            int unavailable=PendingDelivery.unavailable(queue,files);
            if(unavailable>0)return unavailable+" pending source photo(s) unavailable or changed. Restore originals; other available photos continue.";
            return "Connected. "+queue.size()+" pending; originals retained.";
        }catch(WirelessClient.HttpFailure e){
            if(PendingDelivery.Retry.terminal(e.code)){
                main.post(()->{if(active(run))finish("Delivery paused (HTTP "+e.code+"). Check event, credential and plan. Pending originals retained.");});
                return "Delivery paused.";
            }
            retry.failed(SystemClock.elapsedRealtime());return "Delivery retry pending (HTTP "+e.code+").";
        }catch(IOException e){retry.failed(SystemClock.elapsedRealtime());return "Connection unavailable. Retrying; originals retained.";}
    }
    private byte[] readPending(Uri tree,PendingDelivery.Source source,String hash,long run)throws IOException{
        int size=Integer.parseInt(source.signature.substring(0,source.signature.indexOf(':')));
        if(size<4||size>PhotoLedger.MAX_BYTES)throw new IOException("Invalid source size");
        byte[] bytes=new byte[size];int pos=0;
        try(InputStream in=getContentResolver().openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree,source.id))){
            if(in==null)throw new IOException("Missing source");
            while(pos<size){if(!active(run))throw new InterruptedIOException();int n=in.read(bytes,pos,size-pos);if(n<=0)throw new IOException("Incomplete source");pos+=n;}
            if(in.read()!=-1)throw new IOException("Source changed");
        }
        if(!hash.equals(PhotoLedger.fingerprint(new ByteArrayInputStream(bytes),size)))throw new IOException("Source changed");
        return bytes;
    }
    private Map<String,String> readFolder(Uri tree){Map<String,String> files=new HashMap<>();Uri children=DocumentsContract.buildChildDocumentsUriUsingTree(tree,DocumentsContract.getTreeDocumentId(tree));
        try(Cursor c=getContentResolver().query(children,COLS,null,null,null)){if(c==null)throw new IllegalStateException("Folder unavailable");int seen=0;while(c.moveToNext()){
            if(++seen>LIMIT)throw new IllegalStateException("Folder too large");String id=c.getString(0),name=c.getString(1),mime=c.getString(2);
            if(id==null||name==null||mime==null||!name.toLowerCase(Locale.ROOT).matches(".*\\.jpe?g")||!"image/jpeg".equals(mime))continue;
            long size=c.getLong(3),modified=c.getLong(4);if(size>0)files.put(id,size+":"+modified);else files.put(id,"incomplete");
        }}return files;}
    private String hashFile(Uri tree,String id,String signature) throws Exception {
        if(signature.equals("incomplete"))return null;
        long size=Long.parseLong(signature.substring(0,signature.indexOf(':')));
        if(size<4||size>PhotoLedger.MAX_BYTES)return null;
        Uri file=DocumentsContract.buildDocumentUriUsingTree(tree,id);
        try(InputStream stream=getContentResolver().openInputStream(file)){
            return PhotoLedger.fingerprint(stream,size);
        }
    }
}

