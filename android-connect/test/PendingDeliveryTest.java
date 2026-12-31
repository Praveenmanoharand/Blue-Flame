package com.piccatchy.connect;

import java.util.*;

/** Offline deterministic scheduling tests (no USB, Android runtime or network). */
public final class PendingDeliveryTest {
    static void check(boolean condition,String message){if(!condition)throw new AssertionError(message);}
    public static void main(String[] args){
        Map<String,PendingDelivery.Source> queue=new LinkedHashMap<>();
        Set<String> hashes=new HashSet<>();Map<String,String> files=new HashMap<>();
        files.put("a.jpg","100:1");files.put("b.jpg","100:2");files.put("c.jpg","100:3");
        PendingDelivery.observe(queue,hashes,"a",new PendingDelivery.Source("a.jpg","100:1"),files);
        PendingDelivery.observe(queue,hashes,"b",new PendingDelivery.Source("b.jpg","100:2"),files);
        PendingDelivery.observe(queue,hashes,"c",new PendingDelivery.Source("c.jpg","100:3"),files);
        check(queue.size()==3,"three originals queued");
        PendingDelivery.Retry retry=new PendingDelivery.Retry();
        check(retry.heartbeatDue(1),"initial heartbeat due");
        retry.heartbeatConfirmed(1);check(!retry.heartbeatDue(30000),"heartbeat interval");
        retry.failed(1000);check(retry.waiting(10999)&&!retry.waiting(11000),"ten-second retry");
        check(retry.heartbeatDue(11000),"refresh heartbeat after reconnect");
        check(queue.size()==3,"failed transport leaves queue intact");
        for(int i=0;i<15;i++)retry.failed(20000);
        check(retry.waiting(79999)&&!retry.waiting(80000),"backoff capped at 60 seconds");
        retry.succeeded();check(!retry.waiting(21000),"success clears retry");
        retry.failed(22000);check(!retry.waiting(32000),"success resets failure counter");
        Map<String,PendingDelivery.Source> resumed=new LinkedHashMap<>(queue);
        Set<String> resumedHashes=new HashSet<>(hashes);
        check(resumed.size()==3,"reconstructed queue retains pending metadata");
        files.remove("a.jpg");
        check(PendingDelivery.unavailable(resumed,files)==1,"missing original identified");
        check("b".equals(PendingDelivery.next(resumed,files,null)),"missing first item does not block next");
        check("c".equals(PendingDelivery.next(resumed,files,"b")),"source read failure rotates to another item");
        check("b".equals(PendingDelivery.next(resumed,files,"c")),"rotate back after last");
        resumed.remove("b"); // only after server confirmation
        files.put("copy-b.jpg","100:4");
        check(!PendingDelivery.observe(resumed,resumedHashes,"b",new PendingDelivery.Source("copy-b.jpg","100:4"),files),"confirmed hash never requeued");
        files.put("copy-a.jpg","100:5");
        check(PendingDelivery.observe(resumed,resumedHashes,"a",new PendingDelivery.Source("copy-a.jpg","100:5"),files),"verified identical replacement restores pending item");
        check(resumed.size()==2&&PendingDelivery.unavailable(resumed,files)==0,"replacement does not create duplicate");
        check("a".equals(PendingDelivery.next(resumed,files,null)),"replacement can be delivered");
        files.put("c.jpg","101:3");
        check(PendingDelivery.unavailable(resumed,files)==1,"changed signature cannot be delivered");
        for(int status:new int[]{400,401,402,403,404,405,410,413,422})check(PendingDelivery.Retry.terminal(status),"permanent HTTP "+status);
        for(int status:new int[]{408,409,429,500,502,503,504})check(!PendingDelivery.Retry.terminal(status),"retry HTTP "+status);
        System.out.println("PASS bounded retry, heartbeat reset, pending-state reconstruction, missing-source isolation, fair selection, duplicate/replacement rules, and HTTP failure policy; simulated state only.");
    }
}
