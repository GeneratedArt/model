#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Particle { pub x: i32, pub y: i32, pub vx: i32, pub vy: i32 }
pub struct Workload {
    pub width: i32, pub height: i32, pub particles: Vec<Particle>, pub seed: u32,
}
impl Workload {
    fn next(&mut self) -> u32 {
        self.seed = self.seed.wrapping_mul(1664525).wrapping_add(1013904223);
        self.seed
    }
    pub fn initialize(&mut self, count: usize) {
        self.particles.clear();
        self.particles.reserve(count);
        for _ in 0..count {
            let x = (self.next() % (self.width as u32 * 256)) as i32;
            let y = (self.next() % (self.height as u32 * 256)) as i32;
            let vx = (self.next() % 513) as i32 - 256;
            let vy = (self.next() % 513) as i32 - 256;
            self.particles.push(Particle { x, y, vx, vy });
        }
    }
    pub fn tick(&mut self, event: Option<(i32, i32)>) {
        let (sx, sy) = (self.width * 256, self.height * 256);
        for (i, p) in self.particles.iter_mut().enumerate() {
            if let Some((x, y)) = event.filter(|_| i == 0) {
                p.x = x * 256; p.y = y * 256; continue;
            }
            p.x = (p.x + p.vx + sx) % sx;
            p.y = (p.y + p.vy + sy) % sy;
        }
    }
    pub fn packed_uv(&self) -> Vec<f32> {
        self.particles.iter().flat_map(|p| [
            p.x as f32 / (self.width * 256) as f32, p.y as f32 / (self.height * 256) as f32,
        ]).collect()
    }
}
