package com.piccatchy.connect;

import java.io.ByteArrayInputStream;
import java.util.*;
public final class PhotoLedgerTest {
    static void check(boolean value){if(!value)throw new AssertionError();}
    static byte[] jpeg(int n){return new byte[]{(byte)255,(byte)216,(byte)n,0,1,(byte)255,(byte)217};}
    static String hash(byte[] b)throws Exception{return PhotoLedger.fingerprint(new ByteArrayInputStream(b),b.length);}
    public static void main(String[] args)throws Exception{
        Set<String> empty=Collections.emptySet();
        PhotoLedger ledger=new PhotoLedger(empty,empty,empty,empty,empty);
        String old=hash(jpeg(100));ledger.exclude("existing.jpg",old);
        for(int i=0;i<7;i++){
            String h=hash(jpeg(i));
            check(h.length()==64);
            ledger.accept("photo"+i+".jpg","7:1",h);
            ledger.accept("photo"+i+" - Copy.jpg","7:1",h);
        }
        check(ledger.pendingHashes.size()==7);check(ledger.duplicates.size()==7);
        PhotoLedger restart=new PhotoLedger(ledger.baselineIds,ledger.baselineHashes,ledger.pendingHashes,ledger.processed,ledger.duplicates);
        for(int i=0;i<7;i++)restart.accept("photo"+i+" - Copy.jpg","7:1",hash(jpeg(i)));
        check(restart.pendingHashes.size()==7);check(restart.duplicates.size()==7);
        restart.accept("new-name.jpg","7:2",hash(jpeg(0)));
        check(restart.pendingHashes.size()==7);check(restart.duplicates.size()==8);
        restart.accept("old-copy.jpg","7:3",old);
        check(restart.pendingHashes.size()==7);check(restart.duplicates.size()==9);
        restart.accept("photo0.jpg","7:4",hash(jpeg(11)));
        check(restart.pendingHashes.size()==8);
        check(hash(new byte[]{(byte)255,(byte)216,1,2})==null);
        check(PhotoLedger.fingerprint(new ByteArrayInputStream(jpeg(1)),8)==null);
        check(PhotoLedger.fingerprint(new ByteArrayInputStream(jpeg(1)),6)==null);
        check(PhotoLedger.fingerprint(new ByteArrayInputStream(jpeg(1)),25000001)==null);
        check(hash(jpeg(1)).equals("472ff9a1f35c23af41f2e4688e6b4193b37facf3e88d7b2bcaef91f9982bd339"));
        System.out.println("PASS 14 files => 7 unique + 7 duplicate; restart, repeated scans, baseline copies, changed contents and incomplete/oversized input");
    }
}

