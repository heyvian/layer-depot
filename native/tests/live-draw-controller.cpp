#include "LayerDepotLiveDrawController.hpp"

#include <algorithm>
#include <cassert>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstddef>
#include <deque>
#include <iostream>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

using namespace Slic3r::GUI::LayerDepotLiveDraw;
using namespace std::chrono_literals;

namespace {

struct SimulatedPrinter {
    void reply(std::string message)
    {
        {
            std::lock_guard guard(mutex);
            incoming.push_back(std::move(message));
        }
        ready.notify_all();
    }

    std::size_t count(std::string_view command)
    {
        const std::lock_guard guard(mutex);
        return std::count(sent.begin(), sent.end(), command);
    }

    std::vector<std::string> xyz_moves()
    {
        const std::lock_guard guard(mutex);
        std::vector<std::string> moves;
        for (const auto& command : sent) {
            if (command.find("G1 X") == 0) moves.push_back(command);
        }
        return moves;
    }

    void hold_motion(bool hold)
    {
        const std::lock_guard guard(mutex);
        motion_held = hold;
    }

    std::mutex mutex;
    std::condition_variable ready;
    std::deque<std::string> incoming;
    std::vector<std::string> sent;
    bool closed = false;
    bool motion_held = false;
};

class SimulatedUsb final : public Slic3r::GUI::LayerDepotMini::Transport {
public:
    explicit SimulatedUsb(SimulatedPrinter& printer) : m_printer(printer) {}

    std::size_t read(char* buffer, std::size_t capacity, std::chrono::milliseconds timeout) override
    {
        std::unique_lock guard(m_printer.mutex);
        m_printer.ready.wait_for(guard, timeout, [&] { return m_printer.closed || !m_printer.incoming.empty(); });
        if (m_printer.closed) throw std::runtime_error("Simulated USB closed");
        if (m_printer.incoming.empty()) return 0;
        const auto message = std::move(m_printer.incoming.front());
        m_printer.incoming.pop_front();
        assert(message.size() <= capacity);
        return message.copy(buffer, message.size());
    }

    void write(std::string_view command) override
    {
        command = command.substr(0, command.find_first_of("\r\n*"));
        if (command.size() > 1 && command.front() == 'N') command.remove_prefix(command.find(' ') + 1);
        {
            const std::lock_guard guard(m_printer.mutex);
            m_printer.sent.emplace_back(command);
            if (m_printer.motion_held && (command.find("G1 X") == 0 || command == "M400")) return;
        }

        if (command == "M105") {
            const auto polls = m_printer.count(command);
            if (polls == 2) m_printer.reply("ok B:48.25 /0\n");
            if (polls >= 3) m_printer.reply("ok T:214.75 /215 B:60.25 /60\n");
        } else if (command == "M115") {
            m_printer.reply("FIRMWARE_NAME:Prusa-Firmware-Buddy 6.1.3 MACHINE_TYPE:Prusa-MINI\r\nok\n");
        } else if (command == "M420" || command == "M420 S1") {
            m_printer.reply("echo:Bed Leveling ON\r\nok\n");
        } else if (command == "M109 R215") {
            m_printer.reply("T:201.50 /215 B:60 /60\n");
        } else if (command == "M114") {
            m_printer.reply("X:90.00 Y:90.00 Z:0.20 E:0.00\r\nok\n");
        } else if (command != "G29") {
            m_printer.reply("ok\n");
        }
    }

    void close() noexcept override
    {
        {
            const std::lock_guard guard(m_printer.mutex);
            m_printer.closed = true;
        }
        m_printer.ready.notify_all();
    }

private:
    SimulatedPrinter& m_printer;
};

template<class Predicate>
void update_until(Controller& controller, Predicate done, std::chrono::seconds timeout = 2s, const MotionInput& input = {})
{
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (!done() && std::chrono::steady_clock::now() < deadline) {
        controller.update(input, 0.005);
        std::this_thread::sleep_for(5ms);
    }
    assert(done());
}

void check_temperature_monitor()
{
    SimulatedPrinter printer;
    Controller controller({}, {}, [&](const std::string&) { return std::make_unique<SimulatedUsb>(printer); });
    const auto initial = controller.snapshot();
    assert(!initial.temperature_fresh && !initial.temperatures.nozzle_actual && !initial.temperatures.bed_actual);

    controller.connect("simulated");
    update_until(controller, [&] { return printer.count("M105") == 1; });
    const auto waiting = controller.snapshot();
    assert(waiting.phase == Phase::connected);
    assert(!waiting.temperature_fresh && !waiting.temperatures.nozzle_actual && !waiting.temperatures.bed_actual);

    // A requested level waits for the temperature acknowledgment instead of writing another command.
    controller.level_bed();
    controller.update({}, 0.005);
    assert(printer.count("M110 N0") == 0);
    printer.reply("ok T:23.50 /0 B:22.25 /0\n");
    update_until(controller, [&] { return printer.count("G29") == 1; });
    const auto cool = controller.snapshot();
    assert(cool.phase == Phase::leveling && cool.temperature_fresh);
    assert(cool.temperatures.nozzle_actual == 23.5 && cool.temperatures.nozzle_target == 0);
    assert(cool.temperatures.bed_actual == 22.25 && cool.temperatures.bed_target == 0);

    printer.reply("T:170 /170 B:58.50 /60\n");
    update_until(controller, [&] { return controller.snapshot().temperatures.bed_actual == 58.5; });
    const auto leveling = controller.snapshot();
    assert(leveling.phase == Phase::leveling && leveling.temperature_fresh);
    assert(leveling.temperatures.nozzle_actual == 170 && leveling.temperatures.nozzle_target == 170);
    assert(leveling.temperatures.bed_target == 60 && cool.temperatures.bed_actual == 22.25);

    update_until(controller, [&] { return !controller.snapshot().temperature_fresh; }, 8s);
    assert(controller.snapshot().phase == Phase::leveling);
    assert(controller.snapshot().temperatures.bed_actual == 58.5);
    assert(printer.count("M105") == 1);

    printer.reply("ok\n");
    update_until(controller, [&] { return controller.snapshot().temperatures.bed_actual == 48.25; });
    const auto partial = controller.snapshot();
    assert(partial.phase == Phase::connected && partial.temperature_fresh);
    assert(!partial.temperatures.nozzle_actual && !partial.temperatures.nozzle_target);
    assert(partial.temperatures.bed_target == 0);

    controller.arm();
    update_until(controller, [&] { return controller.snapshot().temperatures.nozzle_actual == 201.5; });
    const auto heating = controller.snapshot();
    assert(heating.phase == Phase::arming && heating.temperature_fresh && heating.temperatures.nozzle_target == 215);
    assert(printer.count("M105") == 2);

    printer.reply("ok\n");
    update_until(controller, [&] { return controller.snapshot().temperatures.nozzle_actual == 214.75; });
    const auto drawing = controller.snapshot();
    assert(drawing.phase == Phase::drawing && drawing.temperature_fresh);
    assert(drawing.temperatures.bed_actual == 60.25 && drawing.temperatures.bed_target == 60);

    const auto move_count = printer.xyz_moves().size();
    const auto fence_count = printer.count("M400");
    printer.hold_motion(true);
    MotionInput ink;
    ink.keyboard_view_x = 1;
    ink.keyboard_extrude = true;
    update_until(controller, [&] { return printer.xyz_moves().size() == move_count + 1; }, 2s, ink);
    controller.update(ink, 0.10);
    assert(printer.xyz_moves().size() == move_count + 1);
    assert(controller.snapshot().position.x == drawing.position.x && controller.trace().empty());

    printer.reply("ok\n");
    update_until(controller, [&] { return printer.xyz_moves().size() == move_count + 2; }, 2s, ink);
    assert(printer.count("M400") == fence_count);
    assert(controller.snapshot().position.x == drawing.position.x && controller.trace().empty());

    ink.relative_view_y_mm = 1;
    controller.update(ink, 0.08);
    controller.set_view(View::north);
    MotionInput lift;
    lift.keyboard_view_y = 1;
    lift.keyboard_extrude = true;
    controller.update(lift, 0.08);
    assert(printer.xyz_moves().size() == move_count + 2);
    printer.reply("ok\n");
    update_until(controller, [&] { return printer.count("M400") > fence_count; }, 2s, lift);
    controller.update(lift, 0.08);
    assert(printer.xyz_moves().size() == move_count + 2 && controller.trace().empty());
    assert(controller.snapshot().position.x == drawing.position.x);

    printer.hold_motion(false);
    printer.reply("ok\n");
    update_until(controller, [&] { return controller.trace().size() == 2; }, 2s, lift);
    const auto after_fence = controller.snapshot();
    assert(after_fence.position.x > drawing.position.x && after_fence.position.y == drawing.position.y);
    update_until(controller, [&] { return controller.snapshot().position.z > after_fence.position.z; }, 2s, lift);
    assert(controller.snapshot().position.x == after_fence.position.x && controller.trace().size() == 2);
    const auto sent = printer.xyz_moves();
    assert(sent[move_count + 2].find(" E") == std::string::npos);

    controller.finish();
    update_until(controller, [&] { return controller.snapshot().phase == Phase::finished; });
    const auto disconnected = controller.snapshot();
    assert(!disconnected.temperature_fresh && !disconnected.temperatures.nozzle_actual && !disconnected.temperatures.bed_actual);
}

void check_full_stock_height()
{
    Controller controller;
    controller.set_view(View::north);
    MotionInput lift;
    lift.keyboard_view_y = 1;
    lift.keyboard_extrude = true;
    for (int i = 0; i < 1000; ++i) {
        controller.update(lift, 0.10);
        assert(controller.snapshot().position.z <= 180.0);
    }
    assert(controller.snapshot().position.z == 180.0 && controller.trace().empty());
    lift.keyboard_extrude = false;
    lift.keyboard_view_y = -1;
    for (int i = 0; i < 5; ++i) controller.update(lift, 0.10);
    assert(controller.snapshot().position.z < 180.0 && controller.trace().empty());
}

} // namespace

int main()
{
    Controller draw;
    assert(draw.snapshot().phase == Phase::practice);
    assert(draw.snapshot().position.z == 0.20);

    MotionInput aim;
    aim.relative_view_x_mm = 1;
    draw.update(aim, 0.02);
    assert(draw.snapshot().target.x > draw.snapshot().position.x);
    assert(draw.snapshot().position.x == 90);
    draw.suspend();

    MotionInput input;
    input.keyboard_view_x = 1;
    input.relative_view_y_mm = 1;
    input.keyboard_extrude = true;
    for (int step = 0; step < 5; ++step)
        draw.update(input, 0.10);
    const auto base = draw.snapshot();
    assert(base.position.x > 90 && base.position.y > 90);
    assert(!draw.trace().empty());
    assert(base.pen_down);
    const auto traces = draw.trace().size();

    draw.suspend();
    draw.update({}, 0.10);
    const auto suspended = draw.snapshot();
    assert(!suspended.in_flight);
    assert(std::abs(suspended.position.x - base.position.x) < 1e-6);
    assert(std::abs(suspended.position.y - base.position.y) < 1e-6);
    assert(draw.trace().size() == traces);

    draw.reset_practice();
    draw.set_view(View::east);
    input = {};
    input.space_extrude = false;
    input.keyboard_view_y = 1;
    for (int step = 0; step < 15; ++step)
        draw.update(input, 0.10);
    const auto elevated = draw.snapshot();
    assert(elevated.position.z > 1.0);
    assert(draw.trace().empty());

    draw.suspend();
    input = {};
    input.keyboard_view_x = 1;
    input.keyboard_extrude = true;
    for (int step = 0; step < 5; ++step)
        draw.update(input, 0.10);
    assert(!draw.snapshot().message.empty());
    assert(draw.trace().empty());
    assert(std::abs(draw.snapshot().position.y - elevated.position.y) < 1e-6);

    draw.reset_practice();
    assert(draw.trace().empty());
    assert(draw.snapshot().position.z == 0.20);

    draw.set_view(View::top);
    input = {};
    input.keyboard_view_x = 1;
    input.keyboard_extrude = true;
    for (int step = 0; step < 10; ++step)
        draw.update(input, 0.10);
    const auto forward = draw.snapshot().position;
    input.keyboard_view_x = -1;
    for (int step = 0; step < 4; ++step)
        draw.update(input, 0.10);
    assert(draw.snapshot().position.x < forward.x);
    assert(draw.snapshot().pen_down);

    const auto reversed = draw.snapshot().position;
    const auto before_lift = draw.trace().size();
    draw.set_view(View::north);
    input = {};
    input.keyboard_view_y = 1;
    input.keyboard_extrude = true;
    for (int step = 0; step < 15; ++step)
        draw.update(input, 0.10);
    assert(draw.snapshot().position.x == reversed.x);
    assert(draw.snapshot().position.z > reversed.z + 0.5);
    assert(!draw.snapshot().pen_down);
    assert(draw.trace().size() == before_lift);

    draw.level_bed();
    assert(draw.snapshot().phase == Phase::practice);

    PrinterProfile ender;
    ender.name = "Creality Ender-3";
    ender.width = 220;
    ender.depth = 220;
    ender.max_z = 250;
    ender.can_connect = false;
    Controller other({}, ender);
    assert(other.snapshot().position.x == 110 && other.snapshot().position.y == 110);
    other.connect("COM1");
    assert(other.snapshot().phase == Phase::practice);
    check_temperature_monitor();
    check_full_stock_height();
    std::cout << "Live Draw motion, confirmed USB strokes, 180 mm height and temperature fixtures passed.\n";
}
