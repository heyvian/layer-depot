package com.layerdepot.buddy;

import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantReadWriteLock;

public final class MiniSerial {
    private static final int PRUSA_VENDOR = 0x2c99;
    private static final int ACM_SUBCLASS = 2;
    private static final int CDC_REQUEST = 0x21;
    private static final int SET_LINE_CODING = 0x20;
    private static final int SET_CONTROL_LINE_STATE = 0x22;
    private static final int DTR_AND_RTS = 3;
    private static final int USB_TIMEOUT = 1_000;
    private static final byte[] LINE_CODING = { 0, (byte) 0xc2, 1, 0, 0, 0, 8 }; // 115200 baud, 8N1.

    private MiniSerial() {}

    public static List<UsbDevice> findPrinters(UsbManager manager) {
        List<UsbDevice> devices = new ArrayList<>();
        for (UsbDevice device : manager.getDeviceList().values()) {
            if (portOf(device) != null) devices.add(device);
        }
        devices.sort(Comparator.comparing((UsbDevice device) -> device.getVendorId() != PRUSA_VENDOR)
            .thenComparing(UsbDevice::getDeviceName));
        return devices;
    }

    public static MiniPrintProtocol.Transport open(UsbManager manager, UsbDevice device) throws IOException {
        Port port = portOf(device);
        if (port == null) throw new IOException("This USB device does not expose a CDC ACM serial port.");
        if (!manager.hasPermission(device)) throw new IOException("Allow USB access to this printer on your phone first.");

        UsbDeviceConnection connection;
        try { connection = manager.openDevice(device); }
        catch (SecurityException error) { throw new IOException("The phone no longer has permission to open the printer.", error); }
        if (connection == null) throw new IOException("Could not open the USB printer. Reconnect its data cable and try again.");

        boolean success = false;
        try {
            if (!connection.claimInterface(port.control, true) || !connection.claimInterface(port.data, true)) {
                throw new IOException("Could not claim the printer's USB serial interfaces.");
            }
            int control = port.control.getId();
            if (connection.controlTransfer(CDC_REQUEST, SET_LINE_CODING, 0, control, LINE_CODING, LINE_CODING.length, USB_TIMEOUT) != LINE_CODING.length
                || connection.controlTransfer(CDC_REQUEST, SET_CONTROL_LINE_STATE, DTR_AND_RTS, control, null, 0, USB_TIMEOUT) < 0) {
                throw new IOException("Could not configure the printer's USB serial connection.");
            }
            success = true;
            return new UsbTransport(manager, device.getDeviceName(), connection, port.in, port.out);
        } finally {
            if (!success) connection.close();
        }
    }

    private static Port portOf(UsbDevice device) {
        for (int controlIndex = 0; controlIndex < device.getInterfaceCount(); controlIndex++) {
            UsbInterface control = device.getInterface(controlIndex);
            if (control.getInterfaceClass() != UsbConstants.USB_CLASS_COMM || control.getInterfaceSubclass() != ACM_SUBCLASS) continue;
            for (int dataIndex = 0; dataIndex < device.getInterfaceCount(); dataIndex++) {
                UsbInterface data = device.getInterface(dataIndex);
                // The MINI Buddy firmware's CDC descriptor assigns ACM control
                // followed by its CDC data interface with one endpoint each way.
                if (data.getInterfaceClass() != UsbConstants.USB_CLASS_CDC_DATA || data.getId() != control.getId() + 1) continue;
                UsbEndpoint in = null;
                UsbEndpoint out = null;
                for (int i = 0; i < data.getEndpointCount(); i++) {
                    UsbEndpoint endpoint = data.getEndpoint(i);
                    if (endpoint.getType() == UsbConstants.USB_ENDPOINT_XFER_BULK) {
                        if (endpoint.getDirection() == UsbConstants.USB_DIR_IN) in = endpoint;
                        else out = endpoint;
                    }
                }
                if (in != null && out != null) return new Port(control, data, in, out);
            }
        }
        return null;
    }

    private static final class Port {
        final UsbInterface control;
        final UsbInterface data;
        final UsbEndpoint in;
        final UsbEndpoint out;

        Port(UsbInterface control, UsbInterface data, UsbEndpoint in, UsbEndpoint out) {
            this.control = control;
            this.data = data;
            this.in = in;
            this.out = out;
        }
    }

    private static final class UsbTransport implements MiniPrintProtocol.Transport {
        private final UsbManager manager;
        private final String deviceName;
        private final UsbDeviceConnection connection;
        private final UsbEndpoint in;
        private final UsbEndpoint out;
        // Bulk reads and emergency writes can run together. Closing releases
        // the native device only after both kinds of transfer have returned.
        private final ReentrantReadWriteLock deviceLock = new ReentrantReadWriteLock(true);
        private volatile boolean closed;

        UsbTransport(UsbManager manager, String deviceName, UsbDeviceConnection connection, UsbEndpoint in, UsbEndpoint out) {
            this.manager = manager;
            this.deviceName = deviceName;
            this.connection = connection;
            this.in = in;
            this.out = out;
        }

        @Override public int read(byte[] bytes, int timeoutMs) {
            int transferred;
            deviceLock.readLock().lock();
            try {
                if (closed) return -1;
                transferred = connection.bulkTransfer(in, bytes, bytes.length, timeoutMs);
            } finally {
                deviceLock.readLock().unlock();
            }
            if (transferred >= 0) return transferred;
            return closed || !manager.getDeviceList().containsKey(deviceName) ? -1 : 0;
        }

        @Override public void write(byte[] bytes) throws IOException {
            deviceLock.readLock().lock();
            try {
                long expiry = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(USB_TIMEOUT);
                int position = 0;
                while (position < bytes.length) {
                    long remaining = expiry - System.nanoTime();
                    if (closed || remaining <= 0) throw new IOException("USB stopped responding while sending G-code.");
                    int timeout = (int) Math.max(1, TimeUnit.NANOSECONDS.toMillis(remaining));
                    int transferred = connection.bulkTransfer(out, bytes, position, bytes.length - position, timeout);
                    if (transferred <= 0) throw new IOException("Could not deliver G-code over USB. Check the printer's cable.");
                    position += transferred;
                }
            } finally {
                deviceLock.readLock().unlock();
            }
        }

        @Override public void close() {
            deviceLock.writeLock().lock();
            try {
                if (!closed) {
                    closed = true;
                    connection.close();
                }
            } finally {
                deviceLock.writeLock().unlock();
            }
        }
    }
}
