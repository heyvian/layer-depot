#include "LayerDepotMiniSerial.hpp"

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
    std::cout << "Native MINI serial smoke tests passed.\n";
}
