package com.layerdepot.buddy;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.graphics.drawable.StateListDrawable;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.PersistableBundle;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.IOException;
import java.util.List;

public final class MainActivity extends Activity implements BuddyService.Listener {
    private static final String USB_PERMISSION = "com.layerdepot.buddy.USB_PERMISSION";
    private static final int ASK_NOTIFICATIONS = 13;
    private static final int BACKGROUND = 0xfff7f6f2;
    private static final int CARD = 0xfffffefa;
    private static final int INK = 0xff272822;
    private static final int MUTED = 0xff606359;
    private static final int BORDER = 0xffe6e1d6;
    private static final int ACCENT = 0xffa74422;
    private static final int RED = 0xffa03229;

    private BuddyService buddy;
    private UsbManager usbManager;
    private UsbDevice pendingNotificationDevice;
    private boolean bound, updating, notificationPrompted, waitingForUsb;
    private BuddyService.Snapshot state;
    private TextView printerStatus, printerDetail, lanStatus, address, code, jobName, jobStatus, jobProgress;
    private Button usbButton, receiveButton, copyButton, shareButton, startButton, stopButton, clearButton;
    private CheckBox remoteStart;
    private ScrollView scroll;
    private LinearLayout body, pairingInfo, pairingCard, printCard;
    private boolean printBeforePairing;
    private ProgressBar progress;

    private final ServiceConnection connection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder service) {
            buddy = ((BuddyService.LocalBinder) service).service();
            buddy.listen(MainActivity.this);
        }

        @Override public void onServiceDisconnected(ComponentName name) {
            buddy = null;
            state = null;
            setControlsEnabled(false);
        }
    };

    private final BroadcastReceiver permissionReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (!USB_PERMISSION.equals(intent.getAction())) return;
            waitingForUsb = false;
            UsbDevice device = BuddyService.usbDevice(intent);
            if (device != null && intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
                    && usbManager.hasPermission(device)) {
                openPrinter(device);
            } else {
                info("USB permission was declined or the printer was unplugged.");
                if (state != null) update(state);
            }
        }
    };

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().setStatusBarColor(BACKGROUND);
        getWindow().setNavigationBarColor(BACKGROUND);
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        usbManager = getSystemService(UsbManager.class);
        if (saved != null) {
            notificationPrompted = saved.getBoolean("notificationPrompted");
            waitingForUsb = saved.getBoolean("waitingForUsb");
            if (Build.VERSION.SDK_INT >= 33) {
                pendingNotificationDevice = saved.getParcelable("pendingDevice", UsbDevice.class);
            } else {
                pendingNotificationDevice = saved.getParcelable("pendingDevice");
            }
        }
        IntentFilter filter = new IntentFilter(USB_PERMISSION);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(permissionReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(permissionReceiver, filter);
        createContent();
        setControlsEnabled(false);
    }

    @Override protected void onStart() {
        super.onStart();
        bound = bindService(new Intent(this, BuddyService.class), connection, Context.BIND_AUTO_CREATE);
        if (!bound) info("Buddy could not open its USB service.");
    }

    @Override protected void onStop() {
        if (buddy != null) buddy.unlisten(this);
        if (bound) unbindService(connection);
        bound = false;
        buddy = null;
        super.onStop();
    }

    @Override protected void onDestroy() {
        unregisterReceiver(permissionReceiver);
        super.onDestroy();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        out.putBoolean("notificationPrompted", notificationPrompted);
        out.putBoolean("waitingForUsb", waitingForUsb);
        out.putParcelable("pendingDevice", pendingNotificationDevice);
        super.onSaveInstanceState(out);
    }

    private void createContent() {
        scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(BACKGROUND);
        body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(18), dp(22), dp(18), dp(28));
        scroll.addView(body);

        TextView title = text("Layer Depot Buddy", 30, INK, true);
        body.addView(title);
        addText(body, "Connect your Prusa MINI+ over USB and receive jobs from Layer Depot on Windows.", 14, MUTED, 5);

        LinearLayout printer = card(body, "USB printer");
        printerStatus = addText(printer, "Disconnected", 16, INK, 11);
        printerStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        printerDetail = addText(printer, "Use a data cable and a USB-OTG adapter.", 14, MUTED, 5);
        usbButton = button("Connect printer", false, ACCENT);
        addButton(printer, usbButton, 10);
        usbButton.setOnClickListener(view -> togglePrinter());

        LinearLayout pairing = card(body, "Windows pairing");
        pairingCard = pairing;
        addText(pairing, "Connect the phone and Windows computer to the same Wi-Fi.", 14, MUTED, 9);
        lanStatus = addText(pairing, "Receiving is off.", 14, INK, 7);
        lanStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        pairingInfo = new LinearLayout(this);
        pairingInfo.setOrientation(LinearLayout.VERTICAL);
        pairing.addView(pairingInfo);
        addText(pairingInfo, "Address", 13, MUTED, 11);
        address = addText(pairingInfo, "", 15, INK, 3);
        address.setTextIsSelectable(true);
        addText(pairingInfo, "Pairing code", 13, MUTED, 10);
        code = addText(pairingInfo, "", 17, INK, 3);
        code.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        code.setTextIsSelectable(true);
        LinearLayout codeActions = new LinearLayout(this);
        LinearLayout.LayoutParams codeActionsLayout = new LinearLayout.LayoutParams(-1, -2);
        codeActionsLayout.topMargin = dp(7);
        pairingInfo.addView(codeActions, codeActionsLayout);
        copyButton = button("Copy code", false, ACCENT);
        codeActions.addView(copyButton, new LinearLayout.LayoutParams(0, dp(48), 1));
        copyButton.setOnClickListener(view -> {
            BuddyService.Snapshot snapshot = state;
            if (snapshot == null || snapshot.pairingCode == null) return;
            ClipData clip = ClipData.newPlainText("Layer Depot pairing code", snapshot.pairingCode);
            if (Build.VERSION.SDK_INT >= 33) {
                PersistableBundle extras = new PersistableBundle();
                extras.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true);
                clip.getDescription().setExtras(extras);
            }
            getSystemService(ClipboardManager.class).setPrimaryClip(clip);
            if (Build.VERSION.SDK_INT < 33) info("Pairing code copied.");
        });
        shareButton = button("Share code", false, ACCENT);
        LinearLayout.LayoutParams shareLayout = new LinearLayout.LayoutParams(0, dp(48), 1);
        shareLayout.leftMargin = dp(8);
        codeActions.addView(shareButton, shareLayout);
        shareButton.setOnClickListener(view -> {
            BuddyService.Snapshot snapshot = state;
            if (snapshot == null || snapshot.pairingCode == null) return;
            Intent share = new Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, snapshot.pairingCode);
            startActivity(Intent.createChooser(share, "Share pairing code"));
        });
        pairingInfo.setVisibility(View.GONE);
        receiveButton = button("Start receiving", true, ACCENT);
        addButton(pairing, receiveButton, 12);
        receiveButton.setOnClickListener(view -> {
            if (buddy != null && state != null) buddy.setReceiving(!state.receiving);
        });
        remoteStart = new CheckBox(this);
        remoteStart.setText("Allow start from Windows");
        remoteStart.setTextColor(INK);
        remoteStart.setTextSize(14);
        remoteStart.setButtonTintList(ColorStateList.valueOf(ACCENT));
        LinearLayout.LayoutParams checkLayout = new LinearLayout.LayoutParams(-1, -2);
        checkLayout.topMargin = dp(8);
        pairing.addView(remoteStart, checkLayout);
        remoteStart.setOnCheckedChangeListener((view, checked) -> {
            if (!updating && buddy != null) buddy.setRemoteStartAllowed(checked);
        });
        addText(pairing, "With remote start off, start each job on this phone. A paired computer can request an emergency stop during a print.", 13, MUTED, 3);

        LinearLayout print = card(body, "Print job");
        printCard = print;
        jobName = addText(print, "No job received", 16, INK, 10);
        jobName.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        jobStatus = addText(print, "Connect the printer to begin.", 14, MUTED, 4);
        jobStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(1000);
        progress.setMinHeight(dp(7));
        progress.setProgressTintList(ColorStateList.valueOf(ACCENT));
        LinearLayout.LayoutParams progressLayout = new LinearLayout.LayoutParams(-1, dp(10));
        progressLayout.topMargin = dp(9);
        print.addView(progress, progressLayout);
        progress.setVisibility(View.GONE);
        jobProgress = addText(print, "", 13, MUTED, 4);
        jobProgress.setVisibility(View.GONE);
        LinearLayout printActions = new LinearLayout(this);
        printActions.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams printActionsLayout = new LinearLayout.LayoutParams(-1, -2);
        printActionsLayout.topMargin = dp(11);
        print.addView(printActions, printActionsLayout);
        startButton = button("Start print", true, ACCENT);
        printActions.addView(startButton, new LinearLayout.LayoutParams(0, dp(48), 1));
        clearButton = button("Clear job", false, ACCENT);
        LinearLayout.LayoutParams clearLayout = new LinearLayout.LayoutParams(0, dp(48), 1);
        clearLayout.leftMargin = dp(8);
        printActions.addView(clearButton, clearLayout);
        startButton.setOnClickListener(view -> apply(() -> buddy.startPrint()));
        clearButton.setOnClickListener(view -> apply(() -> buddy.clearJob()));
        stopButton = button("Emergency stop", true, RED);
        addButton(print, stopButton, 9);
        stopButton.setVisibility(View.GONE);
        stopButton.setOnClickListener(view -> apply(() -> buddy.stopPrint()));

        setContentView(scroll);
    }

    private interface Action { void run() throws IOException; }

    private void apply(Action action) {
        if (buddy == null) return;
        try { action.run(); }
        catch (IOException failure) { info(failure.getMessage()); }
    }

    private void togglePrinter() {
        if (buddy == null || state == null) return;
        if (state.usbConnected) {
            apply(() -> buddy.disconnectPrinter());
            return;
        }
        List<UsbDevice> printers = MiniSerial.findPrinters(usbManager);
        if (printers.isEmpty()) {
            info("No compatible printer was found. Check the micro-USB data cable and USB-OTG adapter.");
        } else if (printers.size() == 1) {
            preparePermission(printers.get(0));
        } else {
            String[] names = new String[printers.size()];
            for (int index = 0; index < printers.size(); index++) names[index] = BuddyService.deviceName(printers.get(index));
            new AlertDialog.Builder(this).setTitle("Choose the MINI+ USB device")
                .setItems(names, (dialog, index) -> preparePermission(printers.get(index)))
                .setNegativeButton("Cancel", null).show();
        }
    }

    private void preparePermission(UsbDevice device) {
        if (Build.VERSION.SDK_INT >= 33 && !notificationPrompted
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            notificationPrompted = true;
            pendingNotificationDevice = device;
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, ASK_NOTIFICATIONS);
        } else {
            requestUsbPermission(device);
        }
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == ASK_NOTIFICATIONS && pendingNotificationDevice != null) {
            UsbDevice device = pendingNotificationDevice;
            pendingNotificationDevice = null;
            requestUsbPermission(device);
        }
    }

    private void requestUsbPermission(UsbDevice device) {
        if (usbManager.hasPermission(device)) {
            openPrinter(device);
            return;
        }
        Intent grant = new Intent(USB_PERMISSION).setPackage(getPackageName());
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;
        PendingIntent reply = PendingIntent.getBroadcast(this, device.getDeviceId(), grant, flags);
        waitingForUsb = true;
        if (state != null) update(state);
        try { usbManager.requestPermission(device, reply); }
        catch (RuntimeException failure) {
            waitingForUsb = false;
            if (state != null) update(state);
            info("Android could not request USB access. Reconnect the cable and try again.");
        }
    }

    private void openPrinter(UsbDevice device) {
        Intent connect = new Intent(this, BuddyService.class)
            .setAction(BuddyService.CONNECT).putExtra(UsbManager.EXTRA_DEVICE, device);
        try { startForegroundService(connect); }
        catch (RuntimeException failure) {
            if (state != null) update(state);
            info("Open Buddy and try connecting the printer again.");
        }
    }

    private void setControlsEnabled(boolean enabled) {
        usbButton.setEnabled(enabled);
        receiveButton.setEnabled(enabled);
        copyButton.setEnabled(enabled);
        shareButton.setEnabled(enabled);
        remoteStart.setEnabled(enabled);
        startButton.setEnabled(enabled);
        clearButton.setEnabled(enabled);
        stopButton.setEnabled(enabled);
    }

    @Override public void update(BuddyService.Snapshot snapshot) {
        state = snapshot;
        boolean activeJob = snapshot.hasJob || snapshot.busy || snapshot.jobName != null;
        if (activeJob != printBeforePairing) {
            printBeforePairing = activeJob;
            body.removeView(printCard);
            if (activeJob) {
                body.addView(printCard, body.indexOfChild(pairingCard));
                scroll.post(() -> scroll.smoothScrollTo(0, 0));
            } else {
                body.addView(printCard);
            }
        }
        printerStatus.setText(snapshot.usbConnected ? "Connected"
            : snapshot.connecting ? "Connecting"
            : waitingForUsb ? "Waiting for USB access" : "Disconnected");
        printerDetail.setText(snapshot.printer == null
            ? "Use the MINI+ micro-USB data port, a data cable, and a USB-OTG adapter."
            : snapshot.printer);
        usbButton.setText(snapshot.usbConnected ? "Disconnect printer" : "Connect printer");
        usbButton.setEnabled(!snapshot.busy && !snapshot.connecting && !waitingForUsb);

        lanStatus.setText(snapshot.lanMessage);
        receiveButton.setText(snapshot.receiving ? "Stop receiving" : "Start receiving");
        receiveButton.setEnabled(true);
        boolean paired = snapshot.pairingCode != null;
        pairingInfo.setVisibility(paired ? View.VISIBLE : View.GONE);
        address.setText(snapshot.address);
        code.setText(snapshot.pairingCode);
        copyButton.setEnabled(paired);
        shareButton.setEnabled(paired);
        updating = true;
        remoteStart.setChecked(snapshot.remoteStartAllowed);
        remoteStart.setEnabled(paired);
        updating = false;

        jobName.setText(snapshot.jobName == null ? "No job received" : snapshot.jobName);
        jobStatus.setText(snapshot.message);
        boolean hasProgress = snapshot.total > 0 && (snapshot.hasJob || snapshot.sent > 0);
        progress.setVisibility(hasProgress ? View.VISIBLE : View.GONE);
        jobProgress.setVisibility(hasProgress ? View.VISIBLE : View.GONE);
        if (hasProgress) {
            progress.setProgress((int) Math.min(1000L, 1000L * snapshot.sent / snapshot.total));
            jobProgress.setText(getStringForCount(snapshot.sent, snapshot.total));
        }
        startButton.setEnabled(snapshot.hasJob && snapshot.usbConnected && !snapshot.busy);
        clearButton.setEnabled((snapshot.hasJob || snapshot.jobName != null) && !snapshot.busy);
        stopButton.setVisibility(snapshot.busy ? View.VISIBLE : View.GONE);
        stopButton.setEnabled(snapshot.busy && !"stopping".equals(snapshot.phase));
    }

    private static String getStringForCount(int sent, int total) {
        return java.text.NumberFormat.getIntegerInstance().format(sent)
            + " of " + java.text.NumberFormat.getIntegerInstance().format(total) + " commands acknowledged";
    }

    private LinearLayout card(LinearLayout body, String heading) {
        LinearLayout section = new LinearLayout(this);
        section.setOrientation(LinearLayout.VERTICAL);
        section.setPadding(dp(14), dp(13), dp(14), dp(14));
        section.setBackground(shape(CARD, BORDER, 14));
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.topMargin = dp(14);
        body.addView(section, layout);
        TextView title = text(heading, 19, INK, true);
        if (Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        section.addView(title);
        return section;
    }

    private Button button(String label, boolean filled, int color) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextSize(14);
        button.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        button.setTextColor(new ColorStateList(
            new int[][]{new int[]{-android.R.attr.state_enabled}, new int[]{}},
            new int[]{MUTED, filled ? Color.WHITE : color}));
        button.setPadding(dp(7), 0, dp(7), 0);
        RippleDrawable enabled = new RippleDrawable(
            ColorStateList.valueOf(filled ? 0x35ffffff : 0x22000000),
            shape(filled ? color : CARD, filled ? color : BORDER, 9),
            shape(Color.WHITE, Color.WHITE, 9));
        StateListDrawable background = new StateListDrawable();
        background.addState(new int[]{-android.R.attr.state_enabled}, shape(0xffefede5, BORDER, 9));
        background.addState(new int[]{}, enabled);
        button.setBackground(background);
        return button;
    }

    private void addButton(LinearLayout section, Button button, int top) {
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, dp(48));
        layout.topMargin = dp(top);
        section.addView(button, layout);
    }

    private TextView text(String value, int size, int color, boolean bold) {
        TextView text = new TextView(this);
        text.setText(value);
        text.setTextSize(size);
        text.setTextColor(color);
        if (bold) text.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return text;
    }

    private TextView addText(LinearLayout section, String value, int size, int color, int top) {
        TextView text = text(value, size, color, false);
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.topMargin = dp(top);
        section.addView(text, layout);
        return text;
    }

    private GradientDrawable shape(int fill, int line, int radius) {
        GradientDrawable result = new GradientDrawable();
        result.setColor(fill);
        result.setStroke(dp(1), line);
        result.setCornerRadius(dp(radius));
        return result;
    }

    private void info(String message) {
        if (message != null && !message.trim().isEmpty()) Toast.makeText(this, message, Toast.LENGTH_LONG).show();
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
