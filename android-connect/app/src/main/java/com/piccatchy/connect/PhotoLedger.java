package com.piccatchy.connect;

import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashSet;
import java.util.Set;

/** Local pilot deduplication, independent of Android APIs for offline tests. */
final class PhotoLedger {
    static final int MAX_BYTES=25_000_000;
    static final int MAX_ENTRIES=10_000;
    final Set<String> baselineIds, baselineHashes, pendingHashes, processed, duplicates;

    PhotoLedger(Set<String> ids, Set<String> oldHashes, Set<String> pending,
                Set<String> processed, Set<String> duplicates) {
        this.baselineIds=new HashSet<>(ids);
        this.baselineHashes=new HashSet<>(oldHashes);
        this.pendingHashes=new HashSet<>(pending);
        this.processed=new HashSet<>(processed);
        this.duplicates=new HashSet<>(duplicates);
    }

    static String key(String id,String signature) { return id.length()+":"+id+signature; }
    boolean needsCheck(String id,String signature) {
        return !baselineIds.contains(id)&&!processed.contains(key(id,signature));
    }
    void exclude(String id,String hash) {
        baselineIds.add(id);
        if(hash!=null)baselineHashes.add(hash);
    }
    void accept(String id,String signature,String hash) {
        if(hash==null||!needsCheck(id,signature))return;
        String key=key(id,signature);
        if(baselineHashes.contains(hash)||!pendingHashes.add(hash))duplicates.add(key);
        processed.add(key);
        checkBounds();
    }
    void checkBounds() {
        if(baselineIds.size()+processed.size()>MAX_ENTRIES)
            throw new IllegalStateException("Local pilot limit reached");
    }

    /** Byte-identical content only. Read at most 25 MB; never modify the source. */
    static String fingerprint(InputStream stream,long expectedSize) throws IOException {
        if(stream==null||expectedSize<4||expectedSize>MAX_BYTES)return null;
        final MessageDigest digest;
        try {digest=MessageDigest.getInstance("SHA-256");}
        catch(NoSuchAlgorithmException e){throw new IllegalStateException(e);}
        int first=stream.read(),second=stream.read();
        if(first!=255||second!=216)return null;
        digest.update((byte)first);digest.update((byte)second);
        byte[] buffer=new byte[8192];long size=2;int previous=first,last=second,n;
        while((n=stream.read(buffer))!=-1){
            if(Thread.currentThread().isInterrupted())return null;
            if(n==0)continue;
            size+=n;if(size>expectedSize||size>MAX_BYTES)return null;
            digest.update(buffer,0,n);
            previous=n>1?(buffer[n-2]&255):last;last=buffer[n-1]&255;
        }
        if(size!=expectedSize||previous!=255||last!=217)return null;
        StringBuilder hex=new StringBuilder(64);
        for(byte b:digest.digest()){hex.append(Character.forDigit((b>>>4)&15,16));hex.append(Character.forDigit(b&15,16));}
        return hex.toString();
    }
}

