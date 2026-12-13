# USB printing on a Prusa MINI+

Layer Depot can send a sliced plate from Windows straight to the printer’s micro-USB port. Use a powered-on Original Prusa MINI or MINI+ and a micro-USB cable that carries data. If your phone will run the print, use the Android Buddy setup instead. [Android Buddy](Android-Buddy.md)

## Get the Windows app

These steps use the native Layer Depot preview on Windows 10 or 11 x64. Look for a published `native-v…` release, extract its full Windows ZIP, and open **Layer Depot.exe**. Keep the adjacent `versions` folder. If a native ZIP is still pending, check the build status or build from source. [Native Windows releases](https://github.com/heyvian/layer-depot/releases?q=native-v&expanded=true) · [Native build instructions](https://github.com/heyvian/layer-depot/blob/main/native/README.md#build-and-verify)

## Slice and stream in native Layer Depot

1. Open your model and select a **Prusa MINI** preset that matches the installed nozzle. Use the **Prusa MINIIS** variant only with compatible Input Shaper firmware.
2. Select one plate, choose **Slice plate**, and check the result in **Preview**. If you change the plate or its settings, slice again.
3. Connect the printer’s micro-USB port to the PC. In the **Print** dropdown, choose **Stream to Printer**.
4. Select the printer’s **USB port**, then choose **Connect**. Layer Depot checks the printer’s firmware identity before **Start print** becomes available.
5. Make sure the printer is idle and the plate is clear. Choose **Start print**. Keep the PC awake and the cable connected until Layer Depot reports that the printer finished the job.

**G-code streamed** shows the share of commands the printer has acknowledged. **Estimated time progress** compares active print time with the current estimate of the total duration. The printer can still be executing queued moves at 100% streamed. The time meter reaches 100% when the printer finishes.

The dialog also shows current and total layers, elapsed minutes against the slicer's estimate, and commands acknowledged. **Time remaining** counts down during active printing, and **Estimated finish** uses the computer's local clock. The countdown holds when the printer is paused. Layer counts and the time estimate depend on metadata in the sliced file.

After the first layer, adjust **Print speed** and **Part cooling fan** below the COM selector. **Quiet (75%)** and **Careful (50%)** slow the print. Select **Auto (G-code)** to let the sliced job control the part cooling fan.

You can work on another plate or project while the print runs. Click **Hide** to get the print window out of the way. Open **View → USB Print Status** to check progress or stop the print. Layer Depot waits for the print to finish or stop before it quits or restarts for an update.

**Stop print** immediately stops sending the file and asks the MINI+ to abort the print. If the firmware cannot abort, queued moves may finish. Layer Depot checks that motion has finished and the nozzle and bed heater targets are off. Reconnect to start another USB print.

**Emergency stop** is available for a full shutdown and requires a printer reset. If USB drops or the app cannot confirm the stop, check motion and heater status on the printer itself. [Native USB streaming guide](https://github.com/heyvian/layer-depot/blob/main/native/README.md#stream-a-plate)

## Find the COM port

Open **Device Manager → Ports (COM & LPT)**. The printer normally appears with a COM number such as `COM5`. Windows 10 and 11 provide the **USB Serial Device** driver (`usbser.sys`) for the MINI+’s USB serial interface. [Microsoft USB serial driver](https://learn.microsoft.com/en-us/windows-hardware/drivers/usbcon/usb-driver-installation-based-on-compatible-ids)

| What you see | What to try |
| --- | --- |
| No device appears when you connect the printer | Check that the printer is powered on and you are using its micro-USB port. Try a known data cable and another USB port on the PC. Then choose **Refresh** in Layer Depot. |
| Windows detects the MINI+ without a COM port | Check for a device warning in Device Manager and run Windows Update. Unplug and reconnect the cable, then choose **Refresh**. |
| Several COM ports are listed | Note which port disappears and reappears when you reconnect the idle printer. Choose that port in Layer Depot. |
| A COM port is listed but connection fails | Close any other program using it, such as Pronterface or another Layer Depot instance. Check that the printer is idle and that you chose the correct COM port. |
| **Stream to Printer** is unavailable | Choose a MINI-family printer preset, select one model plate, and wait for slicing to finish. |

## Firmware and Input Shaper

Prusa introduced stable Input Shaper and Pressure Advance support for the MINI and MINI+ in firmware 5.1.0. Native Layer Depot checks for Input Shaper support before streaming a job that calls for it. If that check fails, slice again with the matching **Prusa MINI** Standard preset or install compatible official firmware before trying the Input Shaper preset again. Open **Help → Prusa MINI+ setup** in Layer Depot for the firmware guide. [Prusa firmware 5.1.0](https://github.com/prusa3d/Prusa-Firmware-Buddy/releases/tag/v5.1.0)

Micro-USB is the connection for G-code streaming. For a firmware update, place Prusa’s official MINI `.bbf` file on a USB flash drive and follow Prusa’s instructions using the printer’s USB-A port. Prusa lists an additional bootloader step for firmware older than 4.4.0. [Prusa MINI and MINI+ firmware update guide](https://help.prusa3d.com/article/firmware-updating-mini-mini_124784)
