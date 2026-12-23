package com.brainstormic.companion;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.hardware.Camera;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.TextView;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.LuminanceSource;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.io.InputStream;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@SuppressWarnings("deprecation")
public final class Scanner extends Activity implements SurfaceHolder.Callback {
    private final ExecutorService decoder = Executors.newSingleThreadExecutor();
    private Camera camera;
    private SurfaceView preview;
    private boolean active;

    private static String decode(LuminanceSource source) {
        try {
            return new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(source)),
                Collections.singletonMap(DecodeHintType.TRY_HARDER, true)).getText();
        } catch (ReaderException | RuntimeException ignored) { return null; }
    }

    static String image(Activity activity, Uri uri) {
        if (!"content".equals(uri.getScheme())) return null;
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        try {
            try (InputStream in = activity.getContentResolver().openInputStream(uri)) {
                BitmapFactory.decodeStream(in, null, options);
            }
            options.inJustDecodeBounds = false;
            options.inSampleSize = 1;
            while (Math.max(options.outWidth, options.outHeight) / options.inSampleSize > 2048)
                options.inSampleSize *= 2;
            try (InputStream in = activity.getContentResolver().openInputStream(uri)) {
                Bitmap bmp = BitmapFactory.decodeStream(in, null, options);
                if (bmp == null) return null;
                int w = bmp.getWidth(), h = bmp.getHeight();
                int[] pixels = new int[w * h];
                bmp.getPixels(pixels, 0, w, 0, 0, w, h);
                bmp.recycle();
                return decode(new RGBLuminanceSource(w, h, pixels));
            }
        } catch (Exception ignored) { return null; }
    }

    @Override protected void onCreate(Bundle bundle) {
        super.onCreate(bundle);
        FrameLayout frame = new FrameLayout(this);
        frame.setBackgroundColor(Color.BLACK);
        preview = new SurfaceView(this);
        frame.addView(preview);
        preview.getHolder().addCallback(this);
        TextView hint = new TextView(this);
        hint.setText("对准电脑配对二维码  ·  轻点此处取消");
        hint.setTextColor(Color.WHITE);
        hint.setBackgroundColor(0x99000000);
        hint.setGravity(Gravity.CENTER);
        int inset = Math.round(getResources().getDisplayMetrics().density * 60);
        hint.setPadding(10, inset / 3, 10, inset);
        hint.setOnClickListener(v -> finish());
        frame.addView(hint, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
        setContentView(frame);
    }

    private void start() {
        if (!active || camera != null || !preview.getHolder().getSurface().isValid()) return;
        try {
            camera = Camera.open();
            Camera.Parameters params = camera.getParameters();
            Camera.Size best = params.getPreviewSize();
            for (Camera.Size size : params.getSupportedPreviewSizes())
                if (Math.abs(size.width - 1280) < Math.abs(best.width - 1280)) best = size;
            params.setPreviewSize(best.width, best.height);
            if (params.getSupportedFocusModes().contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE))
                params.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
            camera.setParameters(params);
            camera.setDisplayOrientation(90);
            ViewGroup parent = (ViewGroup) preview.getParent();
            int width = parent.getWidth();
            if (width > 0) preview.setLayoutParams(new FrameLayout.LayoutParams(width,
                width * best.width / best.height, Gravity.CENTER));
            camera.setPreviewDisplay(preview.getHolder());
            camera.startPreview();
            next();
        } catch (Exception e) {
            setResult(RESULT_FIRST_USER);
            finish();
        }
    }

    private void next() {
        if (camera == null) return;
        camera.setOneShotPreviewCallback((frame, source) -> {
            if (camera != source || frame == null) return;
            Camera.Size size = source.getParameters().getPreviewSize();
            decoder.execute(() -> {
                String raw = decode(new PlanarYUVLuminanceSource(frame, size.width, size.height,
                    0, 0, size.width, size.height, false));
                runOnUiThread(() -> {
                    if (source != camera) return;
                    if (raw == null) { next(); return; }
                    setResult(RESULT_OK, new Intent().putExtra("pair", raw));
                    finish();
                });
            });
        });
    }

    private void release() {
        if (camera != null) { camera.release(); camera = null; }
    }
    @Override protected void onResume() { super.onResume(); active = true; start(); }
    @Override protected void onPause() { active = false; release(); super.onPause(); }
    @Override protected void onDestroy() { decoder.shutdownNow(); super.onDestroy(); }
    @Override public void surfaceCreated(SurfaceHolder holder) { start(); }
    @Override public void surfaceChanged(SurfaceHolder holder, int format, int w, int h) {}
    @Override public void surfaceDestroyed(SurfaceHolder holder) { release(); }
}
