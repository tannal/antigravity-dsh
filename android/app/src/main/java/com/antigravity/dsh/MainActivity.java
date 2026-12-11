package com.antigravity.dsh;

import android.app.Activity;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

public class MainActivity extends Activity {
    private WebView web;
    private LinearLayout offline;
    private static final String HUB = "http://localhost:3000/";

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        offline = new LinearLayout(this);
        offline.setOrientation(LinearLayout.VERTICAL);
        offline.setPadding(32, 48, 32, 32);
        TextView message = new TextView(this);
        message.setText("无法连接 Mission Control。请启动本机 Hub，然后运行 adb reverse tcp:3000 tcp:3000。\n\n连接后点击重试。");
        offline.addView(message);
        Button retry = new Button(this);
        retry.setText("重试");
        retry.setOnClickListener(v -> loadHub());
        offline.addView(retry);
        root.addView(offline);
        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.setWebViewClient(new WebViewClient() {
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) { offline.setVisibility(View.VISIBLE); web.setVisibility(View.GONE); }
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(root);
        loadHub();
    }

    private void loadHub() { offline.setVisibility(View.GONE); web.setVisibility(View.VISIBLE); web.loadUrl(HUB); }
    @Override public void onBackPressed() { if (web.canGoBack()) web.goBack(); else super.onBackPressed(); }
    @Override public void onDestroy() { web.destroy(); super.onDestroy(); }
}
