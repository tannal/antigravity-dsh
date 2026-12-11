package com.antigravity.dsh;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.Locale;

public class MainActivity extends Activity {
    private static final String PREFS = "connection";
    private WebView web;
    private LinearLayout offline;
    private String hub;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        hub = getSharedPreferences(PREFS, MODE_PRIVATE).getString("hub", "");
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        Button settings = new Button(this);
        settings.setText("服务器设置 / Server settings");
        settings.setOnClickListener(v -> showSettings());
        root.addView(settings);
        offline = new LinearLayout(this);
        offline.setOrientation(LinearLayout.VERTICAL);
        offline.setPadding(32, 48, 32, 32);
        TextView message = new TextView(this);
        message.setText("无法连接服务器，请检查地址和网络后重试。\nCannot connect. Check the address and network, then retry.");
        offline.addView(message);
        Button retry = new Button(this);
        retry.setText("重试 / Retry");
        retry.setOnClickListener(v -> loadHub());
        offline.addView(retry);
        root.addView(offline);
        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!request.isForMainFrame()) return false;
                Uri dest = request.getUrl();
                Uri base = Uri.parse(hub);
                if (sameOrigin(base, dest)) return false;
                if ("https".equalsIgnoreCase(dest.getScheme()) || "http".equalsIgnoreCase(dest.getScheme())) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, dest)); } catch (Exception ignored) { }
                }
                return true;
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) { offline.setVisibility(View.VISIBLE); web.setVisibility(View.GONE); }
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(root);
        if (hub.isEmpty()) { offline.setVisibility(View.VISIBLE); web.setVisibility(View.GONE); showSettings(); }
        else loadHub();
    }

    private static int port(Uri uri) { return uri.getPort() == -1 ? ("https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80) : uri.getPort(); }
    private static boolean sameOrigin(Uri a, Uri b) {
        return a.getScheme() != null && b.getScheme() != null && a.getHost() != null && b.getHost() != null
            && a.getScheme().equalsIgnoreCase(b.getScheme()) && a.getHost().equalsIgnoreCase(b.getHost()) && port(a) == port(b);
    }
    private void showSettings() {
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        input.setHint("https://example.com");
        input.setText(hub);
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("服务器地址 / Server URL")
            .setMessage("输入 HTTP 或 HTTPS Hub 地址。连接后在 Settings → Models 配置 API Key。\nEnter your HTTP or HTTPS Hub URL. Configure the API key in Settings → Models after connecting.")
            .setView(input).setNegativeButton("取消 / Cancel", null).setPositiveButton("连接 / Connect", null).create();
        dialog.setOnShowListener(ignored -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String value = input.getText().toString().trim();
            Uri uri = Uri.parse(value);
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if ((!"https".equals(scheme) && !"http".equals(scheme)) || uri.getHost() == null || uri.getUserInfo() != null || uri.getQuery() != null || uri.getFragment() != null || (uri.getPath() != null && !uri.getPath().isEmpty() && !"/".equals(uri.getPath())) || uri.getPort() > 65535) {
                input.setError("请输入 HTTP 或 HTTPS 根地址 / Enter an HTTP or HTTPS origin");
                return;
            }
            Runnable connect = () -> {
                hub = value.endsWith("/") ? value : value + "/";
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("hub", hub).apply();
                dialog.dismiss();
                loadHub();
            };
            if ("http".equals(scheme) && !"localhost".equalsIgnoreCase(uri.getHost())) {
                new AlertDialog.Builder(this).setTitle("HTTP 未加密 / Unencrypted HTTP")
                    .setMessage("服务器地址、API Key 和操作内容可能被网络上的其他人读取或篡改。建议使用受保护的 VPN 或 HTTPS。\nTraffic, including API keys, can be read or modified. Use a protected VPN or HTTPS.")
                    .setNegativeButton("取消 / Cancel", null).setPositiveButton("仍然连接 / Connect", (d, which) -> connect.run()).show();
            } else connect.run();
        }));
        dialog.show();
    }
    private void loadHub() {
        if (hub.isEmpty()) { showSettings(); return; }
        offline.setVisibility(View.GONE); web.setVisibility(View.VISIBLE); web.loadUrl(hub);
    }
    @Override public void onBackPressed() { if (web.canGoBack()) web.goBack(); else super.onBackPressed(); }
    @Override public void onDestroy() { web.destroy(); super.onDestroy(); }
}
