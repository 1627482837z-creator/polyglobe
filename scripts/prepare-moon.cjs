// Offline only. NASA SVS 4720, CGI Moon Kit. Inputs and usage in docs/lunar-s3.md.
const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const sharp = require("sharp");
const dest = path.join(__dirname, "../client/src");
const clamp = x => Math.max(0, Math.min(255, Math.round(x)));

function input(name, hash) {
  const bytes = fs.readFileSync(path.join(process.argv[2] || ".", name));
  if (createHash("sha256").update(bytes).digest("hex") !== hash) throw Error("Unexpected input: " + name);
  return sharp(bytes);
}

async function prepare() {
  const lroc = input("lroc_color_16bit_srgb_4k.tif", "9731fa8af425b6c2f88f277ecca82bf8c603f3743894f64ed7b25c5bfefa22ff");
  const lola = input("ldem_16_uint.tif", "45a2b32d56e81ed30db07fead8abc842b249b6511219d9ca2c53f81bc2dc5d62");
  for (const width of [1024, 512]) {
    const height = width / 2;
    await lroc.clone().resize(width * 2, width).toColourspace("srgb")
      .webp({quality: 93, effort: 6, smartSubsample: true})
      .toFile(path.join(dest, "lroc-" + width * 2 + ".webp"));
    const raw = await lola.clone().pipelineColourspace("grey16").resize(width, height)
      .toColourspace("grey16").raw({depth:"ushort"}).toBuffer();
    if (raw.length !== width * height * 2) throw Error("Expected unsigned 16-bit height field");
    const dem = new Uint16Array(raw.buffer, raw.byteOffset, width * height);
    // Half-metres above 1727400 m. Derivatives are taken *after* low-pass
    // filtering. Wrap across 180° and continue over each pole a half-turn away.
    function elevation(x,y) {
      if (y < 0 || y >= height) {
        y = y < 0 ? -1-y : 2*height-y-1;
        x += width/2;
      }
      return dem[y*width + (x+width)%width] * .5 - 10000;
    }
    const map = Buffer.alloc(width*height*3);
    const dy = 1737400 * 2*Math.PI / width;
    for (let y=0; y<height; y++) {
      const dx = dy * Math.max(.055, Math.sin(Math.PI*(y+.5)/height));
      for (let x=0; x<width; x++) {
        const i = 3*(y*width+x);
        const east = (elevation(x-1,y)-elevation(x+1,y))/(2*dx);
        const north = (elevation(x,y+1)-elevation(x,y-1))/(2*dy);
        // RG: signed slopes in the local east/north frame. B: ±12 km.
        // Lossless RGB prevents chroma subsampling from corrupting normals.
        map[i] = clamp(128+east*256);
        map[i+1] = clamp(128+north*256);
        map[i+2] = clamp(128+elevation(x,y)*127/12000);
      }
    }
    await sharp(map,{raw:{width,height,channels:3}}).webp({lossless:true,effort:6})
      .toFile(path.join(dest,"lola-" + width + ".webp"));
  }
}
prepare().catch(e=>{console.error(e);process.exitCode=1;});
