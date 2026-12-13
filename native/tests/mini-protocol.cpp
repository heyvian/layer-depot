#include "LayerDepotMiniSerial.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cassert>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <iostream>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

using namespace Slic3r::GUI::LayerDepotMini;
using namespace std::chrono_literals;

static std::filesystem::path fixtures;

static const std::string mini = "FIRMWARE_NAME:Prusa-Firmware-Buddy 6.1.3 MACHINE_TYPE:Prusa-MINI";

struct Fake : Transport {
    std::vector<std::string> sent;
    std::deque<std::string> incoming;
    std::mutex lock;
    std::condition_variable wake;
    std::function<void(Fake &, const std::string &)> answer;
    std::atomic<bool> dead = false;

    void reply(std::string text)
    {
        {
            std::lock_guard access(lock);
            incoming.push_back(std::move(text));
        }
        wake.notify_all();
    }

    void ack(const std::string &line)
    {
        if (line == "M115") reply(mini + "\r\nCap:EMERGENCY_PARSER:0\r\nok\n");
        else if (line == "M114") reply("X:90.00 Y:90.00 Z:0.20 E:0.00 Count X:900 Y:900 Z:80\r\nok\n");
        else if (line.find(" M420 S0*") != std::string::npos) reply("echo:Bed Leveling OFF\r\nok\n");
        else if (line.find(" M420 S1*") != std::string::npos || line.find(" M420*") != std::string::npos)
            reply("echo: Bed Leveling ON\r\necho:Fade Height OFF\r\nok\n");
        else reply("ok\n");
    }

    std::size_t read(char *buffer, std::size_t capacity, std::chrono::milliseconds timeout) override
    {
        std::unique_lock access(lock);
        wake.wait_for(access, timeout, [&] { return dead || !incoming.empty(); });
        if (dead) throw std::runtime_error("closed fake");
        if (incoming.empty()) return 0;
        auto part = std::move(incoming.front());
        incoming.pop_front();
        assert(part.size() <= capacity);
        part.copy(buffer, part.size());
        return part.size();
    }

    void write(std::string_view data) override
    {
        assert(!dead);
        while (!data.empty() && data.front() == '\n') data.remove_prefix(1);
        while (!data.empty() && data.back() == '\n') data.remove_suffix(1);
        std::string command(data);
        {
            std::lock_guard access(lock);
            sent.push_back(command);
        }
        wake.notify_all();
        answer(*this, command);
    }

    bool wait_for_wire(std::size_t count)
    {
        std::unique_lock access(lock);
        return wake.wait_for(access, 2s, [&] { return sent.size() >= count; });
    }

    void close() noexcept override { dead = true; wake.notify_all(); }
};

template<typename Callback>
std::string failure(Callback callback)
{
    try { callback(); }
    catch (const std::runtime_error &error) { return error.what(); }
    assert(false);
    return {};
}

std::filesystem::path file(const char *filename, const std::string &data)
{
    const std::filesystem::path path = fixtures / filename;
    std::ofstream(path, std::ios::binary) << data;
    return path;
}

int main(int argc, char **argv)
{
    if (argc != 2) return 2;
    fixtures = argv[1];
    std::filesystem::create_directories(fixtures);
    std::cerr << "preflight\n";
    const auto job = file("valid.gcode", "\xef\xbb\xbf; comment\r\nG28\rG1 X2 Y5 ; test\n");
    assert(Session::validate(job) == 2);
    const auto malformed = file("malformed.gcode", std::string("G28\n\0G1", 7));
    assert(failure([&] { Session::validate(malformed); }).find("plain-text") != std::string::npos);
    const auto oversized = file("oversized.gcode", "G28\nM117 " + std::string(87, 'x'));
    assert(failure([&] { Session::validate(oversized); }).find("95-byte") != std::string::npos);

    std::cerr << "sliced layer markers, footer time estimates, and acknowledged progress\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &line) { self.ack(line); };
        std::vector<PrintProgress> updates;
        Callbacks callbacks;
        callbacks.progress = [&](const PrintProgress &progress) { updates.push_back(progress); };
        Session printer(std::move(port), std::move(callbacks));
        printer.identify();
        const auto sliced = file("layer-progress.gcode", "G28\r\n; CHANGE_LAYER\r\n; Z_HEIGHT: 0.2\nG1 X2\n"
            ";LAYER_CHANGE\r;Z:0.4\rG1 X3\r\nG1 X4 ;LAYER_CHANGE\n;LAYER_CHANGE\n"
            "; estimated printing time (silent mode) = 1h 2m 3s\n"
            "; estimated printing time (normal mode) = 1d 2h 3m 4s\n");
        assert(printer.print(sliced) == PrintResult::completed);
        const std::array<std::size_t, 5> layers{0, 0, 1, 2, 2};
        assert(updates.size() == layers.size());
        for (std::size_t index = 0; index < updates.size(); ++index) {
            assert(updates[index].acknowledged == index && updates[index].commands == 4);
            assert(updates[index].layer == layers[index] && updates[index].layers == 2);
            assert(updates[index].estimated_time == 24h + 2h + 3min + 4s);
        }
        assert(fake->sent.size() == 7);
        for (const auto &line : fake->sent) assert(line.find(';') == std::string::npos);

        updates.clear();
        const auto custom = file("no-progress-metadata.gcode", "G28\nG1 X2\n"
            "; estimated printing time (normal mode) = 99999999999999999999d\n");
        assert(printer.print(custom) == PrintResult::completed);
        assert(updates.back().acknowledged == 2 && updates.back().layers == 0);
        assert(!updates.back().estimated_time);
    }

    std::cerr << "printer ETA follows an LCD speed change without sending a speed command\n";
    const auto eta_job = file("printer-eta.gcode", "M73 P10 R31\n; CHANGE_LAYER\nG1 X2\nG1 X3\nG1 X4\nG1 X5\n"
        "; estimated printing time (normal mode) = 35m 0s\n");
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        int queries = 0;
        fake->answer = [&](Fake &self, const auto &line) {
            if (line == "M73") {
                const auto remaining = ++queries == 1 ? "31" : "25";
                self.reply(std::string("echo: M73 Progress: 10%;\r\n Time left: ") + remaining + "m;\r\n"
                           " Change: 0m;\r\nok P12 B15\n");
            } else {
                if (line.rfind("N3 ", 0) == 0) std::this_thread::sleep_for(5100ms);
                self.ack(line);
            }
        };
        std::vector<PrintProgress> updates;
        Callbacks callbacks;
        callbacks.progress = [&](const PrintProgress &progress) { updates.push_back(progress); };
        Session printer(std::move(port), std::move(callbacks));
        printer.identify();
        assert(printer.print(eta_job) == PrintResult::completed);
        assert(queries == 2 && updates.size() == 6);
        assert(updates[2].printer_time && updates[2].printer_time->remaining == 31min);
        assert(updates[3].printer_time && updates[3].printer_time->remaining == 25min);
        assert(updates[3].printer_time->standard_remaining == 31min);
        assert(updates.back().acknowledged == 5 && updates.back().commands == 5);
        assert(std::none_of(fake->sent.begin(), fake->sent.end(), [](const auto &line) {
            return line.find("M220") != std::string::npos;
        }));
    }
    for (const auto *report : {"ok\n", "echo: M73 Progress: 10%;\nok\n", "echo:Unknown command: \"M73\"\nok\n"}) {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [&](Fake &self, const auto &line) {
            if (line == "M73") self.reply(report);
            else self.ack(line);
        };
        Callbacks callbacks;
        callbacks.progress = [](const PrintProgress &progress) {
            assert(!progress.printer_time && progress.estimated_time == 35min);
        };
        Session printer(std::move(port), std::move(callbacks));
        printer.identify();
        assert(printer.print(eta_job) == PrintResult::completed);
        assert(std::count(fake->sent.begin(), fake->sent.end(), "M73") == 1);
    }

    std::cerr << "print speed overrides preserve first-layer speed and numbered job progress\n";
    const auto speed_job = file("print-speed.gcode",
        "G28\n; CHANGE_LAYER\nG1 X2\nG1 X3\n; CHANGE_LAYER\nG1 X4\nG1 X5\nG1 X6\nG1 X7\nG1 X8\nG1 X9\nG1 X10\n");
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &line) { self.ack(line); };
        std::atomic<PrintSpeed> requested{PrintSpeed::sport};
        std::vector<PrintProgress> updates;
        Callbacks callbacks;
        callbacks.progress = [&](const PrintProgress &progress) {
            updates.push_back(progress);
            if (progress.acknowledged == 5 && progress.speed == PrintSpeed::sport)
                requested = PrintSpeed::turbo;
            if (progress.acknowledged == 6 && progress.speed == PrintSpeed::turbo)
                requested = PrintSpeed::quiet;
            if (progress.acknowledged == 7 && progress.speed == PrintSpeed::quiet)
                requested = PrintSpeed::careful;
            if (progress.acknowledged == 8 && progress.speed == PrintSpeed::careful)
                requested = PrintSpeed::standard;
            if (progress.acknowledged == 9 && progress.speed == PrintSpeed::standard)
                requested = PrintSpeed::sport;
        };
        Session printer(std::move(port), std::move(callbacks));
        printer.identify();
        assert(printer.print(speed_job, nullptr, &requested) == PrintResult::completed);
        std::vector<std::string> commands;
        for (const auto &line : fake->sent)
            commands.push_back(line.substr(0, line.find('*')));
        assert((commands == std::vector<std::string>{
            "M115", "N0 M110 N0", "M220 S100", "N1 G28", "N2 G1 X2", "N3 G1 X3", "N4 G1 X4", "M220 S115",
            "N5 G1 X5", "M220 S130", "N6 G1 X6", "M220 S75", "N7 G1 X7", "M220 S50", "N8 G1 X8", "M220 S100",
            "N9 G1 X9", "M220 S115", "N10 G1 X10", "N11 M400", "M220 S100"}));
        assert(updates.size() == 17 && updates.back().acknowledged == 10 && updates.back().commands == 10);
        assert(updates[4].speed == PrintSpeed::standard && updates[5].speed == PrintSpeed::sport);
    }
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        std::atomic<bool> stop{false};
        std::atomic<PrintSpeed> requested{PrintSpeed::sport};
        fake->answer = [&](Fake &self, const auto &line) {
            if (line == "M220 S115") stop = true;
            else if (line == "M604") self.reply("ok\n// action:cancel\n");
            else if (line.rfind("M118 ", 0) == 0) self.reply(line.substr(5) + "\nok\n");
            else if (line == "M105") self.reply("ok T:210.0 /0.0 B:58.0 /0.0\n");
            else self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        assert(printer.print(speed_job, &stop, &requested) == PrintResult::stopped);
        assert(fake->dead && std::count(fake->sent.begin(), fake->sent.end(), "M220 S100") == 2);
        assert(std::none_of(fake->sent.begin(), fake->sent.end(), [](const std::string &line) {
            return line.rfind("N5 ", 0) == 0;
        }));
    }

    std::cerr << "part cooling control preserves file numbering, other fans, and the latest slicer PWM\n";
    const auto fan_job = file("part-fan.gcode", "G28\n; CHANGE_LAYER\nM107\nG1 X2\n; CHANGE_LAYER\nG1 X3\n"
        "M106 S51\nM106 P1 S77\nM106 S64 P0\nM107 P1\nM107 P0\nM106P0S102.5\n"
        "G1 X4\nM106 S153\nG1 X5\nM107\nM106 P0 S200\n");
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &line) { self.ack(line); };
        std::atomic<int> requested{50};
        std::vector<PrintProgress> updates;
        Callbacks callbacks;
        callbacks.progress = [&](const PrintProgress &progress) {
            assert(progress.commands == 15 && progress.speed == PrintSpeed::standard);
            updates.push_back(progress);
            if (progress.acknowledged == 10 && progress.fan_percent == 50) requested = -1;
            if (progress.acknowledged == 12 && progress.fan_percent == -1) requested = 0;
        };
        Session printer(std::move(port), std::move(callbacks));
        printer.identify();
        assert(printer.print(fan_job, nullptr, nullptr, &requested) == PrintResult::completed);
        std::vector<std::string> commands;
        std::size_t number = 0;
        for (const auto &line : fake->sent) {
            const auto star = line.find('*');
            const auto command = line.substr(0, star);
            commands.push_back(command);
            if (star == std::string::npos) continue;
            assert(command.rfind("N" + std::to_string(number++) + " ", 0) == 0);
            unsigned crc = 0;
            for (const unsigned char byte : command) crc ^= byte;
            assert(line.substr(star + 1) == std::to_string(crc));
        }
        assert(number == 17);
        assert((commands == std::vector<std::string>{
            "M115", "N0 M110 N0", "N1 G28", "N2 M107", "N3 G1 X2", "N4 G1 X3", "M106 P0 S128", "N5 M106 P0 S128",
            "N6 M106 P1 S77", "N7 M106 P0 S128", "N8 M107 P1", "N9 M106 P0 S128", "N10 M106 P0 S128", "M106 P0 S102.5",
            "N11 G1 X4", "N12 M106 S153", "M106 P0 S0", "N13 G1 X5", "N14 M106 P0 S0", "N15 M106 P0 S0", "N16 M400", "M106 P0 S200"}));
        assert(updates.size() == 20 && updates.back().acknowledged == 15);
        assert(updates[4].fan_percent == -1 && updates[5].fan_percent == 50);
        assert(updates[updates.size() - 2].fan_percent == 0 && updates.back().fan_percent == -1);
    }

    std::cerr << "paused fan changes use the latest value and stopping turns the fan off\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        std::atomic<int> requested{50};
        std::atomic<bool> stop{false};
        std::promise<void> paused;
        auto waiting = paused.get_future();
        fake->answer = [&](Fake &self, const auto &line) {
            if (line.rfind("N4 ", 0) == 0) self.reply("ok N4\n// action:pause\n");
            else if (line == "M106 P0 S191") stop = true;
            else if (line == "M604") self.reply("ok\n// action:cancel\n");
            else if (line.rfind("M118 ", 0) == 0) self.reply(line.substr(5) + "\nok\n");
            else if (line == "M105") self.reply("ok T:210.0 /0.0 B:58.0 /0.0\n");
            else self.ack(line);
        };
        Callbacks callbacks;
        callbacks.paused = [&](bool value) { if (value) paused.set_value(); };
        callbacks.progress = [](const PrintProgress &progress) { assert(progress.fan_percent == -1); };
        Session printer(std::move(port), std::move(callbacks));
        printer.identify();
        auto printing = std::async(std::launch::async, [&] { return printer.print(fan_job, &stop, nullptr, &requested); });
        assert(waiting.wait_for(2s) == std::future_status::ready);
        requested = 75;
        assert(printing.wait_for(20ms) == std::future_status::timeout);
        {
            std::lock_guard access(fake->lock);
            assert(fake->sent.back().rfind("N4 ", 0) == 0);
        }
        fake->reply("// action:resume\n");
        assert(printing.wait_for(2s) == std::future_status::ready);
        assert(printing.get() == PrintResult::stopped && fake->dead);
        assert(std::count(fake->sent.begin(), fake->sent.end(), "M107") == 1);
        assert(std::count(fake->sent.begin(), fake->sent.end(), "M106 P0 S191") == 1);
        assert(std::none_of(fake->sent.begin(), fake->sent.end(), [](const std::string &line) {
            return line == "M106 P0 S128" || line.rfind("N5 ", 0) == 0;
        }));
    }

    std::cerr << "firmware gating\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &) { self.reply("ok\nFIRMWARE_NAME:Marlin MACHINE_TYPE:MK4\nok\n"); };
        Session printer(std::move(port));
        assert(failure([&] { printer.print(job); }).find("Identify") != std::string::npos);
        assert(fake->sent.empty());
        assert(failure([&] { printer.identify(); }).find("did not identify") != std::string::npos);
        assert(fake->dead);
    }

    std::cerr << "Input Shaper capability and acknowledgment before motion\n";
    const auto feature_job = file("input-shaper.gcode", "G28\nM862.6 P\"Input shaper\" ; resolved profile requirement\nG1 X10\n");
    const std::string numbered_feature = "N32 m862.6 p\"INPUT SHAPER\"";
    unsigned feature_checksum = 0;
    for (const unsigned char value : numbered_feature) feature_checksum ^= value;
    const auto numbered_job = file("numbered-input-shaper.gcode", numbered_feature + "*" + std::to_string(feature_checksum) + "\nG28\n");
    for (const auto &input : {feature_job, numbered_job}) {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &line) {
            if (line != "M862.6 Q") self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        auto active = std::async(std::launch::async, [&] { printer.print(input); });
        assert(fake->wait_for_wire(2));
        assert(fake->sent[1] == "M862.6 Q");
        fake->reply(input == feature_job ? "echo:  M862.6 P\"Input shaper\"\r\n" : "echo:  M862.6 P\"Input Shaper\"\n");
        assert(active.wait_for(20ms) == std::future_status::timeout);
        {
            std::lock_guard access(fake->lock);
            assert(fake->sent.size() == 2);
        }
        fake->reply("ok\n");
        assert(active.wait_for(2s) == std::future_status::ready);
        active.get();
        assert(fake->sent[2].find("N0 M110 N0*") == 0);
        if (input == numbered_job) assert(fake->sent[3].find("N1 M862.6 P\"INPUT SHAPER\"*") == 0);
    }

    std::cerr << "older firmware and unrelated capabilities never start an Input Shaper job\n";
    for (const std::string reply : {"echo:Unknown command: \"M862.6 Q\"\nok\n", "echo:  M862.6 P\"MMU\"\nok\n", "ok\n"}) {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [&](Fake &self, const auto &line) {
            if (line == "M862.6 Q") self.reply(reply);
            else self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        const auto error = failure([&] { printer.print(feature_job); });
        assert(error.find("Standard MINI profile") != std::string::npos);
        assert(error.find("official MINI+ firmware") != std::string::npos);
        assert(fake->sent.size() == 2);
        assert(fake->sent[1] == "M862.6 Q");

        // Firmware upgrade hints and comments alone do not trigger the probe.
        const auto standard = file("standard-mini.gcode", "; M862.6 P\"Input Shaper\"\nM115 U6.4.0+11974\nG28\n");
        printer.print(standard);
        assert(fake->sent[2].find("N0 M110 N0*") == 0);
        assert(fake->sent[3].find("N1 M115 U6.4.0+11974*") == 0);
    }

    std::cerr << "explicit resend, acknowledgement, drain\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        int first_frame = 0;
        int reports = 0;
        fake->answer = [&](Fake &self, const auto &line) {
            if (line.find("M400") != std::string::npos) return;
            if (line.find("N1 ") == 0 && ++first_frame == 1) {
                self.reply("Error:checksum mismatch, Last Line: 0\nResend: 1\n");
            } else if (line == "M115" && ++reports == 2) {
                self.reply("ok\n");
                self.ack(line);
            } else if (line.find("N2 ") == 0) {
                self.reply("echo:busy: processing\nok N42\no");
                self.reply("k N2\n");
            } else self.ack(line);
        };
        Session printer(std::move(port));
        assert(printer.identify() == mini);
        assert(failure([&] { printer.print(malformed); }).find("plain-text") != std::string::npos);
        assert(fake->sent.size() == 1);
        auto active = std::async(std::launch::async, [&] { printer.print(job); });
        assert(fake->wait_for_wire(7));
        {
            std::lock_guard access(fake->lock);
            assert(fake->sent[2] == fake->sent[4]);
            assert(fake->sent.back().find("N3 M400*") == 0);
        }
        assert(active.wait_for(20ms) == std::future_status::timeout);
        fake->reply("ok N3\n");
        assert(active.wait_for(2s) == std::future_status::ready);
        active.get();
        assert(!fake->dead);
    }

    std::cerr << "native abort, fallback, and unconfirmed stop all cut off the job before its current ack\n";
    for (const auto &scenario : {std::pair{true, true}, std::pair{false, true}, std::pair{true, false}}) {
        const auto [native_abort, confirmed] = scenario;
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [native_abort = native_abort](Fake &self, const std::string &line) {
            if (line.find("N1 M109 S215*") == 0 || line.find("M118 ") == 0 || line == "M105") return;
            if (line == "M108") self.reply("ok N1\nok T:25.0 /0.0 B:25.0 /0.0\n");
            else if (line == "M604") self.reply(native_abort ? "ok\n// action:cancel\n" : "echo:Unknown command: \"M604\"\nok\n");
            else self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        const auto hot_job = file("stop-hot.gcode", "M109 S215\nG28\nG1 X2 Y5\n");
        std::atomic<bool> request_stop = true;
        assert(printer.print(hot_job, &request_stop) == PrintResult::stopped_before_start);
        assert(fake->sent.size() == 1);

        request_stop = false;
        auto printing = std::async(std::launch::async, [&] { return printer.print(hot_job, &request_stop); });
        assert(fake->wait_for_wire(3));
        request_stop = true;
        assert(fake->wait_for_wire(10));
        assert(printing.wait_for(20ms) == std::future_status::timeout);
        std::string marker;
        {
            std::lock_guard access(fake->lock);
            assert(fake->sent.size() == 10);
            assert(fake->sent[2].find("N1 M109 S215*") == 0);
            assert(std::vector<std::string>(fake->sent.begin() + 3, fake->sent.begin() + 9)
                   == (std::vector<std::string>{"M108", "M604", "M104 S0", "M140 S0", "M107", "M400"}));
            assert(fake->sent[9].find("M118 LAYER_DEPOT_STOP_") == 0);
            marker = fake->sent[9].substr(5);
        }
        fake->reply(marker + "\nok\n");
        assert(fake->wait_for_wire(11));
        assert(printing.wait_for(20ms) == std::future_status::timeout);
        fake->reply(confirmed ? "ok T:210.0 /0.0 B:58.0 /0.0\n" : "ok T:210.0 /215.0 B:58.0 /0.0\n");
        assert(printing.wait_for(2s) == std::future_status::ready);
        assert(fake->sent.size() == 11 && fake->sent.back() == "M105");
        if (confirmed) {
            assert(printing.get() == PrintResult::stopped);
            assert(fake->dead);
        } else {
            assert(failure([&] { printing.get(); }).find("both heater targets off") != std::string::npos);
            assert(!fake->dead);
            printer.emergency_stop();
            assert(fake->sent.back() == "M112" && fake->dead);
        }
    }

    std::cerr << "display pause and cancellation\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        std::promise<void> paused;
        auto saw_pause = paused.get_future();
        fake->answer = [](Fake &self, const auto &line) {
            if (line.find("N1 ") == 0) self.reply("ok\n// action:pause\n");
            else if (line.find("N2 ") != 0) self.ack(line);
        };
        Callbacks callbacks;
        callbacks.paused = [&](bool active) { if (active) paused.set_value(); };
        Session printer(std::move(port), std::move(callbacks));
        printer.identify();
        auto active = std::async(std::launch::async, [&] { return failure([&] { printer.print(job); }); });
        assert(saw_pause.wait_for(2s) == std::future_status::ready);
        {
            std::lock_guard access(fake->lock);
            assert(fake->sent.size() == 3);
        }
        fake->reply("// action:resume\n");
        assert(fake->wait_for_wire(4));
        fake->reply("// action:cancel\n");
        assert(active.wait_for(2s) == std::future_status::ready);
        assert(active.get().find("printer canceled") != std::string::npos);
    }

    std::cerr << "emergency stop interrupts read\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &line) {
            if (line.find("N1 ") != 0 && line != "M112") self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        auto active = std::async(std::launch::async, [&] { return failure([&] { printer.print(job); }); });
        assert(fake->wait_for_wire(3));
        printer.emergency_stop();
        assert(active.wait_for(2s) == std::future_status::ready);
        assert(active.get().find("Emergency stop requested") != std::string::npos);
        assert(fake->dead);
        assert(fake->sent.size() == 4 && fake->sent.back() == "M112");
    }

    std::cerr << "live drawing arming, motion pacing, retraction and cleanup\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        std::atomic<bool> wait_for_live_drain{false};
        fake->answer = [&](Fake &self, const auto &line) {
            if (line.find(" M400*") == std::string::npos || !wait_for_live_drain.exchange(false)) self.ack(line);
        };
        Session printer(std::move(port));
        assert(failure([&] { printer.begin_live(); }).find("Identify") != std::string::npos);
        assert(fake->sent.empty());
        printer.identify();
        assert(fake->sent == std::vector<std::string>{"M115"});
        const auto start = printer.begin_live();
        assert(start.x == 90 && start.y == 90 && start.z == 0.2);
        assert(fake->sent.back() == "M114");
        assert(fake->sent[fake->sent.size() - 2].find(" M400*") != std::string::npos);
        assert(std::none_of(fake->sent.cbegin(), fake->sent.cend(), [](const auto &line) { return line.find(" G29*") != std::string::npos; }));
        assert(std::any_of(fake->sent.cbegin(), fake->sent.cend(), [](const auto &line) { return line.find(" M420 S0*") != std::string::npos; }));
        assert(failure([&] { printer.print(job); }).find("Finish the current Live Draw") != std::string::npos);
        const auto before_move = fake->sent.size();
        assert(failure([&] { printer.live_move({92, 90, .2}, 600, 0.0); }).find("too long") != std::string::npos);
        assert(failure([&] { printer.live_move(start, 600, .02); }).find("in place") != std::string::npos);
        assert(failure([&] { printer.live_move({90.6, 90, .2}, 600, .3); }).find("extrusion does not fit") != std::string::npos);
        assert(fake->sent.size() == before_move);

        wait_for_live_drain = true;
        auto moving = std::async(std::launch::async, [&] { printer.live_move({90.6, 90, .2}, 600, .02); });
        assert(fake->wait_for_wire(before_move + 2));
        assert(moving.wait_for(20ms) == std::future_status::timeout);
        {
            std::lock_guard access(fake->lock);
            assert(fake->sent[before_move].find(" G1 X90.600 Y90.000 Z0.200 E0.020000 F480*") != std::string::npos);
            assert(fake->sent[before_move + 1].find(" M400*") != std::string::npos);
        }
        fake->reply("ok\n");
        assert(moving.wait_for(2s) == std::future_status::ready);
        moving.get();

        printer.live_pen_up();
        const auto released = fake->sent.size();
        assert(fake->sent[released - 2].find(" G1 E-0.800 F1200*") != std::string::npos);
        printer.live_pen_up();
        assert(fake->sent.size() == released);
        printer.live_move({91.2, 90, .2}, 720, 0.0);
        assert(fake->sent[released].find(" G1 X91.200 Y90.000 Z0.200 F720*") != std::string::npos);
        printer.live_move({91.8, 90, .2}, 600, .02);
        assert(fake->sent[released + 2].find(" G1 E0.800 F1200*") != std::string::npos);
        printer.finish_live();
        assert(fake->sent[fake->sent.size() - 5].find(" M400*") != std::string::npos);
        assert(fake->sent[fake->sent.size() - 4].find(" M104 S0*") != std::string::npos);
        assert(fake->sent[fake->sent.size() - 3].find(" M140 S0*") != std::string::npos);
        assert(fake->sent.back().find(" M84*") != std::string::npos);
        assert(!fake->dead);
        printer.print(job);
    }

    std::cerr << "live temperature polling is read-only and leaves missing readings unavailable\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        unsigned polls = 0;
        fake->answer = [&](Fake &self, const auto &line) {
            if (line != "M105") {
                self.ack(line);
            } else if (++polls == 1) {
                self.reply("ok\nok T:21.7/0.0 B:23.4 /0.0 @:0\r\n");
            } else if (polls == 2) {
                self.reply("ok T:193.8 /215.0\n");
            } else {
                self.reply("T:50.0/60.0junk B:500/0\nok T:0\n");
            }
        };
        Session printer(std::move(port));
        assert(!printer.live_temperatures());
        assert(failure([&] { printer.poll_live_temperatures(); }).find("Connect") != std::string::npos);
        assert(fake->sent.empty());
        printer.identify();
        const auto before = std::chrono::steady_clock::now();
        printer.poll_live_temperatures();
        const auto room = printer.live_temperatures();
        assert(room && room->nozzle_actual == 21.7 && room->nozzle_target == 0.0);
        assert(room->bed_actual == 23.4 && room->bed_target == 0.0 && room->updated_at >= before);
        printer.poll_live_temperatures();
        const auto partial = printer.live_temperatures();
        assert(partial && partial->nozzle_actual == 193.8 && partial->nozzle_target == 215.0);
        assert(!partial->bed_actual && !partial->bed_target && partial->updated_at >= room->updated_at);
        printer.poll_live_temperatures();
        assert(printer.live_temperatures()->updated_at == partial->updated_at);
        assert((fake->sent == std::vector<std::string>{"M115", "M105", "M105", "M105"}));
    }

    std::cerr << "latest live moves submit one command each and share a bounded firmware fence\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        std::atomic<bool> hold_move{false};
        std::atomic<bool> hold_fence{false};
        fake->answer = [&](Fake &self, const auto &line) {
            if (line.find(" G1 X90.500 ") != std::string::npos && hold_move.exchange(false)) return;
            if (line.find(" M400*") == std::string::npos || !hold_fence.exchange(false)) self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        const auto start = printer.begin_live();
        const auto armed = fake->sent.size();
        assert(printer.submit_live_move({start, 600, 0.0}) == LiveMoveResult::no_motion);
        hold_move = true;
        auto submitting = std::async(std::launch::async, [&] { return printer.submit_live_move({{90.5, 90, .2}, 720, 0.0}); });
        assert(fake->wait_for_wire(armed + 1));
        fake->reply("ok T:209.1/215 B:59.9/60\n");
        assert(submitting.wait_for(20ms) == std::future_status::timeout);
        assert(failure([&] { printer.submit_live_move({{91, 90, .2}, 720, 0.0}); }).find("busy") != std::string::npos);
        fake->reply("ok\n");
        assert(submitting.get() == LiveMoveResult::accepted);
        assert(fake->sent.size() == armed + 1 && fake->sent.back().find(" G1 X90.500 ") != std::string::npos);
        assert(failure([&] { printer.submit_live_move({{90.9, 181, .2}, 720, 0.0}); }).find("outside") != std::string::npos);
        assert(fake->sent.size() == armed + 1);
        assert(printer.submit_live_move({{90.9, 90, .2}, 720, .002}) == LiveMoveResult::settle_required);
        assert(fake->sent.size() == armed + 1);
        assert(printer.submit_live_move({{91, 90, .2}, 720, 0.0}) == LiveMoveResult::accepted);
        assert(printer.submit_live_move({{91.5, 90, .2}, 720, 0.0}) == LiveMoveResult::accepted);
        assert(printer.submit_live_move({{92, 90, .2}, 720, 0.0}) == LiveMoveResult::settle_required);
        assert(fake->sent.size() == armed + 3 && fake->sent.back().find(" G1 X91.500 ") != std::string::npos);

        hold_fence = true;
        auto fencing = std::async(std::launch::async, [&] { printer.settle_live_moves(); });
        assert(fake->wait_for_wire(armed + 4));
        assert(fencing.wait_for(20ms) == std::future_status::timeout);
        assert(failure([&] { printer.submit_live_move({{92, 90, .2}, 720, 0.0}); }).find("busy") != std::string::npos);
        {
            std::lock_guard access(fake->lock);
            assert(fake->sent.size() == armed + 4 && fake->sent.back().find(" M400*") != std::string::npos);
        }
        fake->reply("ok T:209.9/215 B:60/60\n");
        assert(fencing.wait_for(20ms) == std::future_status::timeout);
        fake->reply("ok\n");
        fencing.get();
        printer.settle_live_moves();
        assert(fake->sent.size() == armed + 4);

        assert(printer.submit_live_move({{92.75, 90, .2}, 720, 0.0}) == LiveMoveResult::accepted);
        assert(printer.submit_live_move({{94, 90, .2}, 720, 0.0}) == LiveMoveResult::settle_required);
        assert(fake->sent.back().find(" G1 X92.750 ") != std::string::npos);
        printer.settle_live_moves();
        assert(printer.submit_live_move({{93.75, 90, .2}, 480, 0.0}) == LiveMoveResult::accepted);
        assert(printer.submit_live_move({{94.80, 90, .2}, 480, 0.0}) == LiveMoveResult::settle_required);
        assert(fake->sent.back().find(" G1 X93.750 ") != std::string::npos);
        printer.settle_live_moves();
        assert(printer.submit_live_move({{95.25, 90, .2}, 300, 0.0}) == LiveMoveResult::accepted);
        assert(printer.submit_live_move({{95.30, 90, .2}, 300, 0.0}) == LiveMoveResult::settle_required);
        printer.finish_live();
        assert(fake->sent[fake->sent.size() - 7].find(" M400*") != std::string::npos);
        assert(fake->sent[fake->sent.size() - 6].find(" G1 Z2.200 ") != std::string::npos);
        assert(fake->sent.back().find(" M84*") != std::string::npos);
    }

    std::cerr << "a failed acknowledgment or fence leaves live motion unconfirmed\n";
    for (const bool fail_fence : {false, true}) {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        bool armed = false;
        fake->answer = [&](Fake &self, const auto &line) {
            if (armed && !fail_fence && line.find(" G1 X") != std::string::npos) self.reply("Resend:999\n");
            else if (armed && fail_fence && line.find(" M400*") != std::string::npos) self.reply("Error:planner stopped\n");
            else if (line != "M112") self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        printer.begin_live();
        armed = true;
        if (fail_fence) {
            assert(printer.submit_live_move({{90.6, 90, .2}, 720, 0.0}) == LiveMoveResult::accepted);
            assert(failure([&] { printer.settle_live_moves(); }).find("planner stopped") != std::string::npos);
        } else {
            assert(failure([&] { printer.submit_live_move({{90.6, 90, .2}, 720, 0.0}); }).find("different line") != std::string::npos);
        }
        assert(fake->dead && fake->sent.back() == "M112");
    }

    std::cerr << "an emergency stop interrupts a pending live position fence\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        bool armed = false;
        std::promise<void> requested_fence;
        auto wait_for_fence = requested_fence.get_future();
        fake->answer = [&](Fake &self, const auto &line) {
            if (armed && line.find(" M400*") != std::string::npos) requested_fence.set_value();
            else if (line != "M112") self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        printer.begin_live();
        armed = true;
        assert(printer.submit_live_move({{90.6, 90, .2}, 720, 0.0}) == LiveMoveResult::accepted);
        auto fencing = std::async(std::launch::async, [&] { return failure([&] { printer.settle_live_moves(); }); });
        assert(wait_for_fence.wait_for(2s) == std::future_status::ready);
        printer.emergency_stop();
        assert(fencing.wait_for(2s) == std::future_status::ready);
        assert(fencing.get().find("Emergency stop requested") != std::string::npos);
        assert(fake->dead && fake->sent.back() == "M112");
    }

    std::cerr << "thermal progress is available while a heating acknowledgment is pending\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        std::promise<void> received;
        auto reading_received = received.get_future();
        fake->answer = [](Fake &self, const auto &line) {
            if (line.find(" M109 R170*") != std::string::npos)
                self.reply(" T:128.4/170.0 B:58.1/60.0 W:?\r\n");
            else self.ack(line);
        };
        Callbacks callbacks;
        callbacks.log = [&](bool incoming, const std::string &line) {
            if (incoming && line.find("T:128.4") == 0) received.set_value();
        };
        Session printer(std::move(port), std::move(callbacks));
        printer.identify();
        auto arming = std::async(std::launch::async, [&] { return printer.begin_live(); });
        assert(reading_received.wait_for(2s) == std::future_status::ready);
        const auto warming = printer.live_temperatures();
        assert(warming && warming->nozzle_actual == 128.4 && warming->nozzle_target == 170.0);
        assert(warming->bed_actual == 58.1 && warming->bed_target == 60.0);
        assert(arming.wait_for(20ms) == std::future_status::timeout);
        assert(failure([&] { printer.poll_live_temperatures(); }).find("busy") != std::string::npos);
        fake->reply("ok\n");
        assert(arming.wait_for(2s) == std::future_status::ready);
        assert(arming.get().x == 90.0);
        printer.finish_live();
    }

    std::cerr << "a temperature poll timeout cannot leave an unowned acknowledgment for movement\n";
    for (const bool armed : {false, true}) {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &line) {
            if (line == "M105") self.reply("echo:busy: processing\nok\n");
            else if (line != "M112") self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        if (armed) printer.begin_live();
        assert(failure([&] { printer.poll_live_temperatures(); }).find("did not acknowledge M105") != std::string::npos);
        assert(fake->dead && fake->sent.back() == (armed ? "M112" : "M105"));
    }

    std::cerr << "imported numbered M105 still accepts the stock thermal acknowledgment\n";
    {
        const auto temperature_job = file("temperature.gcode", "M105\nG1 X6\n");
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &line) {
            if (line.find(" M105*") != std::string::npos) self.reply("ok T:24.5/0 B:25.0/0\n");
            else self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        printer.print(temperature_job);
        assert(fake->sent.size() == 5);
        assert(fake->sent[2].find(" M105*") != std::string::npos && fake->sent[3].find(" G1 X6*") != std::string::npos);
        assert(fake->sent.back().find(" M400*") != std::string::npos);
    }

    std::cerr << "optional bed leveling probes once and reuses only a matching mesh\n";
    for (const bool matching_temperature : {true, false}) {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &line) { self.ack(line); };
        Session printer(std::move(port));
        assert(failure([&] { printer.level_live_bed(); }).find("Identify") != std::string::npos);
        assert(fake->sent.empty());
        printer.identify();
        printer.level_live_bed();
        const auto leveled = fake->sent.size();
        const auto find = [&](std::string_view command, std::size_t from = 0) {
            return std::find_if(fake->sent.cbegin() + from, fake->sent.cend(), [&](const std::string &line) {
                return line.find(command) != std::string::npos;
            });
        };
        assert(find(" G28*") < find(" M190 S60*") && find(" M190 S60*") < find(" G29*"));
        assert(find(" G29*") < find(" M400*") && find(" M400*") < find(" M420*"));
        assert(find(" M420*") < find(" M104 S0*") && find(" M104 S0*") < find(" M140 S0*"));
        assert(fake->sent.back().find(" M84*") != std::string::npos);
        assert(find(" G1 ") == fake->sent.end() && find(" M109 R215*") == fake->sent.end());
        assert(failure([&] { printer.live_move({90.6, 90, .2}, 480, 0); }).find("Arm") != std::string::npos);
        assert(fake->sent.size() == leveled);

        LiveSettings settings;
        settings.bed_temperature = matching_temperature ? 60 : 65;
        printer.begin_live(settings);
        const auto mesh_command = matching_temperature ? " M420 S1*" : " M420 S0*";
        assert(find(" G28*", leveled) < find(mesh_command, leveled));
        assert(find(mesh_command, leveled) < find(" G1 ", leveled));
        assert(find(" G29*", leveled) == fake->sent.end());
        printer.finish_live();
    }

    std::cerr << "live drawing fails closed if the printer will not confirm mesh state\n";
    for (const bool fail_while_arming : {false, true}) {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [fail_while_arming](Fake &self, const auto &line) {
            if (line.find(fail_while_arming ? " M420 S1*" : " M420*") != std::string::npos)
                self.reply("echo:Bed Leveling OFF\nok\n");
            else if (line != "M112") self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        if (fail_while_arming) printer.level_live_bed();
        const auto error = failure([&] {
            if (fail_while_arming) printer.begin_live();
            else printer.level_live_bed();
        });
        assert(error.find("did not confirm the Live Draw bed leveling mode") != std::string::npos);
        assert(fake->dead && fake->sent.back() == "M112");
        assert(std::none_of(fake->sent.cbegin(), fake->sent.cend(), [](const auto &line) { return line.find(" G1 ") != std::string::npos; }));
    }

    std::cerr << "live drawing refuses an unconfirmed arming location\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &line) {
            if (line == "M114") self.reply("X:92.00 Y:90.00 Z:0.20 E:0.00\nok\n");
            else if (line != "M112") self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        assert(failure([&] { printer.begin_live(); }).find("confirm its Live Draw start position") != std::string::npos);
        assert(fake->dead && fake->sent.back() == "M112");
    }

    std::cerr << "live drawing parks and cools before part placement, then heats without moving\n";
    for (const bool confirm : {false, true}) {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        unsigned positions = 0;
        unsigned temperatures = 0;
        fake->answer = [&](Fake &self, const auto &line) {
            if (line == "M114") {
                if (++positions == 1) self.reply(confirm ? "X:145.00 Y:11.00 Z:-0.15 E:0.00\nok\n"
                                                         : "X:145.00 Y:11.00 Z:4.00 E:0.00\nok\n");
                else self.reply("X:24.13 Y:45.00 Z:25.00 E:0.00 Count X:24 Y:45 Z:25\nok\n");
            } else if (line == "M105") {
                const std::array<const char *, 3> responses{
                    "ok T:128.2 /0.0 B:60.0 /60.0 @:0\r\n",
                    "ok T:49.9 /0.0 B:60.0 /60.0 @:0\r\n",
                    "ok T:214.9 /215.0 B:60.0 /60.0 @:26\r\n"
                };
                self.reply(responses.at(temperatures++));
            } else {
                self.ack(line);
            }
        };
        Session printer(std::move(port));
        printer.identify();
        LiveSettings settings;
        settings.placement_park = LivePoint{24.1262, 45.0, 41.0};
        assert(failure([&] { printer.begin_live(settings); }).find("placement park") != std::string::npos);
        assert(fake->sent.size() == 1);
        settings.placement_park->z = 25.0;
        if (confirm) printer.level_live_bed(settings);
        const auto before_arm = fake->sent.size();
        const auto parked = printer.begin_live(settings);
        assert(parked.x == 24.126 && parked.y == 45.0 && parked.z == 25.0);
        assert(positions == 2 && temperatures == 2 && fake->sent.back() == "M114");
        const auto find = [&](std::string_view command) {
            return std::find_if(fake->sent.cbegin() + before_arm, fake->sent.cend(), [&](const std::string &line) {
                return line.find(command) != std::string::npos;
            });
        };
        assert(find(" G29*") == fake->sent.end());
        const auto mesh_command = confirm ? " M420 S1*" : " M420 S0*";
        assert(find(" G28*") < find(mesh_command) && find(mesh_command) < find(" G1 Z25.000 F120*"));
        assert(find(" G1 Z25.000 F120*") < find(" G1 X24.126 Y45.000 F720*"));
        assert(find(" G1 X24.126 Y45.000 F720*") < find(" M400*"));
        assert(find(" M400*") < find(" M104 S0*") && find(" M104 S0*") < find("M105"));
        assert(find("M105") < find(" G4 P1000*") && find(" G4 P1000*") != fake->sent.end());
        assert(find(" M109 R215*") == fake->sent.end() && find(" M140 S0*") == fake->sent.end());
        const auto arming_done = fake->sent.size();
        assert(failure([&] { printer.live_move({24.7, 45, 25}, 480, .02); }).find("Confirm physical part placement") != std::string::npos);
        assert(failure([&] { printer.submit_live_move({{24.7, 45, 25}, 480, .02}); }).find("Confirm physical part placement") != std::string::npos);
        assert(failure([&] { printer.live_pen_up(); }).find("Confirm physical part placement") != std::string::npos);
        assert(fake->sent.size() == arming_done);
        if (confirm) {
            std::this_thread::sleep_for(1050ms);
            printer.live_keepalive();
            assert(fake->sent.back().find(" G4 P60*") != std::string::npos);
            const auto before_confirm = fake->sent.size();
            printer.confirm_live_part();
            assert(positions == 4 && temperatures == 3);
            assert(fake->sent.size() == before_confirm + 5);
            assert(fake->sent[before_confirm] == "M114");
            assert(fake->sent[before_confirm + 1].find(" M109 R215*") != std::string::npos);
            assert(fake->sent[before_confirm + 2] == "M105");
            assert(fake->sent[before_confirm + 3].find(" G92 E0*") != std::string::npos);
            assert(fake->sent[before_confirm + 4] == "M114");
            assert(failure([&] { printer.confirm_live_part(); }).find("not waiting") != std::string::npos);
            printer.live_move({24.7, 45, 25}, 480, .02);
        }
        const auto before_finish = fake->sent.size();
        printer.finish_live();
        assert(fake->sent.size() == before_finish + 5);
        assert(fake->sent[before_finish].find(" M400*") != std::string::npos);
        assert(fake->sent[before_finish + 1].find(" M104 S0*") != std::string::npos);
        assert(fake->sent[before_finish + 2].find(" M140 S0*") != std::string::npos);
        assert(fake->sent[before_finish + 3].find(" M107*") != std::string::npos);
        assert(fake->sent[before_finish + 4].find(" M84*") != std::string::npos);
        assert(!fake->dead);
    }

    std::cerr << "live drawing keepalive leaves axes stationary and expired positions are refused\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        fake->answer = [](Fake &self, const auto &line) { if (line != "M112") self.ack(line); };
        Session printer(std::move(port));
        printer.identify();
        printer.begin_live();
        const auto armed = fake->sent.size();
        printer.live_keepalive();
        assert(fake->sent.size() == armed);
        std::this_thread::sleep_for(1050ms);
        printer.live_keepalive();
        assert(fake->sent.back().find(" G4 P60*") != std::string::npos);
        std::this_thread::sleep_for(4050ms);
        assert(failure([&] { printer.live_move({90.6, 90, .2}, 600, .02); }).find("activity window") != std::string::npos);
        assert(fake->sent.size() == armed + 2);
        assert(fake->dead && fake->sent.back() == "M112");
    }

    std::cerr << "emergency stop interrupts live arming while waiting for heat\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        std::promise<void> heating;
        auto waiting = heating.get_future();
        fake->answer = [&](Fake &self, const auto &line) {
            if (line.find(" M109 R170*") != std::string::npos) heating.set_value();
            else if (line != "M112") self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        auto arming = std::async(std::launch::async, [&] { return failure([&] { printer.begin_live(); }); });
        assert(waiting.wait_for(2s) == std::future_status::ready);
        printer.emergency_stop();
        assert(arming.wait_for(2s) == std::future_status::ready);
        assert(arming.get().find("Emergency stop requested") != std::string::npos);
        assert(fake->dead && fake->sent.back() == "M112");
        assert(fake->sent[fake->sent.size() - 2].find(" M109 R170*") != std::string::npos);
    }
    std::cerr << "emergency stop interrupts optional bed leveling\n";
    {
        auto port = std::make_unique<Fake>();
        auto *fake = port.get();
        std::promise<void> probing;
        auto waiting = probing.get_future();
        fake->answer = [&](Fake &self, const auto &line) {
            if (line.find(" G29*") != std::string::npos) probing.set_value();
            else if (line != "M112") self.ack(line);
        };
        Session printer(std::move(port));
        printer.identify();
        auto leveling = std::async(std::launch::async, [&] { return failure([&] { printer.level_live_bed(); }); });
        assert(waiting.wait_for(2s) == std::future_status::ready);
        printer.emergency_stop();
        assert(leveling.wait_for(2s) == std::future_status::ready);
        assert(leveling.get().find("Emergency stop requested") != std::string::npos);
        assert(fake->dead && fake->sent.back() == "M112");
    }
    std::cout << "Native MINI serial smoke tests passed.\n";
}
