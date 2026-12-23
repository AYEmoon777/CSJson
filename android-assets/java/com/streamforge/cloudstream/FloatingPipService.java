package com.streamforge.cloudstream;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.SurfaceTexture;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * System-level floating overlay video player (SYSTEM_ALERT_WINDOW) that stays
 * pinned on top of the Android home screen and all other apps.
 *
 * Audio independence: uses android.media.MediaPlayer directly WITHOUT calling
 * AudioManager.requestAudioFocus(), so playback never interrupts, ducks, or
 * competes with music, podcasts, calls, or other apps' audio focus.
 */
public class FloatingPipService extends Service {
    public static final String ACTION_START = "com.streamforge.cloudstream.action.START_PIP";
    public static final String ACTION_STOP = "com.streamforge.cloudstream.action.STOP_PIP";

    public static final String EXTRA_STREAM_URL = "extra_stream_url";
    public static final String EXTRA_TITLE = "extra_title";
    public static final String EXTRA_REFERER = "extra_referer";
    public static final String EXTRA_ORIGIN = "extra_origin";
    public static final String EXTRA_USER_AGENT = "extra_user_agent";
    public static final String EXTRA_COOKIE = "extra_cookie";
    public static final String EXTRA_MUTED = "extra_muted";
    public static final String EXTRA_START_MS = "extra_start_ms";
    public static final String EXTRA_WIDTH_DP = "extra_width_dp";

    private static final String CHANNEL_ID = "floating_pip_channel";
    private static final int NOTIFICATION_ID = 43021;
    private static final int MIN_WIDTH_DP = 160;
    private static final int HEADER_HEIGHT_DP = 32;
    private static final int FOOTER_HEIGHT_DP = 20;
    private static final int SAFE_MARGIN_DP = 8;

    private static volatile boolean sRunning = false;

    public static boolean isRunning() {
        return sRunning;
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private WindowManager windowManager;
    private WindowManager.LayoutParams wmParams;
    private LinearLayout rootView;
    private FrameLayout videoFrame;
    private TextureView textureView;
    private ProgressBar loadingSpinner;
    private TextView titleView;
    private TextView playPauseBtn;
    private TextView muteBtn;
    private TextView ratioLabelView;
    private TextView errorView;

    private MediaPlayer mediaPlayer;
    private Surface videoSurface;
    private ScaleGestureDetector scaleDetector;

    private String currentUrl = "";
    private String currentTitle = "悬浮试播";
    private Map<String, String> currentHeaders = new HashMap<>();
    private boolean isMuted = false;
    private boolean isPrepared = false;
    private boolean isPausedByUser = false;
    private int pendingSeekMs = 0;
    private float aspectRatio = 16f / 9f;
    private int currentWidthPx = 0;

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private GradientDrawable roundedBg(int fillColor, int strokeColor, int radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fillColor);
        d.setCornerRadius(dp(radiusDp));
        if (strokeColor != Color.TRANSPARENT) {
            d.setStroke(dp(1), strokeColor);
        }
        return d;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        windowManager = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            stopSelfClean();
            return START_NOT_STICKY;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) {
            Toast.makeText(this, "请先授予「显示在其他应用上层」悬浮窗权限", Toast.LENGTH_SHORT).show();
            stopSelfClean();
            return START_NOT_STICKY;
        }

        String url = intent.getStringExtra(EXTRA_STREAM_URL);
        if (url == null || url.trim().isEmpty()) {
            stopSelfClean();
            return START_NOT_STICKY;
        }

        currentUrl = url.trim();
        String title = intent.getStringExtra(EXTRA_TITLE);
        currentTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "悬浮试播";
        isMuted = intent.getBooleanExtra(EXTRA_MUTED, false);
        pendingSeekMs = Math.max(0, intent.getIntExtra(EXTRA_START_MS, 0));
        isPausedByUser = false;

        Map<String, String> headers = new HashMap<>();
        String referer = intent.getStringExtra(EXTRA_REFERER);
        String origin = intent.getStringExtra(EXTRA_ORIGIN);
        String ua = intent.getStringExtra(EXTRA_USER_AGENT);
        String cookie = intent.getStringExtra(EXTRA_COOKIE);
        if (referer != null && !referer.trim().isEmpty()) headers.put("Referer", referer.trim());
        if (origin != null && !origin.trim().isEmpty()) headers.put("Origin", origin.trim());
        if (ua != null && !ua.trim().isEmpty()) headers.put("User-Agent", ua.trim());
        if (cookie != null && !cookie.trim().isEmpty()) headers.put("Cookie", cookie.trim());
        currentHeaders = headers;

        int requestedWidthDp = intent.getIntExtra(EXTRA_WIDTH_DP, 260);
        promoteToForeground();

        if (rootView == null) {
            buildOverlayView(requestedWidthDp);
        } else {
            if (titleView != null) titleView.setText(currentTitle);
            if (errorView != null) errorView.setVisibility(View.GONE);
            if (loadingSpinner != null) loadingSpinner.setVisibility(View.VISIBLE);
            updateMuteButton();
            updatePlayPauseButton();
        }

        sRunning = true;
        startPlaybackIfSurfaceReady();
        return START_NOT_STICKY;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null && nm.getNotificationChannel(CHANNEL_ID) == null) {
                NotificationChannel ch = new NotificationChannel(
                        CHANNEL_ID,
                        "屏幕最上层悬浮试播",
                        NotificationManager.IMPORTANCE_LOW
                );
                ch.setDescription("保持悬浮小窗在桌面及其他应用上方播放（独立音频不抢占焦点）");
                ch.setSound(null, null);
                ch.enableVibration(false);
                nm.createNotificationChannel(ch);
            }
        }
    }

    private void promoteToForeground() {
        try {
            Intent openIntent = new Intent(this, MainActivity.class);
            openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                piFlags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent openPending = PendingIntent.getActivity(this, 0, openIntent, piFlags);

            Intent stopIntent = new Intent(this, FloatingPipService.class);
            stopIntent.setAction(ACTION_STOP);
            PendingIntent stopPending = PendingIntent.getService(this, 1, stopIntent, piFlags);

            Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(this, CHANNEL_ID)
                    : new Notification.Builder(this);

            builder.setSmallIcon(android.R.drawable.ic_media_play)
                    .setContentTitle("悬浮播放：" + currentTitle)
                    .setContentText("独立音频播放中 · 不抢占其他应用音频焦点")
                    .setContentIntent(openPending)
                    .setOngoing(true)
                    .addAction(new Notification.Action.Builder(
                            android.R.drawable.ic_menu_close_clear_cancel,
                            "关闭悬浮",
                            stopPending
                    ).build());

            Notification notification = builder.build();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                );
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception ignored) {
            // Best-effort foreground promotion
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private void buildOverlayView(int requestedWidthDp) {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int screenW = dm.widthPixels;
        int screenH = dm.heightPixels;
        int maxW = Math.max(dp(MIN_WIDTH_DP), screenW - dp(SAFE_MARGIN_DP * 2));
        currentWidthPx = Math.max(dp(MIN_WIDTH_DP), Math.min(maxW, dp(requestedWidthDp)));
        int videoH = Math.round(currentWidthPx / aspectRatio);
        int totalH = videoH + dp(HEADER_HEIGHT_DP) + dp(FOOTER_HEIGHT_DP);

        int overlayType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;

        wmParams = new WindowManager.LayoutParams(
                currentWidthPx,
                WindowManager.LayoutParams.WRAP_CONTENT,
                overlayType,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT
        );
        wmParams.gravity = Gravity.TOP | Gravity.START;
        wmParams.x = Math.max(dp(SAFE_MARGIN_DP), screenW - currentWidthPx - dp(12));
        wmParams.y = Math.max(dp(48), screenH - totalH - dp(84));

        rootView = new LinearLayout(this);
        rootView.setOrientation(LinearLayout.VERTICAL);
        rootView.setBackground(roundedBg(Color.parseColor("#F0020617"), Color.parseColor("#66475569"), 10));
        rootView.setClipToOutline(true);

        // --- Header Bar (draggable across entire screen) ---
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setBackgroundColor(Color.parseColor("#F20F172A"));
        header.setPadding(dp(8), 0, dp(4), 0);

        titleView = new TextView(this);
        titleView.setText(currentTitle);
        titleView.setTextColor(Color.WHITE);
        titleView.setTextSize(11f);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setSingleLine(true);
        header.addView(titleView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        playPauseBtn = createOverlayIconBtn("⏸");
        playPauseBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                togglePlayPause();
            }
        });
        header.addView(playPauseBtn, new LinearLayout.LayoutParams(dp(28), dp(HEADER_HEIGHT_DP)));

        muteBtn = createOverlayIconBtn("🔊");
        updateMuteButton();
        muteBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                isMuted = !isMuted;
                applyVolume();
                updateMuteButton();
                updateRatioLabel();
            }
        });
        header.addView(muteBtn, new LinearLayout.LayoutParams(dp(28), dp(HEADER_HEIGHT_DP)));

        TextView returnBtn = createOverlayIconBtn("↗");
        returnBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                Intent open = new Intent(FloatingPipService.this, MainActivity.class);
                open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                try {
                    startActivity(open);
                } catch (Exception ignored) {
                    // ignore
                }
                stopSelfClean();
            }
        });
        header.addView(returnBtn, new LinearLayout.LayoutParams(dp(28), dp(HEADER_HEIGHT_DP)));

        TextView closeBtn = createOverlayIconBtn("✕");
        closeBtn.setTextColor(Color.parseColor("#CBD5E1"));
        closeBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                stopSelfClean();
            }
        });
        header.addView(closeBtn, new LinearLayout.LayoutParams(dp(28), dp(HEADER_HEIGHT_DP)));

        attachDragListener(header);
        rootView.addView(header, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(HEADER_HEIGHT_DP)));

        // --- Aspect-Ratio Locked Video Container ---
        videoFrame = new FrameLayout(this);
        videoFrame.setBackgroundColor(Color.BLACK);

        textureView = new TextureView(this);
        textureView.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
            @Override
            public void onSurfaceTextureAvailable(SurfaceTexture surface, int width, int height) {
                if (videoSurface != null) {
                    videoSurface.release();
                }
                videoSurface = new Surface(surface);
                startPlaybackIfSurfaceReady();
            }

            @Override
            public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int width, int height) {
            }

            @Override
            public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
                if (mediaPlayer != null) {
                    try {
                        mediaPlayer.setSurface(null);
                    } catch (Exception ignored) {
                    }
                }
                if (videoSurface != null) {
                    videoSurface.release();
                    videoSurface = null;
                }
                return true;
            }

            @Override
            public void onSurfaceTextureUpdated(SurfaceTexture surface) {
            }
        });
        videoFrame.addView(textureView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        loadingSpinner = new ProgressBar(this);
        FrameLayout.LayoutParams spinParams = new FrameLayout.LayoutParams(dp(26), dp(26));
        spinParams.gravity = Gravity.CENTER;
        videoFrame.addView(loadingSpinner, spinParams);

        errorView = new TextView(this);
        errorView.setTextColor(Color.parseColor("#FDE68A"));
        errorView.setBackgroundColor(Color.parseColor("#E60F172A"));
        errorView.setTextSize(10f);
        errorView.setGravity(Gravity.CENTER);
        errorView.setPadding(dp(8), dp(8), dp(8), dp(8));
        errorView.setVisibility(View.GONE);
        videoFrame.addView(errorView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Pinch-to-zoom + drag + single-tap play/pause on video area
        scaleDetector = new ScaleGestureDetector(this, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
            @Override
            public boolean onScale(ScaleGestureDetector detector) {
                if (detector == null) return false;
                float scale = detector.getScaleFactor();
                int nextW = Math.round(currentWidthPx * scale);
                int centerX = wmParams.x + currentWidthPx / 2;
                applyOverlayWidth(nextW, centerX - nextW / 2, wmParams.y);
                return true;
            }
        });
        attachVideoTouchListener(videoFrame);

        rootView.addView(videoFrame, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, videoH));

        // --- Compact Bottom Resize Strip (BL & BR grips + clickable preset label) ---
        LinearLayout footer = new LinearLayout(this);
        footer.setOrientation(LinearLayout.HORIZONTAL);
        footer.setGravity(Gravity.CENTER_VERTICAL);
        footer.setBackgroundColor(Color.parseColor("#F20F172A"));

        TextView leftGrip = new TextView(this);
        leftGrip.setText("◣");
        leftGrip.setTextColor(Color.parseColor("#94A3B8"));
        leftGrip.setTextSize(11f);
        leftGrip.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        leftGrip.setPadding(dp(6), 0, dp(4), 0);
        attachResizeListener(leftGrip, true);
        footer.addView(leftGrip, new LinearLayout.LayoutParams(dp(36), ViewGroup.LayoutParams.MATCH_PARENT));

        ratioLabelView = new TextView(this);
        ratioLabelView.setTextColor(Color.parseColor("#94A3B8"));
        ratioLabelView.setTextSize(9.5f);
        ratioLabelView.setGravity(Gravity.CENTER);
        ratioLabelView.setSingleLine(true);
        updateRatioLabel();
        ratioLabelView.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                cyclePresetSize();
            }
        });
        footer.addView(ratioLabelView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f));

        TextView rightGrip = new TextView(this);
        rightGrip.setText("◢");
        rightGrip.setTextColor(Color.parseColor("#94A3B8"));
        rightGrip.setTextSize(11f);
        rightGrip.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        rightGrip.setPadding(dp(4), 0, dp(6), 0);
        attachResizeListener(rightGrip, false);
        footer.addView(rightGrip, new LinearLayout.LayoutParams(dp(36), ViewGroup.LayoutParams.MATCH_PARENT));

        rootView.addView(footer, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(FOOTER_HEIGHT_DP)));

        if (windowManager != null) {
            windowManager.addView(rootView, wmParams);
        }
    }

    private TextView createOverlayIconBtn(String text) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(Color.WHITE);
        tv.setTextSize(13f);
        tv.setGravity(Gravity.CENTER);
        return tv;
    }

    @SuppressLint("ClickableViewAccessibility")
    private void attachDragListener(View handle) {
        handle.setOnTouchListener(new View.OnTouchListener() {
            private int startX;
            private int startY;
            private float touchStartX;
            private float touchStartY;

            @Override
            public boolean onTouch(View v, MotionEvent event) {
                if (wmParams == null || windowManager == null) return false;
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        startX = wmParams.x;
                        startY = wmParams.y;
                        touchStartX = event.getRawX();
                        touchStartY = event.getRawY();
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        int dx = Math.round(event.getRawX() - touchStartX);
                        int dy = Math.round(event.getRawY() - touchStartY);
                        clampAndUpdatePosition(startX + dx, startY + dy);
                        return true;
                    default:
                        return false;
                }
            }
        });
    }

    @SuppressLint("ClickableViewAccessibility")
    private void attachVideoTouchListener(View target) {
        target.setOnTouchListener(new View.OnTouchListener() {
            private int startX;
            private int startY;
            private float touchStartX;
            private float touchStartY;
            private boolean moved = false;

            @Override
            public boolean onTouch(View v, MotionEvent event) {
                if (scaleDetector != null) {
                    scaleDetector.onTouchEvent(event);
                }
                if (event.getPointerCount() > 1) {
                    moved = true;
                    return true;
                }
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        startX = wmParams.x;
                        startY = wmParams.y;
                        touchStartX = event.getRawX();
                        touchStartY = event.getRawY();
                        moved = false;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        int dx = Math.round(event.getRawX() - touchStartX);
                        int dy = Math.round(event.getRawY() - touchStartY);
                        if (Math.abs(dx) > dp(6) || Math.abs(dy) > dp(6)) {
                            moved = true;
                            clampAndUpdatePosition(startX + dx, startY + dy);
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                        if (!moved) {
                            togglePlayPause();
                        }
                        return true;
                    default:
                        return false;
                }
            }
        });
    }

    @SuppressLint("ClickableViewAccessibility")
    private void attachResizeListener(View grip, final boolean anchorRightEdge) {
        grip.setOnTouchListener(new View.OnTouchListener() {
            private int startWidth;
            private int startX;
            private int startY;
            private float touchStartX;
            private float touchStartY;

            @Override
            public boolean onTouch(View v, MotionEvent event) {
                if (wmParams == null || windowManager == null) return false;
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        startWidth = currentWidthPx;
                        startX = wmParams.x;
                        startY = wmParams.y;
                        touchStartX = event.getRawX();
                        touchStartY = event.getRawY();
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        float dx = event.getRawX() - touchStartX;
                        float dy = event.getRawY() - touchStartY;
                        float horiz = anchorRightEdge ? -dx : dx;
                        float projected = dy * aspectRatio;
                        float effective = Math.abs(horiz) >= Math.abs(projected) ? horiz : projected;
                        int nextW = Math.round(startWidth + effective);
                        int nextX = anchorRightEdge ? (startX + startWidth - nextW) : startX;
                        applyOverlayWidth(nextW, nextX, startY);
                        return true;
                    default:
                        return false;
                }
            }
        });
    }

    private void cyclePresetSize() {
        int[] presetsDp = new int[]{200, 270, 340};
        int curDp = Math.round(currentWidthPx / getResources().getDisplayMetrics().density);
        int nextDp = presetsDp[0];
        for (int p : presetsDp) {
            if (p > curDp + 18) {
                nextDp = p;
                break;
            }
        }
        int nextW = dp(nextDp);
        int rightEdge = wmParams.x + currentWidthPx;
        applyOverlayWidth(nextW, rightEdge - nextW, wmParams.y);
    }

    private int getMaxAllowedWidthPx() {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int maxByW = Math.max(dp(MIN_WIDTH_DP), dm.widthPixels - dp(SAFE_MARGIN_DP * 2));
        int availH = Math.max(dp(100), dm.heightPixels - dp(SAFE_MARGIN_DP * 2 + HEADER_HEIGHT_DP + FOOTER_HEIGHT_DP + 40));
        int maxByH = Math.max(dp(MIN_WIDTH_DP), Math.round(availH * aspectRatio));
        return Math.min(maxByW, maxByH);
    }

    private void applyOverlayWidth(int requestedWidthPx, int requestedX, int requestedY) {
        if (wmParams == null || windowManager == null || rootView == null || videoFrame == null) return;
        int minW = dp(MIN_WIDTH_DP);
        int maxW = getMaxAllowedWidthPx();
        int clampedW = Math.max(minW, Math.min(maxW, requestedWidthPx));
        int videoH = Math.max(dp(90), Math.round(clampedW / aspectRatio));

        currentWidthPx = clampedW;
        wmParams.width = clampedW;

        ViewGroup.LayoutParams vfParams = videoFrame.getLayoutParams();
        vfParams.height = videoH;
        videoFrame.setLayoutParams(vfParams);

        clampAndUpdatePosition(requestedX, requestedY);
        updateRatioLabel();
    }

    private void clampAndUpdatePosition(int x, int y) {
        if (wmParams == null || windowManager == null || rootView == null) return;
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int margin = dp(SAFE_MARGIN_DP);
        int totalH = Math.round(currentWidthPx / aspectRatio) + dp(HEADER_HEIGHT_DP + FOOTER_HEIGHT_DP);
        int maxX = Math.max(margin, dm.widthPixels - currentWidthPx - margin);
        int maxY = Math.max(margin, dm.heightPixels - totalH - margin);

        wmParams.x = Math.max(margin, Math.min(maxX, x));
        wmParams.y = Math.max(margin, Math.min(maxY, y));
        try {
            windowManager.updateViewLayout(rootView, wmParams);
        } catch (Exception ignored) {
            // view might already be detached
        }
    }

    private void startPlaybackIfSurfaceReady() {
        if (videoSurface == null || currentUrl.isEmpty()) return;
        releaseMediaPlayer();
        isPrepared = false;
        if (loadingSpinner != null) loadingSpinner.setVisibility(View.VISIBLE);
        if (errorView != null) errorView.setVisibility(View.GONE);

        try {
            MediaPlayer mp = new MediaPlayer();
            // Intentionally NO AudioManager.requestAudioFocus() — audio stays independent of other apps!
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                mp.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
                        .build());
            }
            mp.setSurface(videoSurface);
            mp.setDataSource(this, Uri.parse(currentUrl), currentHeaders);
            mp.setOnPreparedListener(new MediaPlayer.OnPreparedListener() {
                @Override
                public void onPrepared(MediaPlayer player) {
                    isPrepared = true;
                    if (loadingSpinner != null) loadingSpinner.setVisibility(View.GONE);
                    updateAspectRatioFromPlayer(player);
                    applyVolume();
                    if (pendingSeekMs > 0) {
                        try {
                            player.seekTo(pendingSeekMs);
                        } catch (Exception ignored) {
                        }
                        pendingSeekMs = 0;
                    }
                    if (!isPausedByUser) {
                        player.start();
                    }
                    updatePlayPauseButton();
                }
            });
            mp.setOnVideoSizeChangedListener(new MediaPlayer.OnVideoSizeChangedListener() {
                @Override
                public void onVideoSizeChanged(MediaPlayer player, int width, int height) {
                    updateAspectRatioFromPlayer(player);
                }
            });
            mp.setOnErrorListener(new MediaPlayer.OnErrorListener() {
                @Override
                public boolean onError(MediaPlayer player, int what, int extra) {
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (loadingSpinner != null) loadingSpinner.setVisibility(View.GONE);
                            if (errorView != null) {
                                errorView.setText("系统内核暂无法解此加密/防盗链流\n点右上角 ↗ 回应用观看");
                                errorView.setVisibility(View.VISIBLE);
                            }
                        }
                    });
                    return true;
                }
            });
            mp.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override
                public void onCompletion(MediaPlayer player) {
                    isPausedByUser = true;
                    updatePlayPauseButton();
                }
            });
            mediaPlayer = mp;
            mp.prepareAsync();
        } catch (Exception e) {
            if (loadingSpinner != null) loadingSpinner.setVisibility(View.GONE);
            if (errorView != null) {
                errorView.setText("悬浮播放启动失败\n点右上角 ↗ 回应用观看");
                errorView.setVisibility(View.VISIBLE);
            }
        }
    }

    private void updateAspectRatioFromPlayer(MediaPlayer player) {
        if (player == null) return;
        int vw = player.getVideoWidth();
        int vh = player.getVideoHeight();
        if (vw > 0 && vh > 0) {
            float raw = (float) vw / (float) vh;
            aspectRatio = Math.max(0.45f, Math.min(2.8f, raw));
            applyOverlayWidth(currentWidthPx, wmParams.x, wmParams.y);
        }
    }

    private void applyVolume() {
        if (mediaPlayer == null || !isPrepared) return;
        try {
            float vol = isMuted ? 0f : 1f;
            mediaPlayer.setVolume(vol, vol);
        } catch (Exception ignored) {
        }
    }

    private void togglePlayPause() {
        if (mediaPlayer == null || !isPrepared) return;
        try {
            if (mediaPlayer.isPlaying()) {
                mediaPlayer.pause();
                isPausedByUser = true;
            } else {
                mediaPlayer.start();
                isPausedByUser = false;
            }
            updatePlayPauseButton();
        } catch (Exception ignored) {
        }
    }

    private void updatePlayPauseButton() {
        if (playPauseBtn == null) return;
        boolean playing = false;
        try {
            playing = mediaPlayer != null && isPrepared && mediaPlayer.isPlaying();
        } catch (Exception ignored) {
        }
        playPauseBtn.setText(playing ? "⏸" : "▶");
    }

    private void updateMuteButton() {
        if (muteBtn == null) return;
        muteBtn.setText(isMuted ? "🔇" : "🔊");
        muteBtn.setTextColor(isMuted ? Color.parseColor("#FCD34D") : Color.WHITE);
    }

    private void updateRatioLabel() {
        if (ratioLabelView == null) return;
        String ratioText;
        if (Math.abs(aspectRatio - 16f / 9f) <= 0.1f) {
            ratioText = "16:9";
        } else if (Math.abs(aspectRatio - 9f / 16f) <= 0.08f) {
            ratioText = "9:16";
        } else if (Math.abs(aspectRatio - 4f / 3f) <= 0.08f) {
            ratioText = "4:3";
        } else if (Math.abs(aspectRatio - 1f) <= 0.06f) {
            ratioText = "1:1";
        } else {
            ratioText = String.format(Locale.US, "%.1f:1", aspectRatio);
        }
        ratioLabelView.setText(ratioText + (isMuted ? " · 静音" : " · 独立音"));
    }

    private void releaseMediaPlayer() {
        if (mediaPlayer != null) {
            try {
                mediaPlayer.reset();
            } catch (Exception ignored) {
            }
            try {
                mediaPlayer.release();
            } catch (Exception ignored) {
            }
            mediaPlayer = null;
        }
        isPrepared = false;
    }

    private void removeOverlayView() {
        if (rootView != null && windowManager != null) {
            try {
                windowManager.removeView(rootView);
            } catch (Exception ignored) {
            }
        }
        rootView = null;
    }

    private void stopSelfClean() {
        sRunning = false;
        releaseMediaPlayer();
        removeOverlayView();
        if (videoSurface != null) {
            videoSurface.release();
            videoSurface = null;
        }
        try {
            stopForeground(true);
        } catch (Exception ignored) {
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        sRunning = false;
        releaseMediaPlayer();
        removeOverlayView();
        if (videoSurface != null) {
            videoSurface.release();
            videoSurface = null;
        }
        super.onDestroy();
    }
}
