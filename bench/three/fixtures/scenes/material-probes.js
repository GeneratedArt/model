import * as THREE from "./vendor/three.module.js";

window.materialProbes = () => {
  const renderer = new THREE.WebGLRenderer({ antialias: false });
  renderer.setSize(32,32);
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  const target = new THREE.WebGLRenderTarget(32,32);
  target.texture.colorSpace=THREE.LinearSRGBColorSpace;
  const camera = new THREE.OrthographicCamera(-2,2,2,-2,0.1,10);
  camera.position.z=5;
  const resources=[target];
  const hold = value => { resources.push(value); return value; };
  const rgba=(x,y,targetToRead=target)=>{
    const pixel=new Uint8Array(4);
    renderer.readRenderTargetPixels(targetToRead,x,y,1,1,pixel);
    return [...pixel];
  };
  const plane=(scene,material,w=4,h=4)=>{
    const mesh=new THREE.Mesh(hold(new THREE.PlaneGeometry(w,h)),hold(material));
    scene.add(mesh);
    return mesh;
  };
  const draw=(scene,out=target)=>{
    renderer.setRenderTarget(out);
    renderer.render(scene,camera);
  };
  try {
    const lit=new THREE.Scene();
    const ground=plane(lit,new THREE.MeshStandardMaterial({ color:0xffffff,roughness:1 }));
    ground.receiveShadow=true;
    const blocker=plane(lit,new THREE.MeshBasicMaterial({ color:0x5c2018,side:THREE.DoubleSide }),0.85,0.85);
    blocker.position.z=1;
    blocker.castShadow=true;
    const lamp=new THREE.DirectionalLight(0xffffff, 2.4);
    lamp.position.set(-3,0,3);
    lamp.castShadow=true;
    lamp.shadow.camera.left=-3;lamp.shadow.camera.right=3;
    lamp.shadow.camera.top=3;lamp.shadow.camera.bottom=-3;
    lamp.shadow.mapSize.set(128,128);
    hold(lamp.shadow);
    lit.add(lamp,new THREE.AmbientLight(0xffffff,0.2));
    renderer.shadowMap.enabled=true;
    renderer.shadowMap.type=THREE.BasicShadowMap;
    draw(lit);
    const litPixels=[rgba(23,16),rgba(7,16)];
    blocker.castShadow=false;
    draw(lit);
    const withoutShadow=rgba(23,16);

    const pixelData = new Uint8Array(64*64*4);
    for(let i=0;i<64*64;i++) {
      const high=(i%64+Math.floor(i/64))%2===0;
      pixelData.set(high?[255,0,0,255]:[0,0,255,255],i*4);
    }
    const texture=hold(new THREE.DataTexture(pixelData,64,64));
    texture.colorSpace=THREE.NoColorSpace;
    texture.magFilter=THREE.NearestFilter;
    texture.minFilter=THREE.NearestMipmapNearestFilter;
    texture.generateMipmaps=true;
    texture.needsUpdate=true;
    const textured=new THREE.Scene();
    const tile=plane(textured,new THREE.MeshBasicMaterial({ map:texture }),2,2);
    draw(textured);
    const mip=rgba(15,15);
    texture.generateMipmaps=false;
    texture.minFilter=THREE.NearestFilter;
    texture.needsUpdate=true;
    draw(textured);
    const unfiltered=rgba(15,15);
    textured.remove(tile);

    const first=hold(new THREE.WebGLRenderTarget(32,32));
    first.texture.colorSpace=THREE.LinearSRGBColorSpace;
    const source=new THREE.Scene();
    plane(source,new THREE.MeshBasicMaterial({color:new THREE.Color().setRGB(0.2,0.4,0.6)}));
    draw(source,first);
    const before=rgba(16,16,first);
    const output=new THREE.Scene();
    plane(output,new THREE.ShaderMaterial({
      uniforms:{image:{value:first.texture}},
      vertexShader:"varying vec2 v;void main(){v=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}",
      fragmentShader:"uniform sampler2D image;varying vec2 v;void main(){gl_FragColor=vec4(texture2D(image,v).rgb*0.5+vec3(0.2,0.0,0.3),1.0);}",
    }));
    draw(output);
    const after=rgba(16,16);

    const material=new THREE.Scene();
    const sphere=new THREE.Mesh(hold(new THREE.SphereGeometry(0.8,24,16)),
      hold(new THREE.MeshStandardMaterial({color:0xffffff,metalness:1,roughness:0.35})));
    material.add(sphere);
    draw(material);
    const dark=rgba(16,16);
    const generator=hold(new THREE.PMREMGenerator(renderer));
    const radiance=new THREE.Scene();
    radiance.background=new THREE.Color().setRGB(0.35,0.35,0.35);
    const pmrem=hold(generator.fromScene(radiance,0,0.1,10,{size:32}));
    material.environment=pmrem.texture;
    draw(material);
    const environment=rgba(16,16);

    const gl=renderer.getContext();
    let compressed = { status:"unsupported", reason:"no_s3tc_extension" };
    if (gl.getExtension("WEBGL_compressed_texture_s3tc")) {
      // One original BC1/DXT1 block. Colour zero is RGB565 red; every selector is zero.
      const block = hold(new THREE.CompressedTexture(
        [{ data:Uint8Array.of(0x00,0xf8,0x00,0x00,0x00,0x00,0x00,0x00),width:4,height:4 }],
        4,4,THREE.RGB_S3TC_DXT1_Format,THREE.UnsignedByteType,
      ));
      block.minFilter=THREE.NearestFilter;
      block.magFilter=THREE.NearestFilter;
      block.needsUpdate=true;
      const decoded=new THREE.Scene();
      plane(decoded,new THREE.MeshBasicMaterial({map:block}));
      draw(decoded);
      compressed={status:"observed",format:"bc1-rgb565",pixel:rgba(16,16)};
    }
    const ext=gl.getExtension("WEBGL_debug_renderer_info");
    const result={
      adapter:ext?gl.getParameter(ext.UNMASKED_RENDERER_WEBGL):null,
      contextLost:gl.isContextLost(),
      compressed,
      stages:{litPixels,withoutShadow,mip,unfiltered,before,after,dark,environment},
      extensions:(gl.getSupportedExtensions()??[]).filter(name=>name.startsWith("WEBGL_compressed_texture_")).sort(),
      drawingBufferColorSpace: gl.drawingBufferColorSpace ?? null,
    };
    return result;
  } finally {
    renderer.setRenderTarget(null);
    for (const resource of resources.reverse()) resource.dispose();
    renderer.dispose();
  }
};
