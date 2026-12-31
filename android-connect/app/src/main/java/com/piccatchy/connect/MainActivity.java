package com.piccatchy.connect;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.view.Gravity;
import android.view.View;
import android.widget.*;
import java.util.*;
import org.json.JSONObject;

/** Photographer-side connection and delivery dashboard. */
public final class MainActivity extends Activity {
    private static final int PICK=71, NOTIFY=72;
    private static final int BG=0xfff6f5fa, INK=0xff211b34, MUTED=0xff625a73, VIOLET=0xff6553b7,
        DARK=0xff2e244b, WHITE=0xffffffff, LINE=0xffe2ddeb, PALE=0xffece7fa, GREEN=0xff146949,
        SOFTGREEN=0xffe0f4e9, AMBER=0xff8a4e13, SOFTAMBER=0xffffedd9;
    private final android.os.Handler ui=new android.os.Handler(android.os.Looper.getMainLooper());
    private SharedPreferences data;
    private TextView status, folder, counts, wireless, state, delivered, pending, connection, eventHint;
    private Button choose, start, stop, pair, disconnect;
    private static volatile boolean pairingBusy;
    private boolean visible;
    private final Runnable refresh=new Runnable(){public void run(){if(!visible)return;render(WatchService.status);ui.postDelayed(this,1000);}};

    @Override public void onCreate(Bundle b) {
        super.onCreate(b); WatchService.channel(this); data=getSharedPreferences("local-pilot",MODE_PRIVATE);
        getWindow().setStatusBarColor(BG);getWindow().setNavigationBarColor(BG);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR|View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        LinearLayout root=column();root.setBackgroundColor(BG);
        root.setOnApplyWindowInsetsListener((v,insets)->{v.setPadding(insets.getSystemWindowInsetLeft(),insets.getSystemWindowInsetTop(),insets.getSystemWindowInsetRight(),insets.getSystemWindowInsetBottom());return insets;});
        ScrollView scroll=new ScrollView(this);scroll.setFillViewport(true);scroll.setClipToPadding(false);scroll.setVerticalScrollBarEnabled(false);
        LinearLayout layout=column();layout.setPadding(dp(20),dp(14),dp(20),dp(24));scroll.addView(layout);root.addView(scroll,new LinearLayout.LayoutParams(-1,-1));
        LinearLayout header=row();header.setGravity(Gravity.CENTER_VERTICAL);
        ImageView mark=new ImageView(this);mark.setImageResource(getApplicationInfo().icon);mark.setScaleType(ImageView.ScaleType.FIT_CENTER);mark.setBackground(shape(WHITE,14,LINE));mark.setPadding(dp(3),dp(3),dp(3),dp(3));header.addView(mark,new LinearLayout.LayoutParams(dp(52),dp(52)));gapH(header,10);
        LinearLayout wordmark=column();
        wordmark.addView(label("PicCatchy",24,INK,true));wordmark.addView(label("Connect",13,VIOLET,true));
        header.addView(wordmark,new LinearLayout.LayoutParams(0,-2,1));
        state=label("Ready",12,INK,true);state.setGravity(Gravity.CENTER);state.setPadding(dp(12),dp(8),dp(12),dp(8));state.setBackground(shape(PALE,100,0));header.addView(state);
        layout.addView(header);gap(layout,24);

        LinearLayout hero=column();hero.setPadding(dp(20),dp(20),dp(20),dp(20));hero.setBackground(shape(DARK,24,0));layout.addView(hero,new LinearLayout.LayoutParams(-1,-2));
        hero.addView(label("Current event",13,0xffd0c7ef,false));gap(hero,6);
        wireless=label("Not paired",25,WHITE,true);hero.addView(wireless);
        gap(hero,6);connection=label("Local monitoring only",14,0xffded7f0,false);hero.addView(connection);
        gap(hero,20);LinearLayout metrics=row();metrics.setBaselineAligned(false);
        delivered=metric(metrics,"Confirmed", "0");gapH(metrics,10);pending=metric(metrics,"Pending", "0");hero.addView(metrics);
        gap(hero,8);hero.addView(label("Confirmed includes photos already present in the event.",12,0xffded7f0,false));
        gap(hero,16);start=button(hero,"Start monitoring",v->start(),true);stop=button(hero,"Stop monitoring",v->halt("Stopped. Originals retained."),false);
        gap(layout,16);
        LinearLayout activity=panel(layout);activity.addView(label("Delivery status",16,INK,true));gap(activity,6);
        status=label("Ready",14,MUTED,false);status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);activity.addView(status);
        gap(activity,10);counts=label("0 unique photos detected",13,MUTED,false);activity.addView(counts);
        gap(layout,16);

        layout.addView(label("Connection setup",18,INK,true));gap(layout,10);
        LinearLayout source=panel(layout);source.addView(label("Photo source",15,INK,true));gap(source,6);
        folder=label("No folder selected",14,MUTED,false);source.addView(folder);
        gap(source,6);source.addView(label("New JPEGs only. Originals stay on your device.",12,MUTED,false));gap(source,10);
        choose=button(source,"Choose photo folder",v->pick(),false);
        gap(layout,10);
        LinearLayout pairing=panel(layout);pairing.addView(label("Event pairing",15,INK,true));gap(pairing,6);
        eventHint=label("Generate a one-time code in the Studio dashboard.",13,MUTED,false);pairing.addView(eventHint);gap(pairing,10);
        pair=button(pairing,"Pair with event",v->pairEvent(),true);
        disconnect=button(pairing,"Remove event pairing",v->disconnectEvent(),false);
        gap(layout,16);layout.addView(label("Monitoring continues when minimized while Android allows it. Use Stop to end delivery.",12,MUTED,false));
        setContentView(root);root.requestApplyInsets();render(paired()?"Ready. Press Start to resume paired delivery.":"Ready. No photos will leave this phone.");
    }
    private int dp(float value){return Math.round(value*getResources().getDisplayMetrics().density);}
    private LinearLayout column(){LinearLayout x=new LinearLayout(this);x.setOrientation(LinearLayout.VERTICAL);return x;}
    private LinearLayout row(){LinearLayout x=new LinearLayout(this);x.setOrientation(LinearLayout.HORIZONTAL);return x;}
    private TextView label(String value,float size,int color,boolean weight){TextView t=new TextView(this);t.setText(value);t.setTextSize(size);t.setTextColor(color);t.setTypeface(Typeface.create(weight?"sans-serif-medium":"sans-serif",Typeface.NORMAL));t.setLineSpacing(dp(2),1f);return t;}
    private GradientDrawable shape(int fill,int radius,int stroke){GradientDrawable d=new GradientDrawable();d.setColor(fill);d.setCornerRadius(dp(radius));if(stroke!=0)d.setStroke(dp(1),stroke);return d;}
    private void gap(LinearLayout parent,int height){parent.addView(new View(this),new LinearLayout.LayoutParams(1,dp(height)));}
    private void gapH(LinearLayout parent,int width){parent.addView(new View(this),new LinearLayout.LayoutParams(dp(width),1));}
    private LinearLayout panel(LinearLayout parent){LinearLayout card=column();card.setPadding(dp(16),dp(15),dp(16),dp(15));card.setBackground(shape(WHITE,18,LINE));parent.addView(card,new LinearLayout.LayoutParams(-1,-2));return card;}
    private TextView metric(LinearLayout parent,String name,String initial){LinearLayout tile=column();tile.setPadding(dp(13),dp(12),dp(13),dp(12));tile.setBackground(shape(0xff483b68,15,0));TextView number=label(initial,27,WHITE,true);tile.addView(number);tile.addView(label(name,13,0xffede6ff,false));parent.addView(tile,new LinearLayout.LayoutParams(0,-2,1));return number;}
    private Button button(LinearLayout parent,String text,View.OnClickListener onClick,boolean primary){
        Button b=new Button(this);b.setText(text);b.setAllCaps(false);b.setTextSize(15);b.setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));b.setMinHeight(dp(48));b.setMinimumHeight(dp(48));b.setPadding(dp(12),dp(10),dp(12),dp(10));b.setGravity(Gravity.CENTER);
        StateListDrawable bg=new StateListDrawable();bg.addState(new int[]{-android.R.attr.state_enabled},shape(0xffeae7ef,12,0));bg.addState(new int[]{},shape(primary?VIOLET:PALE,12,0));
        b.setBackground(new RippleDrawable(ColorStateList.valueOf(0x226553b7),bg,shape(WHITE,12,0)));
        b.setTextColor(new ColorStateList(new int[][]{new int[]{-android.R.attr.state_enabled},new int[]{}},new int[]{0xff706b7d,primary?WHITE:DARK}));
        b.setOnClickListener(onClick);parent.addView(b,new LinearLayout.LayoutParams(-1,-2));return b;
    }
    private boolean paired(){return !data.getString("wirelessCredential","").isEmpty();}
    private boolean idle(){return !pairingBusy&&!WatchService.busy&&!WatchService.running&&!WatchService.starting;}
    private void pick(){if(!idle()||paired())return;Intent intent=new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION|Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);startActivityForResult(intent,PICK);}
    @Override protected void onActivityResult(int req,int result,Intent intent){super.onActivityResult(req,result,intent);if(req!=PICK||result!=RESULT_OK||intent==null||intent.getData()==null)return;Uri uri=intent.getData();
        if(!idle()||paired())return;
        if(uri.toString().equals(data.getString("tree","")))return;
        new AlertDialog.Builder(this).setTitle("Change photo source?").setMessage("A new baseline will be created. Existing photos in the new folder will be excluded. The previous local pilot queue will be cleared; no originals are deleted.").setNegativeButton("Cancel",null).setPositiveButton("Use folder",(d,w)->{
            if(!idle()||paired())return;
            try {getContentResolver().takePersistableUriPermission(uri,Intent.FLAG_GRANT_READ_URI_PERMISSION);String previous=data.getString("tree","");
                if(!data.edit().clear().putString("tree",uri.toString()).commit())throw new IllegalStateException("Could not save folder");
                if(!previous.isEmpty())try{getContentResolver().releasePersistableUriPermission(Uri.parse(previous),Intent.FLAG_GRANT_READ_URI_PERMISSION);}catch(Exception ignored){}
                WatchService.status="Folder selected. Start when ready.";render(WatchService.status);
            } catch(Exception e){render("Folder permission could not be saved. Please select again.");}
        }).show();
    }
    private Set<String> saved(String key){return data.getStringSet(key,Collections.emptySet());}
    private void pairEvent(){
        if(!idle()||paired()||data.getString("tree","").isEmpty())return;
        EditText code=new EditText(this);code.setHint("One-time pairing code");code.setSingleLine(true);code.setInputType(android.text.InputType.TYPE_CLASS_TEXT|android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD);
        LinearLayout body=column();body.setPadding(dp(24),dp(8),dp(24),dp(8));body.addView(code);
        CheckBox local=new CheckBox(this);local.setText("Local test fixture (ADB reverse)");local.setVisibility(WirelessClient.allowed(this,WirelessClient.LOCAL)?View.VISIBLE:View.GONE);local.setChecked(local.getVisibility()==View.VISIBLE);body.addView(local);
        new AlertDialog.Builder(this).setTitle("Pair with event").setMessage("Only new JPEGs in your selected folder will be delivered after Start. Existing files are excluded.").setView(body).setNegativeButton("Cancel",null).setPositiveButton("Pair",(d,w)->{
            if(!idle()||paired())return;
            String value=code.getText().toString().trim(),origin=local.isChecked()?WirelessClient.LOCAL:WirelessClient.LIVE;code.setText("");
            pairingBusy=true;WatchService.status="Pairing with event...";render(WatchService.status);
            new Thread(()->{try{
                JSONObject j=WirelessClient.pair(getApplicationContext(),origin,value);
                if(!data.edit().putString("wirelessCredential",WirelessClient.seal(j)).putString("wirelessEvent",j.getString("eventName")).putBoolean("wirelessReady",false).putString("wirelessQueue","{}").putInt("wirelessSent",0).remove("wirelessExcluded").remove("wirelessHashes").remove("wirelessSeen").commit())throw new IllegalStateException();
                WatchService.status="Event paired. Press Start to establish the new-photo baseline.";
            }catch(Exception ex){WatchService.status="Pairing failed. Check connection and generate a new code.";}
            finally{pairingBusy=false;ui.post(()->render(WatchService.status));}},"event-pairing").start();
        }).show();
    }
    private void disconnectEvent(){
        if(!idle()||!paired())return;
        new AlertDialog.Builder(this).setTitle("Remove event pairing?").setMessage("Pending delivery records will be cleared. Original photos remain untouched. Revoke this device from the Studio dashboard as well.").setNegativeButton("Cancel",null).setPositiveButton("Remove",(d,w)->{
            if(!idle())return;
            if(data.edit().remove("wirelessCredential").remove("wirelessEvent").remove("wirelessReady").remove("wirelessQueue").remove("wirelessSent").remove("wirelessExcluded").remove("wirelessHashes").remove("wirelessSeen").commit())WatchService.status="Local pairing removed. Revoke the device in Studio.";
            else WatchService.status="Could not remove pairing. Try again.";
            render(WatchService.status);
        }).show();
    }
    private void render(String msg){
        if(isDestroyed())return;
        boolean picked=!data.getString("tree","").isEmpty(), migrated=data.getBoolean("hashSchema",false);
        boolean linked=paired(), active=WatchService.running, busy=WatchService.starting||pairingBusy, ready=idle();
        String folderName="No folder selected";if(picked){try{String id=DocumentsContract.getTreeDocumentId(Uri.parse(data.getString("tree","")));folderName=id.substring(Math.max(id.lastIndexOf('/'),id.lastIndexOf(':'))+1);if(folderName.isEmpty())folderName="Selected folder";}catch(Exception e){folderName="Selected folder";}}
        setLabel(folder,folderName);
        setLabel(counts,migrated?saved("pendingHashes").size()+" unique detected  •  "+saved("duplicates").size()+" duplicates skipped":saved("pending").isEmpty()?"0 new photos detected":"Previous entries: "+saved("pending").size()+" (verification needed)");
        setLabel(wireless,linked?data.getString("wirelessEvent","Paired event"):"Not paired");
        setLabel(connection,linked?(data.getBoolean("wirelessReady",false)?"Event paired · originals retained":"Event paired · baseline pending"):"Local mode · no uploads");
        setLabel(delivered,linked?String.valueOf(data.getInt("wirelessSent",0)):"—");
        setLabel(pending,linked?String.valueOf(WatchService.queueSize(data)):"—");
        delivered.setContentDescription(linked?data.getInt("wirelessSent",0)+" confirmed delivered or already present":"Confirmed deliveries unavailable in local mode");
        setLabel(status,msg);
        String stateText=busy?"Preparing":active?"Monitoring":!picked?"Set up":msg.startsWith("Delivery paused")?"Paused":"Ready";
        if(active&&(msg.startsWith("Waiting")||msg.contains("retry")||msg.contains("unavailable")||msg.contains("Retrying")))stateText="Retrying";
        if(!stateText.contentEquals(state.getText())){state.setText(stateText);int fill=stateText.equals("Retrying")?SOFTAMBER:active?SOFTGREEN:PALE;state.setBackground(shape(fill,100,0));state.setTextColor(stateText.equals("Retrying")?AMBER:active?GREEN:INK);}
        setLabel(eventHint,linked?"Paired to this event. Stop monitoring before removing the pairing.":"Generate a one-time code in the Studio dashboard.");
        setLabel(choose,picked?"Change photo folder":"Choose photo folder");choose.setEnabled(ready&&!linked);
        start.setVisibility(active?View.GONE:View.VISIBLE);start.setEnabled(picked&&ready&&visible);stop.setVisibility(active?View.VISIBLE:View.GONE);stop.setEnabled(active);
        pair.setVisibility(linked?View.GONE:View.VISIBLE);pair.setEnabled(picked&&ready&&!linked);disconnect.setVisibility(linked?View.VISIBLE:View.GONE);disconnect.setEnabled(ready&&linked);
    }
    private void setLabel(TextView view,String next){if(!next.contentEquals(view.getText()))view.setText(next);}
    private void halt(String message){
        if(WatchService.running)startService(new Intent(this,WatchService.class).setAction(WatchService.STOP));
        render(message);
    }
    private void start(){
        if(!visible||!idle()||data.getString("tree","").isEmpty())return;
        if(android.os.Build.VERSION.SDK_INT>=33&&checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)!=android.content.pm.PackageManager.PERMISSION_GRANTED){
            requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS},NOTIFY);return;
        }
        if(!WatchService.notificationsAllowed(this)){WatchService.status="Enable PicCatchy notifications in Settings before starting.";render(WatchService.status);return;}
        WatchService.starting=true;WatchService.status="Starting photo monitoring...";
        try{startForegroundService(new Intent(this,WatchService.class).setAction(WatchService.START));}
        catch(RuntimeException e){WatchService.starting=false;WatchService.status="Android could not start monitoring. Try again from the app.";}
        render(WatchService.status);
    }
    @Override public void onRequestPermissionsResult(int request,String[] permissions,int[] grants){
        super.onRequestPermissionsResult(request,permissions,grants);
        if(request==NOTIFY){WatchService.status=grants.length>0&&grants[0]==android.content.pm.PackageManager.PERMISSION_GRANTED?"Notifications enabled. Press Start to begin.":"Notifications are required for visible background monitoring.";render(WatchService.status);}
    }
    @Override protected void onResume(){super.onResume();visible=true;ui.removeCallbacks(refresh);refresh.run();}
    @Override protected void onPause(){visible=false;ui.removeCallbacks(refresh);super.onPause();}
    @Override protected void onDestroy(){ui.removeCallbacks(refresh);super.onDestroy();}
}
