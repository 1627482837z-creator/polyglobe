// Offline only. Usage: node scripts/prepare-earth-layers.cjs /path/to/NASA/downloads
const sharp = require('sharp'), crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const layers = [
 ['cloud.tif','clouds-2002','cf8624a20779435f70d32372f0ab0c43f2c781e527c1f902c6b3c894d2e0455c',78],
 ['night.jpg','viirs-2016','3fbc8aae3529dc1ebfcf3aa9361bd3dfc11d19950a6af6d8ed2df61bd8b0134d',92]
];
(async () => {
 for (const [file, name, hash, quality] of layers) {
   const src = fs.readFileSync(path.join(process.argv[2],file));
   if (crypto.createHash('sha256').update(src).digest('hex') !== hash) throw Error('Unexpected input: '+file);
   const width=name==='viirs-2016'?2048:1536, height=width/2;
   const raw=await sharp(src).resize(width,height).greyscale().raw().toBuffer();
   const pixels=Buffer.alloc(raw.length);
   for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
     // Mesh U=0 is 90 W. Store rows south first for an unflipped R8 DataTexture.
     const v=raw[y*width+(x+width/4)%width];
     pixels[(height-1-y)*width+x]=name==='viirs-2016'
       ? Math.round(255*Math.pow(Math.max(0,(v-2)/253),0.68)) : v;
   }
   const output=path.resolve(__dirname,'../client/src',name+'.webp');
   const info=await sharp(pixels,{raw:{width,height,channels:1}}).webp({quality,effort:6}).toFile(output);
   console.log(name,info.size);
 }
})().catch(e=>{console.error(e);process.exitCode=1});
