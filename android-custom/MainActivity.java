package kr.site.dwgviewer;

import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;

/**
 * Receives DWG/DXF/ZIP files from other apps ("Open with" / "Share"),
 * copies them into the app cache and hands them to the web viewer.
 */
public class MainActivity extends BridgeActivity {
    private volatile String pending = null;
    private volatile boolean pageLoaded = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(FileOpenerPlugin.class);
        super.onCreate(savedInstanceState);
        bridge.addWebViewListener(new WebViewListener() {
            @Override
            public void onPageLoaded(WebView webView) {
                pageLoaded = true;
                flush();
            }
        });
        if (savedInstanceState == null) handleIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    @SuppressWarnings("deprecation")
    private void handleIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        final ArrayList<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            uris.add(intent.getData());
        } else if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        if (uris.isEmpty()) return;
        new Thread(() -> {
            JSONArray arr = new JSONArray();
            File dir = new File(getCacheDir(), "opened");
            File[] old = dir.listFiles();
            if (old != null) for (File f : old) f.delete();
            dir.mkdirs();
            int n = 0;
            for (Uri u : uris) {
                try {
                    String name = displayName(u);
                    File out = new File(dir, (n++) + "_" + name.replaceAll("[\\\\/:*?\"<>|]", "_"));
                    try (InputStream in = getContentResolver().openInputStream(u);
                         OutputStream os = new FileOutputStream(out)) {
                        if (in == null) continue;
                        byte[] buf = new byte[1 << 16];
                        int r;
                        while ((r = in.read(buf)) > 0) os.write(buf, 0, r);
                    }
                    JSONObject o = new JSONObject();
                    o.put("name", name);
                    o.put("path", out.getAbsolutePath());
                    arr.put(o);
                } catch (Exception ignored) { }
            }
            pending = arr.toString();
            runOnUiThread(this::flush);
        }).start();
    }

    private String displayName(Uri uri) {
        String name = null;
        if ("content".equals(uri.getScheme())) {
            try (Cursor c = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                if (c != null && c.moveToFirst()) name = c.getString(0);
            } catch (Exception ignored) { }
        }
        if (name == null) name = uri.getLastPathSegment();
        if (name == null || name.isEmpty()) name = "drawing.dwg";
        int slash = name.lastIndexOf('/');
        if (slash >= 0) name = name.substring(slash + 1);
        return name;
    }

    private void flush() {
        if (pending == null || !pageLoaded || bridge == null) return;
        String js = "window.__nativePending=" + pending + ";window.__nativeOpen&&window.__nativeOpen();";
        pending = null;
        bridge.getWebView().evaluateJavascript(js, null);
    }
}
