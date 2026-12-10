# Android Buddy setup

Layer Depot Buddy lets an Android phone run a Prusa MINI+ print over USB. Layer Depot on Windows slices and sends the complete G-code job over your local Wi-Fi. The phone receives the job and controls the printer.

## What you need

- An Android 8.0 or later phone with USB host support. Use a USB-OTG adapter and a micro-USB data cable, or a USB-C to micro-USB cable that lets the phone act as USB host. The MINI+ uses its usual power supply. [Android USB host documentation](https://developer.android.com/develop/connectivity/usb/host)
- A Windows PC running Layer Depot and access to the same private Wi-Fi network as the phone. Use a network that lets devices reach one another. [Layer Depot Windows releases](https://github.com/heyvian/layer-depot/releases)
- The **Layer Depot Buddy** APK from the `v0.2.0` release. Open the downloaded APK on the phone and follow Android’s installation prompts. [Download the Android APK](https://github.com/heyvian/layer-depot/releases/download/v0.2.0/Layer-Depot-Buddy-Android.apk)

## Connect and pair

1. With the printer idle, connect the phone to the MINI+’s micro-USB port. Open **Layer Depot Buddy**, tap **Connect printer**, and grant USB access. If Android asks about notifications, allow them to see print progress while the app is in the background.
2. In **Windows pairing** on the phone, tap **Start receiving**. Use **Copy code** or **Share code** to transfer the complete `LDB1.` pairing code to your PC. The code contains the phone’s address and temporary credentials. Treat it like a password and share it only with the computer you are pairing.
3. In native Layer Depot, select a MINI-family printer preset, slice one plate, and review it in **Preview**. Choose **Print → Stream to Printer → Android Buddy…**. Paste the code and choose **Pair phone**. [Native streaming instructions](https://github.com/heyvian/layer-depot/blob/main/native/README.md#stream-a-plate)
4. Choose **Send job** and wait until the job is queued on the phone. Check the job name, confirm that the printer is idle and the plate is clear, then tap **Start print** on the phone. Use **Clear job** to remove a queued job before it starts.

To start from your PC, turn on **Allow start from Windows** on the phone during the receiving session. Once a job is queued and USB is connected, select **Start print** in the Windows Buddy dialog. The phone is the default place to confirm the start.

In the archived Windows 0.2.x app, pair from **USB Print → Connect printer → Android phone**. Use **Send to phone** to queue the job. Its optional remote start button is **Start from Windows**. [Archived Buddy instructions](https://github.com/heyvian/layer-depot/blob/v0.2.1/README.md#android-usb-companion)

## Keep the print running

Once the phone has started printing, its Android foreground service streams the job. The print can continue if Wi-Fi drops or Layer Depot closes on the PC. Keep the phone powered, keep USB attached, and avoid force-stopping Buddy. The Windows stop button needs a live pairing connection. Use **Emergency stop** on the phone if needed. If the phone or USB connection is unavailable, use the printer’s physical controls. Check the printer and reconnect after an emergency stop or disconnect.

The downloadable Buddy APK checks the printer’s identity. For Input Shaper jobs, confirm compatible official firmware on the printer and use the preset that matches its firmware and nozzle. Start with a small job and check progress and stopping while you are at the printer. [MINI+ firmware and USB guide](USB-Printing.md#firmware-and-input-shaper)

## Troubleshooting

| What you see | What to try |
| --- | --- |
| Buddy cannot find a compatible printer | Check that the MINI+ is powered, try a known micro-USB data cable and USB-OTG adapter, and grant USB permission again after reconnecting. |
| Buddy shows no pairing code | Put the phone on Wi-Fi with a private IPv4 address, then choose **Start receiving**. |
| Windows cannot pair or stops showing progress | Check that the devices are on the same private network. A guest network can block connections between devices. If the phone changed networks or receiving was restarted, reopen the Buddy dialog and paste the new code. |
| **Send job** is unavailable | Check for a job already on the phone. If it has not started, tap **Clear job** before sending a replacement. |
| **Start print** is unavailable on Windows | Check that Buddy shows the printer as connected and a job as queued. Enable **Allow start from Windows** on the phone, or start the job there. |
