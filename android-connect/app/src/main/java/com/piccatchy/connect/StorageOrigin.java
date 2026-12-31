package com.piccatchy.connect;

import java.net.URL;
import java.util.Locale;

/** Exact active Tigris endpoint and existing approved legacy hosts. */
final class StorageOrigin {
    static boolean allowed(URL u) {
        String host=u.getHost().toLowerCase(Locale.ROOT);
        return "https".equals(u.getProtocol()) && u.getUserInfo()==null &&
            (u.getPort()==-1 || u.getPort()==443) &&
            (host.equals("t3.storage.dev") || host.equals("storage.tigris.dev") || host.endsWith(".storage.tigris.dev"));
    }
}
