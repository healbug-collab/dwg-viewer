package kr.site.dwgviewer;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.util.Base64;

import androidx.activity.result.ActivityResult;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;

/**
 * Receives a file from the viewer in base64 chunks (begin → append… → open),
 * saves it in the app cache and opens it in another app (PDF viewer, Excel, Hancom…).
 */
@CapacitorPlugin(name = "FileOpener")
public class FileOpenerPlugin extends Plugin {

    private File shareDir() {
        File dir = new File(getContext().getCacheDir(), "share");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    @PluginMethod
    public void begin(PluginCall call) {
        String name = call.getString("name", "file");
        name = name.replaceAll("[\\\\/:*?\"<>|]", "_");
        File dir = shareDir();
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) f.delete();
        File out = new File(dir, name);
        try {
            new FileOutputStream(out).close();
            JSObject r = new JSObject();
            r.put("path", out.getAbsolutePath());
            call.resolve(r);
        } catch (Exception e) {
            call.reject("begin_failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void append(PluginCall call) {
        String path = call.getString("path");
        String data = call.getString("data");
        if (path == null || data == null) { call.reject("bad_args"); return; }
        File f = new File(path);
        if (!f.getParentFile().equals(shareDir())) { call.reject("bad_path"); return; }
        try (FileOutputStream os = new FileOutputStream(f, true)) {
            os.write(Base64.decode(data, Base64.DEFAULT));
            call.resolve();
        } catch (Exception e) {
            call.reject("append_failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void open(PluginCall call) {
        String path = call.getString("path");
        String mime = call.getString("mime", "application/octet-stream");
        if (path == null) { call.reject("bad_args"); return; }
        File f = new File(path);
        if (!f.exists() || !f.getParentFile().equals(shareDir())) { call.reject("bad_path"); return; }
        try {
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            Intent view = new Intent(Intent.ACTION_VIEW);
            view.setDataAndType(uri, mime);
            view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(view, "열 앱 선택");
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(chooser);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("no_app");
        } catch (Exception e) {
            call.reject("open_failed: " + e.getMessage());
        }
    }

    // ---- whole phone folders (Storage Access Framework) ----

    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, i, "folderPicked");
    }

    @ActivityCallback
    private void folderPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            call.reject("cancelled");
            return;
        }
        Uri tree = result.getData().getData();
        try {
            getContext().getContentResolver().takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (Exception ignored) { }
        listTree(call, tree);
    }

    @PluginMethod
    public void listFolder(PluginCall call) {
        String u = call.getString("uri");
        if (u == null) { call.reject("bad_args"); return; }
        listTree(call, Uri.parse(u));
    }

    private void listTree(final PluginCall call, final Uri tree) {
        new Thread(() -> {
            try {
                ContentResolver cr = getContext().getContentResolver();
                String rootId = DocumentsContract.getTreeDocumentId(tree);
                String rootName = displayName(cr, DocumentsContract.buildDocumentUriUsingTree(tree, rootId));
                if (rootName == null || rootName.isEmpty()) rootName = "폴더";
                JSArray files = new JSArray();
                int[] count = {0};
                walk(cr, tree, rootId, rootName, files, count, 0);
                JSObject r = new JSObject();
                r.put("uri", tree.toString());
                r.put("name", rootName);
                r.put("files", files);
                call.resolve(r);
            } catch (SecurityException e) {
                call.reject("no_permission");
            } catch (Exception e) {
                call.reject("list_failed: " + e.getMessage());
            }
        }).start();
    }

    private void walk(ContentResolver cr, Uri tree, String docId, String path, JSArray out, int[] count, int depth) {
        if (depth > 15 || count[0] > 30000) return;
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
        String[] cols = {Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE};
        try (Cursor c = cr.query(children, cols, null, null, null)) {
            if (c == null) return;
            while (c.moveToNext()) {
                String id = c.getString(0), name = c.getString(1), mime = c.getString(2);
                long size = c.isNull(3) ? 0 : c.getLong(3);
                if (name == null || name.startsWith(".")) continue;
                if (Document.MIME_TYPE_DIR.equals(mime)) {
                    walk(cr, tree, id, path + "/" + name, out, count, depth + 1);
                } else {
                    JSObject o = new JSObject();
                    o.put("path", path + "/" + name);
                    o.put("name", name);
                    o.put("size", size);
                    o.put("uri", DocumentsContract.buildDocumentUriUsingTree(tree, id).toString());
                    out.put(o);
                    count[0]++;
                }
            }
        }
    }

    private String displayName(ContentResolver cr, Uri doc) {
        try (Cursor c = cr.query(doc, new String[]{Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) { }
        return null;
    }

    /** Opens a file that is already on the phone (content:// address) in another app, without copying it. */
    @PluginMethod
    public void openUri(PluginCall call) {
        String u = call.getString("uri");
        String mime = call.getString("mime", "application/octet-stream");
        if (u == null) { call.reject("bad_args"); return; }
        try {
            Intent view = new Intent(Intent.ACTION_VIEW);
            view.setDataAndType(Uri.parse(u), mime);
            view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(view, "열 앱 선택");
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(chooser);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("no_app");
        } catch (Exception e) {
            call.reject("open_failed: " + e.getMessage());
        }
    }
}
