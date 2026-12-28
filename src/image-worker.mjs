// Child process of image-process.mjs: runs the recorded sharp calls, one image at a time.
import sharp from 'sharp';

// Key images are tiny; one libvips thread per image is enough.
sharp.concurrency(1);
// Ctrl-C reaches the whole group; the parent decides when this process ends.
process.on('SIGINT', () => {});
// process.exit() would wait for a drawing in progress.
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));

let last = Promise.resolve();
process.on('message', ({ id, input, options, calls, result }) => {
  last = last.then(async () => {
    try {
      let image = sharp(input, options);
      for (const [name, args] of calls) image = image[name](...args);
      const value = await image[result.name](...result.args);
      process.send({ id, value });
    } catch (error) {
      process.send({ id, error: String(error?.message || error) });
    }
  });
});
