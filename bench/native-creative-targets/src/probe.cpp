#include "workload.hpp"
#include <chrono>
#include <iostream>
#include <map>
#include <utility>

int main() {
    unsigned cases = 0;
    std::cin >> cases;
    for (unsigned i = 0; i < cases; ++i) {
        Workload state{};
        unsigned count, ticks, events;
        std::cin >> state.width >> state.height >> state.seed >> count >> ticks >> events;
        std::map<unsigned, std::pair<int, int>> replay;
        for (unsigned e = 0; e < events; ++e) {
            unsigned tick;
            int x, y;
            std::cin >> tick >> x >> y;
            replay.emplace(tick, std::pair{x, y});
        }
        if (!std::cin) return 2;
        const auto start = std::chrono::steady_clock::now();
        state.initialize(count);
        const auto ready = std::chrono::steady_clock::now();
        for (unsigned tick = 0; tick < ticks; ++tick) {
            const auto event = replay.find(tick);
            if (event == replay.end()) state.tick(false);
            else state.tick(true, event->second.first, event->second.second);
        }
        const auto done = std::chrono::steady_clock::now();
        const auto nanos = [](auto duration) {
            return std::chrono::duration_cast<std::chrono::nanoseconds>(duration).count();
        };
        std::cout << nanos(ready - start) << ' ' << nanos(done - ready);
        for (const auto& p : state.particles)
            std::cout << ' ' << p.x << ' ' << p.y << ' ' << p.vx << ' ' << p.vy;
        std::cout << '\n';
    }
}
