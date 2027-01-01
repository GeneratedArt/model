/** Fixed fixtures only. GLSL uses the top-row coordinate convention of the CPU oracle. */
export const VERTEX_GLSL = `#version 300 es
void main() {
  vec2 tri[3] = vec2[3](vec2(-1.,-1.),vec2(3.,-1.),vec2(-1.,3.));
  gl_Position = vec4(tri[gl_VertexID],0.,1.);
}`;
export const FRAGMENT_GLSL = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D source;
uniform usampler2D prior;
uniform ivec2 extent;
uniform int mode;
layout(location=0) out uvec4 ink;
uint get(ivec2 p) { return texelFetch(source,clamp(p,ivec2(0),extent-1),0).r; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  uint value = get(p);
  if(mode==0) value=(get(p-ivec2(1,0))+2u*value+get(p+ivec2(1,0)))/4u;
  if(mode==1) value=(get(p-ivec2(0,1))+2u*value+get(p+ivec2(0,1)))/4u;
  if(mode==2) value=(value+3u*texelFetch(prior,p,0).r)/4u;
  ink=uvec4(value,0u,0u,1u);
}`;
export const COMPUTE_WGSL = `
struct Params { width:u32, height:u32, count:u32, mode:u32 }
@group(0) @binding(0) var<uniform> size: Params;
@group(0) @binding(1) var<storage, read> input: array<u32>;
@group(0) @binding(2) var<storage, read_write> output: array<u32>;
@group(0) @binding(3) var<storage, read> history: array<u32>;
fn sample_input(p: vec2i) -> u32 {
  let end = vec2i(i32(size.width)-1, i32(size.height)-1);
  let clamped = vec2u(clamp(p, vec2i(0), end));
  return input[clamped.y * size.width + clamped.x];
}
@compute @workgroup_size(8,4,1)
fn image(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= size.width || id.y >= size.height) { return; }
  let index = id.y * size.width + id.x;
  if (index >= size.count || index >= arrayLength(&output)) { return; }
  let p = vec2i(id.xy);
  let center = sample_input(p);
  switch size.mode {
    case 0u: {
      output[index] = (sample_input(p-vec2i(1,0))+2u*center+sample_input(p+vec2i(1,0)))/4u;
    }
    case 1u: {
      output[index] = (sample_input(p-vec2i(0,1))+2u*center+sample_input(p+vec2i(0,1)))/4u;
    }
    default: {
      if (index < arrayLength(&history)) {
        output[index] = (center + 3u * history[index]) / 4u;
      }
    }
  }
}
@compute @workgroup_size(8,4,1)
fn update(@builtin(global_invocation_id) id: vec3u) {
  if(id.x>=size.width||id.y>=size.height) { return; }
  let index=id.y*size.width+id.x;
  if(index<size.count && index<arrayLength(&input) && index<arrayLength(&output)) {
    output[index]=(input[index]+13u+index%17u)%255u;
  }
}
var<workgroup> subtotal: array<u32,8>;
@compute @workgroup_size(8,1,1)
fn reduce(@builtin(local_invocation_index) lane: u32) {
  var sum=0u;
  for(var i=lane;i<min(size.count,arrayLength(&input));i+=8u) { sum+=input[i]; }
  subtotal[lane]=sum;
  workgroupBarrier();
  if(lane==0u && arrayLength(&output)>0u) {
    var total=0u;
    for(var i=0u;i<8u;i++) {total+=subtotal[i];}
    output[0]=total;
  }
}
`;
export const DISPLACE_WGSL = `
struct Controls { extent:vec2f, amount:f32, phase:f32 }
@group(0) @binding(0) var<uniform> controls:Controls;
@vertex fn vertex(@location(0) position:vec2f, @location(1) instance_offset:vec2f) -> @builtin(position) vec4f {
  let world=position+instance_offset;
  let height=sin(world.x+controls.phase)*controls.amount;
  return vec4f((world+vec2f(0.0,height))*2.0/controls.extent-1.0,0.0,1.0);
}
@fragment fn pixel() -> @location(0) vec4f { return vec4f(0.1,0.7,0.5,1.0); }
`;
