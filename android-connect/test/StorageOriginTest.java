package com.piccatchy.connect;
import java.net.URL;
public final class StorageOriginTest {
    public static void main(String[] args)throws Exception {
        for(String u:new String[]{"https://t3.storage.dev","https://t3.storage.dev:443/bucket/object","https://storage.tigris.dev","https://bucket.storage.tigris.dev"})if(!StorageOrigin.allowed(new URL(u)))throw new AssertionError(u);
        for(String u:new String[]{"http://t3.storage.dev","https://t3.storage.dev:444","https://user@t3.storage.dev","https://t3.storage.dev.evil.test","https://evil-t3.storage.dev","https://storage.tigris.dev.evil.test","https://example.test"})if(StorageOrigin.allowed(new URL(u)))throw new AssertionError(u);
        System.out.println("PASS Android Tigris endpoint allowlist and unsafe origin rejection");
    }
}
