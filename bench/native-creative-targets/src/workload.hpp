#pragma once
#include <cstdint>
#include <vector>
struct Particle { std::int32_t x, y, vx, vy; };
struct Workload {
  std::int32_t width, height;
  std::vector<Particle> particles;
  std::uint32_t seed;
  std::uint32_t next() { seed = seed * 1664525u + 1013904223u; return seed; }
  void initialize(std::uint32_t count) {
    particles.clear(); particles.reserve(count);
    for (std::uint32_t i = 0; i < count; ++i) {
      auto x = static_cast<std::int32_t>(next() % (width * 256u));
      auto y = static_cast<std::int32_t>(next() % (height * 256u));
      auto vx = static_cast<std::int32_t>(next() % 513u) - 256;
      auto vy = static_cast<std::int32_t>(next() % 513u) - 256;
      particles.push_back({x,y,vx,vy});
    }
  }
  // An input is an explicit event at this tick, not wall-clock sampling.
  void tick(bool input, std::int32_t x = 0, std::int32_t y = 0) {
    auto sx = width * 256, sy = height * 256;
    for (auto &point : particles) {
      if (input && &point == &particles.front()) { point.x = x * 256; point.y = y * 256; continue; }
      point.x = (point.x + point.vx + sx) % sx;
      point.y = (point.y + point.vy + sy) % sy;
    }
  }
};
