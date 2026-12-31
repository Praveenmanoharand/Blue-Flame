package com.piccatchy.connect;

import java.util.*;

/** Pure delivery scheduling rules; no Android, network or file access. */
final class PendingDelivery {
    static final class Source {
        final String id, signature;
        Source(String id,String signature){this.id=id;this.signature=signature;}
        boolean available(Map<String,String> files){return signature.equals(files.get(id));}
    }
    private PendingDelivery(){}
    static boolean observe(Map<String,Source> queued,Set<String> hashes,String hash,Source source,Map<String,String> files){
        if(hashes.add(hash)){queued.put(hash,source);return true;}
        Source previous=queued.get(hash);
        // A newly observed, fingerprint-verified identical copy can restore a
        // queued item whose old source no longer exists. Never requeue a sent hash.
        if(previous!=null&&!previous.available(files)&&source.available(files)){
            queued.put(hash,source);return true;
        }
        return false;
    }
    static String next(Map<String,Source> queued,Map<String,String> files,String after){
        TreeSet<String> available=new TreeSet<>();
        for(Map.Entry<String,Source> e:queued.entrySet())if(e.getValue().available(files))available.add(e.getKey());
        if(available.isEmpty())return null;
        String next=after==null?null:available.higher(after);
        return next==null?available.first():next;
    }
    static int unavailable(Map<String,Source> queued,Map<String,String> files){
        int n=0;for(Source s:queued.values())if(!s.available(files))n++;return n;
    }
    static final class Retry {
        private long nextAt,heartbeatAt;
        private int failures;
        boolean waiting(long now){return now<nextAt;}
        boolean heartbeatDue(long now){return now>=heartbeatAt;}
        void heartbeatConfirmed(long now){heartbeatAt=now+30000;}
        void failed(long now){failures=Math.min(6,failures+1);nextAt=now+10000L*failures;heartbeatAt=0;}
        void succeeded(){failures=0;nextAt=0;}
        static boolean terminal(int status){return status==400||status==401||status==402||status==403||status==404||status==405||status==410||status==413||status==422;}
    }
}
