package com.layerdepot.buddy;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbManager;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class BuddyService extends Service implements BuddyServer.Handler {
    static final String CONNECT = "com.layerdepot.buddy.CONNECT";
    private static final String CHANNEL = "mini-connection";
    private static final int NOTIFICATION_ID = 26;
    private static final long MAX_JOB_BYTES = 20L * 1024 * 1024;

    interface Listener {
        void update(Snapshot snapshot);
    }

    static final class Snapshot {
        final boolean usbConnected, connecting, receiving, remoteStartAllowed, hasJob, busy;
        final String printer, phase, jobName, message, address, pairingCode, lanMessage;
        final int sent, total;

        private Snapshot(BuddyService service) {
            usbConnected = service.usbConnected;
            connecting = service.connecting;
            receiving = service.receiving;
            remoteStartAllowed = service.remoteStartAllowed;
            hasJob = service.job != null;
            busy = service.printing || service.stopping;
            printer = service.printer;
            phase = service.phase;
            jobName = service.jobName;
            message = service.message;
            sent = service.sent;
            total = service.total;
            BuddyServer.Pairing pairing = service.pairing;
            address = pairing == null ? null : pairing.address + ":" + pairing.port;
            pairingCode = pairing == null ? null : pairing.code;
            lanMessage = service.lanMessage;
        }
    }

    final class LocalBinder extends Binder {
        BuddyService service() { return BuddyService.this; }
    }

    private final Object lock = new Object();
    private final LocalBinder binder = new LocalBinder();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final CopyOnWriteArrayList<Listener> listeners = new CopyOnWriteArrayList<>();
    private final ExecutorService serialWorker = Executors.newSingleThreadExecutor();
    private final ExecutorService lanWorker = Executors.newSingleThreadExecutor();
    private final ExecutorService stopWorker = Executors.newSingleThreadExecutor();

    private UsbManager usb;
    private ConnectivityManager connectivity;
    private PowerManager.WakeLock printWakeLock;
    private MiniPrintProtocol session;
    private int usbId = -1;
    private long sessionId;
    private boolean usbConnected, connecting, printing, stopping, uploading, destroyed;
    private boolean foreground, receiving, remoteStartAllowed, notificationScheduled;
    private long lastNotification;
    private String printer;
    private String phase = "disconnected";
    private String message = "Connect the printer to begin.";
    private String lanMessage = "Ready to listen on your local Wi-Fi.";
    private File job;
    private String jobName;
    private int sent, total;
    private BuddyServer server;
    private BuddyServer.Pairing pairing;
    private Inet4Address listenAddress;

    private final BroadcastReceiver usbReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            UsbDevice device = usbDevice(intent);
            if (device == null) return;
            synchronized (lock) {
                if (device.getDeviceId() != usbId) return;
            }
            disconnectInternal(true);
        }
    };

    private final ConnectivityManager.NetworkCallback wifiCallback = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(Network network) { refreshLan(); }
        @Override public void onLost(Network network) { refreshLan(); }
        @Override public void onLinkPropertiesChanged(Network network, LinkProperties properties) { refreshLan(); }
    };

    @Override public void onCreate() {
        super.onCreate();
        usb = getSystemService(UsbManager.class);
        connectivity = getSystemService(ConnectivityManager.class);
        PowerManager power = getSystemService(PowerManager.class);
        printWakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "layerdepot:usb-print");
        printWakeLock.setReferenceCounted(false);
        createNotificationChannel();
        IntentFilter detach = new IntentFilter(UsbManager.ACTION_USB_DEVICE_DETACHED);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(usbReceiver, detach, Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(usbReceiver, detach);
        try {
            NetworkRequest request = new NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build();
            connectivity.registerNetworkCallback(request, wifiCallback);
        } catch (RuntimeException failure) {
            Log.w("LayerDepotBuddy", "Could not watch Wi-Fi changes.", failure);
        }
    }

    @Override public IBinder onBind(Intent intent) { return binder; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || !CONNECT.equals(intent.getAction())) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        UsbDevice device = usbDevice(intent);
        if (device == null || !usb.hasPermission(device)) {
            report("failed", "USB access was lost. Unplug and reconnect the data cable.");
            if (!foreground) stopSelf(startId);
            return START_NOT_STICKY;
        }
        synchronized (lock) {
            if (connecting || usbConnected || printing || stopping) return START_NOT_STICKY;
            connecting = true;
            usbId = device.getDeviceId();
            printer = deviceName(device);
            phase = "connecting";
            message = "Checking the printer firmware over USB.";
            final long id = ++sessionId;
            try {
                Notification notification = notification(new Snapshot(this));
                if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
                } else {
                    startForeground(NOTIFICATION_ID, notification);
                }
                foreground = true;
                serialWorker.execute(() -> identify(device, id));
            } catch (RuntimeException failure) {
                connecting = false;
                usbId = -1;
                printer = null;
                phase = "failed";
                message = "Android could not start the USB connection. Open Buddy and try again.";
                stopSelf(startId);
            }
        }
        changed();
        return START_NOT_STICKY;
    }

    static UsbDevice usbDevice(Intent intent) {
        if (Build.VERSION.SDK_INT >= 33) return intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice.class);
        return intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
    }

    static String deviceName(UsbDevice device) {
        String product = device.getProductName();
        return product == null || product.trim().isEmpty() ? device.getDeviceName() : product;
    }

    private void identify(UsbDevice device, long id) {
        MiniPrintProtocol opened = null;
        try {
            MiniPrintProtocol.Transport transport = MiniSerial.open(usb, device);
            opened = new MiniPrintProtocol(transport, new MiniPrintProtocol.Listener() {
                @Override public void onProgress(int acknowledged, int commands) {
                    synchronized (lock) {
                        if (id != sessionId || !printing) return;
                        sent = acknowledged;
                        total = commands;
                    }
                    changed();
                }

                @Override public void onPaused(boolean paused) {
                    synchronized (lock) {
                        if (id != sessionId || !printing) return;
                        phase = paused ? "paused" : "printing";
                        message = paused ? "The printer is waiting for attention." : "Printing over USB.";
                    }
                    changed();
                }
            });
            synchronized (lock) {
                if (id != sessionId || destroyed) {
                    opened.close();
                    return;
                }
                session = opened;
            }
            String identity = opened.identify();
            synchronized (lock) {
                if (id != sessionId || destroyed) return;
                if (identity != null && !identity.trim().isEmpty()) printer = identity;
                usbConnected = true;
                connecting = false;
                phase = job == null ? "idle" : "queued";
                message = job == null ? "Printer connected. Send a G-code job from Windows." : "Job ready to start.";
            }
        } catch (IOException | RuntimeException failure) {
            if (opened != null) opened.close();
            synchronized (lock) {
                if (id != sessionId || destroyed) return;
                session = null;
                usbConnected = false;
                connecting = false;
                usbId = -1;
                printer = null;
                phase = "failed";
                message = "Could not connect over USB. " + detail(failure);
            }
            stopForegroundWhenDisconnected();
        }
        changed();
    }

    Snapshot snapshot() {
        synchronized (lock) { return new Snapshot(this); }
    }

    void listen(Listener listener) {
        listeners.addIfAbsent(listener);
        listener.update(snapshot());
    }

    void unlisten(Listener listener) { listeners.remove(listener); }

    private void changed() {
        synchronized (lock) {
            if (destroyed || notificationScheduled) return;
            notificationScheduled = true;
        }
        main.postDelayed(() -> {
            synchronized (lock) {
                notificationScheduled = false;
                if (destroyed) return;
            }
            Snapshot state = snapshot();
            for (Listener listener : listeners) listener.update(state);
            long now = SystemClock.elapsedRealtime();
            if (foreground && (now - lastNotification >= 900 || !state.busy)) {
                getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification(state));
                lastNotification = now;
            }
        }, 80);
    }

    void setReceiving(boolean enabled) {
        synchronized (lock) {
            receiving = enabled;
            if (!enabled) {
                remoteStartAllowed = false;
                if (server != null) server.setRemoteStartAllowed(false);
                pairing = null;
                lanMessage = "Receiving is off.";
            } else {
                lanMessage = "Looking for your Wi-Fi address.";
            }
        }
        changed();
        refreshLan();
    }

    void setRemoteStartAllowed(boolean enabled) {
        synchronized (lock) {
            remoteStartAllowed = enabled && receiving && pairing != null;
            if (server != null) server.setRemoteStartAllowed(remoteStartAllowed);
        }
        changed();
    }

    private void refreshLan() {
        synchronized (lock) {
            if (destroyed) return;
            lanWorker.execute(this::reconcileLan);
        }
    }

    private Inet4Address wifiAddress() {
        for (Network network : connectivity.getAllNetworks()) {
            NetworkCapabilities capabilities = connectivity.getNetworkCapabilities(network);
            if (capabilities == null || !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) continue;
            LinkProperties properties = connectivity.getLinkProperties(network);
            if (properties == null) continue;
            for (LinkAddress link : properties.getLinkAddresses()) {
                InetAddress address = link.getAddress();
                if (address instanceof Inet4Address && address.isSiteLocalAddress()) return (Inet4Address) address;
            }
        }
        return null;
    }

    private void reconcileLan() {
        Inet4Address address = wifiAddress();
        BuddyServer previous;
        synchronized (lock) {
            if (destroyed) return;
            if (receiving && pairing != null && address != null && address.equals(listenAddress)) return;
            previous = server;
            server = null;
            pairing = null;
            listenAddress = null;
            remoteStartAllowed = false;
            lanMessage = !receiving ? "Receiving is off." : address == null
                ? "Connect the phone to Wi-Fi with a private IPv4 address." : "Starting local receiving.";
        }
        if (previous != null) previous.close();
        synchronized (lock) {
            if (destroyed || !receiving || address == null) {
                changed();
                return;
            }
        }
        BuddyServer fresh = new BuddyServer(this, this);
        try {
            BuddyServer.Pairing newPairing = fresh.start(address);
            boolean keep;
            synchronized (lock) {
                keep = receiving && !destroyed;
                if (keep) {
                    server = fresh;
                    pairing = newPairing;
                    listenAddress = address;
                    lanMessage = "Paste this pairing code into Layer Depot on Windows.";
                }
            }
            if (!keep) fresh.close();
        } catch (Exception failure) {
            fresh.close();
            synchronized (lock) { lanMessage = "Could not start receiving. " + detail(failure); }
        }
        changed();
    }

    @Override public JSONObject status() throws Exception {
        Snapshot state = snapshot();
        JSONObject result = new JSONObject();
        result.put("usbConnected", state.usbConnected);
        result.put("phase", state.phase);
        result.put("jobName", state.jobName == null ? JSONObject.NULL : state.jobName);
        result.put("sent", state.sent);
        result.put("total", state.total);
        result.put("message", state.message == null ? JSONObject.NULL : state.message);
        return result;
    }

    @Override public void stage(String filename, File stagedFile) throws Exception {
        BuddyServer.Pairing uploadPairing;
        synchronized (lock) {
            if (!receiving || destroyed || pairing == null) throw new BuddyServer.HttpError(409, "Receiving is off on the phone.");
            if (job != null || uploading || printing || stopping) {
                throw new BuddyServer.HttpError(409, "The phone already has a job. Clear it or wait for the print to finish.");
            }
            uploading = true;
            uploadPairing = pairing;
        }
        File owned = null;
        try {
            int commands;
            try { commands = MiniPrintProtocol.validate(readGcode(stagedFile)); }
            catch (IOException invalid) { throw new BuddyServer.HttpError(422, "G-code validation failed. " + detail(invalid)); }
            owned = File.createTempFile("mini-print-", ".gcode", getCacheDir());
            Files.move(stagedFile.toPath(), owned.toPath(), StandardCopyOption.REPLACE_EXISTING);
            synchronized (lock) {
                if (!receiving || destroyed || pairing != uploadPairing) {
                    throw new BuddyServer.HttpError(409, "The phone's receiving session changed. Pair and send the job again.");
                }
                job = owned;
                owned = null;
                jobName = filename;
                sent = 0;
                total = commands;
                phase = connecting ? "connecting" : "queued";
                message = usbConnected ? "Job ready to start." : "Job received. Connect the MINI+ before starting.";
            }
        } finally {
            if (owned != null) owned.delete();
            synchronized (lock) { uploading = false; }
            changed();
        }
    }

    private static String readGcode(File source) throws IOException {
        long bytes = source.length();
        if (bytes < 1 || bytes > MAX_JOB_BYTES) throw new IOException("Choose a plain G-code file up to 20 MiB.");
        return new String(Files.readAllBytes(source.toPath()), StandardCharsets.UTF_8);
    }

    void clearJob() throws IOException {
        synchronized (lock) {
            if (printing || stopping) throw new IOException("Stop the current print before clearing the job.");
            deleteJob();
            jobName = null;
            sent = total = 0;
            phase = connecting ? "connecting" : usbConnected ? "idle" : "disconnected";
            message = usbConnected ? "Printer connected. Send a G-code job from Windows." : "Connect the printer to begin.";
        }
        changed();
    }

    void startPrint() throws IOException {
        beginPrint(false);
    }

    @Override public void remoteStart() throws Exception {
        try { beginPrint(true); }
        catch (IOException failure) { throw new BuddyServer.HttpError(409, detail(failure)); }
    }

    private void beginPrint(boolean remote) throws IOException {
        synchronized (lock) {
            if (remote && (!receiving || !remoteStartAllowed || pairing == null)) {
                throw new IOException("Start the print on the phone or enable remote start there.");
            }
            if (destroyed || !usbConnected || session == null) throw new IOException("Connect the MINI+ to the phone first.");
            if (printing || stopping) throw new IOException("The printer already has an active job.");
            if (job == null) throw new IOException("Send a job to the phone first.");
            File printFile = job;
            MiniPrintProtocol printerSession = session;
            long id = sessionId;
            printWakeLock.acquire();
            printing = true;
            phase = "printing";
            sent = 0;
            message = "Printing over USB.";
            serialWorker.execute(() -> print(printerSession, printFile, id));
        }
        changed();
    }

    private void print(MiniPrintProtocol printerSession, File printFile, long id) {
        boolean represented = false;
        try {
            synchronized (lock) {
                if (id != sessionId || destroyed || !printing) return;
                represented = true;
            }
            printerSession.print(readGcode(printFile));
            synchronized (lock) {
                if (id != sessionId || destroyed) return;
                printing = false;
                phase = "completed";
                sent = total;
                message = "Print finished.";
                deleteJob();
            }
        } catch (IOException | RuntimeException failure) {
            synchronized (lock) {
                if (id != sessionId || destroyed) return;
                usbConnected = false;
                printing = false;
                session = null;
                usbId = -1;
                printer = null;
                phase = "failed";
                message = "Printing stopped over USB. Check the printer. " + detail(failure);
                deleteJob();
            }
            printerSession.close();
            stopForegroundWhenDisconnected();
        } finally {
            synchronized (lock) {
                if ((represented || id != sessionId) && !printing && printWakeLock.isHeld()) printWakeLock.release();
            }
            changed();
        }
    }

    void stopPrint() throws IOException {
        stopPrint(false);
    }

    private void stopPrint(boolean remote) throws IOException {
        final MiniPrintProtocol printerSession;
        final long stoppedId;
        synchronized (lock) {
            if (remote && (!receiving || pairing == null)) throw new IOException("Receiving is off on the phone.");
            if (!printing || stopping || session == null) throw new IOException("There is no active print to stop.");
            printerSession = session;
            stoppedId = ++sessionId;
            session = null;
            usbConnected = false;
            printer = null;
            printing = false;
            stopping = true;
            phase = "stopping";
            message = "Sending emergency stop over USB.";
            deleteJob();
        }
        changed();
        stopWorker.execute(() -> {
            String state = "Emergency stop was sent. Check the printer, then reset it and reconnect.";
            try { printerSession.emergencyStop(); }
            catch (IOException | RuntimeException failure) { state = "Could not send emergency stop. Stop the job at the printer."; }
            finally { printerSession.close(); }
            synchronized (lock) {
                if (stoppedId != sessionId || destroyed) return;
                stopping = false;
                usbId = -1;
                phase = "failed";
                message = state;
                if (printWakeLock.isHeld()) printWakeLock.release();
            }
            stopForegroundWhenDisconnected();
            changed();
        });
    }

    @Override public void remoteStop() throws Exception {
        try { stopPrint(true); }
        catch (IOException failure) { throw new BuddyServer.HttpError(409, detail(failure)); }
    }

    void disconnectPrinter() throws IOException {
        if (!disconnectInternal(false)) throw new IOException("Stop the current print before disconnecting.");
    }

    private boolean disconnectInternal(boolean detached) {
        MiniPrintProtocol old;
        boolean interrupted;
        synchronized (lock) {
            interrupted = printing || stopping;
            if (interrupted && !detached) return false;
            old = session;
            sessionId++;
            session = null;
            usbId = -1;
            usbConnected = false;
            connecting = false;
            printing = false;
            stopping = false;
            printer = null;
            if (interrupted) deleteJob();
            phase = interrupted ? "failed" : job == null ? "disconnected" : "queued";
            message = interrupted ? "USB came unplugged during printing. Stop the job at the printer."
                : detached ? "The printer USB connection was removed." : "Printer disconnected.";
            if (printWakeLock.isHeld()) printWakeLock.release();
        }
        if (old != null) old.close();
        stopForegroundWhenDisconnected();
        changed();
        return true;
    }

    private void report(String newPhase, String newMessage) {
        synchronized (lock) { phase = newPhase; message = newMessage; }
        changed();
    }

    private void stopForegroundWhenDisconnected() {
        main.post(() -> {
            synchronized (lock) {
                if (usbConnected || connecting || stopping || printing || !foreground) return;
                stopForeground(STOP_FOREGROUND_REMOVE);
                foreground = false;
                stopSelf();
            }
        });
    }

    private void deleteJob() {
        if (job != null) {
            job.delete();
            job = null;
        }
    }

    private void createNotificationChannel() {
        NotificationChannel channel = new NotificationChannel(CHANNEL, "MINI+ USB connection", NotificationManager.IMPORTANCE_LOW);
        getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }

    private Notification notification(Snapshot state) {
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pending = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder notification = new Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle(state.busy && state.jobName != null ? state.jobName : "Layer Depot Buddy")
            .setContentText(state.message)
            .setContentIntent(pending)
            .setOnlyAlertOnce(true)
            .setOngoing(true);
        if (state.busy && state.total > 0) notification.setProgress(state.total, state.sent, false);
        return notification.build();
    }

    private static String detail(Throwable error) {
        String message = error.getMessage();
        return message == null || message.trim().isEmpty() ? error.getClass().getSimpleName() : message;
    }

    @Override public void onDestroy() {
        BuddyServer oldServer;
        MiniPrintProtocol oldSession;
        synchronized (lock) {
            destroyed = true;
            sessionId++;
            oldServer = server;
            server = null;
            oldSession = session;
            session = null;
            deleteJob();
            if (printWakeLock.isHeld()) printWakeLock.release();
        }
        try { connectivity.unregisterNetworkCallback(wifiCallback); } catch (RuntimeException ignored) { }
        unregisterReceiver(usbReceiver);
        if (oldServer != null) oldServer.close();
        if (oldSession != null) oldSession.close();
        serialWorker.shutdownNow();
        stopWorker.shutdownNow();
        lanWorker.shutdownNow();
        main.removeCallbacksAndMessages(null);
        listeners.clear();
        super.onDestroy();
    }
}
